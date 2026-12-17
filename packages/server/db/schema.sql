BEGIN;

-- Serialize first-time initialization when multiple instances start together.
SELECT pg_advisory_xact_lock(22355, 22862);

CREATE SCHEMA IF NOT EXISTS workspace_sync;

REVOKE ALL ON SCHEMA workspace_sync FROM PUBLIC;

CREATE TABLE IF NOT EXISTS workspace_sync.users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid (),
    email text NOT NULL UNIQUE CHECK (email = lower(btrim (email))),
    password_hash text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspace_sync.devices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid (),
    user_id uuid NOT NULL REFERENCES workspace_sync.users (id) ON DELETE CASCADE,
    device_name text NOT NULL,
    os_type text NOT NULL CHECK (
        os_type IN ('win32', 'darwin')
    ),
    public_key text NOT NULL,
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, id)
);

CREATE TABLE IF NOT EXISTS workspace_sync.workspace_snapshots (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid (),
    user_id uuid NOT NULL REFERENCES workspace_sync.users (id) ON DELETE CASCADE,
    source_device_id uuid NOT NULL,
    encrypted_payload text NOT NULL CHECK (
        length(encrypted_payload) BETWEEN 24 AND 1398124
        AND encrypted_payload ~ '^[A-Za-z0-9_-]+$'
    ),
    iv text NOT NULL CHECK (iv ~ '^[A-Za-z0-9_-]{16}$'),
    auth_tag text NOT NULL CHECK (
        auth_tag ~ '^[A-Za-z0-9_-]{21}[AQgw]$'
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (user_id, source_device_id) REFERENCES workspace_sync.devices (user_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS workspace_snapshots_user_history_idx ON workspace_sync.workspace_snapshots (
    user_id,
    created_at DESC,
    id DESC
);

CREATE INDEX IF NOT EXISTS workspace_snapshots_source_device_idx ON workspace_sync.workspace_snapshots (user_id, source_device_id);

CREATE TABLE IF NOT EXISTS workspace_sync.refresh_sessions (
    device_id uuid PRIMARY KEY,
    user_id uuid NOT NULL,
    token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
    expires_at timestamptz NOT NULL,
    FOREIGN KEY (user_id, device_id) REFERENCES workspace_sync.devices (user_id, id) ON DELETE CASCADE
);

ALTER TABLE workspace_sync.devices ADD COLUMN IF NOT EXISTS revoked_at timestamptz;
ALTER TABLE workspace_sync.refresh_sessions ADD COLUMN IF NOT EXISTS session_id uuid NOT NULL DEFAULT gen_random_uuid ();

ALTER TABLE workspace_sync.users ENABLE ROW LEVEL SECURITY;

ALTER TABLE workspace_sync.devices ENABLE ROW LEVEL SECURITY;

ALTER TABLE workspace_sync.workspace_snapshots ENABLE ROW LEVEL SECURITY;

ALTER TABLE workspace_sync.refresh_sessions ENABLE ROW LEVEL SECURITY;

COMMIT;
