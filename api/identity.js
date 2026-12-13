// Vercel serverless function: /api/identity?action=bootstrap|me|username|avatar|interests|reset
const { neon } = require("@neondatabase/serverless");
const crypto = require("crypto");

const sql = neon(process.env.DATABASE_URL);
const TTL_DAYS = 180;
const RENEW_AFTER_MS = 60 * 60 * 1000;
const AVATAR_STYLES = ["face", "pixel", "rings", "orbs"];
const RESERVED = [
  "admin",
  "moderator",
  "mod",
  "support",
  "staff",
  "system",
  "official",
  "anonymous",
];
const USERNAME_RE = /^[A-Za-z0-9_-]{3,20}$/;

const ADJ = [
  "Swift",
  "Quiet",
  "Brave",
  "Cosmic",
  "Lucky",
  "Mellow",
  "Witty",
  "Gentle",
  "Sunny",
  "Misty",
  "Clever",
  "Bold",
  "Calm",
  "Dizzy",
  "Eager",
  "Fuzzy",
  "Jolly",
  "Nimble",
  "Rusty",
  "Sleepy",
  "Wild",
  "Zesty",
];
const NOUN = [
  "Panda",
  "Falcon",
  "Comet",
  "Otter",
  "Maple",
  "Pixel",
  "Lynx",
  "River",
  "Ember",
  "Orbit",
  "Koala",
  "Nova",
  "Pebble",
  "Raven",
  "Sparrow",
  "Tiger",
  "Willow",
  "Yeti",
  "Zephyr",
  "Badger",
  "Cobra",
  "Dune",
];
const pick = (a) => a[crypto.randomInt(a.length)];
const genName = () => `${pick(ADJ)}${pick(NOUN)}${crypto.randomInt(10, 9999)}`;
const newSeed = () => crypto.randomBytes(8).toString("hex");
const hashToken = (t) =>
  crypto
    .createHmac("sha256", process.env.SESSION_PEPPER)
    .update(t)
    .digest("hex");

// Create tables once per cold start
const ready = (async () => {
  await sql`CREATE TABLE IF NOT EXISTS anon_identity ( id uuid PRIMARY KEY DEFAULT gen_random_uuid(), username text NOT NULL, username_lower text NOT NULL UNIQUE, avatar_style text NOT NULL DEFAULT 'face', avatar_seed text NOT NULL, interests text[] NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS anon_session ( id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token_hash text NOT NULL UNIQUE, identity_id uuid NOT NULL REFERENCES anon_identity(id) ON DELETE CASCADE, created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL)`;
  await sql`CREATE INDEX IF NOT EXISTS anon_session_identity_idx ON anon_session(identity_id)`;
  await sql`CREATE INDEX IF NOT EXISTS anon_session_expires_idx ON anon_session(expires_at)`;
})();

const view = (i) => ({
  username: i.username,
  avatarStyle: i.avatar_style,
  avatarSeed: i.avatar_seed,
  interests: i.interests,
  createdAt: i.created_at,
});

function parseCookies(h = "") {
  return Object.fromEntries(
    h
      .split(";")
      .map((c) => c.trim())
      .filter(Boolean)
      .map((c) => {
        const i = c.indexOf("=");
        return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))];
      })
  );
}
const cookieStr = (name, val, secure, maxAge = TTL_DAYS * 86400) =>
  `${name}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${ secure ? "; Secure" : "" }`;

async function resolve(token) {
  if (!token) return null;
  const rows = await sql` SELECT i.*, s.id AS session_id, s.last_used_at AS s_last FROM anon_session s JOIN anon_identity i ON i.id = s.identity_id WHERE s.token_hash = ${hashToken(token)} AND s.expires_at > now()`;
  if (!rows.length) return null;
  const row = rows[0];
  let renewed = false;
  if (Date.now() - new Date(row.s_last).getTime() > RENEW_AFTER_MS) {
    await sql`UPDATE anon_session SET last_used_at = now(), expires_at = now() + make_interval(days => ${TTL_DAYS}) WHERE id = ${row.session_id}`;
    await sql`UPDATE anon_identity SET last_seen_at = now() WHERE id = ${row.id}`;
    renewed = true;
  }
  return { identity: row, renewed };
}

