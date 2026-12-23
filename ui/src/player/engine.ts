// The single playback engine. Lives only in the main window; the mini player (PiP) mirrors its
// state over Tauri events and sends commands back, so there is never a second audio session.
import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { api, errorMessage, fileUrl, inTauri } from "../api";
import { normalizeGain } from "./loudness";
import type { PlayContext, Provider, Stream, Track } from "../types";
import { useSettings } from "../store/settings";
import { navigate, toast } from "../store/ui";
import * as Q from "./queue";
import { setYouTubePrivate, YouTubeOutput } from "./youtube";
import { displayTrack } from "../store/songmeta";
import { translate } from "../i18n";
import { registerCacheReset, useApp } from "../store/app";
import { capsOf, isOn, playable, signedIn, sourceOf, ytOn } from "../store/providers";

export interface PlayerState {
  queue: Q.QueueState;
  context: PlayContext | null;
  playing: boolean;
  loading: boolean;
  position: number; // seconds
  duration: number; // seconds
  shuffle: boolean;
  repeat: Q.Repeat;
  /** Kind of output for the current track. */
  output: "audio" | "youtube" | null;
  quality: string | null;
  offline: boolean;
}

const initial: PlayerState = {
  queue: Q.emptyQueue,
  context: null,
  playing: false,
  loading: false,
  position: 0,
  duration: 0,
  shuffle: false,
  repeat: "off",
  output: null,
  quality: null,
  offline: false,
};

export const usePlayer = create<PlayerState>(() => initial);
const get = usePlayer.getState;
const set = usePlayer.setState;

/** Tracks of a service that is switched off are skipped (Plex downloads still play). */
const canPlay: Q.Playable = (t) => playable(t);
const tr = (k: Parameters<typeof translate>[1]) => translate(useSettings.getState().language, k);

// ---- audio outputs ---------------------------------------------------------------------------

/** Two elements so crossfade and gapless preload can overlap tracks. */
const decks: HTMLAudioElement[] = [];
let active = 0;
let preloaded: { uid: string; src: string } | null = null;
let fading = false;
let fadeTimer: ReturnType<typeof setInterval> | undefined;
/** The running crossfade, advanced by wall-clock time (see fadeTick). */
let fade: { start: number; ms: number; apply: (inK: number, outK: number) => void; done: () => void } | null = null;
/** Volume normalization gain (0–1) of the song on each audio deck. */
const deckGain = [1, 1];
let loadToken = 0;

/**
 * Two YouTube players, like the two audio decks: the idle one cues the next video so it can
 * crossfade in or start the moment the current one ends.
 */
const ytDecks: YouTubeOutput[] = [];
let ytActive = 0;
let ytPreloaded: { uid: string; videoId: string; ready: boolean } | null = null;

function ytDeck(i = ytActive): YouTubeOutput {
  while (ytDecks.length < 2) {
    const idx = ytDecks.length;
    // While the next song loads, what the outgoing one reports no longer counts.
    const mine = () => idx === ytActive && get().output === "youtube" && !get().loading;
    ytDecks.push(
      new YouTubeOutput({
        onTime: (t, d) => (fadeTick(), mine() && onTime(t, d)),
        onEnded: () => mine() && onEnded(),
        onState: (p) => {
          if (!mine() || fading) return;
          if (p) wantPlay = true;
          else if (undoBackgroundPause()) return;
          set({ playing: p });
        },
        onError: (m) => mine() && youTubeRefused(m),
      }),
    );
  }
  return ytDecks[i];
}

function stopYouTube() {
  for (const d of ytDecks) d.stop();
  ytPreloaded = null;
}

const isYouTube = (t: Track) => (sourceOf(t.id) ?? t.source) === "youtube";

/**
 * Get the YouTube player ready (load the IFrame API and build the player) while the app is on
 * screen, whenever the queue has YouTube songs. Otherwise the first YouTube song after Plex or
 * local songs would build it at the end of a song, with no user gesture and maybe in the background.
 */
function warmYouTube() {
  if (!inTauri || !ytOn() || typeof document === "undefined" || document.visibilityState !== "visible") return;
  if (!get().queue.items.some((i) => isYouTube(i.track))) return;
  void ytDeck().warm();
}
let scrobble: { uid: string; startedAt: number; done: boolean; playedMs: number; lastTick: number } | null = null;

function deck(i = active) {
  return decks[i];
}

// ---- Android: keep playing when the app goes to the background ---------------------------------
// Leaving the app (swiping home or to another app) pauses the web view, and with it the song:
// the <audio> element pauses, and YouTube's mobile player pauses a page that turns hidden. The
// media plugin calls __omBackground() when the activity pauses or stops; for a few seconds after
// that, a pause the listener didn't ask for is undone. Pausing from the notification, headphones
// or the app goes through pause(), which clears `wantPlay`, so those are never undone.
let wantPlay = false;
let backgroundGuardUntil = 0;

function undoBackgroundPause(): boolean {
  if (!wantPlay || Date.now() > backgroundGuardUntil) return false;
  setTimeout(resumeAfterBackground, 250);
  return true;
}

function resumeAfterBackground() {
  if (!wantPlay || get().loading) return;
  if (get().output === "youtube") {
    if (ytDecks.length) ytDeck().play();
  } else if (decks.length) {
    const a = deck();
    if (a.src && a.paused && !a.ended) a.play().catch(() => {});
  }
}

