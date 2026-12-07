// Unit tests — provider registry, URL templates, and the /providers route.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { enginePath, providersForKind, providerById, PROVIDER_REGISTRY } from "../../src/providers/registry";
import { pickDomain } from "../../src/providers/health";
import { handleProviders } from "../../src/routes/providers";
import type { Env } from "../../src/env";

// ---------------------------------------------------------------------------
// Registry data
// ---------------------------------------------------------------------------

describe("provider registry", () => {
  it("includes the four user-facing brand servers first", () => {
    expect(PROVIDER_REGISTRY[0]!.id).toBe("juniper");
    expect(PROVIDER_REGISTRY[1]!.id).toBe("quasar");
    expect(PROVIDER_REGISTRY[2]!.id).toBe("lumen");
    expect(PROVIDER_REGISTRY[3]!.id).toBe("flint");
  });

  it("has no duplicate provider ids", () => {
    const ids = PROVIDER_REGISTRY.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every provider has at least one domain and a valid engine", () => {
    for (const p of PROVIDER_REGISTRY) {
      expect(p.domains.length).toBeGreaterThan(0);
      expect(["6sc", "2embed", "vidfast", "voe"]).toContain(p.engine);
    }
  });

  it("exposes the brand names for movie/tv and anime brands for anime", () => {
    const movie = providersForKind("movie").map((p) => p.id);
    expect(movie).toEqual(expect.arrayContaining(["quasar", "lumen", "flint", "kai", "cinesrc", "twoembed"]));
    expect(movie).not.toContain("juniper");
    const anime = providersForKind("anime").map((p) => p.id);
    expect(anime).toEqual(expect.arrayContaining(["juniper", "kisskh", "animekai"]));
    expect(anime).not.toContain("quasar");
  });

  it("providerById returns undefined for stale ids", () => {
    expect(providerById("quasar")).toBeDefined();
    expect(providerById("light")).toBeUndefined(); // old placeholder name
  });
});

// ---------------------------------------------------------------------------
// URL templates
// ---------------------------------------------------------------------------

