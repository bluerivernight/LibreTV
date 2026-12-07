// Libre — stream provider registry (§providers).
//
// The dulo-style "server" list (Quasar, Lumen, Flint, Juniper, ...) as DATA,
// not code: each provider is a set of candidate domains plus a URL template.
// Domains in this ecosystem rotate fast (the .pizza generation died; the
// network now runs on .st / assorted TLDs), so:
//
//   - the provider catalog (names, kinds, default order) lives in
//     shared/api.ts (PROVIDER_CATALOG) — one source of truth for worker + web;
//   - this file attaches the per-provider domain candidates + URL engine;
//   - the health prober (./health) picks the first domain that answers;
//   - adding/renaming a provider is a data change in the catalog + a row here.
//
// URL patterns verified against the live network on 2026-12-07:
//   - "6sc" engine (cinesrc.st, kai.st, ...):  /embed/movie/{tmdb}
//                                              /embed/tv/{tmdb} {s} {e}   (space)
//                                              /embed/anime/{anilist} {e} (space)
//   - 2embed engine (2embed.cc, lumen.st):     /embed/movie/{tmdb}
//                                              /embed/tv/{tmdb}/{s}/{e}
//   - vidfast engine:                          /movie/{tmdb}, /tv/{tmdb}/{s}/{e}
//   - voe engine:                              /movie/{tmdb}, /tv/{tmdb}?s={s}&e={e}
//
// `verified` reflects which domains answered a live probe at last audit; the
// runtime prober keeps them honest regardless.

import { PROVIDER_CATALOG } from "../../../shared/api";

export type ProviderKind = "movie" | "tv" | "anime";

/** URL-template engine for a family of providers sharing one backend. */
type EngineId = "6sc" | "2embed" | "vidfast" | "voe";

export interface ProviderDef {
  id: string;
  name: string;
  kinds: ProviderKind[];
  /** Candidate domains, priority order (no scheme). */
  domains: string[];
  /** URL-template engine. */
  engine: EngineId;
  /** Live at last audit (2026-12-07); informational, not gating. */
  verified: boolean;
}

/** Per-provider transport details keyed by catalog id. */
const PROVIDER_EXTRAS: Record<string, { domains: string[]; engine: EngineId; verified: boolean }> = {
  juniper: { domains: ["animekai.st", "animekai.to", "kisskh.st"], engine: "6sc", verified: false },
  quasar: { domains: ["cinesrc.st", "cinejoy.st", "quasar.st"], engine: "6sc", verified: true },
  lumen: { domains: ["lumen.st", "2embed.cc"], engine: "2embed", verified: false },
  flint: { domains: ["kai.st", "flint.st"], engine: "6sc", verified: true },
  cinesrc: { domains: ["cinesrc.st"], engine: "6sc", verified: true },
  kai: { domains: ["kai.st", "kai.pizza"], engine: "6sc", verified: true },
  twoembed: { domains: ["2embed.cc", "2embed.mov", "2embed.wtf"], engine: "2embed", verified: true },
  voe: { domains: ["voe.sx", "voe.st"], engine: "voe", verified: true },
  kisskh: { domains: ["kisskh.st", "kisskh.to"], engine: "6sc", verified: false },
  animekai: { domains: ["animekai.st", "animekai.to"], engine: "6sc", verified: false },
  flix: { domains: ["cinesrc.st", "flix.st"], engine: "6sc", verified: true },
  dovi: { domains: ["dovi.st", "dovi.pizza", "dovi.wtf"], engine: "6sc", verified: false },
  boreas: { domains: ["boreas.st", "boreas.pizza"], engine: "6sc", verified: false },
  hexa: { domains: ["hexa.st", "hexa.pizza"], engine: "6sc", verified: false },
  nexa: { domains: ["nexa.st", "nexa.pizza"], engine: "6sc", verified: false },
  cinejoy: { domains: ["cinejoy.st"], engine: "6sc", verified: false },
  megaplay: { domains: ["megaplay.st", "megaplay.pizza"], engine: "6sc", verified: false },
  flixcloud: { domains: ["flixcloud.st", "flixcloud.pizza"], engine: "6sc", verified: false },
  vidfast: { domains: ["vidfast.st", "vidfast.fun"], engine: "vidfast", verified: false },
  vidup: { domains: ["vidup.mov"], engine: "6sc", verified: false },
  vidcore: { domains: ["vidcore.mov"], engine: "6sc", verified: false },
  vidlink: { domains: ["vidlink.pro"], engine: "6sc", verified: false },
  videasy: { domains: ["videasy.net"], engine: "6sc", verified: false },
  vidsrc: { domains: ["vidsrc.top", "vidsrc.lol"], engine: "6sc", verified: false },
  superembed: { domains: ["superembed.cc"], engine: "2embed", verified: false },
};

/**
 * The provider registry: shared catalog (names/kinds/order) + transport
 * details. Providers without extras are skipped (keeps the catalog the
 * authoritative list).
 */
export const PROVIDER_REGISTRY: ProviderDef[] = PROVIDER_CATALOG.flatMap((entry) => {
  const extras = PROVIDER_EXTRAS[entry.id];
  if (!extras) return [];
  return [{ id: entry.id, name: entry.name, kinds: entry.kinds, ...extras }];
});

/** Build the embed path (no host) for a provider engine. */
export function enginePath(
  engine: EngineId,
  input: { kind: ProviderKind; tmdbId?: string | null; anilistId?: string | null; season?: number; episode?: number },
): string | null {
  const { kind } = input;
  if (engine === "6sc") {
    if (kind === "movie") return input.tmdbId ? `/embed/movie/${input.tmdbId}` : null;
    if (kind === "tv") {
      const s = input.season ?? 1;
      const e = input.episode ?? 1;
      return input.tmdbId ? `/embed/tv/${input.tmdbId}%20${s}%20${e}` : null;
    }
    // anime — AniList id + episode
    const ep = input.episode ?? 1;
    return input.anilistId ? `/embed/anime/${input.anilistId}%20${ep}` : null;
  }
  if (engine === "2embed") {
    if (kind === "movie") return input.tmdbId ? `/embed/movie/${input.tmdbId}` : null;
    const s = input.season ?? 1;
    const e = input.episode ?? 1;
    if (kind === "tv") return input.tmdbId ? `/embed/tv/${input.tmdbId}/${s}/${e}` : null;
    return input.anilistId ? `/embed/anime/${input.anilistId}/${e}` : null;
  }
  if (engine === "vidfast") {
    if (kind === "movie") return input.tmdbId ? `/movie/${input.tmdbId}` : null;
    const s = input.season ?? 1;
    const e = input.episode ?? 1;
    return input.tmdbId ? `/tv/${input.tmdbId}/${s}/${e}` : null;
  }
  // voe
  if (kind === "movie") return input.tmdbId ? `/movie/${input.tmdbId}` : null;
  const s = input.season ?? 1;
  const e = input.episode ?? 1;
  return input.tmdbId ? `/tv/${input.tmdbId}?s=${s}&e=${e}` : null;
}

/** Providers that can resolve a given kind, in registry (default) order. */
export function providersForKind(kind: ProviderKind): ProviderDef[] {
  return PROVIDER_REGISTRY.filter((p) => p.kinds.includes(kind));
}

/** Look up a provider by id (undefined when unknown — e.g. stale settings). */
export function providerById(id: string): ProviderDef | undefined {
  return PROVIDER_REGISTRY.find((p) => p.id === id);
}
