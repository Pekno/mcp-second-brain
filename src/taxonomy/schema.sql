-- Generic topic taxonomy. Per-source routing lives in a single `sources` JSON
-- column keyed by adapter id, so adding a new adapter needs no schema change.
CREATE TABLE IF NOT EXISTS topics (
  slug        TEXT PRIMARY KEY,                 -- e.g. 'house'
  label       TEXT NOT NULL,                    -- 'House & Homelab'
  routes_when TEXT,                             -- free text read by the routing engine + agent
  sensitivity TEXT NOT NULL DEFAULT 'normal',   -- 'normal' | 'high'
  sources     TEXT NOT NULL DEFAULT '{}',       -- JSON: { "<adapterId>": { ...route... } }
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
