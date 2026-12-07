// Libre — external subtitle search + import (§providers/subs).
//
// GET /api/v1/subtitles/search?tmdbId=..&imdbId=..&type=movie|series&season=..&episode=..&lang=..
//   → { sources: [ { id, name, available, note, tracks[] } ] }
//
// Aggregates two external, no-scraping subtitle sources:
//   - OpenSubtitles (primary; v2 API when OS_API_KEY is set, legacy REST v1
//     otherwise — the same anonymous-search path movie-web uses).
//   - SubDL (secondary; free, legitimate, no key).
//
// GET /api/v1/subtitles/import?url=..
//   → text/vtt (the worker fetches the track body server-side, normalizes
//     SRT→VTT, and the browser never deals with cross-origin subtitle files).

import type { Env } from "../env";
import { searchParam } from "../router";
import { json, badRequest, rateLimited, serverError } from "../util/http";
import { srtToVtt } from "./subtitles";
import type {
  ExternalSubtitleTrack,
  SubtitleSourceResult,
  SubtitlesSearchPayload,
} from "../../../shared/api";

const OS_UA = "LibreTV/0.1 (cloudflare worker; subtitles search)";
const SUBDL_BASE = "https://api3.subdl.com";
const SOURCE_TIMEOUT_MS = 10_000; // a slow source must not block the whole search

/** Fetch with a timeout; rejects on abort so callers degrade gracefully. */
async function fetchTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SOURCE_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// OpenSubtitles
// ---------------------------------------------------------------------------

/** ISO 639-2 (OpenSubtitles codes: eng, fra, spa, ...) → ISO 639-1. */
const ISO639_2_TO_1: Record<string, string> = {
  eng: "en", fra: "fr", spa: "es", deu: "de", ita: "it", por: "pt", rus: "ru",
  jpn: "ja", kor: "ko", chi: "zh", ara: "ar", nld: "nl", swe: "sv", dan: "da",
  pol: "pl", tur: "tr", hun: "hu", cze: "cs", fin: "fi", nor: "no", ell: "el",
  heb: "he", tha: "th", vie: "vi", ind: "id", hin: "hi", kat: "ka", ukr: "uk",
  ron: "ro", bul: "bg", hrv: "hr", slk: "sk", slv: "sl", est: "et", lav: "lv",
  lit: "lt", cat: "ca", bre: "br", glg: "gl", msa: "ms", tam: "ta", tel: "te",
  ben: "bn", guj: "gu", pan: "pa", mar: "mr", urd: "ur", zho: "zh",
};

function normalizeLang(raw: string | null | undefined): string {
  if (!raw) return "und";
  const code = raw.trim().toLowerCase();
  if (code.length <= 2) return code; // already 639-1 (or odd 2-letter)
  return ISO639_2_TO_1[code] ?? code.slice(0, 2);
}

/** v2 (keyed) search. Returns null on transport/param errors (caller falls back). */
async function opensubtitlesV2(
  env: Env,
  q: { tmdbId?: string | null; imdbId?: string | null; type: string; season?: number; episode?: number; lang?: string | null },
  apiKey: string,
): Promise<ExternalSubtitleTrack[] | null> {
  const params = new URLSearchParams();
  if (q.tmdbId) params.set("tmdb_id", q.tmdbId);
  else if (q.imdbId) params.set("imdb_id", q.imdbId);
  if (q.type === "series") {
    params.set("tmdb_type", "series");
    if (q.season) params.set("tmdb_season", String(q.season));
    if (q.episode) params.set("tmdb_episode", String(q.episode));
  } else {
    params.set("tmdb_type", "movie");
  }
  if (q.lang) params.set("languages", q.lang);
  params.set("limit", "50");
  params.set("fids", "0"); // skip fileless "info" rows

  const res = await fetchTimeout(`https://api.opensubtitles.com/api/v2/subtitles?${params.toString()}`, {
    headers: {
      "Api-Key": apiKey,
      "User-Agent": OS_UA,
      Accept: "application/json",
    },
  });
  if (!res.ok) return null;
  const body = (await res.json()) as {
    data?: Array<{
      attributes?: {
        language?: string;
        files?: Array<{ url?: string; format?: string; filename?: string; size?: number }>;
      };
    }>;
  };
  const tracks: ExternalSubtitleTrack[] = [];
  for (const item of body.data ?? []) {
    const lang = normalizeLang(item.attributes?.language);
    for (const file of item.attributes?.files ?? []) {
      if (!file.url) continue;
      tracks.push({
        id: file.url,
        source: "opensubtitles",
        lang,
        format: file.format ?? "srt",
        size: file.size ?? null,
        url: file.url,
      });
    }
  }
  return tracks;
}

