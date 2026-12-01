-- Local development data: `npm run db:migrate:local && npm run db:seed:local && npm run dev`.
-- One Worker-mode track "website" whose route on cdn.localhost is live (applied revision 1), stored
-- under the prefix website/ of binding R2_WEB; two ready versions (the files of examples/sample/v1 and
-- v2), one version still uploading, one non-admin user and a few history rows. bucket_identity must
-- equal the identity the Worker computes from wrangler.jsonc ("<CF_ACCOUNT_ID>/default/<bucket>"); if
-- you override CF_ACCOUNT_ID or BUCKETS in .dev.vars, change it here too, or the API answers 409
-- bucket_mismatch.
-- D1 rows only: no pointer is written, so nothing is live until a version is activated. To serve the
-- two seeded versions, put their objects into local R2 first:
--   npx wrangler r2 object put example-web/website/20261101-090000-a1b2/index.html --local --file examples/sample/v1/index.html --content-type text/html
--   npx wrangler r2 object put example-web/website/20261115-090000-c3d4/index.html --local --file examples/sample/v2/index.html --content-type text/html
-- then activate one in the UI and open http://cdn.localhost:5173/.
-- Re-running is harmless: existing rows are kept.
INSERT OR IGNORE INTO tracks (
  id, short_id, name, binding, bucket_identity, storage_prefix, pointer_file, zone_id, hostname, mount, suffix, mode,
  config, applied_revision, live_config, live_zone_id, live_hostname, live_mount, live_suffix, live_mode,
  route_status, created_by_type, created_by_id, created_at, updated_at)
VALUES (
  'website', 'website0', 'Website', 'R2_WEB', '00000000000000000000000000000000/default/example-web', 'website/', 'current',
  '00000000000000000000000000000000', 'cdn.localhost', '/', '', 'worker',
  '{"storage":{"binding":"R2_WEB","prefix":"website/","pointerFile":"current"},"route":{"zoneId":"00000000000000000000000000000000","hostname":"cdn.localhost","mount":"/","suffix":"","stripSuffix":true},"delivery":{"mode":"worker","pointerTtlSeconds":60,"indexFile":"index.html","pinnedPaths":"tagged"},"enabled":true}',
  1,
  '{"storage":{"binding":"R2_WEB","prefix":"website/","pointerFile":"current"},"route":{"zoneId":"00000000000000000000000000000000","hostname":"cdn.localhost","mount":"/","suffix":"","stripSuffix":true},"delivery":{"mode":"worker","pointerTtlSeconds":60,"indexFile":"index.html","pinnedPaths":"tagged"},"enabled":true}',
  '00000000000000000000000000000000', 'cdn.localhost', '/', '', 'worker',
  'accepted', 'system', 'dev-seed', 1793520000000, 1793520000000);

INSERT OR IGNORE INTO versions (
  track_id, id, state, origin, file_count, total_bytes, created_by_type, created_by_id, created_at, frozen_at, ready_at)
VALUES
  ('website', '20261101-090000-a1b2', 'ready', 'uploaded', 1, 164, 'user', 'dev@example.org', 1793523600000, 1793523660000, 1793523661000),
  ('website', '20261115-090000-c3d4', 'ready', 'uploaded', 1, 218, 'user', 'editor@example.org', 1794733200000, 1794733260000, 1794733261000),
  ('website', '20261201-090000-e5f6', 'uploading', 'uploaded', NULL, NULL, 'user', 'editor@example.org', 1796115600000, NULL, NULL);

INSERT OR IGNORE INTO version_files (track_id, version_id, path, size, content_type, upload_mode, state, created_at)
VALUES
  ('website', '20261101-090000-a1b2', 'index.html', 164, 'text/html', 'single', 'pending', 1793523600000),
  ('website', '20261115-090000-c3d4', 'index.html', 218, 'text/html', 'single', 'pending', 1794733200000),
  ('website', '20261201-090000-e5f6', 'index.html', 218, 'text/html', 'single', 'pending', 1796115600000);

INSERT OR IGNORE INTO users (email, is_admin, created_by, created_at, updated_at)
VALUES
  ('dev@example.org', 1, 'dev-seed', 1793520000000, 1793520000000),
  ('editor@example.org', 0, 'dev@example.org', 1793520000000, 1793520000000);
INSERT OR IGNORE INTO user_track_permissions (email, track_id, can_read, can_upload, can_activate)
VALUES ('editor@example.org', 'website', 1, 1, 0);

-- Fixed ids so a re-run does not duplicate them.
INSERT OR IGNORE INTO history (id, at, track_id, actor_type, actor_id, action, outcome, old_value, new_value, revision, operation_id, request_id, details)
VALUES
  (1, 1793520000000, NULL, 'user', 'dev@example.org', 'user.upsert', 'succeeded', NULL,
   '{"email":"editor@example.org","admin":false,"tracks":[{"trackId":"website","read":true,"upload":true,"activate":false}]}', NULL, NULL, 'dev-seed-1', NULL),
  (2, 1793523600000, 'website', 'user', 'dev@example.org', 'version.create', 'succeeded', NULL, '20261101-090000-a1b2', NULL, NULL, 'dev-seed-2', NULL),
  (3, 1793523661000, 'website', 'user', 'dev@example.org', 'version.finalize', 'succeeded', NULL, '20261101-090000-a1b2', NULL, NULL, 'dev-seed-3', NULL),
  (4, 1794733200000, 'website', 'user', 'editor@example.org', 'version.create', 'succeeded', NULL, '20261115-090000-c3d4', NULL, NULL, 'dev-seed-4', NULL),
  (5, 1794733261000, 'website', 'user', 'editor@example.org', 'version.finalize', 'succeeded', NULL, '20261115-090000-c3d4', NULL, NULL, 'dev-seed-5', NULL),
  (6, 1796115600000, 'website', 'user', 'editor@example.org', 'version.create', 'succeeded', NULL, '20261201-090000-e5f6', NULL, NULL, 'dev-seed-6', NULL);