async function createIdentity() {
  for (let i = 0; i < 6; i++) {
    const username = genName();
    const rows = await sql` INSERT INTO anon_identity (username, username_lower, avatar_seed) VALUES (${username}, ${username.toLowerCase()}, ${newSeed()}) ON CONFLICT (username_lower) DO NOTHING RETURNING *`;
    if (rows.length) {
      const token = crypto.randomBytes(32).toString("base64url");
      await sql`INSERT INTO anon_session (token_hash, identity_id, expires_at) VALUES (${hashToken(token)}, ${ rows[0].id }, now() + make_interval(days => ${TTL_DAYS}))`;
      return { identity: rows[0], token };
    }
  }
  throw new Error("Could not generate identity");
}

const cleanInterests = (raw) =>
  [
    ...new Set(
      (Array.isArray(raw) ? raw : [])
        .map((s) => String(s).trim().toLowerCase())
        .filter((s) => s.length >= 2 && s.length <= 30)
    ),
  ].slice(0, 10);

module.exports = async (req, res) => {
  const send = (code, body) => {
    res.status(code).setHeader("Cache-Control", "no-store").json(body);
  };
  try {
    await ready;
    const secure = String(req.headers["x-forwarded-proto"] || "").includes(
      "https"
    );
    const NAME = secure ? "__Host-sid" : "sid";
    const action = req.query.action;
    const body = req.body && typeof req.body === "object" ? req.body : {};

    // CSRF defence in depth (SameSite=Lax already blocks cross-site cookie sends on POST)
    if (req.method !== "GET") {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host)
        return send(403, { error: "Bad origin" });
    }

    const token = parseCookies(req.headers.cookie)[NAME];
    const found = await resolve(token);

    if (action === "bootstrap" && req.method === "POST") {
      if (found) {
        if (found.renewed)
          res.setHeader("Set-Cookie", cookieStr(NAME, token, secure));
        return send(200, { created: false, identity: view(found.identity) });
      }
      const { identity, token: fresh } = await createIdentity();
      res.setHeader("Set-Cookie", cookieStr(NAME, fresh, secure));
      // Opportunistic housekeeping
      if (Math.random() < 0.02) {
        await sql`DELETE FROM anon_session WHERE expires_at < now()`;
        await sql`DELETE FROM anon_identity i WHERE NOT EXISTS (SELECT 1 FROM anon_session s WHERE s.identity_id = i.id)`;
      }
      return send(200, { created: true, identity: view(identity) });
    }

    if (!found) return send(401, { error: "No identity. Reload the page." });
    if (found.renewed)
      res.setHeader("Set-Cookie", cookieStr(NAME, token, secure));
    const me = found.identity;

    if (action === "me" && req.method === "GET")
      return send(200, { identity: view(me) });
    if (req.method !== "POST")
      return send(405, { error: "Method not allowed" });

    if (action === "username") {
      const username = String(body.username || "").trim();
      if (!USERNAME_RE.test(username))
        return send(400, { error: "Use 3–20 letters, numbers, _ or -." });
      if (RESERVED.includes(username.toLowerCase()))
        return send(409, { error: "That name is reserved." });
      const rows = await sql` UPDATE anon_identity SET username = ${username}, username_lower = ${username.toLowerCase()} WHERE id = ${me.id} AND NOT EXISTS ( SELECT 1 FROM anon_identity WHERE username_lower = ${username.toLowerCase()} AND id <> ${ me.id }) RETURNING *`;
      if (!rows.length)
        return send(409, { error: "That name is already taken." });
      return send(200, { identity: view(rows[0]) });
    }

    if (action === "avatar") {
      const style = AVATAR_STYLES.includes(body.style)
        ? body.style
        : me.avatar_style;
      const seed = body.regenerate ? newSeed() : me.avatar_seed;
      const rows =
        await sql`UPDATE anon_identity SET avatar_style = ${style}, avatar_seed = ${seed} WHERE id = ${me.id} RETURNING *`;
      return send(200, { identity: view(rows[0]) });
    }

    if (action === "interests") {
      const interests = cleanInterests(body.interests);
      const rows =
        await sql`UPDATE anon_identity SET interests = ${interests} WHERE id = ${me.id} RETURNING *`;
      return send(200, { identity: view(rows[0]) });
    }

    if (action === "reset") {
      await sql`DELETE FROM anon_identity WHERE id = ${me.id}`; // sessions cascade
      const { identity, token: fresh } = await createIdentity();
      res.setHeader("Set-Cookie", cookieStr(NAME, fresh, secure));
      return send(200, { identity: view(identity) });
    }

    return send(404, { error: "Unknown action" });
  } catch (e) {
    console.error(e);
    return send(500, { error: "Server error" });
  }
};