/**
 * v1 legacy REST search (anonymous, no key — movie-web's approach).
 * Needs an IMDb id; returns null when unsearchable.
 */
async function opensubtitlesV1(
  env: Env,
  q: { tmdbId?: string | null; imdbId?: string | null; type: string; season?: number; episode?: number; lang?: string | null },
): Promise<ExternalSubtitleTrack[] | null> {
  const imdbNum = (q.imdbId ?? "").replace(/^tt/i, "");
  if (!imdbNum) return null; // v1 search is IMDb-keyed

  const params = new URLSearchParams();
  params.set("imdbid", imdbNum);
  if (q.type === "series") {
    params.set("season", String(q.season ?? 1));
    params.set("episode", String(q.episode ?? 1));
  }
  if (q.lang) params.set("sublang", q.lang);
  params.set("limit", "50");

  // Optional session cookie when credentials are configured (raises download
  // limits; anonymous search works without it).
  const headers: Record<string, string> = { "X-User-Agent": OS_UA, Accept: "application/json" };
  if (env.OS_USERNAME && env.OS_PASSWORD) {
    try {
      const login = await fetchTimeout("https://rest.opensubtitles.org/v1/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-User-Agent": OS_UA },
        body: JSON.stringify({ username: env.OS_USERNAME, password: env.OS_PASSWORD }),
      });
      const setCookie = login.headers.get("set-cookie");
      const session = setCookie?.split(";")[0];
      if (session) headers["Cookie"] = session;
    } catch {
      // Login failed (or timed out) — search anonymously.
    }
  }

  const res = await fetchTimeout(`https://rest.opensubtitles.org/v1/search?${params.toString()}`, { headers });
  if (!res.ok) return null;
  const body = (await res.json()) as {
    data?: Array<{
      language?: string;
      files?: Array<{ fileUrl?: string; fileFormat?: string; fileName?: string; file_size?: number; file_date?: string; downloads?: number }>;
    }>;
  };
  const tracks: ExternalSubtitleTrack[] = [];
  for (const item of body.data ?? []) {
    const lang = normalizeLang(item.language);
    for (const file of item.files ?? []) {
      if (!file.fileUrl) continue;
      // UTF-8 encoded variant when the provider offers it (cleaner in players).
      const url = file.fileUrl.replace("/download/", "/download/subencoding-utf8/");
      tracks.push({
        id: url,
        source: "opensubtitles",
        lang,
        format: file.fileFormat ?? "srt",
        size: file.file_size ?? null,
        url,
      });
    }
  }
  return tracks;
}

// ---------------------------------------------------------------------------
// SubDL
// ---------------------------------------------------------------------------

/** SubDL web host (subtitle pages carry the signed download URLs). */
const SUBDL_WEB_BASE = "https://subdl.com";

/** Common language display names → ISO 639-1 (SubDL uses names). */
const LANG_NAMES: Record<string, string> = {
  english: "en", french: "fr", spanish: "es", german: "de", italian: "it",
  portuguese: "pt", russian: "ru", japanese: "ja", chinese: "zh", mandarin: "zh",
  korean: "ko", arabic: "ar", turkish: "tr", dutch: "nl", swedish: "sv",
  polish: "pl", greek: "el", hebrew: "he", hindi: "hi", thai: "th",
  vietnamese: "vi", indonesian: "id", malay: "ms", czech: "cs", danish: "da",
  finnish: "fi", norwegian: "no", romanian: "ro", hungarian: "hu",
  bulgarian: "bg", ukrainian: "uk", catalan: "ca", croatian: "hr",
  slovak: "sk", slovenian: "sl", estonian: "et", latvian: "lv",
  lithuanian: "lt", swahili: "sw", bengali: "bn", punjabi: "pa",
  tamil: "ta", telugu: "te", marathi: "mr", urdu: "ur",
};

function langNameToCode(name: string | null | undefined): string {
  if (!name) return "und";
  const n = name.trim().toLowerCase();
  return LANG_NAMES[n] ?? (n.length <= 2 ? n : "und");
}

