// Unit tests — external subtitle search (OpenSubtitles + SubDL) and import.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleSubsSearch, handleSubsImport } from "../../src/routes/subs-search";
import type { Env } from "../../src/env";
import type { SubtitlesSearchPayload } from "../../../shared/api";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: {},
    MEDIA_BUCKET: {},
    ALLOWED_ORIGINS: "http://localhost:5173",
    R2_ACCOUNT_ID: "x",
    R2_ACCESS_KEY_ID: "x",
    PARTY_ROOM: {},
    ...overrides,
  } as unknown as Env;
}

const CTX = undefined as unknown as ExecutionContext;

describe("handleSubsSearch", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("uses OpenSubtitles v2 when a key is configured (tmdb search)", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("api.opensubtitles.com/api/v2")) {
          return Response.json({
            data: [
              {
                attributes: {
                  language: "eng",
                  files: [{ url: "https://api.opensubtitles.com/download/sub/1", format: "srt", filename: "a.srt", size: 12345 }],
                },
              },
              {
                attributes: {
                  language: "spa",
                  files: [{ url: "https://api.opensubtitles.com/download/sub/2", format: "vtt" }],
                },
              },
            ],
          });
        }
        if (url.includes("api3.subdl.com")) {
          return Response.json({ results: [] });
        }
        return new Response("not found", { status: 404 });
      });

    const req = new Request("http://test.local/api/v1/subtitles/search?tmdbId=603&type=movie", {});
    const res = await handleSubsSearch(req, makeEnv({ OS_API_KEY: "test-key" }), CTX);
    expect(res.status).toBe(200);
    const body = (await res.json()) as SubtitlesSearchPayload;
    const os = body.sources.find((s) => s.id === "opensubtitles")!;
    expect(os.available).toBe(true);
    expect(os.tracks).toHaveLength(2);
    expect(os.tracks[0]!.lang).toBe("en"); // eng → 639-1
    expect(os.tracks[1]!.lang).toBe("es");
    expect(os.tracks[0]!.format).toBe("srt");
    // v2 call carried the api key + tmdb id
    const v2Call = fetchSpy.mock.calls.find(([u]) => String(u).includes("api.opensubtitles.com"))![0];
    expect(String(v2Call)).toContain("tmdb_id=603");
  });

  it("reports OpenSubtitles unavailable without a key and without an imdb id", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("api3.subdl.com")) return Response.json({ results: [] });
      return new Response("not found", { status: 404 });
    });
    const req = new Request("http://test.local/api/v1/subtitles/search?tmdbId=603&type=movie", {});
    const res = await handleSubsSearch(req, makeEnv(), CTX);
    expect(res.status).toBe(200);
    const body = (await res.json()) as SubtitlesSearchPayload;
    const os = body.sources.find((s) => s.id === "opensubtitles")!;
    expect(os.available).toBe(false);
    expect(os.note).toMatch(/OS_API_KEY|imdbId/);
  });

  it("maps SubDL results (title search → subtitle list → signed URLs)", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("api3.subdl.com/search")) {
        return Response.json({
          results: [
            { type: "movie", sd_id: "sd21581", name: "The Matrix", year: 1999, slug: "the-matrix", link: "/subtitle/sd21581/the-matrix" },
            { type: "movie", sd_id: "sd19632", name: "The Matrix Reloaded", year: 2003, slug: "the-matrix-reloaded", link: "/subtitle/sd19632/the-matrix-reloaded" },
          ],
        });
      }
      if (url.includes("api3.subdl.com/subtitles/")) {
        return Response.json({
          results: [
            { id: 560902, language: "english", downloads: 398, season: 0, episode: 0 },
            { id: 560896, language: "arabic", downloads: 1098, season: 0, episode: 0 },
          ],
        });
      }
      if (url.includes("subdl.com/subtitle/sd21581")) {
        return new Response(
          `<html><a href="https://dl.subdl.com/subtitle/560902-125870.zip?t=v1.abc.DEF">en</a><a href="https://dl.subdl.com/subtitle/560896-1785897.zip?t=v1.ghi.JKL">ar</a></html>`,
          { status: 200 },
        );
      }
      return Response.json({ data: [] });
    });
    const req = new Request("http://test.local/api/v1/subtitles/search?tmdbId=603&title=The+Matrix&type=movie", {});
    const res = await handleSubsSearch(req, makeEnv({ OS_API_KEY: "k" }), CTX);
    const body = (await res.json()) as SubtitlesSearchPayload;
    const subdl = body.sources.find((s) => s.id === "subdl")!;
    expect(subdl.available).toBe(true);
    // entries are sorted by downloads desc (arabic 1098 > english 398)
    expect(subdl.tracks.map((t) => t.lang)).toEqual(["ar", "en"]);
    expect(subdl.tracks[0]!.url).toBe("https://dl.subdl.com/subtitle/560896-1785897.zip?t=v1.ghi.JKL");
    expect(subdl.tracks[1]!.url).toBe("https://dl.subdl.com/subtitle/560902-125870.zip?t=v1.abc.DEF");
    expect(subdl.tracks[0]!.format).toBe("zip");
    expect(res.status).toBe(200);
  });

  it("reports SubDL unavailable without a title", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("api3.subdl.com")) return Response.json({ results: [] });
      return Response.json({ data: [] });
    });
    const req = new Request("http://test.local/api/v1/subtitles/search?tmdbId=603&type=movie", {});
    const res = await handleSubsSearch(req, makeEnv({ OS_API_KEY: "k" }), CTX);
    const body = (await res.json()) as SubtitlesSearchPayload;
    const subdl = body.sources.find((s) => s.id === "subdl")!;
    expect(subdl.available).toBe(false);
    expect(subdl.note).toMatch(/title/i);
  });

  it("surfaces SubDL rate limiting as available with a note", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("api3.subdl.com")) return new Response("", { status: 429 });
      return Response.json({ data: [] });
    });
    const req = new Request("http://test.local/api/v1/subtitles/search?tmdbId=603&title=The+Matrix&type=movie", {});
    const res = await handleSubsSearch(req, makeEnv({ OS_API_KEY: "k" }), CTX);
    const body = (await res.json()) as SubtitlesSearchPayload;
    const subdl = body.sources.find((s) => s.id === "subdl")!;
    expect(subdl.available).toBe(true);
    expect(subdl.note).toMatch(/rate limited/i);
    expect(subdl.tracks).toHaveLength(0);
  });

  it("400s when neither tmdbId nor imdbId is provided", async () => {
    const req = new Request("http://test.local/api/v1/subtitles/search?type=movie", {});
    const res = await handleSubsSearch(req, makeEnv(), CTX);
    expect(res.status).toBe(400);
  });
});