/** The app just left the screen (Android). */
export function onAppBackground() {
  if (!wantPlay || !get().playing) return;
  backgroundGuardUntil = Date.now() + 5000;
  for (const ms of [300, 1200, 3000]) setTimeout(resumeAfterBackground, ms);
}

function ensureDecks() {
  if (decks.length) return;
  for (let i = 0; i < 2; i++) {
    const a = new Audio();
    a.preload = "auto";
    a.crossOrigin = "anonymous";
    const idx = i;
    // While the next song loads, what the outgoing one reports no longer counts.
    const mine = () => idx === active && get().output === "audio" && !get().loading;
    // Media events keep coming while the page's timers are throttled (app in the background), so
    // they also move a crossfade along.
    a.addEventListener("timeupdate", () => (fadeTick(), mine() && onTime(a.currentTime, a.duration)));
    a.addEventListener("durationchange", () => mine() && onTime(a.currentTime, a.duration));
    a.addEventListener("play", () => idx === active && get().output === "audio" && wantPlay && set({ playing: true }));
    a.addEventListener("pause", () => mine() && !fading && !undoBackgroundPause() && set({ playing: false }));
    a.addEventListener("ended", () => mine() && onEnded());
    a.addEventListener("error", () => idx === active && get().output === "audio" && a.getAttribute("src") && onError(a.error?.message || "media error"));
    decks.push(a);
  }
}

function volume() {
  return useSettings.getState().volume;
}

/** Audio deck `i`'s volume: the user's volume times that song's normalization gain. */
function deckVolume(i = active) {
  return Math.max(0, Math.min(1, volume() * deckGain[i]));
}

// ---- volume normalization ----------------------------------------------------------------------

const loudnessCache = new Map<string, Promise<number | null>>();

/** Normalization gain for a song (see loudness.ts). YouTube evens out loudness in its own player,
 *  so YouTube songs are left alone. */
async function gainFor(track: Track): Promise<number> {
  const s = useSettings.getState();
  if (!s.normalizeVolume || track.source === "youtube" || !inTauri) return 1;
  let p = loudnessCache.get(track.id);
  if (!p) {
    p = api.trackLoudness(track).catch(() => null);
    loudnessCache.set(track.id, p);
    if (loudnessCache.size > 500) loudnessCache.delete(loudnessCache.keys().next().value!);
  }
  return normalizeGain(await p, s.normalizeLevel);
}

function stopAll() {
  clearInterval(fadeTimer);
  fade = null;
  fading = false;
  for (const a of decks) {
    a.pause();
    a.removeAttribute("src");
    a.load();
  }
  preloaded = null;
  stopYouTube();
}

/** Silence the outgoing song at once: working out the next one's stream can take seconds. (The
 * YouTube player is muted, not stopped: stopping it reports "ended". Loading sets its volume.) */
function hush() {
  for (const a of decks) a.pause();
  for (const d of ytDecks) d.setVolume(0);
}

// ---- stream resolution -----------------------------------------------------------------------

const streamCache = new Map<string, Promise<Stream>>();

function resolve(track: Track): Promise<Stream> {
  const quality = useSettings.getState().quality;
  const key = track.id + "|" + quality;
  let p = streamCache.get(key);
  if (!p) {
    p = api.resolveStream(track, quality);
    streamCache.set(key, p);
    p.catch(() => streamCache.delete(key));
    // Signed stream URLs expire; never keep them for long.
    setTimeout(() => streamCache.delete(key), 10 * 60_000);
    if (streamCache.size > 50) streamCache.delete(streamCache.keys().next().value!);
  }
  return p;
}

function srcOf(s: Stream): string | null {
  if (s.kind === "url") return s.url;
  if (s.kind === "file") return fileUrl(s.path);
  return null;
}

// ---- loading and transitions -----------------------------------------------------------------

