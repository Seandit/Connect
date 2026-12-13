// /api/chat?action=state|find|poll|send|leave|report (text chat using short polling)
const { sql, identityFromReq } = require("./_lib");

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASONS = ["harassment", "sexual", "spam", "underage", "other"];

// Create tables once per cold start (identity tables first, because chat tables reference them)
const ready = (async () => {
  await sql`CREATE TABLE IF NOT EXISTS anon_identity ( id uuid PRIMARY KEY DEFAULT gen_random_uuid(), username text NOT NULL, username_lower text NOT NULL UNIQUE,
    avatar_style text NOT NULL DEFAULT 'face', avatar_seed text NOT NULL, interests text[] NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS anon_session ( id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token_hash text NOT NULL UNIQUE,
    identity_id uuid NOT NULL REFERENCES anon_identity(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL)`;
  await sql`CREATE TABLE IF NOT EXISTS chat_queue ( identity_id uuid PRIMARY KEY REFERENCES anon_identity(id) ON DELETE CASCADE,
    interests text[] NOT NULL DEFAULT '{}', avoid uuid,
    joined_at timestamptz NOT NULL DEFAULT now(), last_seen timestamptz NOT NULL DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS chat_room ( id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    a uuid NOT NULL REFERENCES anon_identity(id) ON DELETE CASCADE,
    b uuid NOT NULL REFERENCES anon_identity(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    a_seen timestamptz NOT NULL DEFAULT now(), b_seen timestamptz NOT NULL DEFAULT now(),
    ended_at timestamptz, ended_by uuid)`;
  await sql`CREATE INDEX IF NOT EXISTS chat_room_a_idx ON chat_room(a)`;
  await sql`CREATE INDEX IF NOT EXISTS chat_room_b_idx ON chat_room(b)`;
  await sql`CREATE TABLE IF NOT EXISTS chat_message ( id bigserial PRIMARY KEY, room_id uuid NOT NULL REFERENCES chat_room(id) ON DELETE CASCADE,
    sender uuid NOT NULL, body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`;
  await sql`CREATE INDEX IF NOT EXISTS chat_message_room_idx ON chat_message(room_id, id)`;
  await sql`CREATE TABLE IF NOT EXISTS chat_report ( id bigserial PRIMARY KEY, reporter uuid REFERENCES anon_identity(id) ON DELETE SET NULL,
    reported uuid REFERENCES anon_identity(id) ON DELETE SET NULL,
    reason text NOT NULL, context jsonb NOT NULL DEFAULT '[]', created_at timestamptz NOT NULL DEFAULT now())`;
})();

const activeRoom = async (id) =>
  (
    await sql`SELECT * FROM chat_room WHERE ended_at IS NULL AND (a = ${id} OR b = ${id}) ORDER BY created_at DESC LIMIT 1`
  )[0];

async function roomView(room, me) {
  const pid = room.a === me.id ? room.b : room.a;
  const p = (
    await sql`SELECT username, avatar_style, avatar_seed, interests FROM anon_identity WHERE id = ${pid}`
  )[0];
  if (!p) return null;
  const mine = new Set(me.interests || []);
  return {
    id: room.id,
    partner: {
      username: p.username,
      avatarStyle: p.avatar_style,
      avatarSeed: p.avatar_seed,
      shared: (p.interests || []).filter((i) => mine.has(i)),
    },
  };
}

const mapMsg = (me) => (m) => ({
  id: Number(m.id),
  mine: m.sender === me.id,
  body: m.body,
  at: m.created_at,
});

