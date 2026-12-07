// Libre — provider resolution route (§providers).
//
// GET /api/v1/providers?kind=movie|tv|anime[&tmdbId=..&anilistId=..&season=..&episode=..]
//   → { kind, providers: [{ id, name, kind, mode, embed_url, domain, verified }] }
//
// The registry order is the default order; the frontend applies the user's
// saved server order (settings panel) client-side. Domains are health-probed
// (see providers/health) so embed_url points at a live host when possible.

import type { Env } from "../env";
import { searchParam } from "../router";
import { json, badRequest, rateLimited } from "../util/http";
import { providersForKind, type ProviderKind } from "../providers/registry";
import { resolveEmbed } from "../providers/health";
import type { ProvidersPayload } from "../../../shared/api";

const VALID_KINDS: ProviderKind[] = ["movie", "tv", "anime"];

function parsePositiveInt(value: string | null): number | undefined {
  if (!value) return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export async function handleProviders(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  const limiter = env.API_LIMITER;
  if (limiter) {
    const { success } = await limiter.limit({ key: `providers:${new URL(req.url).hostname}` });
    if (!success) return rateLimited();
  }

  const kindRaw = searchParam(req, "kind");
  const kind: ProviderKind = VALID_KINDS.includes(kindRaw as ProviderKind)
    ? (kindRaw as ProviderKind)
    : "movie";

  // Catalog mode: the settings panel wants the provider list for ordering
  // without probing domains — fast, no network I/O.
  if (searchParam(req, "catalog") === "1") {
    const payload: ProvidersPayload = {
      kind,
      providers: providersForKind(kind).map((def) => ({
        id: def.id,
        name: def.name,
        kind,
        mode: "iframe" as const,
        embed_url: null,
        domain: def.domains[0] ?? "",
        verified: false,
      })),
    };
    return json(payload);
  }

  const tmdbId = searchParam(req, "tmdbId") ?? undefined;
  const anilistId = searchParam(req, "anilistId") ?? undefined;
  const season = parsePositiveInt(searchParam(req, "season"));
  const episode = parsePositiveInt(searchParam(req, "episode"));

  // TV needs an id + episode coordinates; without them the URL is meaningless.
  if (kind !== "movie" && !tmdbId && !anilistId) {
    return badRequest("tmdbId or anilistId is required for tv/anime providers");
  }

  const defs = providersForKind(kind);
  const resolved = await Promise.all(
    defs.map(async (def) => {
      const r = await resolveEmbed(env, def, { kind, tmdbId, anilistId, season, episode });
      if (!r) return null;
      return {
        id: def.id,
        name: def.name,
        kind,
        mode: "iframe" as const,
        embed_url: r.url,
        domain: new URL(r.url).hostname,
        verified: r.verified,
      };
    }),
  );
  const payload: ProvidersPayload = {
    kind,
    providers: resolved.filter((p): p is NonNullable<typeof p> => p !== null),
  };
  return json(payload);
}