async function loadCurrent(autoplay: boolean, startAt = 0) {
  if (retired) return;
  const item = Q.current(get().queue);
  const token = ++loadToken;
  clearInterval(fadeTimer);
  fade = null;
  fading = false;
  if (!item) {
    wantPlay = false;
    stopAll();
    set({ playing: false, position: 0, duration: 0, output: null });
    return;
  }
  // Its service was switched off (a restored queue, Add to queue): on to the next that can play.
  if (!canPlay(item.track)) {
    const s = get();
    const i = Q.nextIndex(s.queue, s.repeat, true, canPlay);
    if (i < 0) {
      wantPlay = false;
      stopAll();
      set({ playing: false, loading: false, position: 0, output: null });
      toast(tr("nothingPlayable"));
      return;
    }
    set({ queue: Q.advance(s.queue, i) });
    return loadCurrent(autoplay, 0);
  }
  // Pausing while it loads clears this, and the song then waits instead of starting anyway.
  wantPlay = autoplay;
  set({ loading: true, position: startAt, duration: (item.track.durationMs ?? 0) / 1000 });
  try {
    ensureDecks();
    // Gapless: the next track may already be buffered on the idle deck. Only once its source is
    // set: a preload still resolving its stream left an empty deck, and the song "played" silently.
    if (preloaded && preloaded.uid === item.uid && preloaded.src) {
      const other = 1 - active;
      stopYouTube();
      deck().pause();
      active = other;
      preloaded = null;
      const a = deck();
      a.volume = deckVolume();
      if (autoplay) await a.play();
      set({ loading: false, output: "audio" });
      startedTrack(item);
      return;
    }
    // Same for a YouTube video cued on the idle player.
    if (ytPreloaded && ytPreloaded.uid === item.uid && ytPreloaded.ready) {
      for (const a of decks) a.pause();
      ytDeck().stop();
      ytActive = 1 - ytActive;
      ytPreloaded = null;
      const d = ytDeck();
      d.setVolume(volume());
      if (autoplay) d.play();
      set({ loading: false, output: "youtube", quality: null, offline: false });
      startedTrack(item);
      return;
    }
    hush();
    const [stream, gain] = await Promise.all([resolve(item.track), gainFor(item.track)]);
    if (token !== loadToken) return;
    if (stream.kind === "youtube") {
      set({ output: "youtube", quality: null, offline: false });
      if (ytDecks.length) ytDeck(1 - ytActive).stop();
      ytPreloaded = null;
      await ytDeck().load(stream.videoId, startAt, () => wantPlay, volume());
    } else {
      stopYouTube();
      const a = deck();
      a.src = srcOf(stream)!;
      deckGain[active] = gain;
      a.volume = deckVolume();
      if (startAt) a.currentTime = startAt;
      set({ output: "audio", quality: stream.quality, offline: stream.offline });
      if (wantPlay) await a.play();
    }
    if (token !== loadToken) return;
    set({ loading: false });
    startedTrack(item);
  } catch (e) {
    if (token !== loadToken) return;
    // Paused (Space, headset button) while the song was starting: that's no reason to skip it.
    if (interrupted(e)) {
      set({ loading: false });
      startedTrack(item);
      return;
    }
    onError(errorMessage(e));
  }
}

/** play() rejects with AbortError when pause() or a new source cuts it short; not a playback error. */
function interrupted(e: unknown) {
  return e instanceof DOMException && e.name === "AbortError";
}

/** Private session: nothing about what plays is recorded or shared. */
const isPrivate = () => useSettings.getState().privateSession;

function startedTrack(item: Q.QItem) {
  scrobble = { uid: item.uid, startedAt: Math.floor(Date.now() / 1000), done: false, playedMs: 0, lastTick: Date.now() };
  if (!inTauri) return;
  if (isPrivate()) return persistSoon();
  const ctx = get().context;
  api.recordPlay(item.track, ctx).catch(() => {});
  // Last.fm gets the official artist/album of YouTube music videos, not the uploader.
  if (useSettings.getState().lastfmScrobble && !item.track.episode) api.lastfmNowPlaying(displayTrack(item.track)).catch(() => {});
  persistSoon();
}

/** Songs (queue uids) already tried as a direct stream, so a failure there isn't retried. */
const directTried = new Set<string>();

/** YouTube's embedded player refused the song: Premium-only songs (and some others) don't play in
 * embeds even when the user is signed in. Resolve its audio stream the way downloads do (ytdl.ts,
 * as the signed-in account, so Premium works) and play that instead; failing that, the usual error. */
async function youTubeRefused(message: string) {
  const item = Q.current(get().queue);
  if (!item || !inTauri || !isYouTube(item.track) || directTried.has(item.uid)) return onError(message);
  directTried.add(item.uid);
  const token = loadToken;
  set({ loading: true });
  try {
    const { audioStream } = await import("../ytdl");
    const s = await audioStream(item.track.streamKey ?? item.track.id.replace(/^yt:/, ""));
    if (token !== loadToken) return;
    stopYouTube();
    const a = deck();
    a.src = s.url;
    deckGain[active] = 1;
    a.volume = deckVolume();
    set({ output: "audio", quality: null, offline: false, loading: false });
    if (wantPlay) await a.play();
  } catch (e) {
    if (token !== loadToken || interrupted(e)) return;
    onError(`${message} (${errorMessage(e)})`);
  }
}

let errorStreak = 0;
function onError(message: string) {
  const item = Q.current(get().queue);
  // Nothing is loaded for this song: Play tries it again (never the one before it).
  loadToken++;
  for (const a of decks) a.pause();
  stopYouTube();
  set({ loading: false, playing: false, output: null });
  if (!item) return;
  toast(`“${item.track.title}”: ${message}`);
  // Skip unavailable tracks, but never spin through a whole queue of failures.
  if (wantPlay && ++errorStreak < 3) return next(true);
  errorStreak = 0;
  wantPlay = false;
}