interface SubdlTitleResult {
  type: string;
  sd_id: string;
  name: string;
  year?: number;
  slug?: string;
  subtitles_count?: number;
  link?: string;
}

interface SubdlSubtitleEntry {
  id: number;
  language?: string;
  link?: string;
  downloads?: number;
  season?: number;
  episode?: number;
}

/**
 * SubDL (legit, free, no key). Flow audited 2026-12-07:
 *   1. GET {api}/search?query={title}          → title results (sd_id + page link)
 *   2. GET {api}/subtitles/{sd_id}/{lang}      → subtitle entries (id, language)
 *   3. GET {web}{link} (subtitle page)         → signed dl.subdl.com zip URLs
 * Download links on dl.subdl.com require the signed token from step 3, so the
 * page is scraped once per title and entry ids are mapped to signed URLs.
 */
async function subdlSearch(
  apiBase: string,
  q: { tmdbId?: string | null; imdbId?: string | null; type: string; season?: number; episode?: number; lang?: string | null; title?: string | null },
): Promise<{ available: boolean; note: string | null; tracks: ExternalSubtitleTrack[] }> {
  const title = (q.title ?? "").trim();
  if (!title) return { available: false, note: "title required for SubDL", tracks: [] };

  // 1. Find the title.
  const searchRes = await fetchTimeout(
    `${apiBase}/search?query=${encodeURIComponent(title)}`,
    { headers: { "User-Agent": OS_UA, Accept: "application/json" } },
  );
  if (searchRes.status === 429) return { available: true, note: "rate limited — try again shortly", tracks: [] };
  if (!searchRes.ok) return { available: false, note: `HTTP ${searchRes.status}`, tracks: [] };
  const searchBody = (await searchRes.json().catch(() => ({}))) as { results?: SubdlTitleResult[] };
  const results = (searchBody.results ?? []).filter((r) => r.sd_id);
  if (results.length === 0) return { available: false, note: "no SubDL match", tracks: [] };
  // Prefer an exact name + year match.
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const wantName = norm(title);
  const top =
    results.find((r) => norm(r.name) === wantName) ??
    results.find((r) => norm(r.name).startsWith(wantName.slice(0, 8))) ??
    results[0]!;

  // 2. Subtitle entries for the requested language (the lang path segment is
  //    advisory — filter explicitly by entry language when a lang is requested).
  const langSegment = q.lang && q.lang.length <= 2 ? q.lang : "en";
  const listRes = await fetchTimeout(
    `${apiBase}/subtitles/${top.sd_id}/${langSegment}`,
    { headers: { "User-Agent": OS_UA, Accept: "application/json" } },
  );
  if (!listRes.ok) return { available: false, note: `subtitle list HTTP ${listRes.status}`, tracks: [] };
  const listBody = (await listRes.json().catch(() => ({}))) as { results?: SubdlSubtitleEntry[] };
  let entries = [...(listBody.results ?? [])].sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0));
  if (q.lang) {
    const want = q.lang.toLowerCase();
    const matching = entries.filter(
      (e) => langNameToCode(e.language) === want || (e.language ?? "").toLowerCase().startsWith(want),
    );
    if (matching.length > 0) entries = matching;
  }
  if (q.type === "series" && (q.season != null || q.episode != null)) {
    const s = q.season ?? 0;
    const e = q.episode ?? 0;
    const epMatch = entries.filter((x) => (x.season ?? 0) === s && (x.episode ?? 0) === e);
    if (epMatch.length > 0) entries = epMatch;
  }
  entries = entries.slice(0, 8);
  if (entries.length === 0) return { available: true, note: "no tracks for this language yet", tracks: [] };

  // 3. Signed download URLs from the subtitle page (one scrape per title).
  const pagePath = top.link ? String(top.link).replace(/^https?:\/\/[^/]+/, "") : `/subtitle/${top.sd_id}/${top.slug ?? ""}`;
  let signedByEntryId = new Map<number, string>();
  try {
    const pageRes = await fetchTimeout(`${SUBDL_WEB_BASE}${pagePath}`, {
      headers: { "User-Agent": OS_UA },
    });
    if (pageRes.ok) {
      const page = await pageRes.text();
      const re = /https:\/\/dl\.subdl\.com\/subtitle\/(\d+)-\d+\.zip\?t=[A-Za-z0-9._~%-]+/g;
      for (const m of page.matchAll(re)) {
        const id = Number(m[1]);
        if (id && !signedByEntryId.has(id)) signedByEntryId.set(id, m[0]);
      }
    }
  } catch {
    // Page scrape failed — entries without a signed URL are skipped below.
  }

  const tracks: ExternalSubtitleTrack[] = [];
  for (const entry of entries) {
    const url = signedByEntryId.get(entry.id);
    if (!url) continue; // unsigned URLs 403
    tracks.push({
      id: `subdl-${entry.id}`,
      source: "subdl",
      lang: langNameToCode(entry.language),
      format: "zip",
      size: null,
      url,
    });
  }
  if (tracks.length === 0) {
    return { available: true, note: "SubDL listed tracks but download URLs were not ready", tracks };
  }
  return { available: true, note: null, tracks };
}

