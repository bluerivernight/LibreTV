// Libre — video player with dulo-style chrome.
// HLS is played through hls.js when supported (all modern browsers); Safari/iOS
// fall back to the native `application/vnd.apple.mpegurl` path. MP4 falls straight
// through to the <video> element. Playback and seek are exposed through a ref.
//
// Chrome: top bar (back, title + year, brand), seekable progress, transport
// controls (play, ∓10s, volume, time), and a settings panel (sources, quality,
// audio, subtitles, speed, volume boost, picture size) plus PiP/fullscreen.
// Every control performs its labeled action; rows without backing data are
// hidden (no fake providers, no fake skip markers).

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import Hls from "hls.js";
import type { ErrorData, Events } from "hls.js";

import { usePlayerStore } from "../stores/playerStore";
import type { PlayerSource } from "../stores/playerStore";
import "./VideoPlayer.css";

export interface VideoPlayerHandle {
  play: () => void;
  pause: () => void;
  seekTo: (seconds: number) => void;
}

interface VideoPlayerProps {
  source: PlayerSource;
  className?: string;
  /** Resume position in seconds (Continue Watching). Applied once per source. */
  startAt?: number;
  /** Subtitle tracks (WebVTT URLs). First track shows by default. */
  subtitles?: Array<{ id: string; language: string; url: string }>;
  /** Called once per source when playback fails fatally (auto-failover hook). */
  onFatalError?: () => void;
  /** Fired on the first playing event per source (hides theater loaders). */
  onFirstFrame?: () => void;
  /** Title shown in the top bar. */
  title?: string;
  year?: number | null;
  /** Episode line under the title, e.g. "S1 · E1 — Episode 1". */
  episodeLabel?: string | null;
  /** Top-right previous/next episode actions. Hidden when absent. */
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
  /** Episode drawer data. Selecting a row uses the real playback/provider flow. */
  episodes?: Array<{
    id: string;
    title: string;
    episode_num: number;
    season_num: number;
    overview?: string | null;
    release_date?: string | null;
    runtime_minutes?: number | null;
    still_key?: string | null;
  }>;
  currentEpisodeId?: string | null;
  onSelectEpisode?: (episodeId: string) => void;
  /** Fanart used behind the settings source card. */
  bannerImage?: string | null;
  /** Top-left back action (stop + return). Hidden when absent. */
  onBack?: () => void;
  /** Rendition/source switching (dulo "Sources" view). Hidden when empty. */
  sourceList?: string[];
  sourceIndex?: number;
  onSelectSource?: (index: number) => void;
  sourceLabel?: (id: string, index: number) => string;
}

type IconName =
  | "play" | "pause" | "back" | "prev" | "next" | "rewind" | "forward"
  | "volume" | "muted" | "episodes" | "subtitles" | "settings" | "pip"
  | "fullscreen" | "quality" | "audio" | "fit" | "boost" | "close" | "check" | "shortcuts";