function onTime(t: number, d: number) {
  const s = get();
  // Safety net: outside a fade the playing deck is always at its proper volume (a song must never
  // play on silently because a fade was cut short).
  if (s.output === "audio" && !fading && decks.length) {
    const a = deck();
    const want = deckVolume();
    if (Math.abs(a.volume - want) > 0.01) a.volume = want;
  }
  const dur = Number.isFinite(d) && d > 0 ? d : s.duration;
  set({ position: t, duration: dur });
  if (t > 1) errorStreak = 0;
  trackScrobble();
  if (s.playing) savePosition();
  if (!s.output || !s.playing) return;
  const remaining = dur - t;
  const settings = useSettings.getState();
  const nextI = Q.nextIndex(s.queue, s.repeat, false, canPlay);
  const nextItem = nextI >= 0 && nextI !== s.queue.index ? s.queue.items[nextI] : undefined;
  if (!nextItem) {
    // Last song: fetch Autoplay songs early so gapless and crossfade work into them too.
    if (remaining < 30) fetchAutoplay();
    return;
  }
  // Blending needs both tracks on the same kind of output (two audio decks or two players).
  const yt = s.output === "youtube";
  if (yt !== isYouTube(nextItem.track)) {
    // A Plex or local song followed by a YouTube one: have the player ready before the switch.
    if (!yt && remaining < 20) warmYouTube();
    return;
  }
  const cur = Q.current(s.queue)!;
  const fade = crossfadeSeconds(cur.track, nextItem.track);
  const ahead = remaining < Math.max(20, fade + 8);
  // Preload the next track ahead of time: makes gapless and crossfade start instantly.
  // Never preload during a crossfade: the idle deck is still playing the outgoing song.
  if (yt) {
    if ((settings.gapless || fade > 0) && ahead && !fading && ytPreloaded?.uid !== nextItem.uid) preloadYouTube(nextItem);
    if (fade > 0 && !fading && remaining <= fade && remaining > 0.25 && ytPreloaded?.uid === nextItem.uid && ytPreloaded.ready) {
      crossfadeYouTube(nextI, fade);
    }
    return;
  }
  if ((settings.gapless || fade > 0) && ahead && !fading && preloaded?.uid !== nextItem.uid) preload(nextItem);
  if (fade > 0 && !fading && remaining <= fade && remaining > 0.25 && preloaded?.uid === nextItem.uid && preloaded.src) {
    crossfadeTo(nextI, fade);
  }
}

async function preloadYouTube(item: Q.QItem) {
  ytPreloaded = { uid: item.uid, videoId: "", ready: false };
  try {
    const stream = await resolve(item.track);
    if (stream.kind !== "youtube" || ytPreloaded?.uid !== item.uid) return;
    ytPreloaded.videoId = stream.videoId;
    // Cued (not playing) and silent until the transition.
    await ytDeck(1 - ytActive).load(stream.videoId, 0, () => false, 0);
    if (ytPreloaded?.uid === item.uid) ytPreloaded.ready = true;
  } catch {
    /* stays "not ready": the song loads the usual way when its turn comes (dropping the entry
       made every time update try again) */
  }
}

function crossfadeYouTube(nextI: number, seconds: number) {
  const from = ytDeck();
  const to = ytDeck(1 - ytActive);
  fading = true;
  to.setVolume(0);
  to.play();
  ytActive = 1 - ytActive;
  ytPreloaded = null;
  set({ queue: Q.advance(get().queue, nextI), position: 0, playing: true });
  const item = Q.current(get().queue);
  if (item) startedTrack(item);
  runFade(
    seconds,
    (inK, outK) => {
      to.setVolume(inK * volume());
      from.setVolume(outK * volume());
    },
    () => from.stop(),
  );
}

/**
 * Equal-power fade over `seconds`: `apply(incoming, outgoing)` gets factors from 0 to 1. Progress
 * comes from the clock, not from counting timer ticks: in the background the page's timers can
 * fire once a second or less, and a tick-counted fade then left the next song almost silent for
 * minutes. The decks' time updates call fadeTick too, so the fade stays smooth there.
 */
function runFade(seconds: number, apply: (inK: number, outK: number) => void, done: () => void) {
  clearInterval(fadeTimer);
  fade = { start: Date.now(), ms: Math.max(1, seconds * 1000), apply, done };
  fadeTimer = setInterval(fadeTick, 50);
  fadeTick();
}

function fadeTick() {
  const f = fade;
  if (!f) return;
  const k = Math.min(1, (Date.now() - f.start) / f.ms);
  f.apply(Math.sin((k * Math.PI) / 2), Math.cos((k * Math.PI) / 2));
  if (k < 1) return;
  clearInterval(fadeTimer);
  fade = null;
  f.done();
  fading = false;
}

/** Crossfade length between two tracks, respecting Automix (never fade inside an album). */
export function crossfadeSeconds(a: Track, b: Track): number {
  const s = useSettings.getState();
  if (s.automix) {
    if (a.albumId && a.albumId === b.albumId) return 0;
    return s.crossfade || 6;
  }
  return s.crossfade;
}

async function preload(item: Q.QItem) {
  preloaded = { uid: item.uid, src: "" };
  try {
    const [stream, gain] = await Promise.all([resolve(item.track), gainFor(item.track)]);
    const src = srcOf(stream);
    if (!src || preloaded?.uid !== item.uid) return;
    deckGain[1 - active] = gain;
    const idle = deck(1 - active);
    idle.src = src;
    idle.volume = 0;
    idle.load();
    preloaded.src = src;
  } catch {
    /* as in preloadYouTube: no source, so the song loads the usual way */
  }
}

function crossfadeTo(nextI: number, seconds: number) {
  const from = deck();
  const to = deck(1 - active);
  const toI = 1 - active;
  const fromI = active;
  fading = true;
  to.volume = 0;
  to.play().catch(() => {});
  active = toI;
  preloaded = null;
  set({ queue: Q.advance(get().queue, nextI), position: 0 });
  const item = Q.current(get().queue);
  if (item) startedTrack(item);
  runFade(
    seconds,
    (inK, outK) => {
      to.volume = inK * deckVolume(toI);
      from.volume = outK * deckVolume(fromI);
    },
    () => from.pause(),
  );
}

