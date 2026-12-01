-- Installation record: generated once, by the migration itself.
CREATE TABLE installation (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  installation_id TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);
INSERT INTO installation (id, installation_id, created_at)
VALUES (1, lower(hex(randomblob(8))), unixepoch() * 1000);

-- Transaction assertions: always empty. An INSERT that would store a non-NULL value violates the named
-- CHECK, fails the statement and rolls back the whole db.batch(). See db.assertStmt.
CREATE TABLE assertions (
  lease INTEGER CONSTRAINT lease_lost    CHECK (lease IS NULL),
  state INTEGER CONSTRAINT state_changed CHECK (state IS NULL)
);

CREATE TABLE users (
  email      TEXT PRIMARY KEY,                       -- lower-case
  is_admin   INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  created_by TEXT NOT NULL,                          -- actor id
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE tracks (
  id               TEXT PRIMARY KEY,                 -- user slug or generated (§5.1)
  short_id         TEXT NOT NULL UNIQUE,             -- 8 chars, used in Cloudflare resource names
  name             TEXT NOT NULL,                    -- display only; not part of the config revision
  -- desired configuration (columns duplicate fields of `config` that constraints and guards need)
  binding          TEXT NOT NULL,
  bucket_identity  TEXT NOT NULL,                    -- "<account>/<jurisdiction|default>/<bucket>" at save time
  storage_prefix   TEXT NOT NULL,                    -- "" or ends with "/"
  pointer_file     TEXT NOT NULL,
  zone_id          TEXT NOT NULL,
  hostname         TEXT NOT NULL,                    -- lower-case
  mount            TEXT NOT NULL,                    -- starts and ends with "/"
  suffix           TEXT NOT NULL DEFAULT '',
  mode             TEXT NOT NULL CHECK (mode IN ('worker', 'snippet')),
  enabled          INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  config           TEXT NOT NULL,                    -- JSON TrackConfig (§5.3)
  config_revision  INTEGER NOT NULL DEFAULT 1,       -- desired revision
  -- applied (live) state
  applied_revision INTEGER NOT NULL DEFAULT 0,       -- last revision confirmed applied
  live_config      TEXT,                             -- JSON TrackConfig snapshot at applied_revision; NULL = nothing is public
  live_zone_id     TEXT,
  live_hostname    TEXT,
  live_mount       TEXT,
  live_suffix      TEXT,
  live_mode        TEXT CHECK (live_mode IN ('worker', 'snippet')),
  route_status     TEXT NOT NULL DEFAULT 'pending'
                   CHECK (route_status IN ('pending','applying','propagating','accepted','verified','error','uncertain','drift','disabled')),
  route_error      TEXT,                             -- JSON {code, message, details?}
  route_checked_at INTEGER,
  -- pointer observation (the R2 object is the source of truth)
  pointer_revision    INTEGER NOT NULL DEFAULT 0,    -- bumps on every observed change (own or external)
  pointer_value       TEXT,                          -- trimmed body as last observed (may be an invalid id); NULL = no object
  pointer_etag        TEXT,
  pointer_source      TEXT NOT NULL DEFAULT 'none' CHECK (pointer_source IN ('none', 'service', 'external')),
  pointer_observed_at INTEGER,
  created_by_type  TEXT NOT NULL,
  created_by_id    TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE UNIQUE INDEX tracks_storage   ON tracks (bucket_identity, storage_prefix);
CREATE UNIQUE INDEX tracks_route     ON tracks (hostname, mount, suffix) WHERE enabled = 1;
CREATE INDEX        tracks_live_host ON tracks (live_hostname) WHERE live_hostname IS NOT NULL;

CREATE TABLE user_track_permissions (
  email        TEXT NOT NULL REFERENCES users (email) ON DELETE CASCADE,
  track_id     TEXT NOT NULL REFERENCES tracks (id),
  can_read     INTEGER NOT NULL CHECK (can_read IN (0, 1)),
  can_upload   INTEGER NOT NULL CHECK (can_upload IN (0, 1)),
  can_activate INTEGER NOT NULL CHECK (can_activate IN (0, 1)),
  PRIMARY KEY (email, track_id)
) WITHOUT ROWID;

CREATE TABLE versions (
  track_id        TEXT NOT NULL REFERENCES tracks (id),
  id              TEXT NOT NULL,                     -- version id grammar §5.2
  state           TEXT NOT NULL CHECK (state IN ('uploading', 'verifying', 'ready', 'aborted')),
  origin          TEXT NOT NULL CHECK (origin IN ('uploaded', 'imported')),
  file_count      INTEGER,                           -- set when ready
  total_bytes     INTEGER,
  verify_error    TEXT,                              -- JSON {retryable, counts, truncated, problems[≤20]} (02 §2)
  created_by_type TEXT NOT NULL,
  created_by_id   TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  frozen_at       INTEGER,                           -- set when the file set is frozen (state leaves 'uploading')
  ready_at        INTEGER,
  aborted_at      INTEGER,
  PRIMARY KEY (track_id, id)
) WITHOUT ROWID;
CREATE INDEX versions_recent ON versions (track_id, created_at DESC, id DESC);

CREATE TABLE version_files (
  track_id       TEXT NOT NULL,
  version_id     TEXT NOT NULL,
  path           TEXT NOT NULL,                      -- relative path, byte-exact
  size           INTEGER NOT NULL,                   -- declared length
  content_type   TEXT NOT NULL,
  meta           TEXT,                               -- JSON of the other ObjectMeta fields, NULL when none
  upload_mode    TEXT NOT NULL CHECK (upload_mode IN ('single', 'multipart', 'imported')),
  upload_id      TEXT,                               -- public multipart session id "upl_…" ({u} in the API)
  r2_upload_id   TEXT,                               -- opaque R2 uploadId; NULL until the session is opened (attached by a later guarded UPDATE), NULL again after abort or loss; never logged, never returned
  part_size      INTEGER,
  part_count     INTEGER,
  state          TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'complete', 'aborted')),
                                                     -- single-PUT rows stay 'pending' forever (the API derives "uploaded" from the version being ready);
                                                     -- 'complete' = multipart completed through the service, or imported; 'aborted' = multipart session cancelled by a version abort
  url_expires_at INTEGER,                            -- single-PUT rows only: latest expiry of any PUT URL issued for the key (used by abort cleanup)
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (track_id, version_id, path),
  FOREIGN KEY (track_id, version_id) REFERENCES versions (track_id, id)
) WITHOUT ROWID;
CREATE UNIQUE INDEX version_files_upload ON version_files (upload_id) WHERE upload_id IS NOT NULL;