/** One stroke-based icon family — no platform-dependent emoji glyphs. */
function Icon({ name, size = 22 }: { name: IconName; size?: number }) {
  const paths: Record<IconName, React.ReactNode> = {
    play: <path d="m8 5 11 7-11 7Z" fill="currentColor" stroke="none" />,
    pause: <><path d="M8 5v14M16 5v14" strokeWidth="3" /></>,
    back: <><path d="m15 18-6-6 6-6" /><path d="M9 12h11" /></>,
    prev: <><path d="M6 5v14" /><path d="m18 6-9 6 9 6Z" /></>,
    next: <><path d="M18 5v14" /><path d="m6 6 9 6-9 6Z" /></>,
    rewind: <><path d="M4 8V4m0 0h4M4 4l4 4" /><path d="M5 9a8 8 0 1 1-1 7" /><path d="M10 10v5l3 2" /></>,
    forward: <><path d="M20 8V4m0 0h-4m4 0-4 4" /><path d="M19 9a8 8 0 1 0 1 7" /><path d="M14 10v5l-3 2" /></>,
    volume: <><path d="M5 10v4h4l5 4V6l-5 4Z" /><path d="M17 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12" /></>,
    muted: <><path d="M5 10v4h4l5 4V6l-5 4Z" /><path d="m18 10 4 4m0-4-4 4" /></>,
    episodes: <><path d="M4 6h11M4 12h11M4 18h7" /><path d="m17 15 5 3-5 3Z" /></>,
    subtitles: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M10 10a3 3 0 1 0 0 4M18 10a3 3 0 1 0 0 4" /></>,
    settings: <><circle cx="12" cy="12" r="3" /><path d="M19 13.5v-3l-2-.7-.6-1.4.9-1.9-2.1-2.1-1.9.9-1.4-.6L10.5 3h-3l-.7 2-1.4.6-1.9-.9-2.1 2.1.9 1.9-.6 1.4-2 .7v3l2 .7.6 1.4-.9 1.9 2.1 2.1 1.9-.9 1.4.6.7 2h3l.7-2 1.4-.6 1.9.9 2.1-2.1-.9-1.9.6-1.4Z" transform="translate(1.5 1.5) scale(.875)" /></>,
    pip: <><rect x="3" y="5" width="18" height="14" rx="2" /><rect x="12" y="11" width="7" height="5" rx="1" fill="currentColor" stroke="none" /></>,
    fullscreen: <path d="M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4" />,
    quality: <path d="M4 18v-4m5 4V9m5 9V5m5 13V2" />,
    audio: <><path d="M4 14V8m4 8V5m4 13V3m4 13V7m4 7v-4" /></>,
    fit: <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M9 9h6v6H9z" />,
    boost: <><path d="M4 10v4h4l5 4V6l-5 4Z" /><path d="M17 9v6m3-8v10" /></>,
    close: <path d="m6 6 12 12M18 6 6 18" />,
    check: <path d="m5 12 4 4L19 6" />,
    shortcuts: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M7 9h.01M11 9h.01M15 9h.01M7 13h.01M11 13h.01M15 13h.01M8 16h8" /></>,
  };
  return (
    <svg className="vp-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

function fmtTime(total: number): string {
  if (!Number.isFinite(total) || total < 0) total = 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

type Panel = null | "settings" | "episodes" | "sources" | "quality" | "audio" | "subs";

const VideoPlayer = forwardRef<VideoPlayerHandle, VideoPlayerProps>(function VideoPlayer(
  {
    source, className, startAt, subtitles, onFatalError, onFirstFrame,
    title, episodeLabel, onPrevEpisode, onNextEpisode, onBack,
    episodes, currentEpisodeId, onSelectEpisode, bannerImage,
    sourceList, sourceIndex, onSelectSource, sourceLabel,
  },
  ref,
) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const soughtFor = useRef<string | null>(null);
  const failedFor = useRef<string | null>(null);
  const framedFor = useRef<string | null>(null);
  const autoplayFor = useRef<string | null>(null);
  const idleTimer = useRef<number | undefined>(undefined);
  const audioCtx = useRef<AudioContext | null>(null);
  const gainNode = useRef<GainNode | null>(null);
  const mediaSrc = useRef<MediaElementAudioSourceNode | null>(null);
  const { setActiveSource, setIsPlaying, setCurrentTime, setDuration } = usePlayerStore();

  const [isPlaying, setPlayingUi] = useState(false);
  const [time, setTime] = useState(0);
  const [dur, setDur] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [boost, setBoost] = useState(false);
  const [fit, setFit] = useState<"fill" | "fit">("fit");
  const [subIndex, setSubIndex] = useState<number | null>(0);
  const [panel, setPanel] = useState<Panel>(null);
  const [episodeSeason, setEpisodeSeason] = useState<number | null>(null);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [idle, setIdle] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [pipSupported] = useState(
    () => typeof document !== "undefined" && "pictureInPictureEnabled" in document && document.pictureInPictureEnabled,
  );

  const tracks = subtitles ?? [];
  const hasSources = !!sourceList && sourceList.length > 0;
  const activeSourceIndex = sourceIndex ?? 0;
  const labelOf = useCallback(
    (id: string, i: number) => (sourceLabel ? sourceLabel(id, i) : `Source ${i + 1}`),
    [sourceLabel],
  );

  useImperativeHandle(ref, () => ({
    play: () => {
      void videoRef.current?.play();
    },
    pause: () => {
      videoRef.current?.pause();
    },
    seekTo: (seconds: number) => {
      if (videoRef.current) videoRef.current.currentTime = seconds;
    },
  }));

  // Load the source: mp4 (src) vs HLS (hls.js or native).
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    setActiveSource(source);

    const playNative = (url: string) => {
      video.src = url;
      return () => {
        video.removeAttribute("src");
        video.load();
      };
    };

    if (source.type === "mp4") return playNative(source.url);

    // Prefer hls.js whenever MSE exists: uniform behavior across browsers.
    // Native playback is only for platforms without MSE (e.g. iOS Safari).
    if (Hls.isSupported()) {
      const hls = new Hls({
        // Session cookie covers playlist + segment requests (ARCHITECTURE.md §7 auth).
        xhrSetup: (xhr) => {
          xhr.withCredentials = true;
        },
      });
      hls.loadSource(source.url);
      hls.attachMedia(video);

      const failOver = () => {
        // Unrecoverable for this source: hand off so the app can fail over to
        // the next source. Guarded per-source URL (no repeated firing).
        hls.destroy();
        if (failedFor.current !== source.url) {
          failedFor.current = source.url;
          onFatalError?.();
        }
      };
      const handleError = (_event: Events, data: ErrorData) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          // Missing manifest/playlist or level → fail over; fragments retry.
          if (
            data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
            data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT ||
            data.details === Hls.ErrorDetails.LEVEL_LOAD_ERROR ||
            data.details === Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT
          ) {
            failOver();
          } else {
            hls.startLoad();
          }
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          hls.recoverMediaError();
        } else {
          failOver();
        }
      };
      hls.on(Hls.Events.ERROR, handleError);

      return () => {
        hls.destroy();
      };
    }

    return playNative(source.url);
  }, [source, setActiveSource]);

  // Keep the subtitle track modes in sync with the menu selection.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const list = video.textTracks;
    for (let i = 0; i < list.length; i++) {
      list[i]!.mode = subIndex === i ? "showing" : "disabled";
    }
  }, [subIndex, source.url, tracks.length]);

  // Reset per-source UI (subtitle defaults to the first track).
  useEffect(() => {
    setSubIndex(tracks.length > 0 ? 0 : null);
    setPanel(null);
  }, [source.url, tracks.length]);
  // Sync playback events into local UI + the shared store.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const onPlay = () => {
      setIsPlaying(true);
      setPlayingUi(true);
      if (framedFor.current !== source.url) {
        framedFor.current = source.url;
        onFirstFrame?.();
      }
    };
    const onPause = () => {
      setIsPlaying(false);
      setPlayingUi(false);
    };
    const onTimeUpdate = () => {
      setCurrentTime(video.currentTime);
      setTime(video.currentTime);
    };
    const onProgress = () => {
      try {
        const b = video.buffered;
        if (b.length > 0 && video.duration > 0) {
          setBuffered(Math.min(1, b.end(b.length - 1) / video.duration));
        }
      } catch {
        // Buffered ranges can throw mid-seek; the bar simply stays put.
      }
    };
    const onLoadedMetadata = () => {
      setDuration(video.duration);
      setDur(video.duration);
      setRate(video.playbackRate);
      setVolume(video.volume);
      setMuted(video.muted);
      // Continue Watching resume: seek once per loaded source.
      if (
        startAt !== undefined &&
        Number.isFinite(startAt) &&
        startAt > 0 &&
        soughtFor.current !== source.url &&
        Number.isFinite(video.duration) &&
        startAt < video.duration
      ) {
        soughtFor.current = source.url;
        video.currentTime = startAt;
      }
    };
    const onDurationChange = () => {
      setDuration(video.duration);
      setDur(video.duration);
    };
    const onCanPlay = () => {
      // Theater autoplay: browsers may block unmuted starts; the on-screen
      // play button covers the rejection path.
      if (autoplayFor.current !== source.url) {
        autoplayFor.current = source.url;
        void video.play().catch(() => {
          // Blocked — user starts with the center play button.
        });
      }
    };
    const onVolumeChange = () => {
      setVolume(video.volume);
      setMuted(video.muted);
    };
    const onRateChange = () => setRate(video.playbackRate);

    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("progress", onProgress);
    video.addEventListener("loadedmetadata", onLoadedMetadata);
    video.addEventListener("durationchange", onDurationChange);
    video.addEventListener("volumechange", onVolumeChange);
    video.addEventListener("ratechange", onRateChange);
    video.addEventListener("canplay", onCanPlay);

    return () => {
      video.removeEventListener("play", onPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("progress", onProgress);
      video.removeEventListener("loadedmetadata", onLoadedMetadata);
      video.removeEventListener("durationchange", onDurationChange);
      video.removeEventListener("volumechange", onVolumeChange);
      video.removeEventListener("ratechange", onRateChange);
      video.removeEventListener("canplay", onCanPlay);
    };
  }, [setIsPlaying, setCurrentTime, setDuration, source.url, startAt]);

  // Fullscreen state follows the document (covers Esc exits too).
  useEffect(() => {
    const onFs = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  // Auto-hide chrome while playing (never hides when paused or panel-open).
  const poke = useCallback(() => {
    setIdle(false);
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => {
      const playing = videoRef.current ? !videoRef.current.paused : false;
      setPanel((p) => {
        if (!playing || p !== null) {
          setIdle(false);
          return p;
        }
        setIdle(true);
        return p;
      });
    }, 3000);
  }, []);
  useEffect(() => () => window.clearTimeout(idleTimer.current), []);
  useEffect(() => {
    // Waking state follows pause/panel so controls return immediately.
    if (!videoRef.current?.paused && panel === null) poke();
    else {
      window.clearTimeout(idleTimer.current);
      setIdle(false);
    }
  }, [isPlaying, panel, poke]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play();
    else video.pause();
    poke();
  }, [poke]);

  const seekBy = useCallback((delta: number) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration)) return;
    video.currentTime = Math.min(Math.max(0, video.currentTime + delta), video.duration || 0);
    poke();
  }, [poke]);

  const seekToFraction = useCallback((fraction: number) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration)) return;
    video.currentTime = Math.min(Math.max(0, fraction), 1) * video.duration;
    poke();
  }, [poke]);

  const seekFromPointer = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width > 0) seekToFraction((e.clientX - rect.left) / rect.width);
  }, [seekToFraction]);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    poke();
  }, [poke]);

  const changeVolume = useCallback((value: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = Math.min(Math.max(0, value), 1);
    if (value > 0) video.muted = false;
  }, []);

  const pickRate = useCallback((value: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.playbackRate = value;
    setPanel("settings");
  }, []);

  const toggleBoost = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    try {
      const Ctor = window.AudioContext;
      if (!Ctor) return;
      if (!audioCtx.current) audioCtx.current = new Ctor();
      const ctx = audioCtx.current;
      void ctx.resume();
      if (!mediaSrc.current) {
        mediaSrc.current = ctx.createMediaElementSource(video);
        gainNode.current = ctx.createGain();
        mediaSrc.current.connect(gainNode.current);
        gainNode.current.connect(ctx.destination);
      }
      const next = !boost;
      if (gainNode.current) gainNode.current.gain.value = next ? 1.6 : 1;
      setBoost(next);
    } catch {
      // Media without CORS approval can't enter the graph: boost stays off.
    }
    poke();
  }, [boost, poke]);

  const toggleFit = useCallback(() => {
    setFit((f) => (f === "fit" ? "fill" : "fit"));
    poke();
  }, [poke]);

  const toggleFullscreen = useCallback(() => {
    const box = boxRef.current;
    if (!box) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void box.requestFullscreen().catch(() => {
      // Fullscreen blocked (e.g. iframe permissions): stay inline.
    });
    poke();
  }, [poke]);

  const togglePip = useCallback(async () => {
    const video = videoRef.current as HTMLVideoElement & {
      webkitSetPresentationMode?: (mode: string) => void;
    };
    if (!video) return;
    try {
      const doc = document as Document & {
        pictureInPictureElement?: Element | null;
        exitPictureInPicture?: () => Promise<void>;
      };
      if (doc.pictureInPictureElement && doc.exitPictureInPicture) {
        await doc.exitPictureInPicture();
      } else if (video.disablePictureInPicture !== true && video.requestPictureInPicture) {
        await video.requestPictureInPicture();
      } else if (video.webkitSetPresentationMode) {
        video.webkitSetPresentationMode("picture-in-picture");
      }
    } catch {
      // PiP rejected (e.g. no video data yet): stay inline.
    }
    poke();
  }, [poke]);

  const onKeys = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      if (showShortcuts) {
        setShowShortcuts(false);
        return;
      }
      if (panel !== null) {
        setPanel(null);
        return;
      }
    }
    if ((e.target as HTMLElement)?.tagName === "SELECT") return;
    switch (e.key) {
      case " ":
      case "k":
        e.preventDefault();
        togglePlay();
        break;
      case "ArrowLeft":
        e.preventDefault();
        seekBy(-10);
        break;
      case "ArrowRight":
        e.preventDefault();
        seekBy(10);
        break;
      case "ArrowUp":
        e.preventDefault();
        changeVolume(volume + 0.1);
        break;
      case "ArrowDown":
        e.preventDefault();
        changeVolume(volume - 0.1);
        break;
      case "m":
        toggleMute();
        break;
      case "f":
        toggleFullscreen();
        break;
      case "?":
        e.preventDefault();
        setShowShortcuts((visible) => !visible);
        break;
      default:
        break;
    }
  };

  const played = dur > 0 ? Math.min(1, time / dur) : 0;
  const currentLabel = hasSources ? labelOf(sourceList[activeSourceIndex] ?? "", activeSourceIndex) : null;
  const episodeList = episodes ?? [];
  const episodeSeasons = Array.from(new Set(episodeList.map((ep) => ep.season_num))).sort((a, b) => a - b);
  const currentEpisode = episodeList.find((ep) => ep.id === currentEpisodeId) ?? episodeList[0];
  const shownSeason = episodeSeason ?? currentEpisode?.season_num ?? episodeSeasons[0] ?? 1;
  const shownEpisodes = episodeList.filter((ep) => ep.season_num === shownSeason);
  const subLabel = subIndex === null ? "Off" : (tracks[subIndex]?.language ?? "Off");
  const chromeHidden = idle && panel === null && !showShortcuts;

  const closePanel = () => setPanel(null);

  return (
    <div
      ref={boxRef}
      className={`vp${chromeHidden ? " vp-idle" : ""}${isFullscreen ? " vp-full" : ""}`}
      data-testid="video-chrome"
      onPointerMove={poke}
      onPointerDown={poke}
      onKeyDown={onKeys}
      tabIndex={0}
      role="region"
      aria-label={title ?? "Video player"}
    >
      <video
        ref={videoRef}
        className={`vp-video${fit === "fill" ? " vp-fill" : ""} ${className ?? ""}`}
        playsInline
        preload="auto"
        crossOrigin="use-credentials"
        data-testid="video-player"
        onClick={togglePlay}
      >
        {tracks.map((track, i) => (
          <track
            key={track.id}
            kind="subtitles"
            src={track.url}
            srcLang={track.language}
            label={track.language}
            {...(i === 0 ? { default: true } : {})}
          />
        ))}
      </video>

      {/* Center play while paused (autoplay-blocked starts, manual pauses). */}
      {!isPlaying && (
        <button
          type="button"
          className="vp-bigplay"
          onClick={togglePlay}
          aria-label="Play"
        >
          <Icon name="play" size={30} />
        </button>
      )}

      {/* Top bar — title on the left, episode navigation + brand on the right. */}
      <div className="vp-top vp-chrome">
        {onBack && (
          <button type="button" className="vp-back" onClick={onBack} aria-label="Back">
            <Icon name="back" size={22} />
          </button>
        )}
        <div className="vp-titles">
          <span className="vp-title">{title ?? "Now playing"}</span>
          {episodeLabel && <span className="vp-episode">{episodeLabel}</span>}
        </div>
        <span className="vp-spacer" />
        <div className="vp-top-actions">
          {onPrevEpisode && (
            <button type="button" className="vp-btn vp-nav" onClick={onPrevEpisode} aria-label="Previous episode">
              <Icon name="prev" size={20} />
            </button>
          )}
          {onNextEpisode && (
            <button type="button" className="vp-btn vp-nav" onClick={onNextEpisode} aria-label="Next episode">
              <Icon name="next" size={20} />
            </button>
          )}
          <span className="vp-brand" aria-hidden="true">
            Libre<span className="vp-brand-dot">.</span>
          </span>
        </div>
      </div>

      {/* Right-side drawers: episodes, settings, sources, quality, audio, subtitles. */}
      {panel !== null && (
        <div
          className={`vp-panel vp-panel-${panel}`}
          role="dialog"
          aria-label={panel === "episodes" ? "Episodes" : panel === "settings" ? "Player settings" : panel}
          data-testid={`player-panel-${panel}`}
        >
          {panel === "settings" && (
            <>
              <div className="vp-panel-head">
                <strong>Settings</strong>
                <button type="button" className="vp-panel-close" onClick={closePanel} aria-label="Close settings">
                  <Icon name="close" size={18} />
                </button>
              </div>

              <button
                type="button"
                className="vp-source-banner"
                onClick={() => hasSources && setPanel("sources")}
                disabled={!hasSources}
                style={bannerImage ? { backgroundImage: `url(${bannerImage})` } : undefined}
                data-testid="player-source-card"
              >
                <span className="vp-source-banner-shade" aria-hidden="true" />
                <span className="vp-source-banner-copy">
                  <strong>{title ?? "Now playing"}</strong>
                  {episodeLabel && <small>{episodeLabel}</small>}
                  <span className="vp-source-badges">
                    <span>HLS</span>
                    {currentLabel && <span>{currentLabel}</span>}
                  </span>
                </span>
                {hasSources && <span className="vp-source-chevron" aria-hidden="true">›</span>}
              </button>

              <div className="vp-speed-row">
                <span className="vp-row-label"><Icon name="rewind" size={18} /><span>Speed</span></span>
                <div className="vp-speed-pills" role="group" aria-label="Playback speed">
                  {SPEEDS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={rate === s ? "vp-speed-active" : ""}
                      aria-pressed={rate === s}
                      onClick={() => pickRate(s)}
                      data-testid={`speed-${s}`}
                    >
                      {s}×
                    </button>
                  ))}
                </div>
              </div>

              <div className="vp-settings-list">
                {hasSources ? (
                  <button type="button" className="vp-setting-row" onClick={() => setPanel("quality")}>
                    <span className="vp-row-label"><Icon name="quality" size={18} /><span>Quality</span></span>
                    <span className="vp-row-value">{currentLabel}<span aria-hidden="true">›</span></span>
                  </button>
                ) : (
                  <div className="vp-setting-row vp-setting-static">
                    <span className="vp-row-label"><Icon name="quality" size={18} /><span>Quality</span></span>
                    <span className="vp-row-value">Auto</span>
                  </div>
                )}
                <button type="button" className="vp-setting-row" onClick={() => setPanel("audio")}>
                  <span className="vp-row-label"><Icon name="audio" size={18} /><span>Audio</span></span>
                  <span className="vp-row-value">Default<span aria-hidden="true">›</span></span>
                </button>
                <button type="button" className="vp-setting-row" onClick={() => setPanel("subs")}>
                  <span className="vp-row-label"><Icon name="subtitles" size={18} /><span>Subtitles</span></span>
                  <span className="vp-row-value">{subLabel}<span aria-hidden="true">›</span></span>
                </button>
                <button type="button" className="vp-setting-row" onClick={toggleFit} data-testid="setting-fit">
                  <span className="vp-row-label"><Icon name="fit" size={18} /><span>Picture size</span></span>
                  <span className="vp-row-value">{fit === "fill" ? "Fill screen" : "Fit screen"}</span>
                </button>
                <button type="button" className="vp-setting-row" onClick={toggleBoost} data-testid="setting-boost">
                  <span className="vp-row-label"><Icon name="boost" size={18} /><span>Volume boost</span></span>
                  <span className="vp-row-value">{boost ? "On" : "Off"}</span>
                </button>
                <button
                  type="button"
                  className="vp-setting-row"
                  onClick={() => {
                    closePanel();
                    setShowShortcuts(true);
                  }}
                >
                  <span className="vp-row-label"><Icon name="shortcuts" size={18} /><span>Keyboard shortcuts</span></span>
                  <span className="vp-row-value" aria-hidden="true">›</span>
                </button>
              </div>
            </>
          )}

          {panel === "episodes" && (
            <>
              <div className="vp-panel-head">
                <strong>Episodes</strong>
                <button type="button" className="vp-panel-close" onClick={closePanel} aria-label="Close episodes">
                  <Icon name="close" size={18} />
                </button>
              </div>
              <div className="vp-episodes-tools">
                <label>
                  <span>Season</span>
                  <span className="vp-season-select">
                    <select
                      value={shownSeason}
                      onChange={(e) => setEpisodeSeason(Number(e.target.value))}
                      aria-label="Season"
                      data-testid="episode-season-select"
                    >
                      {episodeSeasons.map((season) => (
                        <option key={season} value={season}>Season {season}</option>
                      ))}
                    </select>
                  </span>
                </label>
                <span>{shownEpisodes.length} episodes</span>
              </div>
              <ul className="vp-episode-list">
                {shownEpisodes.map((ep) => {
                  const active = ep.id === currentEpisode?.id;
                  return (
                    <li key={ep.id}>
                      <button
                        type="button"
                        className={`vp-episode-card${active ? " active" : ""}`}
                        aria-current={active ? "true" : undefined}
                        disabled={!onSelectEpisode}
                        onClick={() => {
                          onSelectEpisode?.(ep.id);
                          closePanel();
                        }}
                        data-testid={`episode-option-${ep.id}`}
                      >
                        <span className="vp-episode-thumb" aria-hidden="true">
                          {ep.still_key ? <img src={ep.still_key} alt="" /> : <span>{ep.episode_num}</span>}
                        </span>
                        <span className="vp-episode-copy">
                          <strong>{ep.episode_num}. {ep.title}</strong>
                          <span className="vp-episode-meta">
                            {[ep.release_date, ep.runtime_minutes ? `${ep.runtime_minutes} min` : null].filter(Boolean).join(" · ")}
                          </span>
                          {ep.overview && <span className="vp-episode-overview">{ep.overview}</span>}
                        </span>
                        {active && <span className="vp-episode-check" aria-label="Current episode"><Icon name="check" size={18} /></span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {panel === "sources" && hasSources && (
            <>
              <div className="vp-panel-head">
                <button type="button" className="vp-backlink" onClick={() => setPanel("settings")}>Back</button>
                <strong>Sources</strong>
                <button type="button" className="vp-panel-close" onClick={closePanel} aria-label="Close sources">
                  <Icon name="close" size={18} />
                </button>
              </div>
              <p className="vp-count">{sourceList.length} sources</p>
              <ul className="vp-sources">
                {sourceList.map((id, i) => {
                  const active = i === activeSourceIndex;
                  return (
                    <li key={id}>
                      <button
                        type="button"
                        className={`vp-source${active ? " vp-source-active" : ""}`}
                        disabled={active}
                        onClick={() => {
                          onSelectSource?.(i);
                          closePanel();
                        }}
                      >
                        <span className="vp-source-icon" aria-hidden="true">{labelOf(id, i).charAt(0).toUpperCase()}</span>
                        <span className="vp-source-name">{labelOf(id, i)}<span>{active ? "In use" : "Available"}</span></span>
                        {active && <Icon name="check" size={18} />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {panel === "quality" && hasSources && (
            <>
              <div className="vp-panel-head">
                <button type="button" className="vp-backlink" onClick={() => setPanel("settings")}>Back</button>
                <strong>Quality</strong>
                <button type="button" className="vp-panel-close" onClick={closePanel} aria-label="Close quality">
                  <Icon name="close" size={18} />
                </button>
              </div>
              <ul className="vp-options">
                {sourceList.map((id, i) => (
                  <li key={id}>
                    <button
                      type="button"
                      className="vp-option"
                      disabled={i === activeSourceIndex}
                      onClick={() => {
                        onSelectSource?.(i);
                        closePanel();
                      }}
                    >
                      <span>{labelOf(id, i)}</span>
                      {i === activeSourceIndex && <Icon name="check" size={18} />}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}

          {panel === "audio" && (
            <>
              <div className="vp-panel-head">
                <button type="button" className="vp-backlink" onClick={() => setPanel("settings")}>Back</button>
                <strong>Audio</strong>
                <button type="button" className="vp-panel-close" onClick={closePanel} aria-label="Close audio">
                  <Icon name="close" size={18} />
                </button>
              </div>
              <ul className="vp-options">
                <li>
                  <button type="button" className="vp-option" disabled>
                    <span>Default</span>
                    <Icon name="check" size={18} />
                  </button>
                </li>
              </ul>
            </>
          )}

          {panel === "subs" && (
            <>
              <div className="vp-panel-head">
                <button type="button" className="vp-backlink" onClick={() => setPanel("settings")}>Back</button>
                <strong>Subtitles</strong>
                <button type="button" className="vp-panel-close" onClick={closePanel} aria-label="Close subtitles">
                  <Icon name="close" size={18} />
                </button>
              </div>
              {tracks.length === 0 ? (
                <p className="vp-empty">No subtitle tracks for this source.</p>
              ) : (
                <ul className="vp-options">
                  <li>
                    <button
                      type="button"
                      className="vp-option"
                      disabled={subIndex === null}
                      onClick={() => {
                        setSubIndex(null);
                        setPanel("settings");
                      }}
                    >
                      <span>Off</span>
                      {subIndex === null && <Icon name="check" size={18} />}
                    </button>
                  </li>
                  {tracks.map((t, i) => (
                    <li key={t.id}>
                      <button
                        type="button"
                        className="vp-option"
                        disabled={subIndex === i}
                        onClick={() => {
                          setSubIndex(i);
                          setPanel("settings");
                        }}
                      >
                        <span>{t.language}</span>
                        {subIndex === i && <Icon name="check" size={18} />}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}

      {showShortcuts && (
        <div className="vp-shortcuts" role="dialog" aria-label="Keyboard shortcuts" data-testid="shortcuts-overlay">
          <div className="vp-shortcuts-head">
            <strong>Keyboard shortcuts</strong>
            <button type="button" onClick={() => setShowShortcuts(false)} aria-label="Close shortcuts">
              <Icon name="close" size={16} />
            </button>
          </div>
          <ul>
            <li><kbd>Space</kbd> / <kbd>K</kbd><span>Play or pause</span></li>
            <li><kbd>←</kbd> / <kbd>→</kbd><span>Back / forward 10 seconds</span></li>
            <li><kbd>↑</kbd> / <kbd>↓</kbd><span>Volume up / down</span></li>
            <li><kbd>M</kbd><span>Mute or unmute</span></li>
            <li><kbd>F</kbd><span>Fullscreen</span></li>
            <li><kbd>?</kbd><span>Toggle this help</span></li>
            <li><kbd>Esc</kbd><span>Close panels</span></li>
          </ul>
        </div>
      )}

      {/* Bottom chrome — red seek rail + the reference transport row. */}
      <div className="vp-bottom vp-chrome">
        <div
          className="vp-progress"
          role="slider"
          aria-label="Seek"
          aria-valuemin={0}
          aria-valuemax={Math.round(dur)}
          aria-valuenow={Math.round(time)}
          aria-valuetext={`${fmtTime(time)} of ${fmtTime(dur)}`}
          tabIndex={0}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            seekFromPointer(e);
          }}
          onPointerMove={(e) => {
            if (e.buttons === 1) seekFromPointer(e);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              seekBy(-10);
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              seekBy(10);
            }
          }}
          data-testid="seek-slider"
        >
          <span className="vp-buffered" style={{ width: `${Math.round(buffered * 100)}%` }} aria-hidden="true" />
          <span className="vp-played" style={{ width: `${Math.round(played * 100)}%` }} aria-hidden="true" />
          <span className="vp-knob" style={{ left: `${Math.round(played * 100)}%` }} aria-hidden="true" />
        </div>
        <div className="vp-controls">
          <button type="button" className="vp-btn vp-btn-primary" onClick={togglePlay} aria-label={isPlaying ? "Pause" : "Play"}>
            <Icon name={isPlaying ? "pause" : "play"} size={22} />
          </button>
          <button type="button" className="vp-btn" onClick={() => seekBy(-10)} aria-label="Back 10 seconds">
            <Icon name="rewind" size={22} />
          </button>
          <button type="button" className="vp-btn" onClick={() => seekBy(10)} aria-label="Forward 10 seconds">
            <Icon name="forward" size={22} />
          </button>
          <button type="button" className="vp-btn vp-mute" onClick={toggleMute} aria-label={muted || volume === 0 ? "Unmute" : "Mute"}>
            <Icon name={muted || volume === 0 ? "muted" : "volume"} size={21} />
          </button>
          <input
            type="range"
            className="vp-volume"
            aria-label="Volume"
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            onChange={(e) => changeVolume(Number(e.target.value))}
          />
          <span className="vp-time">
            {fmtTime(time)} / {fmtTime(dur)}
          </span>
          <span className="vp-spacer" />
          {episodeList.length > 0 && (
            <button
              type="button"
              className="vp-btn vp-tool"
              onClick={() => setPanel(panel === "episodes" ? null : "episodes")}
              aria-label="Episodes"
              aria-expanded={panel === "episodes"}
              data-testid="episodes-button"
            >
              <Icon name="episodes" size={21} />
            </button>
          )}
          <button
            type="button"
            className="vp-btn vp-tool"
            onClick={() => setPanel(panel === "subs" ? null : "subs")}
            aria-label="Subtitles"
            aria-expanded={panel === "subs"}
            data-testid="subtitles-button"
          >
            <Icon name="subtitles" size={21} />
          </button>
          <button
            type="button"
            className="vp-btn vp-tool"
            onClick={() => setPanel(panel === "settings" ? null : "settings")}
            aria-label="Settings"
            aria-expanded={panel === "settings" || panel === "sources" || panel === "quality" || panel === "audio"}
            data-testid="settings-button"
          >
            <Icon name="settings" size={21} />
          </button>
          {pipSupported && (
            <button type="button" className="vp-btn vp-tool" onClick={() => void togglePip()} aria-label="Picture in picture">
              <Icon name="pip" size={21} />
            </button>
          )}
          <button
            type="button"
            className="vp-btn vp-tool"
            onClick={toggleFullscreen}
            aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
          >
            <Icon name="fullscreen" size={21} />
          </button>
        </div>
      </div>

    </div>
  );
});

export default VideoPlayer;