describe("enginePath", () => {
  it("builds 6sc-engine movie/tv/anime paths (space-joined tv/anime)", () => {
    expect(enginePath("6sc", { kind: "movie", tmdbId: "603" })).toBe("/embed/movie/603");
    expect(enginePath("6sc", { kind: "tv", tmdbId: "1399", season: 1, episode: 1 })).toBe("/embed/tv/1399%201%201");
    expect(enginePath("6sc", { kind: "anime", anilistId: "21", episode: 12 })).toBe("/embed/anime/21%2012");
  });

  it("builds 2embed-engine paths (slash-joined)", () => {
    expect(enginePath("2embed", { kind: "movie", tmdbId: "603" })).toBe("/embed/movie/603");
    expect(enginePath("2embed", { kind: "tv", tmdbId: "1399", season: 2, episode: 5 })).toBe("/embed/tv/1399/2/5");
    expect(enginePath("2embed", { kind: "anime", anilistId: "21", episode: 3 })).toBe("/embed/anime/21/3");
  });

  it("builds vidfast and voe paths", () => {
    expect(enginePath("vidfast", { kind: "movie", tmdbId: "603" })).toBe("/movie/603");
    expect(enginePath("vidfast", { kind: "tv", tmdbId: "1399", season: 1, episode: 1 })).toBe("/tv/1399/1/1");
    expect(enginePath("voe", { kind: "movie", tmdbId: "603" })).toBe("/movie/603");
    expect(enginePath("voe", { kind: "tv", tmdbId: "1399", season: 1, episode: 1 })).toBe("/tv/1399?s=1&e=1");
  });

  it("returns null when the id is missing", () => {
    expect(enginePath("6sc", { kind: "movie" })).toBeNull();
    expect(enginePath("voe", { kind: "tv" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Domain health picking (mocked D1 + mocked fetch)
// ---------------------------------------------------------------------------

function makeDbMock() {
  const rows = new Map<string, { provider_id: string; domain: string; ok: number; checked_at: number; expires_at: number }>();
  return {
    rows,
    db: {
      prepare: (sql: string) => ({
        bind: (...vals: unknown[]) => ({
          first: async () => {
            if (sql.includes("SELECT")) {
              const key = `${vals[0]}::${vals[1]}`;
              return rows.get(key) ?? null;
            }
            return null;
          },
          run: async () => {
            if (sql.includes("INSERT")) {
              const [provider_id, domain, ok, checked_at, expires_at] = vals as [string, string, number, number, number];
              rows.set(`${provider_id}::${domain}`, { provider_id, domain, ok, checked_at, expires_at });
            }
          },
        }),
      }),
    },
  };
}

function makeEnv(db: unknown): Env {
  return {
    DB: db,
    MEDIA_BUCKET: {},
    ALLOWED_ORIGINS: "http://localhost:5173",
    R2_ACCOUNT_ID: "x",
    R2_ACCESS_KEY_ID: "x",
    PARTY_ROOM: {},
  } as unknown as Env;
}

describe("pickDomain", () => {
  afterEach(() => vi.restoreAllMocks());

  it("probes and returns the first live candidate domain", async () => {
    const mock = makeDbMock();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("<html>ok</html>", { status: 200 }));
    const def = providerById("quasar")!; // candidates: cinesrc.st, cinejoy.st, quasar.st
    const picked = await pickDomain(makeEnv(mock.db), def);
    expect(picked.domain).toBe("cinesrc.st");
    expect(picked.verified).toBe(true);
    // cached as up
    const row = mock.rows.get("quasar::cinesrc.st");
    expect(row?.ok).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("skips a stale-down domain and tries the next candidate", async () => {
    const mock = makeDbMock();
    const now = Math.floor(Date.now() / 1000);
    mock.rows.set("quasar::cinesrc.st", { provider_id: "quasar", domain: "cinesrc.st", ok: 0, checked_at: now - 600, expires_at: now - 480 });
    let call = 0;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => {
        call++;
        return call === 1
          ? new Response("<html>down</html>", { status: 503 })
          : new Response("<html>ok</html>", { status: 200 });
      });
    const def = providerById("quasar")!;
    const picked = await pickDomain(makeEnv(mock.db), def);
    expect(picked.domain).toBe("cinejoy.st");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("serves a fresh up-cache without probing", async () => {
    const mock = makeDbMock();
    const now = Math.floor(Date.now() / 1000);
    mock.rows.set("quasar::cinesrc.st", { provider_id: "quasar", domain: "cinesrc.st", ok: 1, checked_at: now - 60, expires_at: now + 540 });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const def = providerById("quasar")!;
    const picked = await pickDomain(makeEnv(mock.db), def);
    expect(picked.domain).toBe("cinesrc.st");
    expect(picked.verified).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("falls back to the first candidate when everything is down", async () => {
    const mock = makeDbMock();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    const def = providerById("flint")!; // kai.st, flint.st
    const picked = await pickDomain(makeEnv(mock.db), def);
    expect(picked.domain).toBe("kai.st");
    expect(picked.verified).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// /providers route
// ---------------------------------------------------------------------------

describe("handleProviders", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("returns movie providers with live embed URLs", async () => {
    const mock = makeDbMock();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("<html>ok</html>", { status: 200 }));
    const req = new Request("http://test.local/api/v1/providers?kind=movie&tmdbId=603", {});
    const res = await handleProviders(req, makeEnv(mock.db), undefined as unknown as ExecutionContext);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string; providers: Array<{ id: string; embed_url: string; domain: string; verified: boolean }> };
    expect(body.kind).toBe("movie");
    expect(body.providers.length).toBeGreaterThan(5);
    const quasar = body.providers.find((p) => p.id === "quasar");
    expect(quasar?.embed_url).toMatch(/^https:\/\/cinesrc\.st\/embed\/movie\/603$/);
    expect(quasar?.verified).toBe(true);
  });

  it("rejects tv without media ids", async () => {
    const mock = makeDbMock();
    const req = new Request("http://test.local/api/v1/providers?kind=tv", {});
    const res = await handleProviders(req, makeEnv(mock.db), undefined as unknown as ExecutionContext);
    expect(res.status).toBe(400);
  });

  it("builds tv embed URLs with season and episode", async () => {
    const mock = makeDbMock();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("<html>ok</html>", { status: 200 }));
    const req = new Request("http://test.local/api/v1/providers?kind=tv&tmdbId=1399&season=1&episode=2", {});
    const res = await handleProviders(req, makeEnv(mock.db), undefined as unknown as ExecutionContext);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { providers: Array<{ id: string; embed_url: string }> };
    const kai = body.providers.find((p) => p.id === "kai");
    expect(kai?.embed_url).toBe("https://kai.st/embed/tv/1399%201%202");
  });
});