CREATE TABLE operations (
  id               TEXT PRIMARY KEY,                 -- "op_…"
  kind             TEXT NOT NULL CHECK (kind IN ('track_apply','version_finalize','version_abort','version_import','activation')),
  target           TEXT NOT NULL,                    -- "route:<trackId>" | "pointer:<trackId>" | "version:<trackId>/<versionId>"
  state            TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed', 'conflict')),
  track_id         TEXT NOT NULL REFERENCES tracks (id),
  version_id       TEXT,
  actor_type       TEXT NOT NULL,
  actor_id         TEXT NOT NULL,
  request_id       TEXT NOT NULL,                    -- correlation id of the initiating request
  input            TEXT NOT NULL,                    -- JSON intent: revisions, expected ETag, target id … (no secrets, no URLs)
  cursor           TEXT,                             -- JSON progress, kind-specific
  progress_done    INTEGER NOT NULL DEFAULT 0,
  progress_total   INTEGER,
  result           TEXT,                             -- JSON
  error            TEXT,                             -- JSON {code, message, details?}: last error (running) or final error
  retry_at         INTEGER,                          -- do not run a step before this time (provider 429)
  attempts         INTEGER NOT NULL DEFAULT 0,       -- steps started (see §5.7 for "resumed")
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  finished_at      INTEGER
);
CREATE UNIQUE INDEX operations_running       ON operations (target)   WHERE state = 'running';
CREATE INDEX        operations_running_track ON operations (track_id) WHERE state = 'running';

