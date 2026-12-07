// Libre — provider domain health probing (§providers).
//
// The provider network rotates domains, so a registry entry lists candidates.
// This module picks the first candidate that answers, and remembers the answer
// in D1 (`provider_health`) so most requests are a cache hit, not a probe.
//
// Probing is conservative: at most two candidates per provider per request,
// 5s each, and only when the cache is cold or stale. A probe fetches the
// provider's representative movie page (the engine's movie URL for tmdb 603,
// "The Matrix" — a stable, universally available title) and treats 2xx as up.

import type { Env } from "../env";
import { enginePath, type ProviderDef, type ProviderKind } from "./registry";

const SUCCESS_TTL_SECONDS = 600; // trust a "up" answer for 10 minutes
const FAILURE_TTL_SECONDS = 120; // retry a "down" answer after 2 minutes
const PROBE_TIMEOUT_MS = 5000;

/** Representative probe URL per engine (movie, tmdb 603). */
function probeUrl(def: ProviderDef, domain: string): string {
  const path = enginePath(def.engine, { kind: "movie", tmdbId: "603" }) ?? "/";
  return `https://${domain}${path}`;
}

interface HealthRow {
  provider_id: string;
  domain: string;
  ok: number;
  checked_at: number; // unix seconds
}

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

async function readHealth(
  env: Env, providerId: string, domain: string,
): Promise<HealthRow | null> {
  try {
    const row = await env.DB.prepare(
      "SELECT provider_id, domain, ok, checked_at FROM provider_health WHERE provider_id = ?1 AND domain = ?2 LIMIT 1",
    ).bind(providerId, domain).first<HealthRow>();
    return row ?? null;
  } catch {
    // D1 unavailable (rare) — treat as cold cache; probing still works.
    return null;
  }
}

async function writeHealth(env: Env, providerId: string, domain: string, ok: boolean): Promise<void> {
  const ttl = ok ? SUCCESS_TTL_SECONDS : FAILURE_TTL_SECONDS;
  try {
    await env.DB.prepare(
      `INSERT INTO provider_health (provider_id, domain, ok, checked_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(provider_id, domain) DO UPDATE SET ok = ?3, checked_at = ?4, expires_at = ?5`,
    ).bind(providerId, domain, ok ? 1 : 0, nowUnix(), nowUnix() + ttl).run();
  } catch {
    // Cache write failed — non-fatal, next call re-probes.
  }
}

async function probe(domain: string, url: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
    });
    clearTimeout(timer);
    // Release the body without reading it (a status check is enough).
    try {
      await res.body?.cancel();
    } catch {
      // Body already consumed — fine.
    }
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Choose the best live domain for a provider.
 *
 * Strategy:
 *  1. Walk the provider's candidate domains in order.
 *  2. If a domain has a fresh "up" cache entry → return it immediately.
 *  3. If a domain has a fresh "down" entry → skip it.
 *  4. Otherwise probe it (up to two probes total); cache the answer;
 *     return the first domain that answers up.
 *  5. If nothing answers up, return the first candidate (the iframe still
 *     loads and the provider's own UI reports its error).
 */
export async function pickDomain(env: Env, def: ProviderDef): Promise<{ domain: string; verified: boolean }> {
  const candidates = def.domains;
  if (candidates.length === 0) return { domain: "example.invalid", verified: false };

  // Phase 1: consult the cache for every candidate.
  for (const domain of candidates) {
    const row = await readHealth(env, def.id, domain);
    if (row && row.ok === 1 && nowUnix() < row.checked_at + SUCCESS_TTL_SECONDS) {
      return { domain, verified: true };
    }
  }

  // Phase 2: probe up to two cold candidates.
  let probed = 0;
  for (const domain of candidates) {
    const row = await readHealth(env, def.id, domain);
    if (row && row.ok === 0 && nowUnix() < row.checked_at + FAILURE_TTL_SECONDS) continue; // fresh "down"
    if (probed >= 2) break;
    probed++;
    const url = probeUrl(def, domain);
    const ok = await probe(domain, url);
    await writeHealth(env, def.id, domain, ok);
    if (ok) return { domain, verified: true };
  }

  // Phase 3: fallback — first candidate (possibly stale-down).
  const first = candidates[0]!;
  return { domain: first, verified: false };
}

/** Convenience: full embed URL for a provider + kind + ids, using a live domain. */
export async function resolveEmbed(
  env: Env,
  def: ProviderDef,
  input: { kind: ProviderKind; tmdbId?: string | null; anilistId?: string | null; season?: number; episode?: number },
): Promise<{ url: string; verified: boolean } | null> {
  const { domain, verified } = await pickDomain(env, def);
  const path = enginePath(def.engine, input);
  if (!path) return null;
  return { url: `https://${domain}${path}`, verified };
}
