-- The API runs this automatically on first request. Kept here for reference.
CREATE TABLE IF NOT EXISTS anon_identity (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username       text NOT NULL,
  username_lower text NOT NULL UNIQUE,
  avatar_style   text NOT NULL DEFAULT 'face',
  avatar_seed    text NOT NULL,
  interests      text[] NOT NULL DEFAULT '{}',
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS anon_session (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash   text NOT NULL UNIQUE,
  identity_id  uuid NOT NULL REFERENCES anon_identity(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS anon_session_identity_idx ON anon_session(identity_id);
CREATE INDEX IF NOT EXISTS anon_session_expires_idx  ON anon_session(expires_at);