function onEnded() {
  const s = get();
  const i = Q.nextIndex(s.queue, s.repeat, false, canPlay);
  if (i < 0) {
    autoplayRadio();
    return;
  }
  if (i === s.queue.index) {
    // Repeat one: every replay is a new listen (Last.fm scrobble and history).
    seek(0);
    play();
    const item = Q.current(s.queue);
    if (item) startedTrack(item);
    return;
  }
  set({ queue: Q.advance(s.queue, i) });
  loadCurrent(true);
}

let autoplaySeed = "";
let autoplayFetch: Promise<boolean> = Promise.resolve(false);

/**
 * Settings → Autoplay: append songs similar to the last queue item (once per last item).
 * Resolves true when songs were added.
 */
function fetchAutoplay(): Promise<boolean> {
  const s = get();
  const tail = s.queue.items[s.queue.items.length - 1];
  if (!inTauri || !useSettings.getState().autoplaySimilar || !tail || s.repeat !== "off") return Promise.resolve(false);
  if (autoplaySeed === tail.uid) return autoplayFetch;
  autoplaySeed = tail.uid;
  // Similar to the last song that can play (one of a service that is off can't seed it).
  const seed = [...s.queue.items].reverse().find((i) => canPlay(i.track));
  if (!seed) return (autoplayFetch = Promise.resolve(false));
  const exclude = s.queue.items.slice(-200).map((i) => i.track.id);
  autoplayFetch = api
    .autoplayTracks(seed.track, exclude)
    .then((tracks) => {
      const q = get().queue;
      // The queue changed while fetching: leave it alone.
      if (!tracks?.length || q.items[q.items.length - 1]?.uid !== tail.uid) return false;
      set({ queue: Q.extend(q, tracks) });
      return true;
    })
    .catch(() => false);
  return autoplayFetch;
}

/** The queue ran out: continue with Autoplay songs if that's on, otherwise stop. */
async function autoplayRadio() {
  const token = loadToken;
  set({ loading: true });
  const added = await fetchAutoplay();
  // Something else was started meanwhile: leave it alone.
  if (token !== loadToken) return;
  const s = get();
  const i = added ? Q.nextIndex(s.queue, s.repeat, true, canPlay) : -1;
  if (i < 0 || i === s.queue.index) {
    // Next on the last song: the song itself stops too, not just the buttons.
    set({ loading: false });
    pause();
    return;
  }
  set({ queue: Q.advance(s.queue, i) });
  loadCurrent(true);
}

function trackScrobble() {
  const s = get();
  const item = Q.current(s.queue);
  if (!scrobble || !item || scrobble.uid !== item.uid) return;
  const now = Date.now();
  if (s.playing) scrobble.playedMs += Math.min(2000, now - scrobble.lastTick);
  scrobble.lastTick = now;
  if (scrobble.done || item.track.episode) return;
  const dur = s.duration;
  // Last.fm rule: track longer than 30 s, played for half its length or 4 minutes.
  if (dur > 30 && scrobble.playedMs / 1000 >= Math.min(dur / 2, 240)) {
    scrobble.done = true;
    if (inTauri && !isPrivate()) {
      api.markPlayed(item.track).catch(() => {});
      if (useSettings.getState().lastfmScrobble) api.lastfmScrobble(displayTrack(item.track), scrobble.startedAt).catch(() => {});
    }
  }
}

// ---- a page that was replaced ------------------------------------------------------------------
// Android can close the app's screen while the playback service keeps the app running. Opening it
// again loads a new page with its own player, while the old page could go on playing in the
// background: two songs at once, and the notification stuck on the old one. The media plugin
// calls __omShutdown() on the old page as the new one loads: it falls silent for good.
let retired = false;

export function shutdown() {
  retired = true;
  wantPlay = false;
  clearTimeout(persistTimer);
  stopAll();
  set({ playing: false });
}

// ---- persistence -----------------------------------------------------------------------------

let persistTimer: ReturnType<typeof setTimeout> | undefined;
function persistSoon() {
  if (!inTauri || retired) return;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const s = get();
    // `o`: the place in the list before shuffling, so Shuffle can be undone after a restart.
    const order = new Map(s.queue.unshuffled?.map((u, i) => [u, i]));
    const tracks = s.queue.items.map((i) => ({ t: i.track, m: i.manual, o: order.get(i.uid) }));
    api
      .queueSave({ tracks, index: s.queue.index, context: s.context, position: s.position, shuffle: s.shuffle, repeat: s.repeat })
      .catch(() => {});
  }, 1500);
}

/** Where the song is, every 10 s while it plays (the queue itself is saved only when it changes):
 * after a restart a song or a long podcast goes on from there. */
let positionSaved = 0;
function savePosition(force = false) {
  const s = get();
  const cur = Q.current(s.queue);
  if (!inTauri || retired || !cur || (!force && Date.now() - positionSaved < 10_000)) return;
  positionSaved = Date.now();
  api.kvSet("player.position", { index: s.queue.index, id: cur.track.id, position: s.position }).catch(() => {});
}