describe("handleSubsImport", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  const SRT = "1\n00:00:01,000 --> 00:00:02,000\nHello\n\n2\n00:00:03,000 --> 00:00:04,000\nWorld\n";

  it("fetches an allowlisted SRT and normalizes it to WebVTT", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(SRT, { status: 200, headers: { "content-type": "text/plain" } }));
    const req = new Request(
      `http://test.local/api/v1/subtitles/import?url=${encodeURIComponent("https://dl.opensubtitles.org/a.srt")}`,
      {},
    );
    const res = await handleSubsImport(req, makeEnv(), CTX);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/vtt");
    const body = await res.text();
    expect(body.startsWith("WEBVTT")).toBe(true);
    expect(body).toContain("00:00:01.000 --> 00:00:02.000");
  });

  it("passes through VTT bodies unchanged (header preserved)", async () => {
    const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(vtt, { status: 200 }));
    const req = new Request(
      `http://test.local/api/v1/subtitles/import?url=${encodeURIComponent("https://opensubtitles.com/a.vtt")}`,
      {},
    );
    const res = await handleSubsImport(req, makeEnv(), CTX);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(vtt);
  });

  it("rejects non-allowlisted hosts (SSRF guard)", async () => {
    vi.spyOn(globalThis, "fetch");
    const req = new Request(
      `http://test.local/api/v1/subtitles/import?url=${encodeURIComponent("https://evil.example.com/a.srt")}`,
      {},
    );
    const res = await handleSubsImport(req, makeEnv(), CTX);
    expect(res.status).toBe(400);
  });

  it("rejects http:// urls", async () => {
    const req = new Request(
      `http://test.local/api/v1/subtitles/import?url=${encodeURIComponent("http://opensubtitles.com/a.srt")}`,
      {},
    );
    const res = await handleSubsImport(req, makeEnv(), CTX);
    expect(res.status).toBe(400);
  });

  it("502s when the upstream fails", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream gone", { status: 503 }));
    const req = new Request(
      `http://test.local/api/v1/subtitles/import?url=${encodeURIComponent("https://dl.opensubtitles.org/a.srt")}`,
      {},
    );
    const res = await handleSubsImport(req, makeEnv(), CTX);
    expect(res.status).toBe(502);
  });

  it("unzips SubDL archives and normalizes the SRT inside to WebVTT", async () => {
    // Build a minimal ZIP with one STORED entry (sub.srt).
    const name = "sub.srt";
    const data = SRT;
    const dataBytes = new TextEncoder().encode(data);
    const nameBytes = new TextEncoder().encode(name);
    const le16 = (v: number) => [v & 0xff, (v >> 8) & 0xff];
    const le32 = (v: number) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff];
    const local = [
      ...le32(0x04034b50), ...le16(0x14), ...le16(0), ...le16(0), ...le16(0), ...le16(0),
      ...le32(0), ...le32(dataBytes.length), ...le32(dataBytes.length),
      ...le16(nameBytes.length), ...le16(0), ...[...nameBytes], ...[...dataBytes],
    ];
    const cdOffset = local.length;
    const central = [
      ...le32(0x02014b50), ...le16(0), ...le16(0x14), ...le16(0), ...le16(0), ...le16(0), ...le16(0),
      ...le32(0), ...le32(dataBytes.length), ...le32(dataBytes.length),
      ...le16(nameBytes.length), ...le16(0), ...le16(0), ...le16(0), ...le16(0),
      ...le32(0), ...le32(0), ...[...nameBytes],
    ];
    const cdSize = central.length;
    const eocd = [
      ...le32(0x06054b50), ...le16(0), ...le16(0), ...le16(1), ...le16(1),
      ...le32(cdSize), ...le32(cdOffset), ...le16(0),
    ];
    const zip = new Uint8Array([...local, ...central, ...eocd]);

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(zip.buffer.slice(0), { status: 200, headers: { "content-type": "application/zip" } }),
    );
    const req = new Request(
      `http://test.local/api/v1/subtitles/import?url=${encodeURIComponent("https://dl.subdl.com/subtitle/1-2.zip?t=x")}`,
      {},
    );
    const res = await handleSubsImport(req, makeEnv(), CTX);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body.startsWith("WEBVTT")).toBe(true);
    expect(body).toContain("Hello");
  });
});