module.exports = async (req, res) => {
  const send = (code, body) => {
    res.status(code).setHeader("Cache-Control", "no-store").json(body);
  };
  try {
    await ready;
    if (req.method !== "GET") {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host)
        return send(403, { error: "Bad origin" });
    }
    const me = await identityFromReq(req);
    if (!me) return send(401, { error: "No identity. Reload the page." });

    const action = req.query.action;
    const body = req.body && typeof req.body === "object" ? req.body : {};

    /* ---- where am I? (used on page load) ---- */
    if (action === "state" && req.method === "GET") {
      const room = await activeRoom(me.id);
      if (room) {
        const view = await roomView(room, me);
        const msgs =
          await sql`SELECT id, sender, body, created_at FROM chat_message WHERE room_id = ${room.id} ORDER BY id LIMIT 200`;
        return send(200, {
          status: "chat",
          room: view,
          messages: msgs.map(mapMsg(me)),
        });
      }
      const q =
        await sql`SELECT 1 FROM chat_queue WHERE identity_id = ${me.id} AND last_seen > now() - interval '30 seconds'`;
      return send(200, { status: q.length ? "waiting" : "idle" });
    }

    if (req.method !== "POST" && action !== "poll")
      return send(405, { error: "Method not allowed" });

    /* ---- find a partner (call repeatedly while waiting) ---- */
    if (action === "find") {
      let room = await activeRoom(me.id);
      if (!room) {
        const prev = await sql`
          SELECT CASE WHEN a = ${me.id} THEN b ELSE a END AS pid FROM chat_room
          WHERE (a = ${me.id} OR b = ${me.id}) AND ended_at > now() - interval '2 minutes'
          ORDER BY ended_at DESC LIMIT 1`;
        const avoid = prev[0] ? prev[0].pid : null; // don't instantly rematch the person you just left
        const made = await sql`
          WITH cand AS ( SELECT identity_id FROM chat_queue WHERE identity_id <> ${me.id}::uuid AND last_seen > now() - interval '15 seconds'
              AND identity_id IS DISTINCT FROM ${avoid}::uuid
              AND avoid IS DISTINCT FROM ${me.id}::uuid
            ORDER BY cardinality(ARRAY(SELECT unnest(interests) INTERSECT SELECT unnest(${me.interests}::text[]))) DESC, joined_at ASC
            LIMIT 1 FOR UPDATE SKIP LOCKED
          ), del AS ( DELETE FROM chat_queue q USING cand WHERE q.identity_id = cand.identity_id RETURNING q.identity_id )
          INSERT INTO chat_room (a, b) SELECT del.identity_id, ${me.id}::uuid FROM del RETURNING *`;
        if (made.length) {
          room = made[0];
          await sql`DELETE FROM chat_queue WHERE identity_id = ${me.id}`;
        } else {
          await sql`
            INSERT INTO chat_queue (identity_id, interests, avoid, last_seen)
            VALUES (${me.id}, ${me.interests}, ${avoid}::uuid, now())
            ON CONFLICT (identity_id) DO UPDATE SET interests = EXCLUDED.interests, avoid = EXCLUDED.avoid, last_seen = now()`;
          if (Math.random() < 0.03) {
            // housekeeping
            await sql`DELETE FROM chat_queue WHERE last_seen < now() - interval '2 minutes'`;
            await sql`UPDATE chat_room SET ended_at = now() WHERE ended_at IS NULL AND LEAST(a_seen, b_seen) < now() - interval '10 minutes'`;
            await sql`DELETE FROM chat_room WHERE ended_at < now() - interval '30 minutes'`;
          }
          return send(200, { status: "waiting" });
        }
      }
      const view = await roomView(room, me);
      const msgs =
        await sql`SELECT id, sender, body, created_at FROM chat_message WHERE room_id = ${room.id} ORDER BY id LIMIT 200`;
      return send(200, {
        status: "matched",
        room: view,
        messages: msgs.map(mapMsg(me)),
      });
    }

    /* ---- poll for new messages ---- */
    if (action === "poll") {
      const rid = String(req.query.room || "");
      if (!UUID_RE.test(rid)) return send(400, { error: "Bad room" });
      const since = Number.parseInt(req.query.since, 10) || 0;
      const rr = await sql`
        UPDATE chat_room SET
          a_seen = CASE WHEN a = ${me.id} THEN now() ELSE a_seen END,
          b_seen = CASE WHEN b = ${me.id} THEN now() ELSE b_seen END
        WHERE id = ${rid} AND (a = ${me.id} OR b = ${me.id})
        RETURNING ended_at, ended_by,
          EXTRACT(EPOCH FROM now() - CASE WHEN a = ${me.id} THEN b_seen ELSE a_seen END)::int AS away`;
      if (!rr.length)
        return send(200, { status: "ended", endedByMe: false, messages: [] });
      const msgs =
        await sql`SELECT id, sender, body, created_at FROM chat_message WHERE room_id = ${rid} AND id > ${since} ORDER BY id LIMIT 100`;
      return send(200, {
        status: rr[0].ended_at ? "ended" : "chat",
        endedByMe: rr[0].ended_by === me.id,
        partnerAwaySec: rr[0].away,
        messages: msgs.map(mapMsg(me)),
      });
    }

    /* ---- send a message ---- */
    if (action === "send") {
      const text = String(body.body || "")
        .trim()
        .slice(0, 500);
      if (!text) return send(400, { error: "Type a message first." });
      const room = await activeRoom(me.id);
      if (!room)
        return send(409, { error: "This chat has ended.", ended: true });
      const recent =
        await sql`SELECT count(*)::int AS n FROM chat_message WHERE sender = ${me.id} AND created_at > now() - interval '6 seconds'`;
      if (recent[0].n >= 6) return send(429, { error: "Slow down a little." });
      const rows =
        await sql`INSERT INTO chat_message (room_id, sender, body) VALUES (${room.id}, ${me.id}, ${text}) RETURNING id, sender, body, created_at`;
      return send(200, { message: mapMsg(me)(rows[0]) });
    }

    /* ---- leave chat / cancel waiting ---- */
    if (action === "leave") {
      await sql`UPDATE chat_room SET ended_at = now(), ended_by = ${me.id} WHERE ended_at IS NULL AND (a = ${me.id} OR b = ${me.id})`;
      await sql`DELETE FROM chat_queue WHERE identity_id = ${me.id}`;
      return send(200, { ok: true });
    }

    /* ---- report the current/most recent partner (stores the last 10 messages as evidence) ---- */
    if (action === "report") {
      const reason = REASONS.includes(body.reason) ? body.reason : "other";
      const n =
        await sql`SELECT count(*)::int AS n FROM chat_report WHERE reporter = ${me.id} AND created_at > now() - interval '1 hour'`;
      if (n[0].n >= 5)
        return send(429, { error: "Too many reports. Try again later." });
      const rows = await sql`
        INSERT INTO chat_report (reporter, reported, reason, context)
        SELECT ${me.id}::uuid, CASE WHEN r.a = ${me.id} THEN r.b ELSE r.a END, ${reason}::text,
          COALESCE((SELECT jsonb_agg(jsonb_build_object( 'from', CASE WHEN m.sender = ${me.id} THEN 'reporter' ELSE 'reported' END, 'body', m.body, 'at', m.created_at) ORDER BY m.id)
                    FROM (SELECT * FROM chat_message WHERE room_id = r.id ORDER BY id DESC LIMIT 10) m), '[]'::jsonb)
        FROM chat_room r
        WHERE (r.a = ${me.id} OR r.b = ${me.id}) AND (r.ended_at IS NULL OR r.ended_at > now() - interval '10 minutes')
        ORDER BY r.created_at DESC LIMIT 1
        RETURNING id`;
      if (!rows.length)
        return send(404, { error: "There is no recent chat to report." });
      await sql`UPDATE chat_room SET ended_at = now(), ended_by = ${me.id} WHERE ended_at IS NULL AND (a = ${me.id} OR b = ${me.id})`;
      return send(200, { ok: true });
    }

    return send(404, { error: "Unknown action" });
  } catch (e) {
    console.error(e);
    return send(500, { error: "Server error" });
  }
};