export async function restore() {
  if (!inTauri) return;
  try {
    const [saved, at] = await Promise.all([api.queueLoad(), api.kvGet<{ index: number; id: string; position: number }>("player.position").catch(() => null)]);
    const raw = saved as {
      tracks: { t: Track; m: boolean; o?: number }[];
      index: number;
      context: PlayContext | null;
      position: number;
      shuffle: boolean;
      repeat: Q.Repeat;
    } | null;
    if (!raw || !Array.isArray(raw.tracks)) return;
    const items = raw.tracks.map((x) => ({ uid: Q.newUid(), track: x.t, manual: !!x.m }));
    const index = Math.min(Math.max(-1, raw.index), items.length - 1);
    const order = raw.tracks.flatMap((x, i) => (x.o === undefined || x.o === null ? [] : [{ o: x.o, uid: items[i].uid }]));
    const unshuffled = raw.shuffle ? order.sort((a, b) => a.o - b.o).map((x) => x.uid) : null;
    const known = at && at.index === index && at.id === items[index]?.track.id;
    set({
      queue: { items, index, unshuffled },
      context: raw.context,
      position: (known ? at.position : raw.position) || 0,
      shuffle: !!raw.shuffle,
      repeat: ["off", "all", "one"].includes(raw.repeat) ? raw.repeat : "off",
      duration: (items[index]?.track.durationMs ?? 0) / 1000,
    });
  } catch {
    /* first run */
  }
}

usePlayer.subscribe((s, prev) => {
  if (s.queue !== prev.queue || s.shuffle !== prev.shuffle || s.repeat !== prev.repeat) persistSoon();
  if (s.queue.items !== prev.queue.items) warmYouTube();
});

// Stream URLs resolved under the old set of services are dropped when a switch changes.
registerCacheReset(() => streamCache.clear());

// YouTube turned on with YouTube songs queued, or the app back on screen: warm the player up.
useApp.subscribe((s, prev) => s.services.youtube && !prev.services.youtube && warmYouTube());
if (typeof document !== "undefined") document.addEventListener("visibilitychange", warmYouTube);

// Volume follows settings.
useSettings.subscribe((s, prev) => {
  if (s.normalizeVolume !== prev.normalizeVolume || s.normalizeLevel !== prev.normalizeLevel) {
    // Re-level the song that's playing (and the one waiting on the other deck).
    const cur = Q.current(get().queue);
    if (cur && get().output === "audio") {
      const i = active;
      void gainFor(cur.track).then((g) => {
        deckGain[i] = g;
        if (!fading && decks.length && i === active) deck().volume = deckVolume();
      });
    }
    preloaded = null;
  }
  if (s.volume === prev.volume) return;
  if (fading) return; // the fade reads the volume on every step
  if (decks.length) deck().volume = deckVolume();
  if (ytDecks.length) ytDeck().setVolume(s.volume);
});

// ---- public commands -------------------------------------------------------------------------

/** Play `tracks` from song `start`; null plays the whole list (shuffle on: from a random song). */
export function playTracks(tracks: Track[], start: number | null = 0, context: PlayContext | null = null) {
  if (!tracks.length) return;
  const queue = Q.load(tracks, start, get().shuffle, canPlay);
  if (queue.index < 0) {
    toast(tr("nothingPlayable"));
    return;
  }
  errorStreak = 0;
  set({ queue, context });
  loadCurrent(true);
}

/** A list's play button: from the top, or from a random song while shuffle is on. */
export function playAll(tracks: Track[], context: PlayContext | null = null) {
  playTracks(tracks, null, context);
}

export function playUid(uid: string) {
  const q = get().queue;
  const i = q.items.findIndex((x) => x.uid === uid);
  if (i < 0 || !canPlay(q.items[i].track)) return;
  set({ queue: Q.advance(q, i) });
  loadCurrent(true);
}

export function play() {
  if (retired) return;
  const s = get();
  if (!Q.current(s.queue)) return;
  wantPlay = true;
  if (s.loading && s.output !== null) return set({ playing: true }); // starts once it's loaded
  if (s.output === null || (s.output === "audio" && !deck()?.src)) {
    loadCurrent(true, s.position);
    return;
  }
  if (s.output === "youtube") ytDeck().play();
  else deck().play().catch((e) => interrupted(e) || onError(errorMessage(e)));
}

export function pause() {
  wantPlay = false;
  // Pausing mid-fade finishes the transition: the outgoing track stops, the new one keeps its place.
  const midFade = fading;
  if (midFade) {
    clearInterval(fadeTimer);
    fade = null;
    fading = false;
  }
  if (get().output === "youtube") {
    if (ytDecks.length) {
      ytDeck().pause();
      if (midFade) {
        ytDeck(1 - ytActive).stop();
        ytDeck().setVolume(volume());
      }
    }
  } else if (decks.length) {
    deck().pause();
    if (midFade) {
      deck(1 - active).pause();
      deck().volume = deckVolume();
    }
  }
  set({ playing: false });
  savePosition(true);
}

export function toggle() {
  if (get().playing) pause();
  else play();
}

export function next(userSkip = true) {
  const s = get();
  const i = Q.nextIndex(s.queue, s.repeat, userSkip, canPlay);
  if (i < 0) {
    autoplayRadio();
    return;
  }
  set({ queue: Q.advance(s.queue, i) });
  loadCurrent(true);
}