CREATE TABLE leases (
  scope      TEXT PRIMARY KEY,                       -- same strings as operations.target, plus "zone:<zoneId>"
  generation INTEGER NOT NULL,                       -- fencing token, +1 on every acquisition
  holder     TEXT,                                   -- operation id; NULL = free
  expires_at INTEGER
) WITHOUT ROWID;

CREATE TABLE idempotency_keys (
  actor        TEXT NOT NULL,                        -- "<actorType>:<actorId>"
  scope        TEXT NOT NULL,                        -- "<METHOD> <concrete path>", e.g. "POST /api/v1/tracks/docs/activations"
  key          TEXT NOT NULL,
  fingerprint  TEXT NOT NULL,                        -- sha256 hex of the raw request body
  state        TEXT NOT NULL CHECK (state IN ('started', 'completed')),
  status       INTEGER,                              -- stored HTTP status
  response     TEXT,                                 -- stored JSON body
  operation_id TEXT,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  PRIMARY KEY (actor, scope, key)
) WITHOUT ROWID;
CREATE INDEX idempotency_expiry ON idempotency_keys (expires_at);

CREATE TABLE history (
  id             INTEGER PRIMARY KEY,                -- rowid, monotonic (rows are never deleted)
  at             INTEGER NOT NULL,
  track_id       TEXT,                               -- NULL for user management events
  actor_type     TEXT NOT NULL,                      -- user | service | system | external
  actor_id       TEXT NOT NULL,                      -- email | Access client id | "r-trax" | "unknown"
  action         TEXT NOT NULL,
  outcome        TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed', 'interrupted', 'conflict')),
  old_value      TEXT,
  new_value      TEXT,
  revision       INTEGER,                            -- pointer revision or config revision, by action
  operation_id   TEXT,
  request_id     TEXT NOT NULL,
  details        TEXT                                -- JSON, safe fields only (e.g. versionOrigin for pointer.activate and version.import)
);
CREATE INDEX history_track ON history (track_id, id DESC);

CREATE TABLE cf_resources (
  id           INTEGER PRIMARY KEY,
  zone_id      TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('snippet', 'snippet_rule', 'worker_route')),
  cf_key       TEXT NOT NULL,                        -- snippet and snippet_rule: snippet name; worker_route: pattern
  cf_id        TEXT,                                 -- worker_route: route id; snippet_rule: rule id last read; snippet: NULL
  ownership    TEXT NOT NULL CHECK (ownership IN ('managed', 'external')),
  desired_hash TEXT,                                 -- sha256 hex of the canonical content r-trax last decided to send; written BEFORE the Cloudflare write
  applied_hash TEXT,                                 -- sha256 hex of the content READ BACK from Cloudflare after the last confirmed write; NULL until confirmed
  applied_at   INTEGER,
  check_result TEXT CHECK (check_result IN ('ok', 'missing', 'drift', 'unknown')),
  check_detail TEXT,                                 -- JSON summary of the difference
  checked_at   INTEGER,
  created_at   INTEGER NOT NULL,
  UNIQUE (zone_id, kind, cf_key)
);
CREATE TABLE cf_resource_users (
  resource_id INTEGER NOT NULL REFERENCES cf_resources (id) ON DELETE CASCADE,
  track_id    TEXT NOT NULL REFERENCES tracks (id),
  PRIMARY KEY (resource_id, track_id)
) WITHOUT ROWID;
CREATE INDEX cf_resource_users_track ON cf_resource_users (track_id);

CREATE TABLE inventory_cache (
  key        TEXT PRIMARY KEY,                       -- "zones" | "hosts:<zoneId>" | "caps:<zoneId>"
  value      TEXT NOT NULL,                          -- JSON, already reduced to safe fields
  fetched_at INTEGER NOT NULL
) WITHOUT ROWID;