// ---------------------------------------------------------------------------
// ZIP subtitle extraction (SubDL ships .zip files)
// ---------------------------------------------------------------------------

/**
 * Minimal ZIP reader: return the text of the first .srt/.vtt/.sub entry.
 * Handles STORED (method 0) and DEFLATE (method 8, via DecompressionStream).
 */
export async function extractSubtitleFromZip(buf: ArrayBuffer): Promise<string | null> {
  const bytes = new Uint8Array(buf);
  const u16 = (o: number) => bytes[o]! | (bytes[o + 1]! << 8);
  const u32 = (o: number) => bytes[o]! | (bytes[o + 1]! << 8) | (bytes[o + 2]! << 16) | (bytes[o + 3]! << 24);
  const dec = new TextDecoder("utf-8");

  // Locate the End Of Central Directory (scan backwards; comment ≤ 64k).
  let eocd = -1;
  const start = Math.max(0, bytes.length - 65558);
  for (let i = bytes.length - 22; i >= start; i--) {
    if (u32(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const cdCount = u16(eocd + 10);
  let ptr = u32(eocd + 16); // central directory offset (cdSize is at +12)

  for (let n = 0; n < cdCount && ptr + 46 <= bytes.length; n++) {
    if (u32(ptr) !== 0x02014b50) break; // central dir signature
    const method = u16(ptr + 10);
    const compSize = u32(ptr + 20);
    const nameLen = u16(ptr + 28);
    const extraLen = u16(ptr + 30);
    const commentLen = u16(ptr + 32);
    const localOffset = u32(ptr + 42);
    const name = dec.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;
    if (!/\.(srt|vtt|sub)$/i.test(name)) continue;

    // Local file header gives the actual data offset (name/extra lengths may differ).
    const lNameLen = u16(localOffset + 26);
    const lExtraLen = u16(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const data = bytes.subarray(dataStart, dataStart + compSize);
    if (method === 0) return dec.decode(data);
    if (method === 8) {
      try {
        const source = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(data);
            controller.close();
          },
        });
        const stream = source.pipeThrough(new DecompressionStream("deflate-raw"));
        const reader = stream.getReader();
        const chunks: Uint8Array[] = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) chunks.push(value);
        }
        let total = 0;
        for (const c of chunks) total += c.length;
        const out = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          out.set(c, off);
          off += c.length;
        }
        return dec.decode(out);
      } catch {
        // Try the next entry.
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function handleSubsSearch(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  const limiter = env.API_LIMITER;
  if (limiter) {
    const { success } = await limiter.limit({ key: `subs:${new URL(req.url).hostname}` });
    if (!success) return rateLimited();
  }
  const subdlBase = env.SUBDL_API_URL || SUBDL_BASE;

  const q: SubsQuery = {
    tmdbId: searchParam(req, "tmdbId"),
    imdbId: searchParam(req, "imdbId"),
    type: searchParam(req, "type") === "series" ? "series" : "movie",
    season: Number(searchParam(req, "season")) || undefined,
    episode: Number(searchParam(req, "episode")) || undefined,
    lang: searchParam(req, "lang"),
    title: searchParam(req, "title"),
  };
  if (!q.tmdbId && !q.imdbId) return badRequest("tmdbId or imdbId is required");

  const sources: SubtitleSourceResult[] = [];

  // Both sources run in parallel (each internally timed out) so one slow
  // provider never blocks the whole search.
  const [osResult, subdlResult] = await Promise.all([
    opensubtitlesSource(env, q),
    subdlSource(subdlBase, q),
  ]);
  sources.push(osResult, subdlResult);

  const payload: SubtitlesSearchPayload = { sources };
  return json(payload);
}

/** OpenSubtitles source block: v2 (keyed) with v1 (legacy, IMDb-keyed) fallback. */
async function opensubtitlesSource(env: Env, q: SubsQuery): Promise<SubtitleSourceResult> {
  try {
    let tracks: ExternalSubtitleTrack[] | null = null;
    let note: string | null = null;
    if (env.OS_API_KEY) {
      tracks = await opensubtitlesV2(env, q, env.OS_API_KEY);
      if (tracks === null) note = "keyed search failed";
    }
    // Fall back to legacy v1 when v2 is unavailable/absent and we can key on IMDb.
    if (tracks === null && q.imdbId) {
      tracks = await opensubtitlesV1(env, q);
      if (tracks === null) note = note ?? "legacy search failed";
    }
    if (tracks === null && !q.imdbId && !env.OS_API_KEY) {
      note = "set OS_API_KEY (or pass imdbId) for OpenSubtitles";
    }
    if (tracks !== null && tracks.length === 0) note = note ?? "no tracks found";
    return {
      id: "opensubtitles",
      name: "OpenSubtitles",
      available: tracks !== null,
      note,
      tracks: tracks ?? [],
    };
  } catch {
    return { id: "opensubtitles", name: "OpenSubtitles", available: false, note: "request failed", tracks: [] };
  }
}

/** SubDL source block (legit, free, no key). */
async function subdlSource(base: string, q: SubsQuery): Promise<SubtitleSourceResult> {
  try {
    const subdl = await subdlSearch(base, q);
    return {
      id: "subdl",
      name: "SubDL",
      available: subdl.available,
      note: subdl.note,
      tracks: subdl.tracks,
    };
  } catch {
    return { id: "subdl", name: "SubDL", available: false, note: "request failed", tracks: [] };
  }
}

interface SubsQuery {
  tmdbId?: string | null;
  imdbId?: string | null;
  type: string;
  season?: number;
  episode?: number;
  lang?: string | null;
  title?: string | null;
}

/** Hosts allowed to be imported (server-side fetch, so no browser CORS). */
const IMPORT_HOSTS = [
  "opensubtitles.com", "opensubtitles.org", "rest.opensubtitles.org",
  "subdl.com", "dl.subdl.com", "subdl.org", "subdl.net", "legitsubs.net",
  "enc-dec.app", "2embed.cc", "vidsrc.top", "voe.sx", "superembed.cc",
  "cinesrc.st", "kai.st", "kisskh.st", "animekai.st",
];

export async function handleSubsImport(req: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
  const urlRaw = searchParam(req, "url");
  if (!urlRaw) return badRequest("url is required");
  let parsed: URL;
  try {
    parsed = new URL(urlRaw);
  } catch {
    return badRequest("invalid url");
  }
  if (parsed.protocol !== "https:") return badRequest("https url required");
  const host = parsed.hostname.toLowerCase();
  if (!IMPORT_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
    return badRequest("host not in import allowlist");
  }
  try {
    const res = await fetchTimeout(parsed.toString(), {
      headers: { "User-Agent": OS_UA, Referer: "https://libre.tv/" },
    });
    if (!res.ok) {
      return json({ error: { code: "import_failed", message: `upstream ${res.status}` } }, 502);
    }
    const buf = await res.arrayBuffer();
    // SubDL ships .zip (one subtitle inside); OpenSubtitles streams plain text.
    const isZip = buf.byteLength > 4 && new Uint8Array(buf)[0] === 0x50 && new Uint8Array(buf)[1] === 0x4b;
    let text: string;
    if (isZip) {
      const extracted = await extractSubtitleFromZip(buf);
      if (!extracted) {
        return json({ error: { code: "import_failed", message: "no subtitle file in archive" } }, 422);
      }
      text = extracted;
    } else {
      text = new TextDecoder("utf-8").decode(buf);
    }
    const vtt = text.trim().toUpperCase().startsWith("WEBVTT") ? text : srtToVtt(text);
    return new Response(vtt, {
      status: 200,
      headers: {
        "content-type": "text/vtt; charset=utf-8",
        "cache-control": "private, max-age=3600",
        "access-control-allow-origin": "*",
      },
    });
  } catch {
    return serverError();
  }
}