export function previous() {
  const s = get();
  // Like Spotify: restart the track if more than 3 s in.
  if (s.position > 3) return seek(0);
  const i = Q.prevIndex(s.queue, s.repeat, canPlay);
  if (i === s.queue.index) return seek(0);
  set({ queue: Q.advance(s.queue, i) });
  loadCurrent(true);
}

export function seek(seconds: number) {
  const s = get();
  const t = Math.max(0, Math.min(seconds, s.duration || seconds));
  if (s.output === "youtube") ytDecks.length && ytDeck().seek(t);
  else if (decks.length && deck().src) deck().currentTime = t;
  set({ position: t });
}

export function setShuffle(on: boolean) {
  set({ shuffle: on, queue: Q.setShuffle(get().queue, on) });
  preloaded = null;
}

export function cycleRepeat() {
  const r = get().repeat;
  set({ repeat: r === "off" ? "all" : r === "all" ? "one" : "off" });
}

export function addToQueue(tracks: Track[]) {
  const wasEmpty = !Q.current(get().queue);
  set({ queue: Q.enqueue(get().queue, tracks) });
  if (wasEmpty) loadCurrent(true);
}

export function addNext(tracks: Track[]) {
  const wasEmpty = !Q.current(get().queue);
  set({ queue: Q.playNext(get().queue, tracks) });
  if (wasEmpty) loadCurrent(true);
}

export function removeFromQueue(uids: string[]) {
  set({ queue: Q.remove(get().queue, uids) });
  preloaded = null;
}

export function moveInQueue(uids: string[], beforeIndex: number) {
  set({ queue: Q.move(get().queue, uids, beforeIndex) });
  preloaded = null;
}

export function clearQueue() {
  set({ queue: Q.clearUpcoming(get().queue) });
  preloaded = null;
}

export function currentTrack(): Track | undefined {
  return Q.current(get().queue)?.track;
}

/** Hook up OS media keys / SMTC. */
export function initMediaSession() {
  if (!("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  ms.setActionHandler("play", play);
  ms.setActionHandler("pause", pause);
  ms.setActionHandler("nexttrack", () => next());
  ms.setActionHandler("previoustrack", previous);
  ms.setActionHandler("seekto", (d) => d.seekTime != null && seek(d.seekTime));
  let lastId = "";
  usePlayer.subscribe((s) => {
    const cur = Q.current(s.queue)?.track;
    const t = cur && displayTrack(cur);
    ms.playbackState = s.playing ? "playing" : "paused";
    if (!t || t.id === lastId) return;
    lastId = t.id;
    ms.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album ?? "" });
  });
}

/**
 * Tray menu and Android notification buttons. On Android the webview's Media Session doesn't
 * reach the system, so the player is also mirrored into the app's media notification (which
 * keeps playback alive in the background).
 */
export function initRemoteControls() {
  if (!inTauri) return;
  // Controls outside the webview: the desktop tray menu and the Android notification.
  const onAction = (payload: { action: string; positionMs?: number }) => {
    if (retired) return;
    if (payload.action === "play") play();
    else if (payload.action === "pause") pause();
    else if (payload.action === "toggle") toggle();
    else if (payload.action === "next") next();
    else if (payload.action === "previous") previous();
    else if (payload.action === "seek" && payload.positionMs != null) seek(payload.positionMs / 1000);
    else if (payload.action === "like") likeCurrent();
  };
  listen<{ action: string; positionMs?: number }>("media-action", ({ payload }) => onAction(payload));
  if (!/Android/i.test(navigator.userAgent)) {
    // Windows: the app's own media controls (headphone buttons, the media flyout) show the player.
    mirrorNowPlaying();
    return initDiscordPresence();
  }
  const w = window as unknown as AndroidBridge;
  w.__omBackground = onAppBackground;
  w.__omShutdown = shutdown;
  // The media plugin calls this directly for notification, headset and lock-screen buttons, and
  // when headphones or a Bluetooth device disconnect.
  w.__omMedia = onAction;
  // Home screen widgets: a tap that opened the app (or brought it back) to play or open a page.
  w.__omLaunch = onWidgetLaunch;
  const launch = w.OpenMusicMedia?.takeLaunch?.();
  if (launch) onWidgetLaunch(JSON.parse(launch));
  initRecentWidget();
  mirrorNowPlaying((json) => w.OpenMusicMedia?.update(json));
}

/** The cover widget's heart: the playing song into (or out of) Liked Songs. */
function likeCurrent() {
  const cur = Q.current(get().queue)?.track;
  if (!cur || cur.episode || !likesOn(cur)) return;
  void import("../actions").then((m) => m.toggleLike(cur));
}

/** The song's own service keeps likes (signed in, switched on). As actions.ts `canLikeTrack`. */
function likesOn(track: Track): boolean {
  const p = (sourceOf(track.id) ?? (track.source === "local" ? null : track.source)) as Provider | null;
  return !!p && isOn(p) && signedIn(p) && !!capsOf(p).favorites;
}

/**
 * Keep the system's media controls showing the player: the Android notification, or the Windows
 * media controls. `direct` also sends each update straight to the Android notification.
 */
