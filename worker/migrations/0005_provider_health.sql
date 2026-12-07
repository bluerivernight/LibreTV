-- Libre — provider domain health cache (§providers).
--
-- Records whether a provider candidate domain answered a live probe, so the
-- provider route serves a hot cache instead of re-probing every request.
-- Domains in the provider network rotate fast; these rows are ephemeral
-- (checked_at + TTL) and safe to purge at any time.

CREATE TABLE IF NOT EXISTS provider_health (
  provider_id  TEXT NOT NULL,          -- registry id (e.g. "quasar")
  domain       TEXT NOT NULL,         -- candidate host (e.g. "cinesrc.st")
  ok           INTEGER NOT NULL,      -- 1 = probe answered 2xx, 0 = down/timeout
  checked_at   INTEGER NOT NULL,      -- unix seconds
  expires_at   INTEGER NOT NULL,      -- unix seconds (checked_at + success/failure TTL)
  PRIMARY KEY (provider_id, domain)
);

-- Prune rows older than a day (TTLs are 10 min / 2 min; this is just housekeeping).
CREATE INDEX IF NOT EXISTS idx_provider_health_expires ON provider_health (expires_at);