function mirrorNowPlaying(direct?: (json: string) => void) {
  let sent = { id: "", playing: false, at: 0, position: 0, liked: false };
  // Starts from the clock, so a newly opened page's updates always win over an older page's.
  let seq = Date.now();
  const update = () => {
    if (retired) return;
    const s = get();
    const cur = Q.current(s.queue)?.track;
    if (!cur) {
      if (sent.id) api.mediaStop().catch(() => {});
      sent = { id: "", playing: false, at: 0, position: 0, liked: false };
      return;
    }
    const t = displayTrack(cur);
    const liked = useApp.getState().liked.has(cur.id);
    // Send on track, play/pause, seek or like changes only; Android advances the position itself.
    const expected = sent.position + (sent.playing ? (Date.now() - sent.at) / 1000 : 0);
    if (t.id === sent.id && s.playing === sent.playing && liked === sent.liked && Math.abs(s.position - expected) < 3) return;
    sent = { id: t.id, playing: s.playing, at: Date.now(), position: s.position, liked };
    const now = {
      id: t.id,
      seq: ++seq,
      title: t.title,
      artist: t.artist,
      album: t.album ?? null,
      artwork: t.artwork ?? null,
      playing: s.playing,
      positionMs: Math.round(s.position * 1000),
      durationMs: Math.round(s.duration * 1000) || (t.durationMs ?? 0),
      liked,
      canLike: !cur.episode && likesOn(cur),
    };
    // Straight to the notification (works while the app is in the background), then through the
    // app, which adds the cover as a local file.
    try {
      direct?.(JSON.stringify({ ...now, artwork: null }));
    } catch {
      /* the app's route below still updates it */
    }
    api.mediaUpdate(now).catch(() => {});
  };
  usePlayer.subscribe(update);
  useApp.subscribe((s, prev) => s.liked !== prev.liked && update());
}

/** What the Android media plugin adds to the page. */
interface AndroidBridge {
  __omBackground?: () => void;
  __omShutdown?: () => void;
  __omMedia?: (a: { action: string; positionMs?: number }) => void;
  __omLaunch?: (l: WidgetLaunch) => void;
  OpenMusicMedia?: { update(json: string): void; takeLaunch?(): string };
}

interface WidgetLaunch {
  action?: string;
  kind?: string;
  id?: string;
}

/** A widget opened the app: show the album/playlist it shows, or play (once the queue is back). */
function onWidgetLaunch(l: WidgetLaunch) {
  if (l.kind && l.id) {
    const kind = l.id.startsWith("local-album:") ? "album" : l.id.startsWith("local-artist:") ? "artist" : l.kind;
    if (kind === "album" || kind === "playlist" || kind === "artist") navigate({ name: kind, id: l.id });
  }
  if (l.action !== "play") return;
  if (Q.current(get().queue)) return play();
  const stop = usePlayer.subscribe((s) => {
    if (!Q.current(s.queue)) return;
    stop();
    play();
  });
  setTimeout(stop, 15_000);
}

/** Keep the recently played widget current: shortly after start and after each new song. */
function initRecentWidget() {
  let last = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = () => void api.widgetRefresh().catch(() => {});
  setTimeout(refresh, 3000);
  usePlayer.subscribe((s) => {
    const id = Q.current(s.queue)?.track.id ?? "";
    if (id === last) return;
    last = id;
    clearTimeout(timer);
    // After the play is in the history.
    timer = setTimeout(refresh, 5000);
  });
}

/**
 * Desktop: mirror the playing song into Discord Rich Presence (cleared on pause). Updates go out
 * on track, play/pause or seek changes only; Discord runs the progress bar itself.
 */
function initDiscordPresence() {
  let sent = { id: "", playing: false, at: 0, position: 0 };
  const push = () => {
    const s = usePlayer.getState();
    const cur = Q.current(s.queue)?.track;
    const on = useSettings.getState().discordPresence && !isPrivate();
    if (!cur || !on || !s.playing) {
      if (sent.id && sent.playing) api.presenceClear().catch(() => {});
      sent = { id: cur && on ? cur.id : "", playing: false, at: 0, position: 0 };
      return;
    }
    const t = displayTrack(cur);
    const expected = sent.position + (sent.playing ? (Date.now() - sent.at) / 1000 : 0);
    if (t.id === sent.id && sent.playing && Math.abs(s.position - expected) < 3) return;
    sent = { id: t.id, playing: true, at: Date.now(), position: s.position };
    const link = cur.source === "youtube" && cur.streamKey ? `https://music.youtube.com/watch?v=${encodeURIComponent(cur.streamKey)}` : null;
    api
      .presenceUpdate(
        {
          id: t.id,
          seq: 0,
          title: t.title,
          artist: t.artist,
          album: t.album ?? null,
          artwork: t.artwork ?? null,
          playing: true,
          positionMs: Math.round(s.position * 1000),
          durationMs: Math.round(s.duration * 1000),
          liked: false,
          canLike: false,
        },
        link,
      )
      .catch(() => {});
  };
  usePlayer.subscribe(push);
  useSettings.subscribe((s, prev) => (s.discordPresence !== prev.discordPresence || s.privateSession !== prev.privateSession) && push());
}

// YouTube players follow the private session (new players use the privacy-enhanced host).
setYouTubePrivate(useSettings.getState().privateSession);
useSettings.subscribe((s, prev) => s.privateSession !== prev.privateSession && setYouTubePrivate(s.privateSession));
