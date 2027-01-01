// src/main.ts
import * as THREE4 from "three";

// ../opt/pillowfort/web-kit/platform.ts
var HOST_STORAGE_TIMEOUT_MS = 2e3;
var timedOutStorages = /* @__PURE__ */ new WeakSet();
function getPillowfort() {
  return globalThis.pillowfort;
}
function callHostStorage(storage, fn) {
  if (timedOutStorages.has(storage)) {
    return Promise.reject(new Error("Host storage timed out"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timedOutStorages.add(storage);
      console.warn(
        "[web-kit] host storage timed out; falling back to localStorage for this session."
      );
      reject(new Error("Host storage timed out"));
    }, HOST_STORAGE_TIMEOUT_MS);
    Promise.resolve().then(fn).then(
      (value) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve(value);
        }
      },
      (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    );
  });
}
function readLocalStorage(key, defaultValue) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === null || raw === void 0) return defaultValue;
    return JSON.parse(raw);
  } catch {
    return defaultValue;
  }
}
function writeLocalStorage(key, value) {
  try {
    if (value === void 0) {
      globalThis.localStorage?.removeItem(key);
      return;
    }
    const serialized = JSON.stringify(value);
    if (serialized !== void 0) {
      globalThis.localStorage?.setItem(key, serialized);
    }
  } catch {
  }
}
async function loadState(key, defaultValue) {
  const storage = getPillowfort()?.storage;
  if (storage?.get) {
    try {
      const value = await callHostStorage(
        storage,
        () => storage.get(key, defaultValue)
      );
      return value === null || value === void 0 ? defaultValue : value;
    } catch {
    }
  }
  return readLocalStorage(key, defaultValue);
}
async function saveState(key, value) {
  const storage = getPillowfort()?.storage;
  if (storage?.set) {
    try {
      return await callHostStorage(storage, () => storage.set(key, value));
    } catch {
    }
  }
  writeLocalStorage(key, value);
  return value;
}

// ../opt/pillowfort/web-kit/audio.ts
function clamp01(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}
async function readSavedMute(key) {
  const val = await loadState(key, null);
  return typeof val === "boolean" ? val : null;
}
function writeSavedMute(key, muted) {
  void saveState(key, muted);
}
function createAudio(options = {}) {
  let bgmVolume = clamp01(options.bgmVolume ?? 0.5);
  let sfxVolume = clamp01(options.sfxVolume ?? 0.8);
  let muted = Boolean(options.muted ?? false);
  const muteStorageKey = options.muteStorageKey;
  const defaultSfxMinGapMs = Math.max(0, options.defaultSfxMinGapMs ?? 40);
  const now = options.now ?? (() => performance.now());
  let ctx = null;
  let masterGain = null;
  let bgmGain = null;
  let sfxGain = null;
  let disposed = false;
  let muteExplicitlySet = false;
  const rawBytes = /* @__PURE__ */ new Map();
  const decoded = /* @__PURE__ */ new Map();
  const pendingLoads = /* @__PURE__ */ new Map();
  const registeredKeys = /* @__PURE__ */ new Set();
  const pendingDecodes = /* @__PURE__ */ new Map();
  const lastSfxAt = /* @__PURE__ */ new Map();
  let currentBgm = null;
  let pendingBgm = null;
  let loadingBgmKey = null;
  let bgmGeneration = 0;
  if (muteStorageKey) {
    void readSavedMute(muteStorageKey).then((saved) => {
      if (!disposed && !muteExplicitlySet && saved !== null) {
        muted = saved;
        syncGains();
      }
    });
  }
  function syncGains() {
    if (masterGain) masterGain.gain.value = muted ? 0 : 1;
    if (bgmGain) bgmGain.gain.value = bgmVolume;
    if (sfxGain) sfxGain.gain.value = sfxVolume;
  }
  function ensureContext() {
    if (disposed) return null;
    if (ctx) return ctx;
    const ctor = options.createContext ?? (() => {
      const AudioCtx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!AudioCtx) throw new Error("AudioContext unavailable");
      return new AudioCtx();
    });
    try {
      ctx = ctor();
      masterGain = ctx.createGain();
      bgmGain = ctx.createGain();
      sfxGain = ctx.createGain();
      bgmGain.connect(masterGain);
      sfxGain.connect(masterGain);
      masterGain.connect(ctx.destination);
      syncGains();
      return ctx;
    } catch {
      ctx = null;
      return null;
    }
  }
  async function fetchBytes(url) {
    try {
      const res = await fetch(String(url));
      if (!res.ok) return null;
      return await res.arrayBuffer();
    } catch {
      return null;
    }
  }
  async function resolveBuffer(keyOrUrl) {
    if (disposed) return null;
    const cached = decoded.get(keyOrUrl);
    if (cached) return cached;
    const inflight = pendingDecodes.get(keyOrUrl);
    if (inflight) return inflight;
    const task = (async () => {
      try {
        const pendingLoad = pendingLoads.get(keyOrUrl);
        if (pendingLoad) {
          await pendingLoad;
          if (disposed) return null;
          const afterLoad = decoded.get(keyOrUrl);
          if (afterLoad) return afterLoad;
        }
        const audioCtx = ensureContext();
        if (!audioCtx) return null;
        let bytes = rawBytes.get(keyOrUrl);
        if (!bytes) {
          if (registeredKeys.has(keyOrUrl)) return null;
          const fetched = await fetchBytes(keyOrUrl);
          if (!fetched || disposed) return null;
          bytes = fetched;
        }
        const buf = await audioCtx.decodeAudioData(bytes.slice(0));
        if (disposed) return null;
        rawBytes.delete(keyOrUrl);
        decoded.set(keyOrUrl, buf);
        return buf;
      } catch {
        rawBytes.delete(keyOrUrl);
        return null;
      } finally {
        pendingDecodes.delete(keyOrUrl);
      }
    })();
    pendingDecodes.set(keyOrUrl, task);
    return task;
  }
  function stopBgm(fadeMs = 0) {
    bgmGeneration++;
    pendingBgm = null;
    loadingBgmKey = null;
    if (!currentBgm) return;
    const active = currentBgm;
    currentBgm = null;
    try {
      if (fadeMs > 0 && ctx && active.gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        active.gain.gain.cancelScheduledValues?.(t);
        active.gain.gain.setValueAtTime?.(active.gain.gain.value, t);
        active.gain.gain.linearRampToValueAtTime(0, t + fadeMs / 1e3);
        active.source.stop(t + fadeMs / 1e3);
      } else {
        active.source.stop();
      }
    } catch {
    }
  }
  function startBgmNow(key, opts, gen) {
    loadingBgmKey = key;
    void resolveBuffer(key).then((buffer) => {
      if (gen === bgmGeneration && loadingBgmKey === key) {
        loadingBgmKey = null;
      }
      if (disposed || gen !== bgmGeneration || !buffer || !ctx || !bgmGain) {
        return;
      }
      if (ctx.state === "suspended") {
        pendingBgm = { key, opts };
        return;
      }
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      const targetVol = clamp01(opts.volume ?? 1);
      source.buffer = buffer;
      source.loop = opts.loop ?? true;
      source.connect(gain);
      gain.connect(bgmGain);
      const fadeMs = Math.max(0, opts.fadeMs ?? 0);
      if (fadeMs > 0 && gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        gain.gain.setValueAtTime?.(0, t);
        gain.gain.linearRampToValueAtTime(targetVol, t + fadeMs / 1e3);
      } else {
        gain.gain.value = targetVol;
      }
      source.onended = () => {
        if (currentBgm?.source === source) {
          currentBgm = null;
        }
      };
      source.start();
      currentBgm = { key, source, gain };
    });
  }
  function playBgm(keyOrUrl, opts = {}) {
    if (disposed) return;
    if (currentBgm?.key === keyOrUrl || loadingBgmKey === keyOrUrl) return;
    stopBgm(opts.fadeMs ?? 0);
    const gen = ++bgmGeneration;
    const audioCtx = ensureContext();
    if (!audioCtx || audioCtx.state === "suspended") {
      pendingBgm = { key: keyOrUrl, opts };
      return;
    }
    startBgmNow(keyOrUrl, opts, gen);
  }
  async function unlock() {
    if (disposed) return;
    const audioCtx = ensureContext();
    if (!audioCtx) return;
    if (audioCtx.state === "suspended") {
      try {
        await audioCtx.resume();
      } catch {
        return;
      }
    }
    if (audioCtx.state === "running") {
      abort.abort();
      if (pendingBgm && !disposed) {
        const { key, opts } = pendingBgm;
        pendingBgm = null;
        startBgmNow(key, opts, bgmGeneration);
      }
    }
  }
  const abort = new AbortController();
  const win = globalThis.window;
  if (win?.addEventListener) {
    const onGesture = () => {
      void unlock();
    };
    win.addEventListener("pointerdown", onGesture, { signal: abort.signal });
    win.addEventListener("keydown", onGesture, { signal: abort.signal });
  }
  return {
    get context() {
      return ctx;
    },
    get bgmGain() {
      return bgmGain;
    },
    get sfxGain() {
      return sfxGain;
    },
    unlock,
    async load(tracks) {
      if (disposed) return { loaded: [], failed: Object.keys(tracks) };
      const loaded = [];
      const failed = [];
      await Promise.all(
        Object.entries(tracks).map(([key, url]) => {
          registeredKeys.add(key);
          const task = (async () => {
            const bytes = await fetchBytes(url);
            if (!bytes || disposed) {
              failed.push(key);
              return;
            }
            if (ctx) {
              try {
                const buf = await ctx.decodeAudioData(bytes.slice(0));
                if (disposed) {
                  failed.push(key);
                  return;
                }
                decoded.set(key, buf);
                loaded.push(key);
                return;
              } catch {
                failed.push(key);
                return;
              }
            }
            rawBytes.set(key, bytes);
            loaded.push(key);
          })();
          const tracked = task.finally(() => {
            if (pendingLoads.get(key) === tracked) {
              pendingLoads.delete(key);
            }
          });
          pendingLoads.set(key, tracked);
          return tracked;
        })
      );
      return { loaded, failed };
    },
    playBgm,
    stopBgm,
    playSfx(keyOrUrl, opts = {}) {
      if (disposed || muted) return;
      const audioCtx = ensureContext();
      if (!audioCtx || audioCtx.state === "suspended" || !sfxGain) return;
      const minGap = opts.minGapMs ?? defaultSfxMinGapMs;
      const t = now();
      const prev = lastSfxAt.get(keyOrUrl);
      if (minGap > 0 && prev !== void 0 && t - prev < minGap) return;
      lastSfxAt.set(keyOrUrl, t);
      void resolveBuffer(keyOrUrl).then((buffer) => {
        if (disposed || muted || !buffer || !ctx || !sfxGain) return;
        const source = ctx.createBufferSource();
        const gain = ctx.createGain();
        source.buffer = buffer;
        const baseRate = opts.rate ?? 1;
        const jitter = opts.jitter ?? 0;
        if (source.playbackRate) {
          source.playbackRate.value = jitter > 0 ? Math.max(0.25, baseRate + (Math.random() * 2 - 1) * jitter) : baseRate;
        }
        gain.gain.value = clamp01(opts.volume ?? 1);
        source.connect(gain);
        gain.connect(sfxGain);
        source.start();
      });
    },
    setMuted(next) {
      muteExplicitlySet = true;
      muted = Boolean(next);
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
    },
    toggleMute() {
      muteExplicitlySet = true;
      muted = !muted;
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
      return muted;
    },
    isMuted: () => muted,
    setBgmVolume(volume) {
      bgmVolume = clamp01(volume);
      syncGains();
    },
    setSfxVolume(volume) {
      sfxVolume = clamp01(volume);
      syncGains();
    },
    dispose() {
      disposed = true;
      stopBgm();
      abort.abort();
      const toClose = ctx;
      ctx = null;
      masterGain = null;
      bgmGain = null;
      sfxGain = null;
      void toClose?.close?.().catch(() => {
      });
    }
  };
}

// src/audioManager.ts
var PRAISE_VOICE_URLS = {
  well: "assets/audio/vo_well.mp3",
  good: "assets/audio/vo_good.mp3",
  great: "assets/audio/vo_great.mp3",
  crazy: "assets/audio/vo_crazy.mp3",
  genius: "assets/audio/vo_genius.mp3"
};
var MALE_VOICE_HINTS = [
  "male",
  "david",
  "mark",
  "daniel",
  "alex",
  "aaron",
  "arthur",
  "george",
  "james",
  "oliver",
  "ryan",
  "guy",
  "andrew",
  "brian",
  "christopher",
  "eric",
  "fred",
  "thomas",
  "matthew",
  "liam",
  "noah"
];
var SoundController = class {
  audio;
  loaded = false;
  bgmStarted = false;
  // Preloaded raw MP3 bytes & decoded AudioBuffers for crisp non-overlapping male praise callouts
  praiseRawBytes = /* @__PURE__ */ new Map();
  praiseBuffers = /* @__PURE__ */ new Map();
  praiseDecodePromises = /* @__PURE__ */ new Map();
  praiseDecodeStarted = false;
  voiceCompressor = null;
  activePraiseSource = null;
  activePraiseGain = null;
  praisePlayToken = 0;
  preferredMaleVoice = null;
  usedSpeechFallback = false;
  voicesChangedHandler = null;
  disconnectTimers = /* @__PURE__ */ new Set();
  disposed = false;
  constructor() {
    this.audio = createAudio({
      bgmVolume: 0.24,
      sfxVolume: 0.84,
      muted: false,
      defaultSfxMinGapMs: 25,
      // Playback latency hint gives the audio thread a comfortable buffer so BGM and voice never crackle during WebGL frames
      createContext: () => {
        const AudioCtx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
        if (!AudioCtx) throw new Error("AudioContext unavailable");
        try {
          return new AudioCtx({ latencyHint: "playback" });
        } catch {
          return new AudioCtx();
        }
      }
    });
    this.initSpeechVoices();
  }
  ensureVoiceBus(ctx, sfxGain) {
    if (this.voiceCompressor && this.voiceCompressor.context === ctx) {
      return this.voiceCompressor;
    }
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -8;
    comp.knee.value = 10;
    comp.ratio.value = 4;
    comp.attack.value = 3e-3;
    comp.release.value = 0.12;
    comp.connect(sfxGain);
    this.voiceCompressor = comp;
    return comp;
  }
  initSpeechVoices() {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const pickVoice = () => {
      if (this.disposed) return;
      try {
        const voices = window.speechSynthesis.getVoices();
        if (!voices || voices.length === 0) return;
        const enVoices = voices.filter((v) => v.lang.toLowerCase().startsWith("en"));
        const pool = enVoices.length > 0 ? enVoices : voices;
        const male = pool.find((v) => {
          const name = v.name.toLowerCase();
          return MALE_VOICE_HINTS.some((hint) => name.includes(hint));
        }) ?? pool[0];
        this.preferredMaleVoice = male ?? null;
      } catch {
      }
    };
    this.voicesChangedHandler = pickVoice;
    pickVoice();
    window.speechSynthesis.addEventListener?.("voiceschanged", pickVoice);
  }
  async preload() {
    if (this.loaded || this.disposed) return;
    const loadCore = this.audio.load({
      bgm: "assets/audio/bgm_workshop.mp3",
      pickup: "assets/audio/sfx_pickup.wav",
      place: "assets/audio/sfx_place.wav",
      invalid: "assets/audio/sfx_invalid.wav",
      woodDrop: "assets/audio/sfx_wood_drop.wav",
      chime: "assets/audio/sfx_chime.wav",
      click: "assets/audio/sfx_click.wav",
      gameover: "assets/audio/sfx_gameover.wav"
    }).catch(() => ({ loaded: [], failed: [] }));
    const loadPraise = Promise.all(
      Object.entries(PRAISE_VOICE_URLS).map(async ([key, url]) => {
        try {
          const res = await fetch(url);
          if (res.ok && !this.disposed) {
            this.praiseRawBytes.set(key, await res.arrayBuffer());
          }
        } catch {
        }
      })
    );
    await Promise.all([loadCore, loadPraise]);
    if (!this.disposed) {
      this.loaded = true;
    }
  }
  decodeSinglePraise(key, ctx) {
    const existing = this.praiseBuffers.get(key);
    if (existing) return Promise.resolve(existing);
    const inflight = this.praiseDecodePromises.get(key);
    if (inflight) return inflight;
    const bytes = this.praiseRawBytes.get(key);
    if (!bytes) return Promise.resolve(null);
    const p = ctx.decodeAudioData(bytes.slice(0)).then((buf) => {
      this.praiseBuffers.set(key, buf);
      this.praiseRawBytes.delete(key);
      this.praiseDecodePromises.delete(key);
      return buf;
    }).catch(() => {
      this.praiseDecodePromises.delete(key);
      return null;
    });
    this.praiseDecodePromises.set(key, p);
    return p;
  }
  /**
   * Decodes all 5 short praise voice MP3s right after unlock so the very first clear
   * always plays the crisp recorded male voice with zero robotic fallback.
   */
  decodePraiseBuffersOnce() {
    if (this.praiseDecodeStarted) return;
    const ctx = this.audio.context;
    if (!ctx) return;
    this.praiseDecodeStarted = true;
    for (const key of Array.from(this.praiseRawBytes.keys())) {
      void this.decodeSinglePraise(key, ctx);
    }
  }
  unlockAndStartBgm() {
    const ctx = this.audio.context;
    if (this.bgmStarted && ctx && ctx.state === "running") {
      if (!this.praiseDecodeStarted) {
        this.decodePraiseBuffersOnce();
      }
      return;
    }
    void this.audio.unlock().then(() => {
      this.decodePraiseBuffersOnce();
    });
    if (!this.bgmStarted && this.loaded) {
      this.bgmStarted = true;
      this.audio.playBgm("bgm", { loop: true, volume: 1, fadeMs: 600 });
    }
  }
  isMuted() {
    return this.audio.isMuted();
  }
  toggleMute() {
    void this.audio.unlock().then(() => {
      this.decodePraiseBuffersOnce();
    });
    const muted = this.audio.toggleMute();
    if (muted) {
      this.stopPraiseVoice();
    } else if (!this.bgmStarted && this.loaded) {
      this.bgmStarted = true;
      this.audio.playBgm("bgm", { loop: true, volume: 1, fadeMs: 400 });
    }
    return muted;
  }
  stopPraiseVoice() {
    this.praisePlayToken += 1;
    const prevSrc = this.activePraiseSource;
    const prevGain = this.activePraiseGain;
    this.activePraiseSource = null;
    this.activePraiseGain = null;
    if (prevSrc && prevGain) {
      try {
        const ctx = prevGain.context;
        const now = ctx.currentTime;
        prevSrc.onended = null;
        prevGain.gain.cancelScheduledValues(now);
        prevGain.gain.setValueAtTime(prevGain.gain.value, now);
        prevGain.gain.linearRampToValueAtTime(1e-4, now + 0.015);
        prevSrc.stop(now + 0.018);
        const timerId = window.setTimeout(() => {
          this.disconnectTimers.delete(timerId);
          try {
            prevSrc.disconnect();
            prevGain.disconnect();
          } catch {
          }
        }, 30);
        this.disconnectTimers.add(timerId);
      } catch {
        try {
          prevSrc.stop();
          prevSrc.disconnect();
          prevGain.disconnect();
        } catch {
        }
      }
    }
    if (this.usedSpeechFallback && typeof window !== "undefined" && "speechSynthesis" in window) {
      this.usedSpeechFallback = false;
      try {
        window.speechSynthesis.cancel();
      } catch {
      }
    }
  }
  startVoiceBuffer(ctx, sfxGain, buf, token) {
    if (token !== this.praisePlayToken || this.audio.isMuted()) return;
    if (ctx.state === "suspended") {
      void ctx.resume();
    }
    const voiceBus = this.ensureVoiceBus(ctx, sfxGain);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const gain = ctx.createGain();
    const startAt = ctx.currentTime + 0.08;
    gain.gain.setValueAtTime(1e-4, startAt);
    gain.gain.linearRampToValueAtTime(1, startAt + 0.01);
    src.connect(gain);
    gain.connect(voiceBus);
    src.onended = () => {
      if (this.activePraiseSource === src) {
        this.activePraiseSource = null;
        this.activePraiseGain = null;
      }
      try {
        src.disconnect();
        gain.disconnect();
      } catch {
      }
    };
    this.activePraiseSource = src;
    this.activePraiseGain = gain;
    src.start(startAt);
  }
  /**
   * Speaks a motivating praise word ("Well", "Good", "Great", "Crazy", "Genius")
   * in a crisp, clear, encouraging male voice, smoothly fading out any prior utterance.
   */
  playPraiseVoice(word) {
    if (this.audio.isMuted()) return;
    this.stopPraiseVoice();
    const token = this.praisePlayToken;
    const key = word.trim().toLowerCase();
    const ctx = this.audio.context;
    const sfxGain = this.audio.sfxGain;
    const buf = this.praiseBuffers.get(key);
    if (ctx && sfxGain && buf) {
      this.startVoiceBuffer(ctx, sfxGain, buf, token);
      return;
    }
    if (ctx && sfxGain && (this.praiseRawBytes.has(key) || this.praiseDecodePromises.has(key))) {
      void this.decodeSinglePraise(key, ctx).then((decoded) => {
        if (decoded) {
          this.startVoiceBuffer(ctx, sfxGain, decoded, token);
        }
      });
      return;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        this.usedSpeechFallback = true;
        const utter = new SpeechSynthesisUtterance(`${word}!`);
        if (this.preferredMaleVoice) {
          utter.voice = this.preferredMaleVoice;
        }
        utter.lang = "en-US";
        utter.pitch = 0.96;
        utter.rate = 1;
        utter.volume = 0.95;
        window.speechSynthesis.speak(utter);
      } catch {
      }
    }
  }
  playPickup() {
    this.audio.playSfx("pickup", { volume: 0.62, rate: 1, jitter: 0.05 });
  }
  playPlace() {
    this.audio.playSfx("place", { volume: 0.78, rate: 1, jitter: 0.04 });
  }
  playInvalid() {
    this.audio.playSfx("invalid", { volume: 0.58, rate: 0.98, jitter: 0.04 });
  }
  dropClackTimers = [];
  clearDropClacks() {
    for (const id of this.dropClackTimers) {
      window.clearTimeout(id);
    }
    this.dropClackTimers.length = 0;
  }
  playLineDrop(linesCleared, combo, clearedBlockCount = 8) {
    this.clearDropClacks();
    const dropRate = 0.97 + Math.min(linesCleared, 4) * 0.03;
    this.audio.playSfx("woodDrop", { volume: 0.96, rate: dropRate, jitter: 0.035, minGapMs: 0 });
    const clackCount = Math.min(5, Math.max(3, Math.round(clearedBlockCount / 2.2)));
    const pitchOffsets = [1.09, 0.92, 1.16, 0.88, 1.04];
    for (let i = 0; i < clackCount; i++) {
      const delayMs = 42 + i * 44;
      const vol = Math.max(0.36, 0.76 - i * 0.09);
      const rate = pitchOffsets[i % pitchOffsets.length];
      const sfxKey = i % 3 === 1 ? "place" : "woodDrop";
      const timerId = window.setTimeout(() => {
        if (!this.audio.isMuted()) {
          this.audio.playSfx(sfxKey, { volume: vol, rate, jitter: 0.045, minGapMs: 0 });
        }
      }, delayMs);
      this.dropClackTimers.push(timerId);
    }
    const chimeRate = Math.min(1.4, 0.98 + (Math.max(1, combo) - 1) * 0.07 + (linesCleared - 1) * 0.04);
    this.audio.playSfx("chime", { volume: 0.22, rate: chimeRate, jitter: 0.02 });
  }
  playUnfreeze() {
    this.audio.playSfx("pickup", { volume: 0.46, rate: 1.24, jitter: 0.03 });
  }
  playClick() {
    this.audio.playSfx("click", { volume: 0.68, rate: 1, jitter: 0.04 });
  }
  playGameOver() {
    this.clearDropClacks();
    this.audio.playSfx("gameover", { volume: 0.76, rate: 1 });
  }
  suspend() {
    this.clearDropClacks();
    this.stopPraiseVoice();
    const ctx = this.audio.context;
    if (ctx && ctx.state === "running") {
      void ctx.suspend();
    }
  }
  resume() {
    const ctx = this.audio.context;
    if (ctx && ctx.state === "suspended" && !this.audio.isMuted()) {
      void ctx.resume();
    }
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.clearDropClacks();
    this.stopPraiseVoice();
    for (const id of this.disconnectTimers) {
      window.clearTimeout(id);
    }
    this.disconnectTimers.clear();
    if (this.voicesChangedHandler && typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.removeEventListener?.("voiceschanged", this.voicesChangedHandler);
      } catch {
      }
      this.voicesChangedHandler = null;
    }
    if (this.voiceCompressor) {
      try {
        this.voiceCompressor.disconnect();
      } catch {
      }
      this.voiceCompressor = null;
    }
    this.praiseRawBytes.clear();
    this.praiseBuffers.clear();
    this.praiseDecodePromises.clear();
    this.audio.dispose();
  }
};

// src/shapes.ts
var WOOD_COLORS = {
  gold: {
    id: "gold",
    hex: 16777215,
    emissiveHex: 2891792,
    clearcoat: 0.06,
    roughness: 0.78,
    metalness: 0
  }
};
var WOOD_COLOR_IDS = ["gold"];
function makeShape(id, tier, awkwardness, coords) {
  const minR = Math.min(...coords.map(([r]) => r));
  const minC = Math.min(...coords.map(([, c]) => c));
  const cells = coords.map(([r, c]) => ({ r: r - minR, c: c - minC }));
  const rows = Math.max(...cells.map((p) => p.r)) + 1;
  const cols = Math.max(...cells.map((p) => p.c)) + 1;
  return { id, tier, awkwardness, cells, rows, cols };
}
var ALL_SHAPES = [
  // --- TIER 0: Easy (1-4 small compact shapes) ---
  makeShape("dot_1", 0, 0, [[0, 0]]),
  makeShape("domino_h", 0, 0.12, [[0, 0], [0, 1]]),
  makeShape("domino_v", 0, 0.12, [[0, 0], [1, 0]]),
  makeShape("bar3_h", 0, 0.24, [[0, 0], [0, 1], [0, 2]]),
  makeShape("bar3_v", 0, 0.24, [[0, 0], [1, 0], [2, 0]]),
  makeShape("corner_tl", 0, 0.3, [[0, 0], [0, 1], [1, 0]]),
  makeShape("corner_tr", 0, 0.3, [[0, 0], [0, 1], [1, 1]]),
  makeShape("corner_bl", 0, 0.3, [[0, 0], [1, 0], [1, 1]]),
  makeShape("corner_br", 0, 0.3, [[0, 1], [1, 0], [1, 1]]),
  makeShape("sq_2x2", 0, 0.28, [[0, 0], [0, 1], [1, 0], [1, 1]]),
  // --- TIER 1: Medium (Tetrominoes & 2x3 blocks) ---
  makeShape("bar4_h", 1, 0.44, [[0, 0], [0, 1], [0, 2], [0, 3]]),
  makeShape("bar4_v", 1, 0.44, [[0, 0], [1, 0], [2, 0], [3, 0]]),
  makeShape("L_0", 1, 0.5, [[0, 0], [1, 0], [2, 0], [2, 1]]),
  makeShape("L_90", 1, 0.5, [[0, 0], [0, 1], [0, 2], [1, 0]]),
  makeShape("L_180", 1, 0.5, [[0, 0], [0, 1], [1, 1], [2, 1]]),
  makeShape("L_270", 1, 0.5, [[0, 2], [1, 0], [1, 1], [1, 2]]),
  makeShape("J_0", 1, 0.5, [[0, 1], [1, 1], [2, 0], [2, 1]]),
  makeShape("J_90", 1, 0.5, [[0, 0], [1, 0], [1, 1], [1, 2]]),
  makeShape("J_180", 1, 0.5, [[0, 0], [0, 1], [1, 0], [2, 0]]),
  makeShape("J_270", 1, 0.5, [[0, 0], [0, 1], [0, 2], [1, 2]]),
  makeShape("T_0", 1, 0.56, [[0, 0], [0, 1], [0, 2], [1, 1]]),
  makeShape("T_90", 1, 0.56, [[0, 1], [1, 0], [1, 1], [2, 1]]),
  makeShape("T_180", 1, 0.56, [[0, 1], [1, 0], [1, 1], [1, 2]]),
  makeShape("T_270", 1, 0.56, [[0, 0], [1, 0], [1, 1], [2, 0]]),
  makeShape("S_h", 1, 0.68, [[0, 1], [0, 2], [1, 0], [1, 1]]),
  makeShape("S_v", 1, 0.68, [[0, 0], [1, 0], [1, 1], [2, 1]]),
  makeShape("Z_h", 1, 0.68, [[0, 0], [0, 1], [1, 1], [1, 2]]),
  makeShape("Z_v", 1, 0.68, [[0, 1], [1, 0], [1, 1], [2, 0]]),
  makeShape("rect_2x3", 1, 0.72, [[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [1, 2]]),
  makeShape("rect_3x2", 1, 0.72, [[0, 0], [0, 1], [1, 0], [1, 1], [2, 0], [2, 1]]),
  // --- TIER 2: Hard (Pentominoes, Big L, 3x3 Square, 5-bars) ---
  makeShape("bar5_h", 2, 0.78, [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4]]),
  makeShape("bar5_v", 2, 0.78, [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0]]),
  makeShape("bigL_tl", 2, 0.85, [[0, 0], [0, 1], [0, 2], [1, 0], [2, 0]]),
  makeShape("bigL_tr", 2, 0.85, [[0, 0], [0, 1], [0, 2], [1, 2], [2, 2]]),
  makeShape("bigL_bl", 2, 0.85, [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2]]),
  makeShape("bigL_br", 2, 0.85, [[0, 2], [1, 2], [2, 0], [2, 1], [2, 2]]),
  makeShape("plus_5", 2, 0.92, [[0, 1], [1, 0], [1, 1], [1, 2], [2, 1]]),
  makeShape("U_0", 2, 0.92, [[0, 0], [0, 2], [1, 0], [1, 1], [1, 2]]),
  makeShape("U_180", 2, 0.92, [[0, 0], [0, 1], [0, 2], [1, 0], [1, 2]]),
  makeShape("T_big", 2, 0.88, [[0, 0], [0, 1], [0, 2], [1, 1], [2, 1]]),
  makeShape("W_stair", 2, 0.95, [[0, 0], [1, 0], [1, 1], [2, 1], [2, 2]]),
  makeShape("sq_3x3", 2, 1, [
    [0, 0],
    [0, 1],
    [0, 2],
    [1, 0],
    [1, 1],
    [1, 2],
    [2, 0],
    [2, 1],
    [2, 2]
  ])
];
var TIER_0 = ALL_SHAPES.filter((s) => s.tier === 0);
var TIER_1 = ALL_SHAPES.filter((s) => s.tier === 1);
var TIER_2 = ALL_SHAPES.filter((s) => s.tier === 2);
function pickRandomColor(rng = Math.random) {
  return WOOD_COLOR_IDS[Math.floor(rng() * WOOD_COLOR_IDS.length)];
}

// src/boardLogic.ts
var GRID_SIZE = 8;
function createEmptyGrid() {
  return Array.from(
    { length: GRID_SIZE },
    () => Array.from({ length: GRID_SIZE }, () => null)
  );
}
function cloneGrid(grid) {
  return grid.map((row) => row.slice());
}
function canPlaceShape(grid, shape, originRow, originCol) {
  for (const cell of shape.cells) {
    const r = originRow + cell.r;
    const c = originCol + cell.c;
    if (r < 0 || r >= GRID_SIZE || c < 0 || c >= GRID_SIZE) {
      return false;
    }
    if (grid[r][c] !== null) {
      return false;
    }
  }
  return true;
}
function canShapeFitAnywhere(grid, shape) {
  const maxR = GRID_SIZE - shape.rows;
  const maxC = GRID_SIZE - shape.cols;
  for (let r = 0; r <= maxR; r++) {
    for (let c = 0; c <= maxC; c++) {
      if (canPlaceShape(grid, shape, r, c)) {
        return true;
      }
    }
  }
  return false;
}
function countValidPlacements(grid, shape) {
  let count = 0;
  const maxR = GRID_SIZE - shape.rows;
  const maxC = GRID_SIZE - shape.cols;
  for (let r = 0; r <= maxR; r++) {
    for (let c = 0; c <= maxC; c++) {
      if (canPlaceShape(grid, shape, r, c)) {
        count++;
      }
    }
  }
  return count;
}
function findFirstValidPlacement(grid, shape) {
  const maxR = GRID_SIZE - shape.rows;
  const maxC = GRID_SIZE - shape.cols;
  for (let r = 0; r <= maxR; r++) {
    for (let c = 0; c <= maxC; c++) {
      if (canPlaceShape(grid, shape, r, c)) {
        return { r, c };
      }
    }
  }
  return null;
}
function updateTrayFrozenStates(grid, tray) {
  const newlyFrozen = [];
  const newlyUnfrozen = [];
  let anyPlayable = false;
  for (const piece of tray) {
    if (piece.placed) {
      piece.frozen = false;
      continue;
    }
    const canFit = canShapeFitAnywhere(grid, piece.shape);
    const nextFrozen = !canFit;
    if (nextFrozen && !piece.frozen) {
      newlyFrozen.push(piece.slotIndex);
    } else if (!nextFrozen && piece.frozen) {
      newlyUnfrozen.push(piece.slotIndex);
    }
    piece.frozen = nextFrozen;
    if (!nextFrozen) {
      anyPlayable = true;
    }
  }
  return { newlyFrozen, newlyUnfrozen, anyPlayable };
}
function countOccupiedCells(grid) {
  let count = 0;
  for (let r = 0; r < GRID_SIZE; r++) {
    for (let c = 0; c < GRID_SIZE; c++) {
      if (grid[r][c] !== null) count++;
    }
  }
  return count;
}
var _previewRows = [];
var _previewCols = [];
var _placedMask = new Uint8Array(GRID_SIZE * GRID_SIZE);
var _clearMask = new Uint8Array(GRID_SIZE * GRID_SIZE);
function findBestValidPlacementInto(grid, shape, floatR, floatC, out, maxRadius = 0.68) {
  const baseR = Math.round(floatR);
  const baseC = Math.round(floatC);
  if (canPlaceShape(grid, shape, baseR, baseC)) {
    out.r = baseR;
    out.c = baseC;
    return true;
  }
  let bestR = -1;
  let bestC = -1;
  let bestDistSq = maxRadius * maxRadius;
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (dr === 0 && dc === 0) continue;
      const r = baseR + dr;
      const c = baseC + dc;
      const distSq = (r - floatR) * (r - floatR) + (c - floatC) * (c - floatC);
      if (distSq < bestDistSq && canPlaceShape(grid, shape, r, c)) {
        bestDistSq = distSq;
        bestR = r;
        bestC = c;
      }
    }
  }
  if (bestR >= 0) {
    out.r = bestR;
    out.c = bestC;
    return true;
  }
  return false;
}
function previewCompletedLines(grid, shape, originRow, originCol) {
  _placedMask.fill(0);
  for (let i = 0; i < shape.cells.length; i++) {
    const cell = shape.cells[i];
    const r = originRow + cell.r;
    const c = originCol + cell.c;
    if (r >= 0 && r < GRID_SIZE && c >= 0 && c < GRID_SIZE) {
      _placedMask[r * GRID_SIZE + c] = 1;
    }
  }
  _previewRows.length = 0;
  _previewCols.length = 0;
  for (let r = 0; r < GRID_SIZE; r++) {
    let full = true;
    const rowOff = r * GRID_SIZE;
    for (let c = 0; c < GRID_SIZE; c++) {
      if (grid[r][c] === null && _placedMask[rowOff + c] === 0) {
        full = false;
        break;
      }
    }
    if (full) _previewRows.push(r);
  }
  for (let c = 0; c < GRID_SIZE; c++) {
    let full = true;
    for (let r = 0; r < GRID_SIZE; r++) {
      if (grid[r][c] === null && _placedMask[r * GRID_SIZE + c] === 0) {
        full = false;
        break;
      }
    }
    if (full) _previewCols.push(c);
  }
  return { rows: _previewRows, cols: _previewCols };
}
function commitPlacement(grid, shape, colorId, originRow, originCol) {
  const placedCells = [];
  for (let i = 0; i < shape.cells.length; i++) {
    const cell = shape.cells[i];
    const r = originRow + cell.r;
    const c = originCol + cell.c;
    grid[r][c] = { colorId };
    placedCells.push({ r, c });
  }
  const clearedRows = [];
  const clearedCols = [];
  for (let r = 0; r < GRID_SIZE; r++) {
    let full = true;
    const row = grid[r];
    for (let c = 0; c < GRID_SIZE; c++) {
      if (row[c] === null) {
        full = false;
        break;
      }
    }
    if (full) clearedRows.push(r);
  }
  for (let c = 0; c < GRID_SIZE; c++) {
    let full = true;
    for (let r = 0; r < GRID_SIZE; r++) {
      if (grid[r][c] === null) {
        full = false;
        break;
      }
    }
    if (full) clearedCols.push(c);
  }
  const clearedCells = [];
  if (clearedRows.length > 0 || clearedCols.length > 0) {
    _clearMask.fill(0);
    for (let i = 0; i < clearedRows.length; i++) {
      const r = clearedRows[i];
      const rowOff = r * GRID_SIZE;
      const row = grid[r];
      for (let c = 0; c < GRID_SIZE; c++) {
        const idx = rowOff + c;
        if (_clearMask[idx] === 0) {
          const cell = row[c];
          if (cell) {
            _clearMask[idx] = 1;
            clearedCells.push({ r, c, colorId: cell.colorId });
          }
        }
      }
    }
    for (let i = 0; i < clearedCols.length; i++) {
      const c = clearedCols[i];
      for (let r = 0; r < GRID_SIZE; r++) {
        const idx = r * GRID_SIZE + c;
        if (_clearMask[idx] === 0) {
          const cell = grid[r][c];
          if (cell) {
            _clearMask[idx] = 1;
            clearedCells.push({ r, c, colorId: cell.colorId });
          }
        }
      }
    }
    for (let i = 0; i < clearedCells.length; i++) {
      const cell = clearedCells[i];
      grid[cell.r][cell.c] = null;
    }
  }
  const pointsEarned = clearedCells.length;
  return {
    placedCells,
    clearedRows,
    clearedCols,
    clearedCells,
    pointsEarned
  };
}

// src/difficultyDirector.ts
var PROBE_SHAPE_IDS = /* @__PURE__ */ new Set([
  "sq_2x2",
  "bar3_h",
  "bar3_v",
  "bar4_h",
  "bar4_v",
  "L_0",
  "T_0",
  "sq_3x3"
]);
var OPENING_EXCLUDED_IDS = /* @__PURE__ */ new Set([
  "sq_3x3",
  "W_stair",
  "plus_5",
  "U_0",
  "U_180",
  "T_big",
  "bigL_tl",
  "bigL_tr",
  "bigL_bl",
  "bigL_br"
]);
var DOPAMINE_WAVE = [-0.04, 0.05, 0.09, -0.1];
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
var _rowCounts = new Int8Array(GRID_SIZE);
var _colCounts = new Int8Array(GRID_SIZE);
function evaluateShapesOnGrid(grid) {
  _rowCounts.fill(0);
  _colCounts.fill(0);
  for (let r = 0; r < GRID_SIZE; r++) {
    const row = grid[r];
    for (let c = 0; c < GRID_SIZE; c++) {
      if (row[c] !== null) {
        _rowCounts[r]++;
        _colCounts[c]++;
      }
    }
  }
  const rowCounts = _rowCounts;
  const colCounts = _colCounts;
  const evals = [];
  for (let sIdx = 0; sIdx < ALL_SHAPES.length; sIdx++) {
    const shape = ALL_SHAPES[sIdx];
    const maxR = GRID_SIZE - shape.rows;
    const maxC = GRID_SIZE - shape.cols;
    let validCount = 0;
    let maxLinesCleared = 0;
    let bestClearPos = null;
    let bestClearScore = -1e9;
    let bestSetupPos = null;
    let bestSetupScore = -1e9;
    for (let r = 0; r <= maxR; r++) {
      for (let c = 0; c <= maxC; c++) {
        if (!canPlaceShape(grid, shape, r, c)) continue;
        validCount++;
        const preview = previewCompletedLines(grid, shape, r, c);
        const lines = preview.rows.length + preview.cols.length;
        let lineAffinity = 0;
        let adjacentNeighbors = 0;
        for (let i = 0; i < shape.cells.length; i++) {
          const cr = r + shape.cells[i].r;
          const cc = c + shape.cells[i].c;
          const rFill = rowCounts[cr];
          const cFill = colCounts[cc];
          if (rFill >= 4) lineAffinity += (rFill - 3) * 2.2;
          if (cFill >= 4) lineAffinity += (cFill - 3) * 2.2;
          if (cr === 0 || grid[cr - 1][cc] !== null) adjacentNeighbors++;
          if (cr === GRID_SIZE - 1 || grid[cr + 1][cc] !== null) adjacentNeighbors++;
          if (cc === 0 || grid[cr][cc - 1] !== null) adjacentNeighbors++;
          if (cc === GRID_SIZE - 1 || grid[cr][cc + 1] !== null) adjacentNeighbors++;
        }
        const snugness = adjacentNeighbors / (shape.cells.length * 4);
        const setupScore = lineAffinity + snugness * 6 + shape.cells.length * 0.4;
        if (lines > 0) {
          const clearScore = lines * 40 + setupScore;
          if (lines > maxLinesCleared || lines === maxLinesCleared && clearScore > bestClearScore) {
            maxLinesCleared = lines;
            bestClearScore = clearScore;
            bestClearPos = { r, c };
          }
        }
        if (setupScore > bestSetupScore) {
          bestSetupScore = setupScore;
          bestSetupPos = { r, c };
        }
      }
    }
    evals.push({
      shape,
      validCount,
      maxLinesCleared,
      bestClearPos,
      bestClearScore,
      bestSetupPos,
      bestSetupScore
    });
  }
  return evals;
}
function pickWeighted(items, rng) {
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    if (items[i].weight > 0) total += items[i].weight;
  }
  if (total <= 0) return items.length > 0 ? items[0].item : null;
  let roll = rng() * total;
  for (let i = 0; i < items.length; i++) {
    const w = items[i].weight;
    if (w <= 0) continue;
    roll -= w;
    if (roll <= 0) return items[i].item;
  }
  return items[items.length - 1].item;
}
var DifficultyDirector = class {
  // Per-run telemetry
  traysSpawned = 0;
  placements = 0;
  totalClears = 0;
  totalLinesCleared = 0;
  winStreak = 0;
  bestWinStreak = 0;
  movesWithoutClear = 0;
  traysWithoutClear = 0;
  recentClears = [];
  // rolling window of last 6 placements (1 = clear, 0 = none)
  reliefCooldown = 0;
  dotCooldown = 0;
  // Cross-run adaptive memory
  consecutiveLosses = 0;
  recentAvgClears = 6;
  hydrateProfile(profile) {
    if (!profile) return;
    if (typeof profile.consecutiveLosses === "number" && Number.isFinite(profile.consecutiveLosses)) {
      this.consecutiveLosses = clamp(Math.floor(profile.consecutiveLosses), 0, 4);
    }
    if (typeof profile.recentAvgClears === "number" && Number.isFinite(profile.recentAvgClears)) {
      this.recentAvgClears = clamp(profile.recentAvgClears, 0, 40);
    }
  }
  exportProfile() {
    return {
      consecutiveLosses: this.consecutiveLosses,
      recentAvgClears: Number(this.recentAvgClears.toFixed(2))
    };
  }
  onNewGame() {
    this.traysSpawned = 0;
    this.placements = 0;
    this.totalClears = 0;
    this.totalLinesCleared = 0;
    this.winStreak = 0;
    this.bestWinStreak = 0;
    this.movesWithoutClear = 0;
    this.traysWithoutClear = 0;
    this.recentClears = [];
    this.reliefCooldown = 0;
    this.dotCooldown = 0;
  }
  /**
   * Call after each piece placement. Returns true if cross-run profile changed and should be saved.
   */
  onPlacement(linesCleared) {
    this.placements++;
    this.recentClears.push(linesCleared > 0 ? 1 : 0);
    if (this.recentClears.length > 6) {
      this.recentClears.shift();
    }
    let profileChanged = false;
    if (linesCleared > 0) {
      this.totalClears++;
      this.totalLinesCleared += linesCleared;
      this.winStreak++;
      if (this.winStreak > this.bestWinStreak) {
        this.bestWinStreak = this.winStreak;
      }
      this.movesWithoutClear = 0;
      this.traysWithoutClear = 0;
      if (this.consecutiveLosses > 0 && (this.totalClears >= 8 || this.winStreak >= 3)) {
        this.consecutiveLosses = 0;
        profileChanged = true;
      }
    } else {
      this.winStreak = 0;
      this.movesWithoutClear++;
    }
    return profileChanged;
  }
  /**
   * Call when a run ends in Game Over to update cross-run loss relief state.
   */
  onGameOver() {
    this.recentAvgClears = this.recentAvgClears * 0.65 + this.totalClears * 0.35;
    if (this.totalClears < 7) {
      this.consecutiveLosses = clamp(this.consecutiveLosses + 1, 0, 4);
    } else if (this.totalClears >= 10) {
      this.consecutiveLosses = 0;
    } else {
      this.consecutiveLosses = Math.max(0, this.consecutiveLosses - 1);
    }
    return this.exportProfile();
  }
  /**
   * Computes the live adaptive difficulty snapshot from current run state and optional grid.
   */
  getSnapshot(grid) {
    const occupied = grid ? countOccupiedCells(grid) : 0;
    const occupancyRatio = occupied / (GRID_SIZE * GRID_SIZE);
    const linearProgress = this.traysSpawned * 0.032 + this.totalClears * 0.028;
    const baseDifficulty = clamp(0.05 + 0.82 * (1 - Math.exp(-linearProgress * 1.35)), 0.05, 0.87);
    let streakPressure = 0;
    if (this.winStreak === 1) {
      streakPressure += 0.03;
    } else if (this.winStreak === 2) {
      streakPressure += 0.12;
    } else if (this.winStreak === 3) {
      streakPressure += 0.22;
    } else if (this.winStreak >= 4) {
      streakPressure += 0.31 + Math.min(0.12, (this.winStreak - 4) * 0.04);
    }
    const recentClearCount = this.recentClears.reduce((acc, v) => acc + v, 0);
    if (recentClearCount >= 3) {
      streakPressure += (recentClearCount - 2) * 0.045;
    }
    if (this.traysSpawned >= 3 && occupancyRatio < 0.3 && recentClearCount >= 2) {
      streakPressure += 0.07;
    }
    streakPressure = clamp(streakPressure, 0, 0.45);
    let reliefRaw = 0;
    if (this.movesWithoutClear >= 4) {
      reliefRaw += clamp((this.movesWithoutClear - 3) * 0.12, 0, 0.52);
    }
    if (this.traysWithoutClear >= 2) {
      reliefRaw += 0.14;
    }
    if (occupancyRatio >= 0.48) {
      reliefRaw += clamp((occupancyRatio - 0.48) * 1.65, 0, 0.45);
    }
    if (occupancyRatio >= 0.66) {
      reliefRaw += clamp((occupancyRatio - 0.66) * 2.2, 0, 0.35);
    }
    if (grid && occupied >= 26) {
      let fittingProbes = 0;
      let totalProbes = 0;
      for (let i = 0; i < ALL_SHAPES.length; i++) {
        const s = ALL_SHAPES[i];
        if (!PROBE_SHAPE_IDS.has(s.id)) continue;
        totalProbes++;
        let fits = false;
        const maxR = GRID_SIZE - s.rows;
        const maxC = GRID_SIZE - s.cols;
        outer: for (let r = 0; r <= maxR; r++) {
          for (let c = 0; c <= maxC; c++) {
            if (canPlaceShape(grid, s, r, c)) {
              fits = true;
              break outer;
            }
          }
        }
        if (fits) fittingProbes++;
      }
      const mobility = totalProbes > 0 ? fittingProbes / totalProbes : 1;
      if (mobility <= 0.35) {
        reliefRaw += (0.35 - mobility) * 0.85;
      }
    }
    if (this.consecutiveLosses > 0) {
      const earlyFactor = clamp(1 - this.traysSpawned * 0.08, 0.35, 1);
      reliefRaw += this.consecutiveLosses * 0.13 * earlyFactor;
    }
    if (this.winStreak >= 2 && occupancyRatio < 0.72) {
      reliefRaw *= 0.25;
    }
    if (this.reliefCooldown > 0 && occupancyRatio < 0.68) {
      reliefRaw *= 0.65;
    }
    const reliefStrength = clamp(reliefRaw, 0, 1);
    let flowWave = 0;
    if (this.traysSpawned >= 2) {
      const waveVal = DOPAMINE_WAVE[(this.traysSpawned - 2) % DOPAMINE_WAVE.length];
      flowWave = reliefStrength >= 0.45 && waveVal > 0 ? 0 : waveVal;
    }
    const effectiveDifficulty = clamp(
      baseDifficulty + streakPressure - reliefStrength * 0.58 + flowWave,
      0.02,
      1
    );
    let phase = "flow";
    if (this.traysSpawned < 2 && this.consecutiveLosses < 2) {
      phase = "opening";
    } else if (occupancyRatio >= 0.64 && reliefStrength >= 0.52) {
      phase = "clutch";
    } else if (reliefStrength >= 0.36) {
      phase = "relief";
    } else if (streakPressure >= 0.14) {
      phase = "escalation";
    }
    return {
      effectiveDifficulty: Number(effectiveDifficulty.toFixed(3)),
      difficultyLevel: Number((effectiveDifficulty * 14).toFixed(1)),
      phase,
      baseDifficulty: Number(baseDifficulty.toFixed(3)),
      streakPressure: Number(streakPressure.toFixed(3)),
      reliefStrength: Number(reliefStrength.toFixed(3)),
      flowWave: Number(flowWave.toFixed(3)),
      winStreak: this.winStreak,
      movesWithoutClear: this.movesWithoutClear,
      consecutiveLosses: this.consecutiveLosses,
      traysSpawned: this.traysSpawned
    };
  }
  /**
   * Spawns a 3-piece tray using board-aware exact-fit analysis, win-streak escalation,
   * struggle/loss relief, and dopamine flow pacing.
   */
  spawnTray(grid, rng = Math.random) {
    const snap = this.getSnapshot(grid);
    const occupied = countOccupiedCells(grid);
    const waveIndex = this.traysSpawned >= 2 ? (this.traysSpawned - 2) % DOPAMINE_WAVE.length : -1;
    const isPayoffWave = waveIndex === 3 && snap.phase !== "escalation";
    const chosenShapes = [];
    const usedIds = /* @__PURE__ */ new Set();
    let simGrid = cloneGrid(grid);
    const pickNextSlot = (slotIdx) => {
      const evals = evaluateShapesOnGrid(simGrid);
      const fitting = evals.filter((e) => e.validCount > 0);
      if (fitting.length === 0) {
        const fallback = this.pickGeneralShape(evals, snap, usedIds, rng);
        return fallback;
      }
      let selectedEval = null;
      if (snap.phase === "clutch" || snap.phase === "relief") {
        selectedEval = this.pickReliefSlot(fitting, snap, slotIdx, usedIds, rng);
      } else if (snap.phase === "escalation") {
        selectedEval = this.pickEscalationSlot(evals, fitting, snap, slotIdx, occupied, usedIds, rng);
      } else if (snap.phase === "opening") {
        selectedEval = this.pickOpeningSlot(fitting, this.traysSpawned, slotIdx, usedIds, rng);
      } else {
        selectedEval = this.pickFlowSlot(fitting, snap, slotIdx, isPayoffWave, usedIds, rng);
      }
      const finalEval = selectedEval ?? fitting[Math.floor(rng() * fitting.length)];
      const simPos = finalEval.bestClearPos ?? finalEval.bestSetupPos;
      if (simPos && canPlaceShape(simGrid, finalEval.shape, simPos.r, simPos.c)) {
        commitPlacement(simGrid, finalEval.shape, "gold", simPos.r, simPos.c);
      }
      return finalEval.shape;
    };
    for (let i = 0; i < 3; i++) {
      const shape = pickNextSlot(i);
      chosenShapes.push(shape);
      usedIds.add(shape.id);
    }
    const anyFitsInitial = chosenShapes.some((s) => {
      const maxR = GRID_SIZE - s.rows;
      const maxC = GRID_SIZE - s.cols;
      for (let r = 0; r <= maxR; r++) {
        for (let c = 0; c <= maxC; c++) {
          if (canPlaceShape(grid, s, r, c)) return true;
        }
      }
      return false;
    });
    const allowEarnedDeadlock = snap.phase === "escalation" && occupied >= 52;
    if (!anyFitsInitial && !allowEarnedDeadlock) {
      const realEvals = evaluateShapesOnGrid(grid).filter((e) => e.validCount > 0);
      if (realEvals.length > 0) {
        realEvals.sort((a, b) => {
          if (b.maxLinesCleared !== a.maxLinesCleared) return b.maxLinesCleared - a.maxLinesCleared;
          return b.bestSetupScore - a.bestSetupScore;
        });
        const rescuePool = realEvals.slice(0, Math.min(4, realEvals.length));
        const rescue = rescuePool[Math.floor(rng() * rescuePool.length)];
        chosenShapes[1] = rescue.shape;
      }
    }
    for (let i = chosenShapes.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = chosenShapes[i];
      chosenShapes[i] = chosenShapes[j];
      chosenShapes[j] = tmp;
    }
    this.traysSpawned++;
    if (this.movesWithoutClear >= 3) {
      this.traysWithoutClear++;
    }
    if (snap.phase === "clutch" || snap.phase === "relief") {
      this.reliefCooldown = 1;
    } else if (this.reliefCooldown > 0) {
      this.reliefCooldown--;
    }
    if (chosenShapes.some((s) => s.id === "dot_1")) {
      this.dotCooldown = 2;
    } else if (this.dotCooldown > 0) {
      this.dotCooldown--;
    }
    return chosenShapes.map((shape, slotIndex) => ({
      slotIndex,
      shape,
      colorId: pickRandomColor(rng),
      placed: false,
      frozen: false
    }));
  }
  /**
   * Relief / Clutch Mode:
   * Analyses the 8x8 board to offer exact-fit pieces that complete near-full rows/cols
   * or cleanly unlock tight pockets for a satisfying comeback clear.
   */
  pickReliefSlot(fitting, snap, slotIdx, usedIds, rng) {
    const candidates = fitting.filter((e) => !usedIds.has(e.shape.id));
    const pool = candidates.length > 0 ? candidates : fitting;
    const wantExactClear = slotIdx === 0 || slotIdx === 1 && snap.reliefStrength >= 0.58;
    if (wantExactClear) {
      const clearers = pool.filter((e) => e.maxLinesCleared > 0);
      if (clearers.length > 0) {
        const weighted2 = clearers.map((e) => {
          let w = 10 + e.maxLinesCleared * 22 + Math.max(0, e.bestClearScore * 0.08);
          if (e.shape.id === "dot_1") {
            w *= snap.reliefStrength >= 0.78 ? 1 : this.dotCooldown > 0 ? 0.18 : 0.45;
          } else if (e.shape.cells.length >= 2 && e.shape.cells.length <= 4) {
            w *= 1.35;
          }
          return { item: e, weight: w };
        });
        const picked2 = pickWeighted(weighted2, rng);
        if (picked2) return picked2;
      }
      const sortedSetup = [...pool].sort((a, b) => b.bestSetupScore - a.bestSetupScore);
      const topSetup = sortedSetup.slice(0, Math.min(6, sortedSetup.length));
      const weighted = topSetup.map((e, idx) => {
        let w = (topSetup.length - idx) * 4 + Math.max(1, e.bestSetupScore * 0.25);
        if (e.shape.tier === 0) w *= 1.5;
        if (e.shape.tier === 2) w *= 0.25;
        if (e.shape.id === "dot_1" && this.dotCooldown > 0 && snap.reliefStrength < 0.75) {
          w *= 0.25;
        }
        return { item: e, weight: w };
      });
      const picked = pickWeighted(weighted, rng);
      if (picked) return picked;
    }
    return this.pickDifficultyMatched(pool, Math.max(0.05, snap.effectiveDifficulty * 0.75), rng, true);
  }
  /**
   * Win-Streak Escalation Mode:
   * Ramps up awkward, larger Tier 1 & Tier 2 shapes and reduces easy freebies
   * so maintaining a hot burst streak feels genuinely challenging and earned.
   */
  pickEscalationSlot(allEvals, fitting, snap, slotIdx, occupied, usedIds, rng) {
    const basePool = (slotIdx === 2 && occupied < 36 ? allEvals : fitting).filter(
      (e) => !usedIds.has(e.shape.id)
    );
    const pool = basePool.length > 0 ? basePool : fitting;
    const targetAwkward = clamp(0.45 + snap.effectiveDifficulty * 0.48 + snap.streakPressure * 0.25, 0.45, 0.96);
    const weighted = pool.map((e) => {
      const dist = Math.abs(e.shape.awkwardness - targetAwkward);
      let w = Math.exp(-dist * dist * 5.5);
      if (e.shape.tier === 2) w *= 1.55 + snap.streakPressure * 1.4;
      else if (e.shape.tier === 1) w *= 1.15;
      else w *= 0.28;
      if (e.shape.id === "dot_1") w *= 0.04;
      else if (e.shape.cells.length === 2) w *= 0.18;
      if (snap.winStreak >= 3 && e.maxLinesCleared > 0 && e.validCount > 10) {
        w *= 0.42;
      }
      if (e.validCount >= 1 && e.validCount <= 14) {
        w *= 1.25;
      }
      return { item: e, weight: Math.max(1e-3, w) };
    });
    return pickWeighted(weighted, rng) ?? pool[0];
  }
  /**
   * Opening Mode (Trays 0–1):
   * Smooth, inviting start that avoids brutal Tier 2 shapes and gives the player
   * a quick, clean early clear on Tray 1 to spark immediate momentum.
   */
  pickOpeningSlot(fitting, trayIdx, slotIdx, usedIds, rng) {
    let pool = fitting.filter((e) => !usedIds.has(e.shape.id) && !OPENING_EXCLUDED_IDS.has(e.shape.id));
    if (pool.length === 0) pool = fitting;
    if (trayIdx === 1 && slotIdx === 0) {
      const clearers = pool.filter((e) => e.maxLinesCleared > 0 && e.shape.id !== "dot_1");
      if (clearers.length > 0 && rng() < 0.72) {
        return clearers[Math.floor(rng() * clearers.length)];
      }
    }
    const targetDiff = trayIdx === 0 ? 0.22 : 0.34;
    return this.pickDifficultyMatched(pool, targetDiff, rng, false);
  }
  /**
   * Flow Mode (Balanced Medium Progression + Dopamine Sawtooth Wave):
   * Matches effectiveDifficulty while delivering subtle payoff opportunities on wave phase 3.
   */
  pickFlowSlot(fitting, snap, slotIdx, isPayoffWave, usedIds, rng) {
    const candidates = fitting.filter((e) => !usedIds.has(e.shape.id));
    const pool = candidates.length > 0 ? candidates : fitting;
    if (isPayoffWave && slotIdx === 0 && rng() < 0.62) {
      const clearers = pool.filter((e) => e.maxLinesCleared > 0 && e.shape.id !== "dot_1");
      if (clearers.length > 0) {
        const weighted = clearers.map((e) => ({
          item: e,
          weight: 5 + e.maxLinesCleared * 8 + (1 - Math.abs(e.shape.awkwardness - snap.effectiveDifficulty)) * 6
        }));
        const picked = pickWeighted(weighted, rng);
        if (picked) return picked;
      }
    }
    return this.pickDifficultyMatched(pool, snap.effectiveDifficulty, rng, false);
  }
  /**
   * Picks a shape whose intrinsic awkwardness/tier matches `targetDifficulty ∈ [0, 1]`.
   */
  pickDifficultyMatched(pool, targetDifficulty, rng, preferHelpful) {
    const weighted = pool.map((e) => {
      const dist = Math.abs(e.shape.awkwardness - targetDifficulty);
      let w = Math.exp(-dist * dist * 4.8);
      if (e.shape.id === "dot_1") {
        if (this.dotCooldown > 0) w *= 0.12;
        else if (targetDifficulty > 0.35) w *= 0.22;
        else w *= 0.45;
      }
      if (preferHelpful) {
        if (e.maxLinesCleared > 0) w *= 1.45;
        if (e.bestSetupScore > 8) w *= 1.2;
      }
      return { item: e, weight: Math.max(2e-3, w) };
    });
    return pickWeighted(weighted, rng) ?? pool[0];
  }
  pickGeneralShape(evals, snap, usedIds, rng) {
    const pool = evals.filter((e) => !usedIds.has(e.shape.id));
    return this.pickDifficultyMatched(pool.length > 0 ? pool : evals, snap.effectiveDifficulty, rng, false).shape;
  }
};

// src/sceneManager.ts
import * as THREE3 from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

// src/shaderWarmup.ts
import * as THREE from "three";
async function warmupShaders({
  renderer,
  scene,
  camera,
  deferredObjects = [],
  textures = []
}) {
  const savedState = [];
  const liveVisibleLights = /* @__PURE__ */ new Set();
  scene.traverseVisible((obj) => {
    if (obj instanceof THREE.Light) liveVisibleLights.add(obj);
  });
  const stagingGroup = new THREE.Group();
  stagingGroup.name = "_ShaderWarmupStaging";
  for (const obj of deferredObjects) {
    if (!obj.parent) stagingGroup.add(obj);
  }
  if (stagingGroup.children.length > 0) scene.add(stagingGroup);
  try {
    scene.traverse((obj) => {
      if (obj instanceof THREE.Light) {
        if (obj.visible && !liveVisibleLights.has(obj)) {
          savedState.push({
            obj,
            visible: obj.visible,
            frustumCulled: obj.frustumCulled
          });
          obj.visible = false;
        }
        return;
      }
      if (obj instanceof THREE.Camera) return;
      if (!obj.visible || obj.frustumCulled) {
        savedState.push({
          obj,
          visible: obj.visible,
          frustumCulled: obj.frustumCulled
        });
        obj.visible = true;
        obj.frustumCulled = false;
      }
    });
    for (const tex of textures) renderer.initTexture(tex);
    await renderer.compileAsync(scene, camera);
    renderer.render(scene, camera);
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  } finally {
    for (const entry of savedState) {
      entry.obj.visible = entry.visible;
      entry.obj.frustumCulled = entry.frustumCulled;
    }
    if (stagingGroup.parent) {
      for (const child of [...stagingGroup.children]) stagingGroup.remove(child);
      scene.remove(stagingGroup);
    }
  }
}

// src/vfx.ts
import * as THREE2 from "three";
var MAX_FALLING_BLOCKS = 64;
var MAX_DUST = 80;
var MAX_FLASH_STRIPS = 8;
var BlastVfxSystem = class {
  group = new THREE2.Group();
  fallingBlockMesh;
  fallingBlocks = [];
  fallingBlockCursor = 0;
  dustMesh;
  dustTex;
  dustGeo;
  dustMat;
  stripGeo;
  dust = [];
  dustCursor = 0;
  flashStrips = [];
  activeFallingCount = 0;
  activeDustCount = 0;
  activeStripCount = 0;
  dummy = new THREE2.Object3D();
  zeroMatrix = new THREE2.Matrix4().makeScale(0, 0, 0);
  tmpColor = new THREE2.Color();
  tmpVec3 = new THREE2.Vector3();
  dustPerCell = 2;
  constructor(cubeGeometry, goldBlockMaterial) {
    this.group.name = "LineDropVfxGroup";
    const zeroMatrix = this.zeroMatrix;
    this.fallingBlockMesh = new THREE2.InstancedMesh(
      cubeGeometry,
      goldBlockMaterial,
      MAX_FALLING_BLOCKS
    );
    this.fallingBlockMesh.castShadow = false;
    this.fallingBlockMesh.receiveShadow = false;
    this.fallingBlockMesh.frustumCulled = false;
    for (let i = 0; i < MAX_FALLING_BLOCKS; i++) {
      this.fallingBlockMesh.setMatrixAt(i, zeroMatrix);
      this.fallingBlocks.push({
        active: false,
        pos: new THREE2.Vector3(),
        vel: new THREE2.Vector3(),
        rot: new THREE2.Euler(),
        angVel: new THREE2.Vector3(),
        gravityZ: 38,
        scale: 0.92,
        age: 0,
        life: 1.4,
        delay: 0
      });
    }
    this.fallingBlockMesh.instanceMatrix.needsUpdate = true;
    this.group.add(this.fallingBlockMesh);
    const dustCanvas = document.createElement("canvas");
    dustCanvas.width = 64;
    dustCanvas.height = 64;
    const dctx = dustCanvas.getContext("2d");
    if (dctx) {
      const grad = dctx.createRadialGradient(32, 32, 2, 32, 32, 30);
      grad.addColorStop(0, "rgba(255, 244, 200, 0.72)");
      grad.addColorStop(0.45, "rgba(255, 212, 118, 0.30)");
      grad.addColorStop(1, "rgba(235, 180, 80, 0.0)");
      dctx.fillStyle = grad;
      dctx.fillRect(0, 0, 64, 64);
    }
    this.dustTex = new THREE2.CanvasTexture(dustCanvas);
    this.dustTex.colorSpace = THREE2.SRGBColorSpace;
    this.dustGeo = new THREE2.PlaneGeometry(0.4, 0.4);
    this.dustGeo.rotateX(-Math.PI / 2);
    this.dustMat = new THREE2.MeshBasicMaterial({
      map: this.dustTex,
      transparent: true,
      opacity: 0.7,
      depthWrite: false
    });
    this.dustMesh = new THREE2.InstancedMesh(this.dustGeo, this.dustMat, MAX_DUST);
    this.dustMesh.frustumCulled = false;
    this.tmpColor.setHex(15913356);
    for (let i = 0; i < MAX_DUST; i++) {
      this.dustMesh.setMatrixAt(i, zeroMatrix);
      this.dustMesh.setColorAt(i, this.tmpColor);
      this.dust.push({
        active: false,
        pos: new THREE2.Vector3(),
        vel: new THREE2.Vector3(),
        baseScale: 1,
        age: 0,
        life: 0.45
      });
    }
    this.dustMesh.instanceMatrix.needsUpdate = true;
    if (this.dustMesh.instanceColor) {
      this.dustMesh.instanceColor.needsUpdate = true;
    }
    this.group.add(this.dustMesh);
    this.stripGeo = new THREE2.PlaneGeometry(1, 1);
    this.stripGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < MAX_FLASH_STRIPS; i++) {
      const mat = new THREE2.MeshBasicMaterial({
        color: 16771996,
        transparent: true,
        opacity: 0,
        blending: THREE2.AdditiveBlending,
        depthWrite: false
      });
      const mesh = new THREE2.Mesh(this.stripGeo, mat);
      mesh.position.set(0, 0.42, 0);
      mesh.visible = false;
      this.group.add(mesh);
      this.flashStrips.push({ mesh, mat, age: 0, life: 0.24, active: false });
    }
  }
  setLowQuality(low) {
    this.dustPerCell = low ? 1 : 2;
  }
  hasActiveEffects() {
    return this.activeFallingCount > 0 || this.activeDustCount > 0 || this.activeStripCount > 0;
  }
  /**
   * Immediately clears all active falling cubes, dust puffs, and highlight strips
   * so restarting a run never carries over animations from the previous game.
   */
  reset() {
    if (this.activeFallingCount > 0) {
      for (let i = 0; i < MAX_FALLING_BLOCKS; i++) {
        if (this.fallingBlocks[i].active) {
          this.fallingBlocks[i].active = false;
          this.fallingBlockMesh.setMatrixAt(i, this.zeroMatrix);
        }
      }
      this.activeFallingCount = 0;
      this.fallingBlockMesh.instanceMatrix.needsUpdate = true;
    }
    if (this.activeDustCount > 0) {
      for (let i = 0; i < MAX_DUST; i++) {
        if (this.dust[i].active) {
          this.dust[i].active = false;
          this.dustMesh.setMatrixAt(i, this.zeroMatrix);
        }
      }
      this.activeDustCount = 0;
      this.dustMesh.instanceMatrix.needsUpdate = true;
    }
    if (this.activeStripCount > 0) {
      for (let i = 0; i < this.flashStrips.length; i++) {
        const strip = this.flashStrips[i];
        strip.active = false;
        strip.mat.opacity = 0;
        strip.mesh.visible = false;
      }
      this.activeStripCount = 0;
    }
  }
  dispose() {
    this.reset();
    this.dustTex.dispose();
    this.dustGeo.dispose();
    this.dustMat.dispose();
    this.stripGeo.dispose();
    for (let i = 0; i < this.flashStrips.length; i++) {
      this.flashStrips[i].mat.dispose();
    }
    this.fallingBlockMesh.dispose();
    this.dustMesh.dispose();
    this.group.clear();
  }
  /**
   * Subtle wooden dust puff when a block lands with a thud on the board (zero-allocation).
   */
  spawnPlacementDust(cells, cellToWorldInto) {
    for (let cIdx = 0; cIdx < cells.length; cIdx++) {
      const cell = cells[cIdx];
      const p = cellToWorldInto(cell.r, cell.c, this.tmpVec3);
      for (let i = 0; i < this.dustPerCell; i++) {
        this.emitDust(
          p.x + (Math.random() - 0.5) * 0.6,
          0.36,
          p.z + (Math.random() - 0.5) * 0.6,
          (Math.random() - 0.5) * 1.1,
          0.35 + Math.random() * 0.45,
          (Math.random() - 0.5) * 1.1,
          0.42 + Math.random() * 0.28,
          0.32 + Math.random() * 0.16,
          15913356
        );
      }
    }
    if (this.dustMesh.instanceColor) {
      this.dustMesh.instanceColor.needsUpdate = true;
    }
  }
  /**
   * Individual block drop on line clear: each 1x1 wooden cube detaches from its neighbors
   * with a distinct per-block stagger, slight gap scale, and gentle physics tumble straight down (+Z).
   */
  spawnLineDrop(clearedCells, clearedRows, clearedCols, cellToWorldInto) {
    for (let cellIdx = 0; cellIdx < clearedCells.length; cellIdx++) {
      const cell = clearedCells[cellIdx];
      const wp = cellToWorldInto(cell.r, cell.c, this.tmpVec3);
      const rotY = ((cell.r * 7 + cell.c * 13) % 4 + 4) % 4 * (Math.PI / 2);
      const scatterSlot = (cell.c * 3 + (7 - cell.r) * 2) % 8;
      const stagger = scatterSlot * 0.02 + Math.random() * 0.024;
      this.emitFallingBlock(wp.x, wp.y + 0.16, wp.z, rotY, stagger);
    }
    let stripIdx = 0;
    for (let i = 0; i < clearedRows.length; i++) {
      if (stripIdx >= this.flashStrips.length) break;
      const wp = cellToWorldInto(clearedRows[i], 3.5, this.tmpVec3);
      const strip = this.flashStrips[stripIdx++];
      strip.mesh.position.set(0, 0.42, wp.z);
      strip.mesh.scale.set(8.05, 1, 0.98);
      strip.age = 0;
      strip.life = 0.24;
      if (!strip.active) {
        strip.active = true;
        this.activeStripCount++;
      }
      strip.mesh.visible = true;
      strip.mat.opacity = 0.52;
    }
    for (let i = 0; i < clearedCols.length; i++) {
      if (stripIdx >= this.flashStrips.length) break;
      const wp = cellToWorldInto(3.5, clearedCols[i], this.tmpVec3);
      const strip = this.flashStrips[stripIdx++];
      strip.mesh.position.set(wp.x, 0.43, wp.z);
      strip.mesh.scale.set(0.98, 1, 8.05);
      strip.age = 0;
      strip.life = 0.24;
      if (!strip.active) {
        strip.active = true;
        this.activeStripCount++;
      }
      strip.mesh.visible = true;
      strip.mat.opacity = 0.52;
    }
  }
  emitFallingBlock(x, y, z, rotY, delay) {
    const idx = this.fallingBlockCursor;
    this.fallingBlockCursor = (this.fallingBlockCursor + 1) % MAX_FALLING_BLOCKS;
    const b = this.fallingBlocks[idx];
    if (!b.active) {
      b.active = true;
      this.activeFallingCount++;
    }
    b.pos.set(x, y, z);
    b.vel.set(
      (Math.random() - 0.5) * 0.95,
      1.35 + Math.random() * 1.25,
      2.6 + Math.random() * 2.8
    );
    b.rot.set(0, rotY, 0);
    b.angVel.set(
      2.2 + Math.random() * 2.8,
      (Math.random() - 0.5) * 2.4,
      (Math.random() - 0.5) * 2.6
    );
    b.gravityZ = 34 + Math.random() * 10;
    b.scale = 0.9;
    b.age = 0;
    b.delay = delay;
    b.life = 1.4;
  }
  emitDust(x, y, z, vx, vy, vz, baseScale, life, hexColor) {
    const idx = this.dustCursor;
    this.dustCursor = (this.dustCursor + 1) % MAX_DUST;
    const p = this.dust[idx];
    if (!p.active) {
      p.active = true;
      this.activeDustCount++;
    }
    p.pos.set(x, y, z);
    p.vel.set(vx, vy, vz);
    p.baseScale = baseScale;
    p.age = 0;
    p.life = life;
    this.tmpColor.setHex(hexColor);
    this.dustMesh.setColorAt(idx, this.tmpColor);
  }
  update(dt) {
    if (!this.hasActiveEffects()) return;
    const liftGravityY = -10.5;
    if (this.activeFallingCount > 0) {
      for (let i = 0; i < MAX_FALLING_BLOCKS; i++) {
        const b = this.fallingBlocks[i];
        if (!b.active) continue;
        if (b.delay > 0) {
          b.delay = Math.max(0, b.delay - dt);
          this.dummy.position.copy(b.pos);
          this.dummy.rotation.copy(b.rot);
          this.dummy.scale.setScalar(0.93);
          this.dummy.updateMatrix();
          this.fallingBlockMesh.setMatrixAt(i, this.dummy.matrix);
          continue;
        }
        b.age += dt;
        if (b.age >= b.life || b.pos.z > 14.5) {
          b.active = false;
          this.activeFallingCount--;
          this.dummy.position.set(0, -10, 0);
          this.dummy.scale.set(0, 0, 0);
          this.dummy.updateMatrix();
          this.fallingBlockMesh.setMatrixAt(i, this.dummy.matrix);
          continue;
        }
        b.vel.z += b.gravityZ * dt;
        b.vel.y += liftGravityY * dt;
        b.pos.addScaledVector(b.vel, dt);
        if (b.pos.y < 0.2) {
          b.pos.y = 0.2;
          b.vel.y = 0;
        }
        b.rot.x += b.angVel.x * dt;
        b.rot.y += b.angVel.y * dt;
        b.rot.z += b.angVel.z * dt;
        this.dummy.position.copy(b.pos);
        this.dummy.rotation.copy(b.rot);
        this.dummy.scale.setScalar(b.scale);
        this.dummy.updateMatrix();
        this.fallingBlockMesh.setMatrixAt(i, this.dummy.matrix);
      }
      this.fallingBlockMesh.instanceMatrix.needsUpdate = true;
    }
    if (this.activeDustCount > 0) {
      for (let i = 0; i < MAX_DUST; i++) {
        const p = this.dust[i];
        if (!p.active) continue;
        p.age += dt;
        if (p.age >= p.life) {
          p.active = false;
          this.activeDustCount--;
          this.dummy.position.set(0, -10, 0);
          this.dummy.scale.set(0, 0, 0);
          this.dummy.updateMatrix();
          this.dustMesh.setMatrixAt(i, this.dummy.matrix);
          continue;
        }
        p.vel.multiplyScalar(Math.max(0, 1 - 2.8 * dt));
        p.pos.addScaledVector(p.vel, dt);
        const t = p.age / p.life;
        const s = p.baseScale * Math.sin(Math.min(1, t) * Math.PI);
        this.dummy.position.copy(p.pos);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.setScalar(Math.max(1e-3, s));
        this.dummy.updateMatrix();
        this.dustMesh.setMatrixAt(i, this.dummy.matrix);
      }
      this.dustMesh.instanceMatrix.needsUpdate = true;
    }
    if (this.activeStripCount > 0) {
      for (const strip of this.flashStrips) {
        if (!strip.active) continue;
        strip.age += dt;
        if (strip.age >= strip.life) {
          strip.active = false;
          this.activeStripCount--;
          strip.mat.opacity = 0;
          strip.mesh.visible = false;
        } else {
          const t = strip.age / strip.life;
          strip.mat.opacity = (1 - t) * (1 - t) * 0.52;
        }
      }
    }
  }
};

// src/sceneManager.ts
var BOARD_CENTER_Z = -1.45;
var CELL_SIZE = 1;
var BOARD_FLOOR_Y = 0.28;
var TRAY_CENTER_Z = 5.45;
var TRAY_SLOT_X = [-3.15, 0, 3.15];
var TRAY_REST_SCALE = 0.56;
var DRAG_LIFT_Y = 1.55;
var DRAG_SCALE = 1.03;
var TOTAL_CELLS = GRID_SIZE * GRID_SIZE;
var MAX_CELLS_PER_PIECE = 9;
var WoodSceneManager = class _WoodSceneManager {
  renderer;
  scene;
  camera;
  vfx;
  canvas;
  canvasRect;
  isMobile;
  qualityTier;
  lastViewportW = 0;
  lastViewportH = 0;
  lastAppliedDpr = 0;
  keyLight;
  cubeGeometry;
  blockMaterials = /* @__PURE__ */ new Map();
  frozenBlockMaterial;
  // Single InstancedMesh for all 64 board cells (1 draw call instead of up to 64!)
  boardInstancedMesh;
  cellDecals = null;
  cellOccupied = new Uint8Array(TOTAL_CELLS);
  cellBounceT = new Float32Array(TOTAL_CELLS);
  bouncingIndices = [];
  boardDummy = new THREE3.Object3D();
  zeroMatrix = new THREE3.Matrix4().makeScale(0, 0, 0);
  // Pooled tray slots (3 groups x 9 cubes) for zero mesh/group allocations during gameplay
  trayGroup = new THREE3.Group();
  traySlotGroups = [];
  traySlotCubes = [];
  trayVisualPool = [null, null, null];
  trayVisuals = [null, null, null];
  activeDragSlot = null;
  ghostGroup = new THREE3.Group();
  ghostMeshes = [];
  ghostMaterial;
  ghostBlastMaterial;
  lastGhostR = -999;
  lastGhostC = -999;
  lastGhostBlast = false;
  ghostVisible = false;
  lineHighlightGroup = new THREE3.Group();
  lineHighlightMeshes = [];
  dragShadowMesh;
  dragShadowMat;
  cameraBasePos = new THREE3.Vector3(0, 17.5, 4.9);
  cameraTarget = new THREE3.Vector3(0, 0.1, 1.35);
  shakeIntensity = 0;
  shakeTime = 0;
  dragPlane = new THREE3.Plane(new THREE3.Vector3(0, 1, 0), -BOARD_FLOOR_Y);
  raycaster = new THREE3.Raycaster();
  pointerNdc = new THREE3.Vector2();
  dragHitVec = new THREE3.Vector3();
  tmpVec3 = new THREE3.Vector3();
  tmpSnapVec = new THREE3.Vector3();
  // Tracked GPU resources for deterministic disposal on exit
  loadedTextures = [];
  disposableGeometries = [];
  disposableMaterials = [];
  envRenderTarget = null;
  shadowsDirty = true;
  needsRender = true;
  disposed = false;
  constructor(canvas) {
    this.canvas = canvas;
    this.canvasRect = canvas.getBoundingClientRect();
    this.isMobile = window.innerWidth <= 500 || typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
    this.qualityTier = this.detectInitialQualityTier();
    this.renderer = new THREE3.WebGLRenderer({
      canvas,
      antialias: this.qualityTier !== "low",
      powerPreference: "high-performance"
    });
    this.applyPixelRatio();
    this.renderer.outputColorSpace = THREE3.SRGBColorSpace;
    this.renderer.toneMapping = THREE3.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE3.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = true;
    this.scene = new THREE3.Scene();
    this.scene.background = new THREE3.Color(2627598);
    this.camera = new THREE3.PerspectiveCamera(28, 1, 0.5, 100);
    this.camera.up.set(0, 0, -1);
    this.setupLighting();
    this.scene.add(this.trayGroup);
    this.scene.add(this.ghostGroup);
    this.scene.add(this.lineHighlightGroup);
    this.resize();
  }
  detectInitialQualityTier() {
    const cores = navigator.hardwareConcurrency || 4;
    const mem = navigator.deviceMemory;
    if (typeof mem === "number" && mem <= 2 || cores <= 2) {
      return "low";
    }
    if (this.isMobile && (typeof mem === "number" && mem <= 4 || cores <= 4)) {
      return "medium";
    }
    return "high";
  }
  getDprCap() {
    if (this.qualityTier === "low") return 1;
    if (this.qualityTier === "medium") return 1.25;
    return this.isMobile ? 1.5 : 2;
  }
  applyPixelRatio() {
    const dpr = Math.min(window.devicePixelRatio || 1, this.getDprCap());
    if (dpr !== this.lastAppliedDpr) {
      this.lastAppliedDpr = dpr;
      this.renderer.setPixelRatio(dpr);
      this.needsRender = true;
    }
  }
  getQualityTier() {
    return this.qualityTier;
  }
  getAppliedDpr() {
    return this.lastAppliedDpr || this.renderer.getPixelRatio();
  }
  /**
   * Dynamically steps down visual fidelity tier on weaker devices if sustained active frame times exceed budget.
   */
  stepDownQuality() {
    if (this.qualityTier === "low") return false;
    const next = this.qualityTier === "high" ? "medium" : "low";
    this.qualityTier = next;
    this.applyPixelRatio();
    if (next === "low" && this.keyLight && this.keyLight.shadow.mapSize.x > 512) {
      this.keyLight.shadow.mapSize.set(512, 512);
      if (this.keyLight.shadow.map) {
        this.keyLight.shadow.map.dispose();
        this.keyLight.shadow.map = null;
      }
      this.shadowsDirty = true;
    }
    if (this.vfx) {
      this.vfx.setLowQuality(next === "low");
    }
    this.needsRender = true;
    return true;
  }
  markDirty() {
    this.needsRender = true;
  }
  setupLighting() {
    const hemi = new THREE3.HemisphereLight(16774624, 5387290, 0.96);
    this.scene.add(hemi);
    const shadowSize = this.qualityTier === "low" ? 512 : 1024;
    const keyLight = new THREE3.DirectionalLight(16774626, 2.42);
    keyLight.position.set(-6, 10.6, -7.2);
    keyLight.target.position.set(0, 0, 0.8);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(shadowSize, shadowSize);
    keyLight.shadow.camera.near = 4;
    keyLight.shadow.camera.far = 36;
    keyLight.shadow.camera.left = -9.5;
    keyLight.shadow.camera.right = 9.5;
    keyLight.shadow.camera.top = 11.5;
    keyLight.shadow.camera.bottom = -10.5;
    keyLight.shadow.bias = -5e-4;
    keyLight.shadow.normalBias = 0.02;
    this.keyLight = keyLight;
    this.scene.add(keyLight);
    this.scene.add(keyLight.target);
    const fillLight = new THREE3.DirectionalLight(16768164, 0.36);
    fillLight.position.set(5.6, 9.2, 5.6);
    fillLight.castShadow = false;
    this.scene.add(fillLight);
  }
  static normalizeForMerge(geo) {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    for (const key of Object.keys(g.attributes)) {
      if (key !== "position" && key !== "normal" && key !== "uv") {
        g.deleteAttribute(key);
      }
    }
    return g;
  }
  static disposeObjectTree(root) {
    root.traverse((child) => {
      if (child instanceof THREE3.Mesh) {
        child.geometry?.dispose();
        if (Array.isArray(child.material)) {
          for (let i = 0; i < child.material.length; i++) {
            child.material[i]?.dispose();
          }
        } else {
          child.material?.dispose();
        }
      }
    });
  }
  async initAssets() {
    if (this.disposed) return;
    const texLoader = new THREE3.TextureLoader();
    const gltfLoader = new GLTFLoader();
    const tierAnisoCap = this.qualityTier === "low" ? 1 : this.qualityTier === "medium" ? 2 : 4;
    const maxAniso = Math.min(tierAnisoCap, this.renderer.capabilities.getMaxAnisotropy());
    const loadTex = (url, isColor, repeat = 1, track = true) => new Promise((resolve) => {
      texLoader.load(
        url,
        (tex) => {
          if (this.disposed) {
            tex.dispose();
            resolve(null);
            return;
          }
          tex.wrapS = THREE3.RepeatWrapping;
          tex.wrapT = THREE3.RepeatWrapping;
          tex.repeat.set(repeat, repeat);
          tex.anisotropy = maxAniso;
          if (isColor) {
            tex.colorSpace = THREE3.SRGBColorSpace;
          }
          if (track) {
            this.loadedTextures.push(tex);
          }
          resolve(tex);
        },
        void 0,
        () => resolve(null)
      );
    });
    const [
      tableColor,
      tableNormal,
      tableRough,
      boardColor,
      boardNormal,
      boardRough,
      blockColor,
      blockNormal,
      blockRough,
      studioEnv,
      boardGltf,
      cubeGltf
    ] = await Promise.all([
      loadTex("assets/textures/table_wood.png", true, 4),
      loadTex("assets/textures/table_wood_normal.data.png", false, 4),
      loadTex("assets/textures/table_wood_roughness.data.png", false, 4),
      loadTex("assets/textures/board_wood.png", true, 1),
      loadTex("assets/textures/board_wood_normal.data.png", false, 1),
      loadTex("assets/textures/board_wood_roughness.data.png", false, 1),
      loadTex("assets/textures/block_wood.png", true, 1),
      loadTex("assets/textures/block_wood_normal.data.png", false, 1),
      loadTex("assets/textures/block_wood_roughness.data.png", false, 1),
      loadTex("assets/textures/studio_env.png", true, 1, false),
      gltfLoader.loadAsync("assets/models/wood_board.glb").catch(() => null),
      gltfLoader.loadAsync("assets/models/wood_cube.glb").catch(() => null)
    ]);
    if (this.disposed) {
      studioEnv?.dispose();
      if (boardGltf) _WoodSceneManager.disposeObjectTree(boardGltf.scene);
      if (cubeGltf) _WoodSceneManager.disposeObjectTree(cubeGltf.scene);
      return;
    }
    if (studioEnv) {
      studioEnv.mapping = THREE3.EquirectangularReflectionMapping;
      const pmrem = new THREE3.PMREMGenerator(this.renderer);
      const envRT = pmrem.fromEquirectangular(studioEnv);
      this.envRenderTarget = envRT;
      this.scene.environment = envRT.texture;
      this.scene.environmentIntensity = 0.52;
      pmrem.dispose();
      studioEnv.dispose();
    }
    const tableGeo = new THREE3.PlaneGeometry(42, 42);
    tableGeo.rotateX(-Math.PI / 2);
    const tableMat = new THREE3.MeshStandardMaterial({
      map: tableColor,
      normalMap: tableNormal,
      normalScale: new THREE3.Vector2(0.55, 0.55),
      roughnessMap: tableRough,
      roughness: 0.72,
      metalness: 0.02,
      color: new THREE3.Color(12094312)
    });
    this.disposableGeometries.push(tableGeo);
    this.disposableMaterials.push(tableMat);
    const tableMesh = new THREE3.Mesh(tableGeo, tableMat);
    tableMesh.position.set(0, 0, 0);
    tableMesh.receiveShadow = true;
    this.scene.add(tableMesh);
    const boardFrameMat = new THREE3.MeshStandardMaterial({
      map: boardColor,
      normalMap: boardNormal,
      normalScale: new THREE3.Vector2(0.55, 0.55),
      roughnessMap: boardRough,
      roughness: 0.44,
      metalness: 0.02,
      color: new THREE3.Color(13935730)
    });
    const boardWellMat = new THREE3.MeshStandardMaterial({
      map: tableColor,
      normalMap: tableNormal,
      normalScale: new THREE3.Vector2(0.4, 0.4),
      roughnessMap: tableRough,
      roughness: 0.85,
      metalness: 0,
      color: new THREE3.Color(7030573)
    });
    this.disposableMaterials.push(boardFrameMat, boardWellMat);
    if (boardGltf) {
      const boardModel = boardGltf.scene;
      boardModel.position.set(0, 0, BOARD_CENTER_Z);
      boardModel.updateMatrixWorld(true);
      const frameGeos = [];
      const wellGeos = [];
      boardModel.traverse((child) => {
        if (child instanceof THREE3.Mesh) {
          const mat = child.material;
          const g = _WoodSceneManager.normalizeForMerge(child.geometry);
          g.applyMatrix4(child.matrixWorld);
          if (mat && mat.name === "BoardWellMat") {
            wellGeos.push(g);
          } else {
            frameGeos.push(g);
          }
        }
      });
      if (wellGeos.length > 0) {
        const mergedWell = mergeGeometries(wellGeos, false);
        for (const g of wellGeos) g.dispose();
        if (mergedWell) {
          this.disposableGeometries.push(mergedWell);
          const wellMesh = new THREE3.Mesh(mergedWell, boardWellMat);
          wellMesh.castShadow = true;
          wellMesh.receiveShadow = true;
          this.scene.add(wellMesh);
        }
      }
      if (frameGeos.length > 0) {
        const mergedFrame = mergeGeometries(frameGeos, false);
        for (const g of frameGeos) g.dispose();
        if (mergedFrame) {
          this.disposableGeometries.push(mergedFrame);
          const frameMesh = new THREE3.Mesh(mergedFrame, boardFrameMat);
          frameMesh.castShadow = true;
          frameMesh.receiveShadow = true;
          this.scene.add(frameMesh);
        }
      }
      _WoodSceneManager.disposeObjectTree(boardModel);
    } else {
      const fallbackBoardGeo = new THREE3.BoxGeometry(9, 0.28, 9);
      this.disposableGeometries.push(fallbackBoardGeo);
      const fallbackBoard = new THREE3.Mesh(fallbackBoardGeo, boardFrameMat);
      fallbackBoard.position.set(0, 0.14, BOARD_CENTER_Z);
      fallbackBoard.receiveShadow = true;
      this.scene.add(fallbackBoard);
    }
    const innerShadowMat = this.createInnerCellShadowMaterial();
    const innerShadowGeo = new THREE3.PlaneGeometry(0.92, 0.92);
    innerShadowGeo.rotateX(-Math.PI / 2);
    this.disposableGeometries.push(innerShadowGeo);
    this.disposableMaterials.push(innerShadowMat);
    const cellDecals = new THREE3.InstancedMesh(innerShadowGeo, innerShadowMat, TOTAL_CELLS);
    const dummy = new THREE3.Object3D();
    let idx = 0;
    for (let r = 0; r < GRID_SIZE; r++) {
      for (let c = 0; c < GRID_SIZE; c++) {
        this.cellToWorldInto(r, c, this.tmpVec3);
        dummy.position.set(this.tmpVec3.x, BOARD_FLOOR_Y + 6e-3, this.tmpVec3.z);
        dummy.updateMatrix();
        cellDecals.setMatrixAt(idx++, dummy.matrix);
      }
    }
    cellDecals.instanceMatrix.needsUpdate = true;
    this.cellDecals = cellDecals;
    this.scene.add(cellDecals);
    if (cubeGltf) {
      cubeGltf.scene.traverse((child) => {
        if (child instanceof THREE3.Mesh && !this.cubeGeometry) {
          this.cubeGeometry = child.geometry.clone();
        }
      });
      _WoodSceneManager.disposeObjectTree(cubeGltf.scene);
    }
    if (!this.cubeGeometry) {
      this.cubeGeometry = new THREE3.BoxGeometry(0.92, 0.56, 0.92);
      this.cubeGeometry.translate(0, 0.28, 0);
    }
    this.disposableGeometries.push(this.cubeGeometry);
    for (const colorId of WOOD_COLOR_IDS) {
      const spec = WOOD_COLORS[colorId];
      const mat = new THREE3.MeshStandardMaterial({
        color: new THREE3.Color(spec.hex),
        map: blockColor,
        normalMap: blockNormal,
        normalScale: new THREE3.Vector2(0.88, 0.88),
        roughnessMap: blockRough,
        roughness: 0.48,
        metalness: spec.metalness,
        envMapIntensity: 0.72,
        emissive: new THREE3.Color(spec.emissiveHex),
        emissiveIntensity: 0.04
      });
      this.blockMaterials.set(colorId, mat);
      this.disposableMaterials.push(mat);
    }
    this.frozenBlockMaterial = new THREE3.MeshStandardMaterial({
      color: new THREE3.Color(7174791),
      map: blockColor,
      normalMap: blockNormal,
      normalScale: new THREE3.Vector2(0.55, 0.55),
      roughnessMap: blockRough,
      roughness: 0.84,
      metalness: 0.08,
      envMapIntensity: 0.28,
      emissive: new THREE3.Color(1781826),
      emissiveIntensity: 0.24,
      transparent: true,
      opacity: 0.5
    });
    this.disposableMaterials.push(this.frozenBlockMaterial);
    const goldMat = this.blockMaterials.get("gold");
    this.boardInstancedMesh = new THREE3.InstancedMesh(this.cubeGeometry, goldMat, TOTAL_CELLS);
    this.boardInstancedMesh.castShadow = true;
    this.boardInstancedMesh.receiveShadow = true;
    this.boardInstancedMesh.frustumCulled = false;
    const mapleTints = [16777215, 16644074, 16446176, 16710126, 16248539];
    const tmpTint = new THREE3.Color();
    for (let i = 0; i < TOTAL_CELLS; i++) {
      this.boardInstancedMesh.setMatrixAt(i, this.zeroMatrix);
      tmpTint.setHex(mapleTints[(i * 7 + (i >> 3) * 3) % mapleTints.length]);
      this.boardInstancedMesh.setColorAt(i, tmpTint);
    }
    this.boardInstancedMesh.instanceMatrix.needsUpdate = true;
    if (this.boardInstancedMesh.instanceColor) {
      this.boardInstancedMesh.instanceColor.needsUpdate = true;
    }
    this.scene.add(this.boardInstancedMesh);
    for (let slot = 0; slot < 3; slot++) {
      const group = new THREE3.Group();
      group.visible = false;
      const cubes = [];
      for (let i = 0; i < MAX_CELLS_PER_PIECE; i++) {
        const cube = new THREE3.Mesh(this.cubeGeometry, goldMat);
        cube.visible = false;
        cube.castShadow = true;
        cube.receiveShadow = true;
        group.add(cube);
        cubes.push(cube);
      }
      this.trayGroup.add(group);
      this.traySlotGroups.push(group);
      this.traySlotCubes.push(cubes);
    }
    this.ghostMaterial = new THREE3.MeshStandardMaterial({
      color: new THREE3.Color(16768928),
      emissive: new THREE3.Color(15115578),
      emissiveIntensity: 0.48,
      roughness: 0.42,
      transparent: true,
      opacity: 0.46,
      depthWrite: false
    });
    this.ghostBlastMaterial = new THREE3.MeshStandardMaterial({
      color: new THREE3.Color(16773572),
      emissive: new THREE3.Color(16760386),
      emissiveIntensity: 0.92,
      roughness: 0.3,
      transparent: true,
      opacity: 0.65,
      depthWrite: false
    });
    this.disposableMaterials.push(this.ghostMaterial, this.ghostBlastMaterial);
    for (let i = 0; i < 9; i++) {
      const m = new THREE3.Mesh(this.cubeGeometry, this.ghostMaterial);
      m.visible = false;
      m.scale.set(0.96, 0.42, 0.96);
      this.ghostGroup.add(m);
      this.ghostMeshes.push(m);
    }
    const hlGeo = new THREE3.PlaneGeometry(1, 1);
    hlGeo.rotateX(-Math.PI / 2);
    const hlMat = new THREE3.MeshBasicMaterial({
      color: 16765806,
      transparent: true,
      opacity: 0.28,
      blending: THREE3.AdditiveBlending,
      depthWrite: false
    });
    this.disposableGeometries.push(hlGeo);
    this.disposableMaterials.push(hlMat);
    for (let i = 0; i < 6; i++) {
      const m = new THREE3.Mesh(hlGeo, hlMat);
      m.visible = false;
      this.lineHighlightGroup.add(m);
      this.lineHighlightMeshes.push(m);
    }
    this.dragShadowMat = new THREE3.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      uniforms: { uOpacity: { value: 0.42 } },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uOpacity;
        varying vec2 vUv;
        void main() {
          float d = length(vUv - 0.5) * 2.0;
          float alpha = (1.0 - smoothstep(0.08, 1.0, d)) * uOpacity;
          gl_FragColor = vec4(0.05, 0.02, 0.01, alpha);
        }
      `
    });
    const dragShadowGeo = new THREE3.PlaneGeometry(3.8, 3.8);
    dragShadowGeo.rotateX(-Math.PI / 2);
    this.disposableGeometries.push(dragShadowGeo);
    this.disposableMaterials.push(this.dragShadowMat);
    this.dragShadowMesh = new THREE3.Mesh(dragShadowGeo, this.dragShadowMat);
    this.dragShadowMesh.position.set(0, BOARD_FLOOR_Y + 0.02, 0);
    this.dragShadowMesh.visible = false;
    this.scene.add(this.dragShadowMesh);
    this.vfx = new BlastVfxSystem(this.cubeGeometry, goldMat);
    this.vfx.setLowQuality(this.qualityTier === "low");
    this.scene.add(this.vfx.group);
    this.seedTitleDemoBlocks();
    const warmupStaging = [];
    for (const colorId of WOOD_COLOR_IDS) {
      const m = new THREE3.Mesh(this.cubeGeometry, this.blockMaterials.get(colorId));
      m.castShadow = true;
      m.receiveShadow = true;
      m.position.set(0, -10, 0);
      warmupStaging.push(m);
    }
    const frozenPrimer = new THREE3.Mesh(this.cubeGeometry, this.frozenBlockMaterial);
    frozenPrimer.castShadow = false;
    frozenPrimer.receiveShadow = true;
    frozenPrimer.position.set(0, -10, 0);
    warmupStaging.push(frozenPrimer);
    const ghostBlastPrimer = new THREE3.Mesh(this.cubeGeometry, this.ghostBlastMaterial);
    ghostBlastPrimer.position.set(0, -10, 0);
    warmupStaging.push(ghostBlastPrimer);
    this.renderer.shadowMap.needsUpdate = true;
    await warmupShaders({
      renderer: this.renderer,
      scene: this.scene,
      camera: this.camera,
      deferredObjects: warmupStaging,
      textures: this.loadedTextures
    });
    this.shadowsDirty = true;
    this.needsRender = true;
  }
  createInnerCellShadowMaterial() {
    return new THREE3.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        varying vec2 vUv;
        void main() {
          vec2 edge = min(vUv, 1.0 - vUv);
          float d = min(edge.x, edge.y);
          float innerAO = 1.0 - smoothstep(0.0, 0.22, d);
          float dirShade = smoothstep(0.5, 1.0, vUv.y) * 0.14 + smoothstep(0.5, 1.0, vUv.x) * 0.10;
          float alpha = clamp(innerAO * 0.42 + dirShade, 0.0, 0.52);
          gl_FragColor = vec4(0.06, 0.03, 0.01, alpha);
        }
      `
    });
  }
  seedTitleDemoBlocks() {
    const demoCoords = [
      [2, 2],
      [2, 3],
      [3, 2],
      [2, 4],
      [2, 5],
      [3, 5],
      [4, 5],
      [4, 2],
      [4, 3],
      [5, 2],
      [5, 3],
      [5, 4],
      [5, 5],
      [5, 6],
      [3, 3],
      [3, 4],
      [1, 3],
      [1, 4]
    ];
    for (const [r, c] of demoCoords) {
      this.addBoardCube(r, c, "gold", false);
    }
  }
  cellToWorldInto(r, c, out) {
    const x = (c - 3.5) * CELL_SIZE;
    const z = BOARD_CENTER_Z + (r - 3.5) * CELL_SIZE;
    return out.set(x, BOARD_FLOOR_Y, z);
  }
  cellToWorld(r, c) {
    return this.cellToWorldInto(r, c, new THREE3.Vector3());
  }
  /**
   * Zero-allocation continuous floating-point grid origin (floatR, floatC) for a piece centered at (wx, wz).
   */
  worldToGridFloatInto(wx, wz, shape, out) {
    const halfW = (shape.cols - 1) * CELL_SIZE / 2;
    const halfH = (shape.rows - 1) * CELL_SIZE / 2;
    const topLeftX = wx - halfW;
    const topLeftZ = wz - halfH;
    out.floatC = topLeftX / CELL_SIZE + 3.5;
    out.floatR = (topLeftZ - BOARD_CENTER_Z) / CELL_SIZE + 3.5;
  }
  /**
   * Computes continuous floating-point grid origin (floatR, floatC) for a piece centered at (wx, wz).
   */
  worldToGridFloat(wx, wz, shape) {
    const out = { floatR: 0, floatC: 0 };
    this.worldToGridFloatInto(wx, wz, shape, out);
    return out;
  }
  /**
   * Computes exact board grid origin (row, col) for a piece centered at world (wx, wz).
   */
  worldToGridOrigin(wx, wz, shape) {
    const { floatR, floatC } = this.worldToGridFloat(wx, wz, shape);
    return { r: Math.round(floatR), c: Math.round(floatC) };
  }
  /**
   * Computes the world-space center of `shape` when placed at grid origin (originR, originC).
   */
  gridOriginCenterInto(originR, originC, shape, out) {
    const centerC = originC + (shape.cols - 1) * 0.5;
    const centerR = originR + (shape.rows - 1) * 0.5;
    return out.set(
      (centerC - 3.5) * CELL_SIZE,
      DRAG_LIFT_Y,
      BOARD_CENTER_Z + (centerR - 3.5) * CELL_SIZE
    );
  }
  refreshCanvasRect() {
    this.canvasRect = this.canvas.getBoundingClientRect();
  }
  /**
   * Zero-allocation screen-to-board-plane ray intersection using cached canvasRect.
   * Note: returns a shared Vector3 instance; copy if retaining across calls.
   */
  screenToBoardPlane(clientX, clientY, touchLiftPx = 0) {
    const rect = this.canvasRect;
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = clientX - rect.left;
    const y = clientY - rect.top - touchLiftPx;
    this.pointerNdc.set(x / rect.width * 2 - 1, -(y / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    return this.raycaster.ray.intersectPlane(this.dragPlane, this.dragHitVec);
  }
  /**
   * Finds which tray slot (0, 1, 2) was touched/clicked, with generous finger-friendly hit bounds.
   */
  pickTraySlot(clientX, clientY) {
    this.refreshCanvasRect();
    const hit = this.screenToBoardPlane(clientX, clientY, 0);
    if (!hit) return null;
    if (hit.z < 3.1 || hit.z > 8.2) return null;
    let bestSlot = null;
    let bestDist = 2.05;
    for (let i = 0; i < 3; i++) {
      const tv = this.trayVisuals[i];
      if (!tv || tv.piece.placed) continue;
      const dx = hit.x - tv.restPos.x;
      const dz = hit.z - tv.restPos.z;
      const dist = Math.hypot(dx, dz);
      if (dist < bestDist) {
        bestDist = dist;
        bestSlot = i;
      }
    }
    return bestSlot;
  }
  writeBoardCellMatrix(idx, yPos, xzScale, yScale) {
    const r = idx / GRID_SIZE | 0;
    const c = idx - r * GRID_SIZE;
    this.cellToWorldInto(r, c, this.tmpVec3);
    this.boardDummy.position.set(this.tmpVec3.x, yPos, this.tmpVec3.z);
    this.boardDummy.rotation.set(0, ((r * 7 + c * 13) % 4 + 4) % 4 * (Math.PI / 2), 0);
    this.boardDummy.scale.set(xzScale, yScale, xzScale);
    this.boardDummy.updateMatrix();
    this.boardInstancedMesh.setMatrixAt(idx, this.boardDummy.matrix);
  }
  clearBoardVisuals() {
    this.cellOccupied.fill(0);
    this.cellBounceT.fill(1);
    this.bouncingIndices.length = 0;
    for (let i = 0; i < TOTAL_CELLS; i++) {
      this.boardInstancedMesh.setMatrixAt(i, this.zeroMatrix);
    }
    this.boardInstancedMesh.instanceMatrix.needsUpdate = true;
    this.shadowsDirty = true;
    this.needsRender = true;
  }
  syncBoardFromGrid(grid) {
    this.clearBoardVisuals();
    for (let r = 0; r < GRID_SIZE; r++) {
      for (let c = 0; c < GRID_SIZE; c++) {
        const cell = grid[r][c];
        if (cell) {
          this.addBoardCube(r, c, cell.colorId, false);
        }
      }
    }
  }
  addBoardCube(r, c, _colorId, animateBounce = true) {
    const idx = r * GRID_SIZE + c;
    this.cellOccupied[idx] = 1;
    if (animateBounce) {
      this.cellBounceT[idx] = 0;
      if (!this.bouncingIndices.includes(idx)) {
        this.bouncingIndices.push(idx);
      }
      this.writeBoardCellMatrix(idx, BOARD_FLOOR_Y + 0.24, 1, 1.06);
    } else {
      this.cellBounceT[idx] = 1;
      this.writeBoardCellMatrix(idx, BOARD_FLOOR_Y, 1, 1);
    }
    this.boardInstancedMesh.instanceMatrix.needsUpdate = true;
    this.shadowsDirty = true;
    this.needsRender = true;
  }
  removeBoardCells(cells) {
    if (cells.length === 0) return;
    for (let i = 0; i < cells.length; i++) {
      const idx = cells[i].r * GRID_SIZE + cells[i].c;
      this.cellOccupied[idx] = 0;
      this.cellBounceT[idx] = 1;
      this.boardInstancedMesh.setMatrixAt(idx, this.zeroMatrix);
    }
    this.boardInstancedMesh.instanceMatrix.needsUpdate = true;
    this.shadowsDirty = true;
    this.needsRender = true;
  }
  setTrayPieces(pieces) {
    for (let i = 0; i < 3; i++) {
      const grp = this.traySlotGroups[i];
      if (grp) grp.visible = false;
      this.trayVisuals[i] = null;
    }
    this.activeDragSlot = null;
    for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
      const piece = pieces[pIdx];
      if (piece.placed) continue;
      const slot = piece.slotIndex;
      const group = this.traySlotGroups[slot];
      const cubes = this.traySlotCubes[slot];
      if (!group || !cubes) continue;
      const mat = piece.frozen ? this.frozenBlockMaterial : this.blockMaterials.get(piece.colorId);
      const offsetX = (piece.shape.cols - 1) * CELL_SIZE / 2;
      const offsetZ = (piece.shape.rows - 1) * CELL_SIZE / 2;
      const cells = piece.shape.cells;
      for (let i = 0; i < MAX_CELLS_PER_PIECE; i++) {
        const cube = cubes[i];
        if (i < cells.length) {
          const cell = cells[i];
          cube.material = mat;
          cube.position.set(cell.c * CELL_SIZE - offsetX, 0, cell.r * CELL_SIZE - offsetZ);
          cube.rotation.y = ((slot * 3 + cell.r * 5 + cell.c * 11) % 4 + 4) % 4 * (Math.PI / 2);
          cube.castShadow = !piece.frozen;
          cube.receiveShadow = true;
          cube.visible = true;
        } else {
          cube.visible = false;
        }
      }
      const maxSpan = Math.max(piece.shape.rows, piece.shape.cols);
      const baseRestScale = maxSpan >= 5 ? 0.46 : maxSpan === 4 ? 0.51 : TRAY_REST_SCALE;
      const restScale = piece.frozen ? baseRestScale * 0.9 : baseRestScale;
      const restY = piece.frozen ? -0.02 : 0.02;
      group.position.set(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z);
      group.scale.setScalar(0.01);
      group.visible = true;
      let tv = this.trayVisualPool[slot];
      if (!tv) {
        tv = {
          slotIndex: slot,
          group,
          cubes,
          piece,
          restPos: new THREE3.Vector3(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z),
          targetPos: new THREE3.Vector3(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z),
          currentPos: new THREE3.Vector3(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z),
          baseRestScale,
          targetScale: restScale,
          currentScale: 0.01,
          spawnAnimT: 0,
          nudgeT: 0,
          frozenApplied: piece.frozen,
          settled: false
        };
        this.trayVisualPool[slot] = tv;
      } else {
        tv.piece = piece;
        tv.restPos.set(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z);
        tv.targetPos.set(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z);
        tv.currentPos.set(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z);
        tv.baseRestScale = baseRestScale;
        tv.targetScale = restScale;
        tv.currentScale = 0.01;
        tv.spawnAnimT = 0;
        tv.nudgeT = 0;
        tv.frozenApplied = piece.frozen;
        tv.settled = false;
      }
      this.trayVisuals[slot] = tv;
    }
    this.shadowsDirty = true;
    this.needsRender = true;
  }
  /**
   * Synchronizes the visual frozen/unfrozen state of all remaining tray blocks
   * (dimmed frosted material when locked, warm golden wood + unlock pop when unfrozen).
   */
  syncTrayFrozenVisuals(pieces, newlyUnfrozen = []) {
    for (let i = 0; i < 3; i++) {
      const tv = this.trayVisuals[i];
      const piece = pieces[i];
      if (!tv || !piece || piece.placed) continue;
      tv.piece = piece;
      if (tv.frozenApplied !== piece.frozen) {
        tv.frozenApplied = piece.frozen;
        const mat = piece.frozen ? this.frozenBlockMaterial : this.blockMaterials.get(piece.colorId);
        const cubes = tv.cubes;
        for (let c = 0; c < cubes.length; c++) {
          const cube = cubes[c];
          if (cube.visible) {
            cube.material = mat;
            cube.castShadow = !piece.frozen;
          }
        }
        tv.restPos.y = piece.frozen ? -0.02 : 0.02;
        if (this.activeDragSlot !== i) {
          tv.targetPos.copy(tv.restPos);
          tv.targetScale = piece.frozen ? tv.baseRestScale * 0.9 : tv.baseRestScale;
          if (newlyUnfrozen.length > 0 && newlyUnfrozen.includes(i)) {
            tv.currentScale = tv.baseRestScale * 1.16;
          }
          tv.settled = false;
        }
        this.shadowsDirty = true;
        this.needsRender = true;
      }
    }
  }
  /**
   * Brief horizontal locked wiggle when the player attempts to drag a frozen tray block.
   */
  nudgeFrozenTrayPiece(slotIndex) {
    const tv = this.trayVisuals[slotIndex];
    if (!tv || tv.piece.placed) return;
    tv.nudgeT = 1;
    tv.settled = false;
    this.needsRender = true;
  }
  hideTrayPiece(slotIndex) {
    const tv = this.trayVisuals[slotIndex];
    if (tv) {
      tv.group.visible = false;
      this.trayVisuals[slotIndex] = null;
    }
    if (this.activeDragSlot === slotIndex) {
      this.activeDragSlot = null;
    }
    this.hideGhost();
    this.dragShadowMesh.visible = false;
    this.shadowsDirty = true;
    this.needsRender = true;
  }
  updateDragVisual(slotIndex, worldPos, validOrigin, previewLines) {
    const tv = this.trayVisuals[slotIndex];
    if (!tv) return;
    this.activeDragSlot = slotIndex;
    tv.settled = false;
    this.needsRender = true;
    if (validOrigin) {
      this.gridOriginCenterInto(validOrigin.r, validOrigin.c, tv.piece.shape, this.tmpSnapVec);
      tv.targetPos.set(
        worldPos.x + (this.tmpSnapVec.x - worldPos.x) * 0.15,
        DRAG_LIFT_Y,
        worldPos.z + (this.tmpSnapVec.z - worldPos.z) * 0.15
      );
    } else {
      tv.targetPos.set(worldPos.x, DRAG_LIFT_Y, worldPos.z);
    }
    tv.targetScale = DRAG_SCALE;
    const span = Math.max(tv.piece.shape.rows, tv.piece.shape.cols);
    const shadowScale = 0.55 + span * 0.28;
    this.dragShadowMesh.scale.set(shadowScale, 1, shadowScale);
    this.dragShadowMesh.visible = true;
    if (validOrigin) {
      const willBlast = previewLines !== null && (previewLines.rows.length > 0 || previewLines.cols.length > 0);
      if (!this.ghostVisible || validOrigin.r !== this.lastGhostR || validOrigin.c !== this.lastGhostC || willBlast !== this.lastGhostBlast) {
        this.ghostVisible = true;
        this.lastGhostR = validOrigin.r;
        this.lastGhostC = validOrigin.c;
        this.lastGhostBlast = willBlast;
        const ghostMat = willBlast ? this.ghostBlastMaterial : this.ghostMaterial;
        const cells = tv.piece.shape.cells;
        for (let i = 0; i < this.ghostMeshes.length; i++) {
          const gm = this.ghostMeshes[i];
          if (i < cells.length) {
            this.cellToWorldInto(validOrigin.r + cells[i].r, validOrigin.c + cells[i].c, this.tmpVec3);
            gm.position.set(this.tmpVec3.x, BOARD_FLOOR_Y + 0.02, this.tmpVec3.z);
            gm.material = ghostMat;
            gm.visible = true;
          } else {
            gm.visible = false;
          }
        }
        let hlIdx = 0;
        if (previewLines) {
          for (let i = 0; i < previewLines.rows.length; i++) {
            if (hlIdx >= this.lineHighlightMeshes.length) break;
            const m = this.lineHighlightMeshes[hlIdx++];
            this.cellToWorldInto(previewLines.rows[i], 3.5, this.tmpVec3);
            m.position.set(0, BOARD_FLOOR_Y + 0.54, this.tmpVec3.z);
            m.scale.set(8.05, 1, 0.96);
            m.visible = true;
          }
          for (let i = 0; i < previewLines.cols.length; i++) {
            if (hlIdx >= this.lineHighlightMeshes.length) break;
            const m = this.lineHighlightMeshes[hlIdx++];
            this.cellToWorldInto(3.5, previewLines.cols[i], this.tmpVec3);
            m.position.set(this.tmpVec3.x, BOARD_FLOOR_Y + 0.54, this.tmpVec3.z);
            m.scale.set(0.96, 1, 8.05);
            m.visible = true;
          }
        }
        for (let i = hlIdx; i < this.lineHighlightMeshes.length; i++) {
          this.lineHighlightMeshes[i].visible = false;
        }
      }
    } else if (this.ghostVisible) {
      this.hideGhost();
    }
  }
  returnTrayPiece(slotIndex) {
    const tv = this.trayVisuals[slotIndex];
    if (tv) {
      tv.targetPos.copy(tv.restPos);
      tv.targetScale = tv.piece.frozen ? tv.baseRestScale * 0.9 : tv.baseRestScale;
      tv.settled = false;
    }
    if (this.activeDragSlot === slotIndex) {
      this.activeDragSlot = null;
    }
    this.hideGhost();
    this.dragShadowMesh.visible = false;
    this.needsRender = true;
  }
  hideGhost() {
    this.ghostVisible = false;
    this.lastGhostR = -999;
    this.lastGhostC = -999;
    this.lastGhostBlast = false;
    for (let i = 0; i < this.ghostMeshes.length; i++) {
      this.ghostMeshes[i].visible = false;
    }
    for (let i = 0; i < this.lineHighlightMeshes.length; i++) {
      this.lineHighlightMeshes[i].visible = false;
    }
    this.needsRender = true;
  }
  triggerCameraShake(intensity) {
    this.shakeIntensity = Math.max(this.shakeIntensity, intensity);
    this.needsRender = true;
  }
  /**
   * Fixed, straight-on top-down camera framing so the top HUD, 8x8 carved board,
   * and bottom 3-slot tray always appear completely square and unrotated.
   */
  resize() {
    if (this.disposed) return;
    const vv = window.visualViewport;
    const width = Math.max(1, Math.round(vv ? vv.width : window.innerWidth));
    const height = Math.max(1, Math.round(vv ? vv.height : window.innerHeight));
    const targetDpr = Math.min(window.devicePixelRatio || 1, this.getDprCap());
    if (width === this.lastViewportW && height === this.lastViewportH && targetDpr === this.lastAppliedDpr) {
      this.refreshCanvasRect();
      return;
    }
    this.lastViewportW = width;
    this.lastViewportH = height;
    this.lastAppliedDpr = targetDpr;
    this.renderer.setPixelRatio(targetDpr);
    const aspect = Math.max(0.35, width / height);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = aspect;
    const desiredWidth = 10.6;
    const desiredHeight = 16.2;
    const fovRad = THREE3.MathUtils.degToRad(this.camera.fov);
    const distForHeight = desiredHeight / (2 * Math.tan(fovRad / 2));
    const distForWidth = desiredWidth / (2 * Math.tan(fovRad / 2) * aspect);
    const dist = Math.max(distForHeight, distForWidth);
    this.cameraTarget.set(0, 0.1, 0.25);
    this.cameraBasePos.set(0, dist, this.cameraTarget.z);
    this.camera.up.set(0, 0, -1);
    this.camera.position.copy(this.cameraBasePos);
    this.camera.lookAt(this.cameraTarget);
    this.camera.updateProjectionMatrix();
    this.refreshCanvasRect();
    this.needsRender = true;
  }
  hasActiveAnimation() {
    if (this.bouncingIndices.length > 0) return true;
    if (this.activeDragSlot !== null) return true;
    if (this.shakeIntensity > 1e-3) return true;
    if (this.vfx && this.vfx.hasActiveEffects()) return true;
    for (let i = 0; i < 3; i++) {
      const tv = this.trayVisuals[i];
      if (tv && !tv.settled) return true;
    }
    return false;
  }
  update(dt) {
    if (this.disposed) return;
    if (this.bouncingIndices.length > 0) {
      let writeIdx = 0;
      for (let i = 0; i < this.bouncingIndices.length; i++) {
        const idx = this.bouncingIndices[i];
        if (!this.cellOccupied[idx]) continue;
        const nextT = Math.min(1, this.cellBounceT[idx] + dt * 5.2);
        this.cellBounceT[idx] = nextT;
        if (nextT >= 1) {
          this.writeBoardCellMatrix(idx, BOARD_FLOOR_Y, 1, 1);
        } else {
          const dropY = nextT < 0.28 ? (1 - nextT / 0.28) * 0.24 : 0;
          const squash = nextT >= 0.28 ? 1 - Math.sin((nextT - 0.28) / 0.72 * Math.PI * 1.5) * Math.exp(-(nextT - 0.28) * 4.5) * 0.16 : 1 + (1 - nextT / 0.28) * 0.06;
          const xzStretch = 1 + (1 - squash) * 0.35;
          this.writeBoardCellMatrix(idx, BOARD_FLOOR_Y + dropY, xzStretch, squash);
          this.bouncingIndices[writeIdx++] = idx;
        }
      }
      this.bouncingIndices.length = writeIdx;
      this.boardInstancedMesh.instanceMatrix.needsUpdate = true;
      this.shadowsDirty = true;
      this.needsRender = true;
    }
    const dragPosLerp = 1 - Math.exp(-38 * dt);
    const restPosLerp = 1 - Math.exp(-22 * dt);
    const scaleLerp = 1 - Math.exp(-26 * dt);
    for (let i = 0; i < 3; i++) {
      const tv = this.trayVisuals[i];
      if (!tv || tv.settled) continue;
      if (tv.spawnAnimT < 1) {
        tv.spawnAnimT = Math.min(1, tv.spawnAnimT + dt * 4.8);
      }
      let nudgeOffsetX = 0;
      if (tv.nudgeT > 0) {
        tv.nudgeT = Math.max(0, tv.nudgeT - dt * 4.2);
        nudgeOffsetX = Math.sin(tv.nudgeT * Math.PI * 5) * tv.nudgeT * 0.14;
      }
      const isDragged = this.activeDragSlot === i;
      const posLerp = isDragged ? dragPosLerp : restPosLerp;
      tv.currentPos.lerp(tv.targetPos, posLerp);
      tv.currentScale += (tv.targetScale - tv.currentScale) * scaleLerp;
      const posDistSq = tv.currentPos.distanceToSquared(tv.targetPos);
      const scaleDiff = Math.abs(tv.targetScale - tv.currentScale);
      if (!isDragged && tv.spawnAnimT >= 1 && tv.nudgeT <= 0 && posDistSq < 1e-5 && scaleDiff < 1e-4) {
        tv.currentPos.copy(tv.targetPos);
        tv.currentScale = tv.targetScale;
        tv.settled = true;
      }
      tv.group.position.set(tv.currentPos.x + nudgeOffsetX, tv.currentPos.y, tv.currentPos.z);
      tv.group.scale.setScalar(tv.currentScale);
      this.shadowsDirty = true;
      this.needsRender = true;
      if (isDragged && this.dragShadowMesh.visible) {
        this.dragShadowMesh.position.set(
          tv.currentPos.x + 0.22,
          BOARD_FLOOR_Y + 0.02,
          tv.currentPos.z + 0.24
        );
      }
    }
    if (this.shakeIntensity > 1e-3) {
      this.shakeTime += dt * 42;
      const sx = Math.sin(this.shakeTime * 1.1) * this.shakeIntensity;
      const sz = Math.cos(this.shakeTime * 1.5) * this.shakeIntensity;
      this.camera.position.set(
        this.cameraBasePos.x + sx,
        this.cameraBasePos.y,
        this.cameraBasePos.z + sz
      );
      this.shakeIntensity *= Math.exp(-12 * dt);
      if (this.shakeIntensity < 2e-3) {
        this.shakeIntensity = 0;
        this.camera.position.copy(this.cameraBasePos);
      }
      this.needsRender = true;
    }
    if (this.vfx && this.vfx.hasActiveEffects()) {
      this.vfx.update(dt);
      this.needsRender = true;
    }
  }
  /**
   * Demand-driven render: skips redundant WebGL frames when the board, tray, camera, and VFX are completely idle,
   * dramatically reducing mobile GPU power consumption and thermal throttling while thinking between moves.
   * Returns true if a frame was rendered, false if skipped.
   */
  render(force = false) {
    if (this.disposed) return false;
    if (!force && !this.needsRender && !this.shadowsDirty && !this.hasActiveAnimation()) {
      return false;
    }
    if (this.shadowsDirty) {
      this.renderer.shadowMap.needsUpdate = true;
      this.shadowsDirty = false;
    }
    this.needsRender = false;
    this.renderer.render(this.scene, this.camera);
    return true;
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.vfx) {
      this.vfx.dispose();
    }
    if (this.envRenderTarget) {
      this.envRenderTarget.dispose();
      this.envRenderTarget = null;
    }
    this.scene.environment = null;
    for (let i = 0; i < this.loadedTextures.length; i++) {
      this.loadedTextures[i].dispose();
    }
    this.loadedTextures.length = 0;
    for (let i = 0; i < this.disposableGeometries.length; i++) {
      this.disposableGeometries[i].dispose();
    }
    this.disposableGeometries.length = 0;
    for (let i = 0; i < this.disposableMaterials.length; i++) {
      this.disposableMaterials[i].dispose();
    }
    this.disposableMaterials.length = 0;
    if (this.boardInstancedMesh) {
      this.boardInstancedMesh.dispose();
    }
    if (this.cellDecals) {
      this.cellDecals.dispose();
      this.cellDecals = null;
    }
    if (this.keyLight?.shadow?.map) {
      this.keyLight.shadow.map.dispose();
      this.keyLight.shadow.map = null;
    }
    this.blockMaterials.clear();
    this.traySlotGroups.length = 0;
    this.traySlotCubes.length = 0;
    this.trayVisualPool.fill(null);
    this.trayVisuals.fill(null);
    this.ghostMeshes.length = 0;
    this.lineHighlightMeshes.length = 0;
    this.bouncingIndices.length = 0;
    this.scene.clear();
    this.renderer.dispose();
  }
};

// src/main.ts
var BEST_SCORE_KEY = "block_burst_best_score";
var ADAPTIVE_PROFILE_KEY = "block_burst_adaptive_profile";
var FONT_READY_TIMEOUT_MS = 1500;
var QUALITY_STEPDOWN_THRESHOLD_MS = 28;
var QUALITY_SAMPLE_WINDOW = 20;
var BlockBurstGame = class {
  canvas;
  sceneMgr;
  sound = new SoundController();
  director = new DifficultyDirector();
  timer = new THREE4.Timer();
  eventAbort = new AbortController();
  grid = createEmptyGrid();
  tray = [];
  screen = "title";
  score = 0;
  bestScore = 0;
  combo = 0;
  totalClears = 0;
  geniusCooldown = 0;
  paused = false;
  ready = false;
  destroyed = false;
  isNewBestThisRun = false;
  // Active drag state (coalesced to once per animation frame for zero-stutter high-Hz input)
  activeDragSlot = null;
  activePointerId = null;
  dragTouchLiftPx = 0;
  hasValidOrigin = false;
  lastValidOrigin = { r: 0, c: 0 };
  dragGridFloat = { floatR: 0, floatC: 0 };
  lastPreviewR = -999;
  lastPreviewC = -999;
  lastPreviewLines = null;
  pendingPointerMove = false;
  pendingPointerX = 0;
  pendingPointerY = 0;
  // DOM elements
  hudTop = document.getElementById("hud-top");
  hudScore = document.getElementById("hud-score");
  hudBest = document.getElementById("hud-best");
  comboBadge = document.getElementById("combo-badge");
  blastCallout = document.getElementById("blast-callout");
  blastCalloutWord = document.getElementById("blast-callout-word");
  blastCalloutPts = document.getElementById("blast-callout-pts");
  titleOverlay = document.getElementById("title-overlay");
  titleBestPill = document.getElementById("title-best-pill");
  titleBestVal = document.getElementById("title-best-val");
  btnStart = document.getElementById("btn-start");
  gameoverOverlay = document.getElementById("gameover-overlay");
  goSub = document.querySelector("#gameover-overlay .gameover-sub");
  goScore = document.getElementById("go-score");
  goBest = document.getElementById("go-best");
  newBestTag = document.getElementById("new-best-tag");
  btnRestart = document.getElementById("btn-restart");
  // Dirty-checked DOM state to avoid redundant textContent/classList writes
  lastHudScore = -1;
  lastHudBest = -1;
  lastTitleBest = -1;
  lastComboActive = false;
  lastComboText = "";
  // Simulation-driven timers & tracked handles (no untracked setTimeouts or orphan rAFs)
  calloutTimer = 0;
  scoreBumpTimer = 0;
  gameOverModalTimer = -1;
  lastCallout = "";
  rafId = 0;
  calloutRafId = 0;
  resizeRafId = 0;
  // Frame-time & adaptive quality telemetry
  renderCount = 0;
  skippedIdleFrames = 0;
  idleTimeSinceRender = 0;
  frameTimeSumMs = 0;
  frameTimeSamples = 0;
  avgFrameMs = 16.6;
  boundCellToWorldInto;
  constructor() {
    this.canvas = document.getElementById("game-canvas");
    this.sceneMgr = new WoodSceneManager(this.canvas);
    this.boundCellToWorldInto = (r, c, out) => this.sceneMgr.cellToWorldInto(r, c, out);
    this.bindEvents();
    this.registerWindowHandle();
  }
  async boot() {
    if (this.destroyed) return;
    try {
      const fontGate = Promise.race([
        document.fonts?.ready ?? Promise.resolve(),
        new Promise((resolve) => window.setTimeout(resolve, FONT_READY_TIMEOUT_MS))
      ]).catch(() => void 0);
      const [savedBest, savedProfile] = await Promise.all([
        loadState(BEST_SCORE_KEY, 0).catch(() => 0),
        loadState(ADAPTIVE_PROFILE_KEY, null).catch(() => null),
        this.sound.preload().catch(() => void 0),
        this.sceneMgr.initAssets(),
        fontGate
      ]);
      if (this.destroyed) return;
      this.bestScore = Number.isFinite(savedBest) && savedBest > 0 ? Math.floor(savedBest) : 0;
      this.director.hydrateProfile(savedProfile);
      this.updateScoreHud(false);
      this.ready = true;
      this.btnStart.textContent = "Play";
      this.btnStart.setAttribute("data-gate", "ready");
      this.sceneMgr.markDirty();
      this.syncHandleState();
      if (!document.hidden && !this.paused) {
        this.startLoop();
      } else {
        this.sceneMgr.render(true);
      }
    } catch (err) {
      console.error("BlockBurst boot error:", err);
      if (!this.destroyed) {
        this.btnStart.textContent = "Retry";
        this.btnStart.setAttribute("data-gate", "ready");
      }
    }
  }
  scheduleResize() {
    if (this.destroyed || this.resizeRafId !== 0) return;
    this.resizeRafId = requestAnimationFrame(() => {
      this.resizeRafId = 0;
      if (this.destroyed) return;
      this.sceneMgr.resize();
      if (this.paused) {
        this.sceneMgr.render(true);
      }
    });
  }
  cancelActiveDrag() {
    if (this.activeDragSlot === null) return;
    const slot = this.activeDragSlot;
    const pointerId = this.activePointerId;
    if (pointerId !== null) {
      try {
        if (this.canvas.hasPointerCapture(pointerId)) {
          this.canvas.releasePointerCapture(pointerId);
        }
      } catch {
      }
    }
    this.activeDragSlot = null;
    this.activePointerId = null;
    this.hasValidOrigin = false;
    this.lastPreviewR = -999;
    this.lastPreviewC = -999;
    this.lastPreviewLines = null;
    this.pendingPointerMove = false;
    this.canvas.classList.remove("dragging");
    this.sceneMgr.returnTrayPiece(slot);
  }
  startLoop() {
    if (this.destroyed || this.rafId !== 0 || this.paused) return;
    this.timer.reset();
    this.rafId = requestAnimationFrame(this.loop);
  }
  stopLoop() {
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }
  handleSuspend() {
    if (this.destroyed) return;
    this.cancelActiveDrag();
    this.paused = true;
    this.stopLoop();
    this.sound.suspend();
    this.syncHandleState();
  }
  handleResume() {
    if (this.destroyed || document.hidden) return;
    this.paused = false;
    this.timer.reset();
    this.sceneMgr.resize();
    this.sceneMgr.markDirty();
    this.sound.resume();
    if (this.ready) {
      this.startLoop();
    }
    this.syncHandleState();
  }
  bindEvents() {
    const sig = { signal: this.eventAbort.signal };
    const passiveSig = { passive: true, signal: this.eventAbort.signal };
    window.addEventListener("resize", () => this.scheduleResize(), passiveSig);
    window.addEventListener("orientationchange", () => this.scheduleResize(), passiveSig);
    window.visualViewport?.addEventListener("resize", () => this.scheduleResize(), passiveSig);
    this.canvas.addEventListener("contextmenu", (e) => e.preventDefault(), sig);
    this.canvas.addEventListener(
      "webglcontextlost",
      (e) => {
        e.preventDefault();
        this.handleSuspend();
      },
      sig
    );
    this.canvas.addEventListener(
      "webglcontextrestored",
      () => {
        this.handleResume();
      },
      sig
    );
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) {
          this.handleSuspend();
        } else {
          this.handleResume();
        }
      },
      sig
    );
    window.addEventListener("pagehide", () => this.handleSuspend(), sig);
    window.addEventListener("pageshow", () => this.handleResume(), sig);
    window.addEventListener("blur", () => this.cancelActiveDrag(), sig);
    window.addEventListener("focus", () => {
      if (!document.hidden && !this.paused) {
        this.sceneMgr.refreshCanvasRect();
        this.sound.resume();
      }
    }, sig);
    this.canvas.addEventListener("pointerdown", (e) => this.onPointerDown(e), sig);
    window.addEventListener("pointermove", (e) => this.onPointerMove(e), passiveSig);
    window.addEventListener("pointerup", (e) => this.onPointerUp(e), sig);
    window.addEventListener("pointercancel", (e) => this.onPointerUp(e), sig);
    this.btnStart.addEventListener(
      "click",
      () => {
        if (!this.ready) return;
        this.sound.unlockAndStartBgm();
        this.sound.playClick();
        this.startNewGame();
      },
      sig
    );
    this.btnRestart.addEventListener(
      "click",
      () => {
        this.sound.unlockAndStartBgm();
        this.sound.playClick();
        this.startNewGame();
      },
      sig
    );
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "m" || e.key === "M") {
          this.sound.toggleMute();
        } else if ((e.key === "Enter" || e.key === " ") && this.ready) {
          if (this.screen === "title" || this.screen === "gameover") {
            e.preventDefault();
            this.sound.unlockAndStartBgm();
            this.sound.playClick();
            this.startNewGame();
          }
        }
      },
      sig
    );
  }
  startNewGame() {
    if (this.destroyed) return;
    if (this.calloutRafId !== 0) {
      cancelAnimationFrame(this.calloutRafId);
      this.calloutRafId = 0;
    }
    this.screen = "playing";
    this.score = 0;
    this.combo = 0;
    this.totalClears = 0;
    this.geniusCooldown = 0;
    this.calloutTimer = 0;
    this.scoreBumpTimer = 0;
    this.gameOverModalTimer = -1;
    this.lastCallout = "";
    this.isNewBestThisRun = false;
    this.activeDragSlot = null;
    this.activePointerId = null;
    this.hasValidOrigin = false;
    this.lastPreviewR = -999;
    this.lastPreviewC = -999;
    this.lastPreviewLines = null;
    this.pendingPointerMove = false;
    this.canvas.classList.remove("dragging");
    this.hudScore.classList.remove("bump");
    this.grid = createEmptyGrid();
    this.sceneMgr.vfx?.reset();
    this.sceneMgr.clearBoardVisuals();
    this.sceneMgr.hideGhost();
    this.director.onNewGame();
    this.tray = this.director.spawnTray(this.grid);
    updateTrayFrozenStates(this.grid, this.tray);
    this.sceneMgr.setTrayPieces(this.tray);
    this.titleOverlay.classList.add("hidden");
    this.gameoverOverlay.classList.add("hidden");
    this.hudTop.classList.add("visible");
    if (this.lastComboActive) {
      this.lastComboActive = false;
      this.comboBadge.classList.remove("active");
    }
    this.blastCallout.classList.remove("show", "tier-1", "tier-2", "tier-3", "tier-4", "tier-5");
    this.updateScoreHud(false);
    this.sceneMgr.markDirty();
    this.syncHandleState();
  }
  onPointerDown(e) {
    if (this.paused || this.screen !== "playing" || this.activeDragSlot !== null) return;
    if (e.button !== 0 && e.pointerType === "mouse") return;
    this.sound.unlockAndStartBgm();
    const slot = this.sceneMgr.pickTraySlot(e.clientX, e.clientY);
    if (slot === null) return;
    const piece = this.tray[slot];
    if (!piece || piece.placed) return;
    if (piece.frozen) {
      this.sceneMgr.nudgeFrozenTrayPiece(slot);
      this.sound.playInvalid();
      navigator.vibrate?.(10);
      return;
    }
    this.activeDragSlot = slot;
    this.activePointerId = e.pointerId;
    this.hasValidOrigin = false;
    this.lastPreviewR = -999;
    this.lastPreviewC = -999;
    this.lastPreviewLines = null;
    this.pendingPointerMove = false;
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
    }
    this.dragTouchLiftPx = e.pointerType === "touch" ? 74 : 18;
    this.canvas.classList.add("dragging");
    this.sound.playPickup();
    this.updateDragFromPointer(e.clientX, e.clientY);
  }
  onPointerMove(e) {
    if (this.activeDragSlot === null || e.pointerId !== this.activePointerId) return;
    this.pendingPointerX = e.clientX;
    this.pendingPointerY = e.clientY;
    this.pendingPointerMove = true;
  }
  updateDragFromPointer(clientX, clientY) {
    if (this.activeDragSlot === null) return;
    const piece = this.tray[this.activeDragSlot];
    if (!piece || piece.placed || piece.frozen) return;
    const worldPos = this.sceneMgr.screenToBoardPlane(clientX, clientY, this.dragTouchLiftPx);
    if (!worldPos) return;
    this.sceneMgr.worldToGridFloatInto(worldPos.x, worldPos.z, piece.shape, this.dragGridFloat);
    const found = findBestValidPlacementInto(
      this.grid,
      piece.shape,
      this.dragGridFloat.floatR,
      this.dragGridFloat.floatC,
      this.lastValidOrigin
    );
    if (found) {
      this.hasValidOrigin = true;
      const r = this.lastValidOrigin.r;
      const c = this.lastValidOrigin.c;
      if (r !== this.lastPreviewR || c !== this.lastPreviewC) {
        this.lastPreviewR = r;
        this.lastPreviewC = c;
        this.lastPreviewLines = previewCompletedLines(this.grid, piece.shape, r, c);
      }
      this.sceneMgr.updateDragVisual(
        this.activeDragSlot,
        worldPos,
        this.lastValidOrigin,
        this.lastPreviewLines
      );
    } else {
      this.hasValidOrigin = false;
      this.lastPreviewR = -999;
      this.lastPreviewC = -999;
      this.lastPreviewLines = null;
      this.sceneMgr.updateDragVisual(this.activeDragSlot, worldPos, null, null);
    }
  }
  onPointerUp(e) {
    if (this.activeDragSlot === null || e.pointerId !== this.activePointerId) return;
    if (this.pendingPointerMove || e.clientX !== this.pendingPointerX || e.clientY !== this.pendingPointerY) {
      this.pendingPointerMove = false;
      this.updateDragFromPointer(e.clientX, e.clientY);
    }
    const slot = this.activeDragSlot;
    const hadValid = this.hasValidOrigin;
    const originR = this.lastValidOrigin.r;
    const originC = this.lastValidOrigin.c;
    try {
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
    } catch {
    }
    this.activeDragSlot = null;
    this.activePointerId = null;
    this.hasValidOrigin = false;
    this.lastPreviewR = -999;
    this.lastPreviewC = -999;
    this.lastPreviewLines = null;
    this.canvas.classList.remove("dragging");
    const piece = this.tray[slot];
    if (!piece || piece.placed || piece.frozen) return;
    if (hadValid && canPlaceShape(this.grid, piece.shape, originR, originC)) {
      this.executePlacement(slot, originR, originC);
    } else {
      this.sceneMgr.returnTrayPiece(slot);
      this.sound.playInvalid();
    }
  }
  executePlacement(slotIndex, originRow, originCol) {
    const piece = this.tray[slotIndex];
    if (!piece || piece.placed || piece.frozen) return;
    const occupiedBefore = countOccupiedCells(this.grid);
    const validSpotsBefore = countValidPlacements(this.grid, piece.shape);
    piece.placed = true;
    piece.frozen = false;
    this.sceneMgr.hideTrayPiece(slotIndex);
    const result = commitPlacement(this.grid, piece.shape, piece.colorId, originRow, originCol);
    for (let i = 0; i < result.placedCells.length; i++) {
      const cell = result.placedCells[i];
      this.sceneMgr.addBoardCube(cell.r, cell.c, piece.colorId, true);
    }
    this.sound.playPlace();
    this.sceneMgr.vfx.spawnPlacementDust(result.placedCells, this.boundCellToWorldInto);
    this.sceneMgr.triggerCameraShake(0.05);
    navigator.vibrate?.(12);
    const linesCleared = result.clearedRows.length + result.clearedCols.length;
    if (linesCleared > 0) {
      this.combo += 1;
      this.totalClears += 1;
      this.score += result.pointsEarned;
      if (this.score > this.bestScore) {
        this.bestScore = this.score;
        this.isNewBestThisRun = true;
        void saveState(BEST_SCORE_KEY, this.bestScore).catch(() => void 0);
      }
      const isCrowdedBoard = occupiedBefore >= 42;
      const isTightFit = validSpotsBefore <= 2 && occupiedBefore >= 24;
      const isUltraClutch = validSpotsBefore === 1 && occupiedBefore >= 42;
      const isGenius = (isCrowdedBoard || isTightFit) && (this.geniusCooldown <= 0 || isUltraClutch);
      if (isGenius) {
        this.geniusCooldown = 2;
      } else if (this.geniusCooldown > 0) {
        this.geniusCooldown -= 1;
      }
      this.sceneMgr.removeBoardCells(result.clearedCells);
      this.sceneMgr.vfx.spawnLineDrop(
        result.clearedCells,
        result.clearedRows,
        result.clearedCols,
        this.boundCellToWorldInto
      );
      this.sound.playLineDrop(linesCleared, this.combo, result.clearedCells.length);
      this.sceneMgr.triggerCameraShake(0.08 + Math.min(linesCleared, 3) * 0.03);
      navigator.vibrate?.([16, 22, 18]);
      this.updateScoreHud(true);
      this.showBlastCallout(linesCleared, result.pointsEarned, this.combo, isGenius);
    } else {
      this.combo = 0;
      if (this.lastComboActive) {
        this.lastComboActive = false;
        this.comboBadge.classList.remove("active");
      }
    }
    if (this.director.onPlacement(linesCleared)) {
      void saveState(ADAPTIVE_PROFILE_KEY, this.director.exportProfile()).catch(() => void 0);
    }
    let anyPlayable;
    if (this.tray.every((p) => p.placed)) {
      this.tray = this.director.spawnTray(this.grid);
      const freezeEval = updateTrayFrozenStates(this.grid, this.tray);
      this.sceneMgr.setTrayPieces(this.tray);
      anyPlayable = freezeEval.anyPlayable;
    } else {
      const freezeEval = updateTrayFrozenStates(this.grid, this.tray);
      this.sceneMgr.syncTrayFrozenVisuals(this.tray, freezeEval.newlyUnfrozen);
      if (freezeEval.newlyUnfrozen.length > 0) {
        this.sound.playUnfreeze();
      }
      anyPlayable = freezeEval.anyPlayable;
    }
    const boardFull = countOccupiedCells(this.grid) >= GRID_SIZE * GRID_SIZE;
    if (boardFull || !anyPlayable) {
      this.triggerGameOver(boardFull);
    }
    this.syncHandleState();
  }
  showBlastCallout(linesCleared, points, combo, isGenius) {
    if (combo >= 2) {
      const nextText = `COMBO \xD7${combo}`;
      if (nextText !== this.lastComboText) {
        this.lastComboText = nextText;
        this.comboBadge.textContent = nextText;
      }
      if (!this.lastComboActive) {
        this.lastComboActive = true;
        this.comboBadge.classList.add("active");
      }
    } else if (this.lastComboActive) {
      this.lastComboActive = false;
      this.comboBadge.classList.remove("active");
    }
    let word;
    let praiseRank;
    if (isGenius) {
      word = "Genius";
      praiseRank = 5;
    } else {
      praiseRank = Math.min(4, Math.max(1, Math.max(linesCleared, combo)));
      const praiseWords = ["Well", "Good", "Great", "Crazy"];
      word = praiseWords[praiseRank - 1];
    }
    this.lastCallout = word;
    this.blastCalloutWord.textContent = `${word}!`;
    this.blastCalloutPts.textContent = `+${points}`;
    this.blastCallout.classList.remove("show", "tier-1", "tier-2", "tier-3", "tier-4", "tier-5");
    if (this.calloutRafId !== 0) {
      cancelAnimationFrame(this.calloutRafId);
    }
    this.calloutRafId = requestAnimationFrame(() => {
      this.calloutRafId = 0;
      if (!this.destroyed && this.calloutTimer > 0) {
        this.blastCallout.classList.add("show", `tier-${praiseRank}`);
      }
    });
    this.calloutTimer = 1.45;
    this.sound.playPraiseVoice(word);
  }
  updateScoreHud(bump) {
    if (this.score !== this.lastHudScore) {
      this.lastHudScore = this.score;
      this.hudScore.textContent = String(this.score);
    }
    if (this.bestScore !== this.lastHudBest) {
      this.lastHudBest = this.bestScore;
      this.hudBest.textContent = String(this.bestScore);
    }
    if (this.bestScore !== this.lastTitleBest) {
      this.lastTitleBest = this.bestScore;
      if (this.bestScore > 0) {
        this.titleBestVal.textContent = String(this.bestScore);
        this.titleBestPill.classList.remove("hidden");
      } else {
        this.titleBestPill.classList.add("hidden");
      }
    }
    if (bump) {
      this.hudScore.classList.add("bump");
      this.scoreBumpTimer = 0.2;
    }
  }
  triggerGameOver(boardFull = false) {
    this.screen = "gameover";
    this.sound.playGameOver();
    const updatedProfile = this.director.onGameOver();
    void saveState(ADAPTIVE_PROFILE_KEY, updatedProfile).catch(() => void 0);
    if (this.score > this.bestScore) {
      this.bestScore = this.score;
      this.isNewBestThisRun = true;
      void saveState(BEST_SCORE_KEY, this.bestScore).catch(() => void 0);
    }
    this.goSub.textContent = boardFull ? "The board is completely full." : "None of the remaining blocks can fit on the board.";
    this.goScore.textContent = String(this.score);
    this.goBest.textContent = String(this.bestScore);
    this.newBestTag.classList.toggle("hidden", !this.isNewBestThisRun || this.score === 0);
    this.gameOverModalTimer = 0.42;
  }
  stepSimulation(dt) {
    if (this.pendingPointerMove) {
      this.pendingPointerMove = false;
      this.updateDragFromPointer(this.pendingPointerX, this.pendingPointerY);
    }
    if (this.scoreBumpTimer > 0) {
      this.scoreBumpTimer -= dt;
      if (this.scoreBumpTimer <= 0) {
        this.scoreBumpTimer = 0;
        this.hudScore.classList.remove("bump");
      }
    }
    if (this.calloutTimer > 0) {
      this.calloutTimer -= dt;
      if (this.calloutTimer <= 0) {
        this.calloutTimer = 0;
        this.blastCallout.classList.remove("show");
      }
    }
    if (this.gameOverModalTimer >= 0) {
      this.gameOverModalTimer -= dt;
      if (this.gameOverModalTimer <= 0) {
        this.gameOverModalTimer = -1;
        if (this.screen === "gameover") {
          this.gameoverOverlay.classList.remove("hidden");
        }
      }
    }
    this.sceneMgr.update(dt);
  }
  loop = (now) => {
    this.rafId = 0;
    if (this.destroyed || this.paused) return;
    this.rafId = requestAnimationFrame(this.loop);
    this.timer.update(now);
    const rawDeltaMs = this.timer.getDelta() * 1e3;
    const dt = Math.min(rawDeltaMs / 1e3, 0.05);
    this.stepSimulation(dt);
    const t0 = performance.now();
    this.idleTimeSinceRender += dt;
    const forceHeartbeat = this.idleTimeSinceRender >= 0.25;
    const didRender = this.sceneMgr.render(forceHeartbeat);
    if (didRender) {
      this.idleTimeSinceRender = 0;
      this.renderCount++;
      const renderMs = performance.now() - t0;
      if (!forceHeartbeat) {
        const activeFrameMs = Math.min(100, Math.max(renderMs, rawDeltaMs));
        this.frameTimeSumMs += activeFrameMs;
        this.frameTimeSamples++;
        if (this.frameTimeSamples >= QUALITY_SAMPLE_WINDOW) {
          this.avgFrameMs = this.frameTimeSumMs / this.frameTimeSamples;
          this.frameTimeSumMs = 0;
          this.frameTimeSamples = 0;
          if (this.avgFrameMs > QUALITY_STEPDOWN_THRESHOLD_MS) {
            if (this.sceneMgr.stepDownQuality()) {
              this.syncHandleState();
            }
          }
        }
      }
    } else {
      this.skippedIdleFrames++;
    }
  };
  getMetrics() {
    const info = this.sceneMgr.renderer.info;
    return {
      qualityTier: this.sceneMgr.getQualityTier(),
      dpr: this.sceneMgr.getAppliedDpr(),
      avgFrameMs: Number(this.avgFrameMs.toFixed(2)),
      renderCount: this.renderCount,
      skippedIdleFrames: this.skippedIdleFrames,
      drawCalls: info.render.calls,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      paused: this.paused
    };
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.paused = true;
    this.stopLoop();
    if (this.calloutRafId !== 0) {
      cancelAnimationFrame(this.calloutRafId);
      this.calloutRafId = 0;
    }
    if (this.resizeRafId !== 0) {
      cancelAnimationFrame(this.resizeRafId);
      this.resizeRafId = 0;
    }
    this.eventAbort.abort();
    this.sound.dispose();
    this.sceneMgr.dispose();
    if (window.game) {
      delete window.game;
    }
  }
  syncHandleState() {
    if (!window.game) return;
    const st = window.game.state;
    const snap = this.director.getSnapshot(this.grid);
    st.screen = this.screen;
    st.score = this.score;
    st.bestScore = this.bestScore;
    st.combo = this.combo;
    st.totalClears = this.totalClears;
    st.difficultyLevel = snap.difficultyLevel;
    st.effectiveDifficulty = snap.effectiveDifficulty;
    st.adaptivePhase = snap.phase;
    st.winStreak = snap.winStreak;
    st.movesWithoutClear = snap.movesWithoutClear;
    st.consecutiveLosses = snap.consecutiveLosses;
    st.reliefStrength = snap.reliefStrength;
    st.lives = this.screen === "gameover" ? 0 : 1;
    let remaining = 0;
    const frozenSlots = st.frozenSlots;
    frozenSlots.length = this.tray.length;
    for (let i = 0; i < this.tray.length; i++) {
      if (!this.tray[i].placed) remaining++;
      frozenSlots[i] = !this.tray[i].placed && this.tray[i].frozen;
    }
    st.trayRemaining = remaining;
    st.occupiedCells = countOccupiedCells(this.grid);
    st.lastCallout = this.lastCallout;
    st.ready = this.ready;
    st.paused = this.paused;
    st.qualityTier = this.sceneMgr.getQualityTier();
  }
  registerWindowHandle() {
    window.game = {
      state: {
        screen: this.screen,
        score: 0,
        bestScore: 0,
        combo: 0,
        totalClears: 0,
        difficultyLevel: 0,
        effectiveDifficulty: 0.05,
        adaptivePhase: "opening",
        winStreak: 0,
        movesWithoutClear: 0,
        consecutiveLosses: 0,
        reliefStrength: 0,
        lives: 1,
        player: { x: 0, y: 0, z: 0 },
        trayRemaining: 0,
        frozenSlots: [false, false, false],
        occupiedCells: 0,
        lastCallout: "",
        ready: false,
        paused: false,
        qualityTier: this.sceneMgr.getQualityTier()
      },
      sim: (seconds) => {
        if (this.destroyed) return;
        const steps = Math.max(1, Math.round(seconds * 60));
        const dt = seconds / steps;
        for (let i = 0; i < steps; i++) {
          this.stepSimulation(Math.min(dt, 0.05));
        }
        this.syncHandleState();
        this.sceneMgr.render(true);
      },
      pause: () => {
        this.handleSuspend();
      },
      resume: () => {
        this.handleResume();
      },
      destroy: () => {
        this.destroy();
      },
      getMetrics: () => this.getMetrics(),
      startGame: () => {
        if (this.ready && !this.destroyed) this.startNewGame();
      },
      restart: () => {
        if (this.ready && !this.destroyed) this.startNewGame();
      },
      placeFirstValid: () => {
        if (this.destroyed || this.screen !== "playing") return false;
        for (const piece of this.tray) {
          if (piece.placed || piece.frozen) continue;
          const pos = findFirstValidPlacement(this.grid, piece.shape);
          if (pos) {
            this.executePlacement(piece.slotIndex, pos.r, pos.c);
            return true;
          }
        }
        return false;
      },
      triggerDemoBlast: () => {
        if (this.destroyed || this.screen !== "playing") return false;
        for (let c = 0; c < 7; c++) {
          if (!this.grid[3][c]) {
            this.grid[3][c] = { colorId: "gold" };
            this.sceneMgr.addBoardCube(3, c, "gold", false);
          }
        }
        const dotShape = ALL_SHAPES[0];
        this.tray[0] = { slotIndex: 0, shape: dotShape, colorId: "gold", placed: false, frozen: false };
        this.executePlacement(0, 3, 7);
        return true;
      },
      setupScenario: (occupied, trayShapeIds) => {
        if (this.destroyed || this.screen !== "playing") return false;
        this.grid = createEmptyGrid();
        for (const [r, c] of occupied) {
          if (r >= 0 && r < GRID_SIZE && c >= 0 && c < GRID_SIZE) {
            this.grid[r][c] = { colorId: "gold" };
          }
        }
        this.sceneMgr.syncBoardFromGrid(this.grid);
        const pieces = [];
        for (let slot = 0; slot < 3; slot++) {
          const id = trayShapeIds[slot];
          const found = ALL_SHAPES.find((s) => s.id === id) ?? ALL_SHAPES[0];
          pieces.push({
            slotIndex: slot,
            shape: found,
            colorId: "gold",
            placed: false,
            frozen: false
          });
        }
        this.tray = pieces;
        const freezeEval = updateTrayFrozenStates(this.grid, this.tray);
        this.sceneMgr.setTrayPieces(this.tray);
        const boardFull = countOccupiedCells(this.grid) >= GRID_SIZE * GRID_SIZE;
        if (boardFull || !freezeEval.anyPlayable) {
          this.triggerGameOver(boardFull);
        }
        this.syncHandleState();
        this.sceneMgr.render(true);
        return true;
      }
    };
  }
};
if (window.game && typeof window.game.destroy === "function") {
  window.game.destroy();
}
var game = new BlockBurstGame();
void game.boot();
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiLi4vc3JjL21haW4udHMiLCAiLi4vLi4vb3B0L3BpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybS50cyIsICIuLi8uLi9vcHQvcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvLnRzIiwgIi4uL3NyYy9hdWRpb01hbmFnZXIudHMiLCAiLi4vc3JjL3NoYXBlcy50cyIsICIuLi9zcmMvYm9hcmRMb2dpYy50cyIsICIuLi9zcmMvZGlmZmljdWx0eURpcmVjdG9yLnRzIiwgIi4uL3NyYy9zY2VuZU1hbmFnZXIudHMiLCAiLi4vc3JjL3NoYWRlcldhcm11cC50cyIsICIuLi9zcmMvdmZ4LnRzIl0sCiAgInNvdXJjZXNDb250ZW50IjogWyJpbXBvcnQgKiBhcyBUSFJFRSBmcm9tICd0aHJlZSc7XG5pbXBvcnQgeyBsb2FkU3RhdGUsIHNhdmVTdGF0ZSB9IGZyb20gJ0BwaWxsb3dmb3J0L3dlYi1raXQvcGxhdGZvcm0nO1xuaW1wb3J0IHsgU291bmRDb250cm9sbGVyIH0gZnJvbSAnLi9hdWRpb01hbmFnZXInO1xuaW1wb3J0IHtcbiAgR1JJRF9TSVpFLFxuICBjYW5QbGFjZVNoYXBlLFxuICBjb21taXRQbGFjZW1lbnQsXG4gIGNvdW50T2NjdXBpZWRDZWxscyxcbiAgY291bnRWYWxpZFBsYWNlbWVudHMsXG4gIGNyZWF0ZUVtcHR5R3JpZCxcbiAgZmluZEJlc3RWYWxpZFBsYWNlbWVudEludG8sXG4gIGZpbmRGaXJzdFZhbGlkUGxhY2VtZW50LFxuICBwcmV2aWV3Q29tcGxldGVkTGluZXMsXG4gIHVwZGF0ZVRyYXlGcm96ZW5TdGF0ZXMsXG4gIHR5cGUgQm9hcmRHcmlkLFxufSBmcm9tICcuL2JvYXJkTG9naWMnO1xuaW1wb3J0IHsgRGlmZmljdWx0eURpcmVjdG9yIH0gZnJvbSAnLi9kaWZmaWN1bHR5RGlyZWN0b3InO1xuaW1wb3J0IHsgQUxMX1NIQVBFUyB9IGZyb20gJy4vc2hhcGVzJztcbmltcG9ydCB7IFdvb2RTY2VuZU1hbmFnZXIgfSBmcm9tICcuL3NjZW5lTWFuYWdlcic7XG5pbXBvcnQgdHlwZSB7XG4gIEFkYXB0aXZlUHJvZmlsZSxcbiAgQ2VsbENvb3JkLFxuICBHYW1lU2NyZWVuLFxuICBQZXJmb3JtYW5jZU1ldHJpY3MsXG4gIFRyYXlQaWVjZSxcbn0gZnJvbSAnLi90eXBlcyc7XG5cbmNvbnN0IEJFU1RfU0NPUkVfS0VZID0gJ2Jsb2NrX2J1cnN0X2Jlc3Rfc2NvcmUnO1xuY29uc3QgQURBUFRJVkVfUFJPRklMRV9LRVkgPSAnYmxvY2tfYnVyc3RfYWRhcHRpdmVfcHJvZmlsZSc7XG5jb25zdCBGT05UX1JFQURZX1RJTUVPVVRfTVMgPSAxNTAwO1xuY29uc3QgUVVBTElUWV9TVEVQRE9XTl9USFJFU0hPTERfTVMgPSAyODtcbmNvbnN0IFFVQUxJVFlfU0FNUExFX1dJTkRPVyA9IDIwO1xuXG5jbGFzcyBCbG9ja0J1cnN0R2FtZSB7XG4gIHByaXZhdGUgY2FudmFzOiBIVE1MQ2FudmFzRWxlbWVudDtcbiAgcHJpdmF0ZSBzY2VuZU1ncjogV29vZFNjZW5lTWFuYWdlcjtcbiAgcHJpdmF0ZSBzb3VuZCA9IG5ldyBTb3VuZENvbnRyb2xsZXIoKTtcbiAgcHJpdmF0ZSBkaXJlY3RvciA9IG5ldyBEaWZmaWN1bHR5RGlyZWN0b3IoKTtcbiAgcHJpdmF0ZSB0aW1lciA9IG5ldyBUSFJFRS5UaW1lcigpO1xuICBwcml2YXRlIGV2ZW50QWJvcnQgPSBuZXcgQWJvcnRDb250cm9sbGVyKCk7XG5cbiAgcHJpdmF0ZSBncmlkOiBCb2FyZEdyaWQgPSBjcmVhdGVFbXB0eUdyaWQoKTtcbiAgcHJpdmF0ZSB0cmF5OiBUcmF5UGllY2VbXSA9IFtdO1xuICBwcml2YXRlIHNjcmVlbjogR2FtZVNjcmVlbiA9ICd0aXRsZSc7XG4gIHByaXZhdGUgc2NvcmUgPSAwO1xuICBwcml2YXRlIGJlc3RTY29yZSA9IDA7XG4gIHByaXZhdGUgY29tYm8gPSAwO1xuICBwcml2YXRlIHRvdGFsQ2xlYXJzID0gMDtcbiAgcHJpdmF0ZSBnZW5pdXNDb29sZG93biA9IDA7XG4gIHByaXZhdGUgcGF1c2VkID0gZmFsc2U7XG4gIHByaXZhdGUgcmVhZHkgPSBmYWxzZTtcbiAgcHJpdmF0ZSBkZXN0cm95ZWQgPSBmYWxzZTtcbiAgcHJpdmF0ZSBpc05ld0Jlc3RUaGlzUnVuID0gZmFsc2U7XG5cbiAgLy8gQWN0aXZlIGRyYWcgc3RhdGUgKGNvYWxlc2NlZCB0byBvbmNlIHBlciBhbmltYXRpb24gZnJhbWUgZm9yIHplcm8tc3R1dHRlciBoaWdoLUh6IGlucHV0KVxuICBwcml2YXRlIGFjdGl2ZURyYWdTbG90OiBudW1iZXIgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBhY3RpdmVQb2ludGVySWQ6IG51bWJlciB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIGRyYWdUb3VjaExpZnRQeCA9IDA7XG4gIHByaXZhdGUgaGFzVmFsaWRPcmlnaW4gPSBmYWxzZTtcbiAgcHJpdmF0ZSBsYXN0VmFsaWRPcmlnaW46IENlbGxDb29yZCA9IHsgcjogMCwgYzogMCB9O1xuICBwcml2YXRlIGRyYWdHcmlkRmxvYXQgPSB7IGZsb2F0UjogMCwgZmxvYXRDOiAwIH07XG4gIHByaXZhdGUgbGFzdFByZXZpZXdSID0gLTk5OTtcbiAgcHJpdmF0ZSBsYXN0UHJldmlld0MgPSAtOTk5O1xuICBwcml2YXRlIGxhc3RQcmV2aWV3TGluZXM6IHsgcm93czogbnVtYmVyW107IGNvbHM6IG51bWJlcltdIH0gfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBwZW5kaW5nUG9pbnRlck1vdmUgPSBmYWxzZTtcbiAgcHJpdmF0ZSBwZW5kaW5nUG9pbnRlclggPSAwO1xuICBwcml2YXRlIHBlbmRpbmdQb2ludGVyWSA9IDA7XG5cbiAgLy8gRE9NIGVsZW1lbnRzXG4gIHByaXZhdGUgaHVkVG9wID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2h1ZC10b3AnKSE7XG4gIHByaXZhdGUgaHVkU2NvcmUgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLXNjb3JlJykhO1xuICBwcml2YXRlIGh1ZEJlc3QgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLWJlc3QnKSE7XG4gIHByaXZhdGUgY29tYm9CYWRnZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjb21iby1iYWRnZScpITtcbiAgcHJpdmF0ZSBibGFzdENhbGxvdXQgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYmxhc3QtY2FsbG91dCcpITtcbiAgcHJpdmF0ZSBibGFzdENhbGxvdXRXb3JkID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2JsYXN0LWNhbGxvdXQtd29yZCcpITtcbiAgcHJpdmF0ZSBibGFzdENhbGxvdXRQdHMgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYmxhc3QtY2FsbG91dC1wdHMnKSE7XG4gIHByaXZhdGUgdGl0bGVPdmVybGF5ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3RpdGxlLW92ZXJsYXknKSE7XG4gIHByaXZhdGUgdGl0bGVCZXN0UGlsbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd0aXRsZS1iZXN0LXBpbGwnKSE7XG4gIHByaXZhdGUgdGl0bGVCZXN0VmFsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3RpdGxlLWJlc3QtdmFsJykhO1xuICBwcml2YXRlIGJ0blN0YXJ0ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi1zdGFydCcpIGFzIEhUTUxCdXR0b25FbGVtZW50O1xuICBwcml2YXRlIGdhbWVvdmVyT3ZlcmxheSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnYW1lb3Zlci1vdmVybGF5JykhO1xuICBwcml2YXRlIGdvU3ViID0gZG9jdW1lbnQucXVlcnlTZWxlY3RvcignI2dhbWVvdmVyLW92ZXJsYXkgLmdhbWVvdmVyLXN1YicpITtcbiAgcHJpdmF0ZSBnb1Njb3JlID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2dvLXNjb3JlJykhO1xuICBwcml2YXRlIGdvQmVzdCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnby1iZXN0JykhO1xuICBwcml2YXRlIG5ld0Jlc3RUYWcgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbmV3LWJlc3QtdGFnJykhO1xuICBwcml2YXRlIGJ0blJlc3RhcnQgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXJlc3RhcnQnKSBhcyBIVE1MQnV0dG9uRWxlbWVudDtcblxuICAvLyBEaXJ0eS1jaGVja2VkIERPTSBzdGF0ZSB0byBhdm9pZCByZWR1bmRhbnQgdGV4dENvbnRlbnQvY2xhc3NMaXN0IHdyaXRlc1xuICBwcml2YXRlIGxhc3RIdWRTY29yZSA9IC0xO1xuICBwcml2YXRlIGxhc3RIdWRCZXN0ID0gLTE7XG4gIHByaXZhdGUgbGFzdFRpdGxlQmVzdCA9IC0xO1xuICBwcml2YXRlIGxhc3RDb21ib0FjdGl2ZSA9IGZhbHNlO1xuICBwcml2YXRlIGxhc3RDb21ib1RleHQgPSAnJztcblxuICAvLyBTaW11bGF0aW9uLWRyaXZlbiB0aW1lcnMgJiB0cmFja2VkIGhhbmRsZXMgKG5vIHVudHJhY2tlZCBzZXRUaW1lb3V0cyBvciBvcnBoYW4gckFGcylcbiAgcHJpdmF0ZSBjYWxsb3V0VGltZXIgPSAwO1xuICBwcml2YXRlIHNjb3JlQnVtcFRpbWVyID0gMDtcbiAgcHJpdmF0ZSBnYW1lT3Zlck1vZGFsVGltZXIgPSAtMTtcbiAgcHJpdmF0ZSBsYXN0Q2FsbG91dCA9ICcnO1xuICBwcml2YXRlIHJhZklkID0gMDtcbiAgcHJpdmF0ZSBjYWxsb3V0UmFmSWQgPSAwO1xuICBwcml2YXRlIHJlc2l6ZVJhZklkID0gMDtcblxuICAvLyBGcmFtZS10aW1lICYgYWRhcHRpdmUgcXVhbGl0eSB0ZWxlbWV0cnlcbiAgcHJpdmF0ZSByZW5kZXJDb3VudCA9IDA7XG4gIHByaXZhdGUgc2tpcHBlZElkbGVGcmFtZXMgPSAwO1xuICBwcml2YXRlIGlkbGVUaW1lU2luY2VSZW5kZXIgPSAwO1xuICBwcml2YXRlIGZyYW1lVGltZVN1bU1zID0gMDtcbiAgcHJpdmF0ZSBmcmFtZVRpbWVTYW1wbGVzID0gMDtcbiAgcHJpdmF0ZSBhdmdGcmFtZU1zID0gMTYuNjtcbiAgcHJpdmF0ZSBib3VuZENlbGxUb1dvcmxkSW50bzogKHI6IG51bWJlciwgYzogbnVtYmVyLCBvdXQ6IFRIUkVFLlZlY3RvcjMpID0+IFRIUkVFLlZlY3RvcjM7XG5cbiAgY29uc3RydWN0b3IoKSB7XG4gICAgdGhpcy5jYW52YXMgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ2FtZS1jYW52YXMnKSBhcyBIVE1MQ2FudmFzRWxlbWVudDtcbiAgICB0aGlzLnNjZW5lTWdyID0gbmV3IFdvb2RTY2VuZU1hbmFnZXIodGhpcy5jYW52YXMpO1xuICAgIHRoaXMuYm91bmRDZWxsVG9Xb3JsZEludG8gPSAociwgYywgb3V0KSA9PiB0aGlzLnNjZW5lTWdyLmNlbGxUb1dvcmxkSW50byhyLCBjLCBvdXQpO1xuICAgIHRoaXMuYmluZEV2ZW50cygpO1xuICAgIHRoaXMucmVnaXN0ZXJXaW5kb3dIYW5kbGUoKTtcbiAgfVxuXG4gIGFzeW5jIGJvb3QoKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgaWYgKHRoaXMuZGVzdHJveWVkKSByZXR1cm47XG4gICAgdHJ5IHtcbiAgICAgIGNvbnN0IGZvbnRHYXRlID0gUHJvbWlzZS5yYWNlKFtcbiAgICAgICAgZG9jdW1lbnQuZm9udHM/LnJlYWR5ID8/IFByb21pc2UucmVzb2x2ZSgpLFxuICAgICAgICBuZXcgUHJvbWlzZTx2b2lkPigocmVzb2x2ZSkgPT4gd2luZG93LnNldFRpbWVvdXQocmVzb2x2ZSwgRk9OVF9SRUFEWV9USU1FT1VUX01TKSksXG4gICAgICBdKS5jYXRjaCgoKSA9PiB1bmRlZmluZWQpO1xuXG4gICAgICAvLyBMb2FkIHBlcnNpc3RlbnQgYmVzdCBzY29yZSwgYWRhcHRpdmUgcHJvZmlsZSwgYW5kIHByZWxvYWQgYXVkaW8gKyAzRCBhc3NldHMgaW4gcGFyYWxsZWxcbiAgICAgIGNvbnN0IFtzYXZlZEJlc3QsIHNhdmVkUHJvZmlsZV0gPSBhd2FpdCBQcm9taXNlLmFsbChbXG4gICAgICAgIGxvYWRTdGF0ZTxudW1iZXI+KEJFU1RfU0NPUkVfS0VZLCAwKS5jYXRjaCgoKSA9PiAwKSxcbiAgICAgICAgbG9hZFN0YXRlPEFkYXB0aXZlUHJvZmlsZSB8IG51bGw+KEFEQVBUSVZFX1BST0ZJTEVfS0VZLCBudWxsKS5jYXRjaCgoKSA9PiBudWxsKSxcbiAgICAgICAgdGhpcy5zb3VuZC5wcmVsb2FkKCkuY2F0Y2goKCkgPT4gdW5kZWZpbmVkKSxcbiAgICAgICAgdGhpcy5zY2VuZU1nci5pbml0QXNzZXRzKCksXG4gICAgICAgIGZvbnRHYXRlLFxuICAgICAgXSk7XG5cbiAgICAgIGlmICh0aGlzLmRlc3Ryb3llZCkgcmV0dXJuO1xuXG4gICAgICB0aGlzLmJlc3RTY29yZSA9IE51bWJlci5pc0Zpbml0ZShzYXZlZEJlc3QpICYmIHNhdmVkQmVzdCA+IDAgPyBNYXRoLmZsb29yKHNhdmVkQmVzdCkgOiAwO1xuICAgICAgdGhpcy5kaXJlY3Rvci5oeWRyYXRlUHJvZmlsZShzYXZlZFByb2ZpbGUpO1xuICAgICAgdGhpcy51cGRhdGVTY29yZUh1ZChmYWxzZSk7XG5cbiAgICAgIHRoaXMucmVhZHkgPSB0cnVlO1xuICAgICAgdGhpcy5idG5TdGFydC50ZXh0Q29udGVudCA9ICdQbGF5JztcbiAgICAgIHRoaXMuYnRuU3RhcnQuc2V0QXR0cmlidXRlKCdkYXRhLWdhdGUnLCAncmVhZHknKTtcbiAgICAgIHRoaXMuc2NlbmVNZ3IubWFya0RpcnR5KCk7XG4gICAgICB0aGlzLnN5bmNIYW5kbGVTdGF0ZSgpO1xuXG4gICAgICAvLyBTdGFydCByZW5kZXIgbG9vcCAob25seSBpZiBjdXJyZW50bHkgZm9yZWdyb3VuZGVkKVxuICAgICAgaWYgKCFkb2N1bWVudC5oaWRkZW4gJiYgIXRoaXMucGF1c2VkKSB7XG4gICAgICAgIHRoaXMuc3RhcnRMb29wKCk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICB0aGlzLnNjZW5lTWdyLnJlbmRlcih0cnVlKTtcbiAgICAgIH1cbiAgICB9IGNhdGNoIChlcnIpIHtcbiAgICAgIGNvbnNvbGUuZXJyb3IoJ0Jsb2NrQnVyc3QgYm9vdCBlcnJvcjonLCBlcnIpO1xuICAgICAgaWYgKCF0aGlzLmRlc3Ryb3llZCkge1xuICAgICAgICB0aGlzLmJ0blN0YXJ0LnRleHRDb250ZW50ID0gJ1JldHJ5JztcbiAgICAgICAgdGhpcy5idG5TdGFydC5zZXRBdHRyaWJ1dGUoJ2RhdGEtZ2F0ZScsICdyZWFkeScpO1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgc2NoZWR1bGVSZXNpemUoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuZGVzdHJveWVkIHx8IHRoaXMucmVzaXplUmFmSWQgIT09IDApIHJldHVybjtcbiAgICB0aGlzLnJlc2l6ZVJhZklkID0gcmVxdWVzdEFuaW1hdGlvbkZyYW1lKCgpID0+IHtcbiAgICAgIHRoaXMucmVzaXplUmFmSWQgPSAwO1xuICAgICAgaWYgKHRoaXMuZGVzdHJveWVkKSByZXR1cm47XG4gICAgICB0aGlzLnNjZW5lTWdyLnJlc2l6ZSgpO1xuICAgICAgaWYgKHRoaXMucGF1c2VkKSB7XG4gICAgICAgIHRoaXMuc2NlbmVNZ3IucmVuZGVyKHRydWUpO1xuICAgICAgfVxuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSBjYW5jZWxBY3RpdmVEcmFnKCk6IHZvaWQge1xuICAgIGlmICh0aGlzLmFjdGl2ZURyYWdTbG90ID09PSBudWxsKSByZXR1cm47XG4gICAgY29uc3Qgc2xvdCA9IHRoaXMuYWN0aXZlRHJhZ1Nsb3Q7XG4gICAgY29uc3QgcG9pbnRlcklkID0gdGhpcy5hY3RpdmVQb2ludGVySWQ7XG4gICAgaWYgKHBvaW50ZXJJZCAhPT0gbnVsbCkge1xuICAgICAgdHJ5IHtcbiAgICAgICAgaWYgKHRoaXMuY2FudmFzLmhhc1BvaW50ZXJDYXB0dXJlKHBvaW50ZXJJZCkpIHtcbiAgICAgICAgICB0aGlzLmNhbnZhcy5yZWxlYXNlUG9pbnRlckNhcHR1cmUocG9pbnRlcklkKTtcbiAgICAgICAgfVxuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIC8vIElnbm9yZVxuICAgICAgfVxuICAgIH1cbiAgICB0aGlzLmFjdGl2ZURyYWdTbG90ID0gbnVsbDtcbiAgICB0aGlzLmFjdGl2ZVBvaW50ZXJJZCA9IG51bGw7XG4gICAgdGhpcy5oYXNWYWxpZE9yaWdpbiA9IGZhbHNlO1xuICAgIHRoaXMubGFzdFByZXZpZXdSID0gLTk5OTtcbiAgICB0aGlzLmxhc3RQcmV2aWV3QyA9IC05OTk7XG4gICAgdGhpcy5sYXN0UHJldmlld0xpbmVzID0gbnVsbDtcbiAgICB0aGlzLnBlbmRpbmdQb2ludGVyTW92ZSA9IGZhbHNlO1xuICAgIHRoaXMuY2FudmFzLmNsYXNzTGlzdC5yZW1vdmUoJ2RyYWdnaW5nJyk7XG4gICAgdGhpcy5zY2VuZU1nci5yZXR1cm5UcmF5UGllY2Uoc2xvdCk7XG4gIH1cblxuICBwcml2YXRlIHN0YXJ0TG9vcCgpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5kZXN0cm95ZWQgfHwgdGhpcy5yYWZJZCAhPT0gMCB8fCB0aGlzLnBhdXNlZCkgcmV0dXJuO1xuICAgIHRoaXMudGltZXIucmVzZXQoKTtcbiAgICB0aGlzLnJhZklkID0gcmVxdWVzdEFuaW1hdGlvbkZyYW1lKHRoaXMubG9vcCk7XG4gIH1cblxuICBwcml2YXRlIHN0b3BMb29wKCk6IHZvaWQge1xuICAgIGlmICh0aGlzLnJhZklkICE9PSAwKSB7XG4gICAgICBjYW5jZWxBbmltYXRpb25GcmFtZSh0aGlzLnJhZklkKTtcbiAgICAgIHRoaXMucmFmSWQgPSAwO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBoYW5kbGVTdXNwZW5kKCk6IHZvaWQge1xuICAgIGlmICh0aGlzLmRlc3Ryb3llZCkgcmV0dXJuO1xuICAgIHRoaXMuY2FuY2VsQWN0aXZlRHJhZygpO1xuICAgIHRoaXMucGF1c2VkID0gdHJ1ZTtcbiAgICB0aGlzLnN0b3BMb29wKCk7XG4gICAgdGhpcy5zb3VuZC5zdXNwZW5kKCk7XG4gICAgdGhpcy5zeW5jSGFuZGxlU3RhdGUoKTtcbiAgfVxuXG4gIHB1YmxpYyBoYW5kbGVSZXN1bWUoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuZGVzdHJveWVkIHx8IGRvY3VtZW50LmhpZGRlbikgcmV0dXJuO1xuICAgIHRoaXMucGF1c2VkID0gZmFsc2U7XG4gICAgdGhpcy50aW1lci5yZXNldCgpO1xuICAgIHRoaXMuc2NlbmVNZ3IucmVzaXplKCk7XG4gICAgdGhpcy5zY2VuZU1nci5tYXJrRGlydHkoKTtcbiAgICB0aGlzLnNvdW5kLnJlc3VtZSgpO1xuICAgIGlmICh0aGlzLnJlYWR5KSB7XG4gICAgICB0aGlzLnN0YXJ0TG9vcCgpO1xuICAgIH1cbiAgICB0aGlzLnN5bmNIYW5kbGVTdGF0ZSgpO1xuICB9XG5cbiAgcHJpdmF0ZSBiaW5kRXZlbnRzKCk6IHZvaWQge1xuICAgIGNvbnN0IHNpZyA9IHsgc2lnbmFsOiB0aGlzLmV2ZW50QWJvcnQuc2lnbmFsIH07XG4gICAgY29uc3QgcGFzc2l2ZVNpZyA9IHsgcGFzc2l2ZTogdHJ1ZSwgc2lnbmFsOiB0aGlzLmV2ZW50QWJvcnQuc2lnbmFsIH07XG5cbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigncmVzaXplJywgKCkgPT4gdGhpcy5zY2hlZHVsZVJlc2l6ZSgpLCBwYXNzaXZlU2lnKTtcbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcignb3JpZW50YXRpb25jaGFuZ2UnLCAoKSA9PiB0aGlzLnNjaGVkdWxlUmVzaXplKCksIHBhc3NpdmVTaWcpO1xuICAgIHdpbmRvdy52aXN1YWxWaWV3cG9ydD8uYWRkRXZlbnRMaXN0ZW5lcigncmVzaXplJywgKCkgPT4gdGhpcy5zY2hlZHVsZVJlc2l6ZSgpLCBwYXNzaXZlU2lnKTtcblxuICAgIHRoaXMuY2FudmFzLmFkZEV2ZW50TGlzdGVuZXIoJ2NvbnRleHRtZW51JywgKGUpID0+IGUucHJldmVudERlZmF1bHQoKSwgc2lnKTtcblxuICAgIHRoaXMuY2FudmFzLmFkZEV2ZW50TGlzdGVuZXIoXG4gICAgICAnd2ViZ2xjb250ZXh0bG9zdCcsXG4gICAgICAoZSkgPT4ge1xuICAgICAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgICAgIHRoaXMuaGFuZGxlU3VzcGVuZCgpO1xuICAgICAgfSxcbiAgICAgIHNpZyxcbiAgICApO1xuICAgIHRoaXMuY2FudmFzLmFkZEV2ZW50TGlzdGVuZXIoXG4gICAgICAnd2ViZ2xjb250ZXh0cmVzdG9yZWQnLFxuICAgICAgKCkgPT4ge1xuICAgICAgICB0aGlzLmhhbmRsZVJlc3VtZSgpO1xuICAgICAgfSxcbiAgICAgIHNpZyxcbiAgICApO1xuXG4gICAgLy8gRnVsbCBtb2JpbGUgV2ViVmlldyAmIGJyb3dzZXIgbGlmZWN5Y2xlOiB2aXNpYmlsaXR5Y2hhbmdlLCBwYWdlaGlkZS9wYWdlc2hvdywgYmx1ci9mb2N1c1xuICAgIGRvY3VtZW50LmFkZEV2ZW50TGlzdGVuZXIoXG4gICAgICAndmlzaWJpbGl0eWNoYW5nZScsXG4gICAgICAoKSA9PiB7XG4gICAgICAgIGlmIChkb2N1bWVudC5oaWRkZW4pIHtcbiAgICAgICAgICB0aGlzLmhhbmRsZVN1c3BlbmQoKTtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICB0aGlzLmhhbmRsZVJlc3VtZSgpO1xuICAgICAgICB9XG4gICAgICB9LFxuICAgICAgc2lnLFxuICAgICk7XG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3BhZ2VoaWRlJywgKCkgPT4gdGhpcy5oYW5kbGVTdXNwZW5kKCksIHNpZyk7XG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3BhZ2VzaG93JywgKCkgPT4gdGhpcy5oYW5kbGVSZXN1bWUoKSwgc2lnKTtcbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcignYmx1cicsICgpID0+IHRoaXMuY2FuY2VsQWN0aXZlRHJhZygpLCBzaWcpO1xuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdmb2N1cycsICgpID0+IHtcbiAgICAgIGlmICghZG9jdW1lbnQuaGlkZGVuICYmICF0aGlzLnBhdXNlZCkge1xuICAgICAgICB0aGlzLnNjZW5lTWdyLnJlZnJlc2hDYW52YXNSZWN0KCk7XG4gICAgICAgIHRoaXMuc291bmQucmVzdW1lKCk7XG4gICAgICB9XG4gICAgfSwgc2lnKTtcblxuICAgIC8vIFBvaW50ZXIgZHJhZy1hbmQtZHJvcCBvbiBjYW52YXMgKG5vIGNhbWVyYSByb3RhdGlvbiBvciBvcmJpdCBjb250cm9scylcbiAgICB0aGlzLmNhbnZhcy5hZGRFdmVudExpc3RlbmVyKCdwb2ludGVyZG93bicsIChlKSA9PiB0aGlzLm9uUG9pbnRlckRvd24oZSksIHNpZyk7XG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJtb3ZlJywgKGUpID0+IHRoaXMub25Qb2ludGVyTW92ZShlKSwgcGFzc2l2ZVNpZyk7XG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJ1cCcsIChlKSA9PiB0aGlzLm9uUG9pbnRlclVwKGUpLCBzaWcpO1xuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdwb2ludGVyY2FuY2VsJywgKGUpID0+IHRoaXMub25Qb2ludGVyVXAoZSksIHNpZyk7XG5cbiAgICAvLyBVSSBCdXR0b25zXG4gICAgdGhpcy5idG5TdGFydC5hZGRFdmVudExpc3RlbmVyKFxuICAgICAgJ2NsaWNrJyxcbiAgICAgICgpID0+IHtcbiAgICAgICAgaWYgKCF0aGlzLnJlYWR5KSByZXR1cm47XG4gICAgICAgIHRoaXMuc291bmQudW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgICAgdGhpcy5zdGFydE5ld0dhbWUoKTtcbiAgICAgIH0sXG4gICAgICBzaWcsXG4gICAgKTtcblxuICAgIHRoaXMuYnRuUmVzdGFydC5hZGRFdmVudExpc3RlbmVyKFxuICAgICAgJ2NsaWNrJyxcbiAgICAgICgpID0+IHtcbiAgICAgICAgdGhpcy5zb3VuZC51bmxvY2tBbmRTdGFydEJnbSgpO1xuICAgICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgICB0aGlzLnN0YXJ0TmV3R2FtZSgpO1xuICAgICAgfSxcbiAgICAgIHNpZyxcbiAgICApO1xuXG4gICAgLy8gS2V5Ym9hcmQgc2hvcnRjdXQ6IEVudGVyL1NwYWNlIHRvIHN0YXJ0IG9yIHJlc3RhcnQsIE0gdG8gbXV0ZVxuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKFxuICAgICAgJ2tleWRvd24nLFxuICAgICAgKGUpID0+IHtcbiAgICAgICAgaWYgKGUua2V5ID09PSAnbScgfHwgZS5rZXkgPT09ICdNJykge1xuICAgICAgICAgIHRoaXMuc291bmQudG9nZ2xlTXV0ZSgpO1xuICAgICAgICB9IGVsc2UgaWYgKChlLmtleSA9PT0gJ0VudGVyJyB8fCBlLmtleSA9PT0gJyAnKSAmJiB0aGlzLnJlYWR5KSB7XG4gICAgICAgICAgaWYgKHRoaXMuc2NyZWVuID09PSAndGl0bGUnIHx8IHRoaXMuc2NyZWVuID09PSAnZ2FtZW92ZXInKSB7XG4gICAgICAgICAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgICAgICAgICB0aGlzLnNvdW5kLnVubG9ja0FuZFN0YXJ0QmdtKCk7XG4gICAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgICAgICAgdGhpcy5zdGFydE5ld0dhbWUoKTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH0sXG4gICAgICBzaWcsXG4gICAgKTtcbiAgfVxuXG4gIHB1YmxpYyBzdGFydE5ld0dhbWUoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuZGVzdHJveWVkKSByZXR1cm47XG4gICAgaWYgKHRoaXMuY2FsbG91dFJhZklkICE9PSAwKSB7XG4gICAgICBjYW5jZWxBbmltYXRpb25GcmFtZSh0aGlzLmNhbGxvdXRSYWZJZCk7XG4gICAgICB0aGlzLmNhbGxvdXRSYWZJZCA9IDA7XG4gICAgfVxuXG4gICAgdGhpcy5zY3JlZW4gPSAncGxheWluZyc7XG4gICAgdGhpcy5zY29yZSA9IDA7XG4gICAgdGhpcy5jb21ibyA9IDA7XG4gICAgdGhpcy50b3RhbENsZWFycyA9IDA7XG4gICAgdGhpcy5nZW5pdXNDb29sZG93biA9IDA7XG4gICAgdGhpcy5jYWxsb3V0VGltZXIgPSAwO1xuICAgIHRoaXMuc2NvcmVCdW1wVGltZXIgPSAwO1xuICAgIHRoaXMuZ2FtZU92ZXJNb2RhbFRpbWVyID0gLTE7XG4gICAgdGhpcy5sYXN0Q2FsbG91dCA9ICcnO1xuICAgIHRoaXMuaXNOZXdCZXN0VGhpc1J1biA9IGZhbHNlO1xuICAgIHRoaXMuYWN0aXZlRHJhZ1Nsb3QgPSBudWxsO1xuICAgIHRoaXMuYWN0aXZlUG9pbnRlcklkID0gbnVsbDtcbiAgICB0aGlzLmhhc1ZhbGlkT3JpZ2luID0gZmFsc2U7XG4gICAgdGhpcy5sYXN0UHJldmlld1IgPSAtOTk5O1xuICAgIHRoaXMubGFzdFByZXZpZXdDID0gLTk5OTtcbiAgICB0aGlzLmxhc3RQcmV2aWV3TGluZXMgPSBudWxsO1xuICAgIHRoaXMucGVuZGluZ1BvaW50ZXJNb3ZlID0gZmFsc2U7XG4gICAgdGhpcy5jYW52YXMuY2xhc3NMaXN0LnJlbW92ZSgnZHJhZ2dpbmcnKTtcbiAgICB0aGlzLmh1ZFNjb3JlLmNsYXNzTGlzdC5yZW1vdmUoJ2J1bXAnKTtcblxuICAgIHRoaXMuZ3JpZCA9IGNyZWF0ZUVtcHR5R3JpZCgpO1xuICAgIHRoaXMuc2NlbmVNZ3IudmZ4Py5yZXNldCgpO1xuICAgIHRoaXMuc2NlbmVNZ3IuY2xlYXJCb2FyZFZpc3VhbHMoKTtcbiAgICB0aGlzLnNjZW5lTWdyLmhpZGVHaG9zdCgpO1xuXG4gICAgdGhpcy5kaXJlY3Rvci5vbk5ld0dhbWUoKTtcbiAgICB0aGlzLnRyYXkgPSB0aGlzLmRpcmVjdG9yLnNwYXduVHJheSh0aGlzLmdyaWQpO1xuICAgIHVwZGF0ZVRyYXlGcm96ZW5TdGF0ZXModGhpcy5ncmlkLCB0aGlzLnRyYXkpO1xuICAgIHRoaXMuc2NlbmVNZ3Iuc2V0VHJheVBpZWNlcyh0aGlzLnRyYXkpO1xuXG4gICAgdGhpcy50aXRsZU92ZXJsYXkuY2xhc3NMaXN0LmFkZCgnaGlkZGVuJyk7XG4gICAgdGhpcy5nYW1lb3Zlck92ZXJsYXkuY2xhc3NMaXN0LmFkZCgnaGlkZGVuJyk7XG4gICAgdGhpcy5odWRUb3AuY2xhc3NMaXN0LmFkZCgndmlzaWJsZScpO1xuICAgIGlmICh0aGlzLmxhc3RDb21ib0FjdGl2ZSkge1xuICAgICAgdGhpcy5sYXN0Q29tYm9BY3RpdmUgPSBmYWxzZTtcbiAgICAgIHRoaXMuY29tYm9CYWRnZS5jbGFzc0xpc3QucmVtb3ZlKCdhY3RpdmUnKTtcbiAgICB9XG4gICAgdGhpcy5ibGFzdENhbGxvdXQuY2xhc3NMaXN0LnJlbW92ZSgnc2hvdycsICd0aWVyLTEnLCAndGllci0yJywgJ3RpZXItMycsICd0aWVyLTQnLCAndGllci01Jyk7XG5cbiAgICB0aGlzLnVwZGF0ZVNjb3JlSHVkKGZhbHNlKTtcbiAgICB0aGlzLnNjZW5lTWdyLm1hcmtEaXJ0eSgpO1xuICAgIHRoaXMuc3luY0hhbmRsZVN0YXRlKCk7XG4gIH1cblxuICBwcml2YXRlIG9uUG9pbnRlckRvd24oZTogUG9pbnRlckV2ZW50KTogdm9pZCB7XG4gICAgaWYgKHRoaXMucGF1c2VkIHx8IHRoaXMuc2NyZWVuICE9PSAncGxheWluZycgfHwgdGhpcy5hY3RpdmVEcmFnU2xvdCAhPT0gbnVsbCkgcmV0dXJuO1xuICAgIGlmIChlLmJ1dHRvbiAhPT0gMCAmJiBlLnBvaW50ZXJUeXBlID09PSAnbW91c2UnKSByZXR1cm47XG4gICAgdGhpcy5zb3VuZC51bmxvY2tBbmRTdGFydEJnbSgpO1xuXG4gICAgY29uc3Qgc2xvdCA9IHRoaXMuc2NlbmVNZ3IucGlja1RyYXlTbG90KGUuY2xpZW50WCwgZS5jbGllbnRZKTtcbiAgICBpZiAoc2xvdCA9PT0gbnVsbCkgcmV0dXJuO1xuXG4gICAgY29uc3QgcGllY2UgPSB0aGlzLnRyYXlbc2xvdF07XG4gICAgaWYgKCFwaWVjZSB8fCBwaWVjZS5wbGFjZWQpIHJldHVybjtcblxuICAgIC8vIFByZXZlbnQgZHJhZ2dpbmcgZnJvemVuIHRyYXkgYmxvY2tzIGFuZCBnaXZlIHRhY3RpbGUgbG9ja2VkIGZlZWRiYWNrXG4gICAgaWYgKHBpZWNlLmZyb3plbikge1xuICAgICAgdGhpcy5zY2VuZU1nci5udWRnZUZyb3plblRyYXlQaWVjZShzbG90KTtcbiAgICAgIHRoaXMuc291bmQucGxheUludmFsaWQoKTtcbiAgICAgIG5hdmlnYXRvci52aWJyYXRlPy4oMTApO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIHRoaXMuYWN0aXZlRHJhZ1Nsb3QgPSBzbG90O1xuICAgIHRoaXMuYWN0aXZlUG9pbnRlcklkID0gZS5wb2ludGVySWQ7XG4gICAgdGhpcy5oYXNWYWxpZE9yaWdpbiA9IGZhbHNlO1xuICAgIHRoaXMubGFzdFByZXZpZXdSID0gLTk5OTtcbiAgICB0aGlzLmxhc3RQcmV2aWV3QyA9IC05OTk7XG4gICAgdGhpcy5sYXN0UHJldmlld0xpbmVzID0gbnVsbDtcbiAgICB0aGlzLnBlbmRpbmdQb2ludGVyTW92ZSA9IGZhbHNlO1xuICAgIHRyeSB7XG4gICAgICB0aGlzLmNhbnZhcy5zZXRQb2ludGVyQ2FwdHVyZShlLnBvaW50ZXJJZCk7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBJZ25vcmUgaWYgc3ludGhldGljIHBvaW50ZXIgZXZlbnRcbiAgICB9XG4gICAgLy8gTGlmdCBibG9jayBjb21mb3J0YWJseSBhYm92ZSBmaW5nZXIgb24gdG91Y2ggc2NyZWVucyBzbyBwbGFjZW1lbnQgaXMgbmV2ZXIgb2JzY3VyZWRcbiAgICB0aGlzLmRyYWdUb3VjaExpZnRQeCA9IGUucG9pbnRlclR5cGUgPT09ICd0b3VjaCcgPyA3NCA6IDE4O1xuICAgIHRoaXMuY2FudmFzLmNsYXNzTGlzdC5hZGQoJ2RyYWdnaW5nJyk7XG4gICAgdGhpcy5zb3VuZC5wbGF5UGlja3VwKCk7XG5cbiAgICB0aGlzLnVwZGF0ZURyYWdGcm9tUG9pbnRlcihlLmNsaWVudFgsIGUuY2xpZW50WSk7XG4gIH1cblxuICBwcml2YXRlIG9uUG9pbnRlck1vdmUoZTogUG9pbnRlckV2ZW50KTogdm9pZCB7XG4gICAgaWYgKHRoaXMuYWN0aXZlRHJhZ1Nsb3QgPT09IG51bGwgfHwgZS5wb2ludGVySWQgIT09IHRoaXMuYWN0aXZlUG9pbnRlcklkKSByZXR1cm47XG4gICAgLy8gQ29hbGVzY2UgaGlnaC1mcmVxdWVuY3kgcG9pbnRlcm1vdmUgZXZlbnRzIHRvIG9uY2UgcGVyIGFuaW1hdGlvbiBmcmFtZVxuICAgIHRoaXMucGVuZGluZ1BvaW50ZXJYID0gZS5jbGllbnRYO1xuICAgIHRoaXMucGVuZGluZ1BvaW50ZXJZID0gZS5jbGllbnRZO1xuICAgIHRoaXMucGVuZGluZ1BvaW50ZXJNb3ZlID0gdHJ1ZTtcbiAgfVxuXG4gIHByaXZhdGUgdXBkYXRlRHJhZ0Zyb21Qb2ludGVyKGNsaWVudFg6IG51bWJlciwgY2xpZW50WTogbnVtYmVyKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuYWN0aXZlRHJhZ1Nsb3QgPT09IG51bGwpIHJldHVybjtcbiAgICBjb25zdCBwaWVjZSA9IHRoaXMudHJheVt0aGlzLmFjdGl2ZURyYWdTbG90XTtcbiAgICBpZiAoIXBpZWNlIHx8IHBpZWNlLnBsYWNlZCB8fCBwaWVjZS5mcm96ZW4pIHJldHVybjtcblxuICAgIGNvbnN0IHdvcmxkUG9zID0gdGhpcy5zY2VuZU1nci5zY3JlZW5Ub0JvYXJkUGxhbmUoY2xpZW50WCwgY2xpZW50WSwgdGhpcy5kcmFnVG91Y2hMaWZ0UHgpO1xuICAgIGlmICghd29ybGRQb3MpIHJldHVybjtcblxuICAgIHRoaXMuc2NlbmVNZ3Iud29ybGRUb0dyaWRGbG9hdEludG8od29ybGRQb3MueCwgd29ybGRQb3MueiwgcGllY2Uuc2hhcGUsIHRoaXMuZHJhZ0dyaWRGbG9hdCk7XG4gICAgY29uc3QgZm91bmQgPSBmaW5kQmVzdFZhbGlkUGxhY2VtZW50SW50byhcbiAgICAgIHRoaXMuZ3JpZCxcbiAgICAgIHBpZWNlLnNoYXBlLFxuICAgICAgdGhpcy5kcmFnR3JpZEZsb2F0LmZsb2F0UixcbiAgICAgIHRoaXMuZHJhZ0dyaWRGbG9hdC5mbG9hdEMsXG4gICAgICB0aGlzLmxhc3RWYWxpZE9yaWdpbixcbiAgICApO1xuXG4gICAgaWYgKGZvdW5kKSB7XG4gICAgICB0aGlzLmhhc1ZhbGlkT3JpZ2luID0gdHJ1ZTtcbiAgICAgIGNvbnN0IHIgPSB0aGlzLmxhc3RWYWxpZE9yaWdpbi5yO1xuICAgICAgY29uc3QgYyA9IHRoaXMubGFzdFZhbGlkT3JpZ2luLmM7XG4gICAgICBpZiAociAhPT0gdGhpcy5sYXN0UHJldmlld1IgfHwgYyAhPT0gdGhpcy5sYXN0UHJldmlld0MpIHtcbiAgICAgICAgdGhpcy5sYXN0UHJldmlld1IgPSByO1xuICAgICAgICB0aGlzLmxhc3RQcmV2aWV3QyA9IGM7XG4gICAgICAgIHRoaXMubGFzdFByZXZpZXdMaW5lcyA9IHByZXZpZXdDb21wbGV0ZWRMaW5lcyh0aGlzLmdyaWQsIHBpZWNlLnNoYXBlLCByLCBjKTtcbiAgICAgIH1cbiAgICAgIHRoaXMuc2NlbmVNZ3IudXBkYXRlRHJhZ1Zpc3VhbChcbiAgICAgICAgdGhpcy5hY3RpdmVEcmFnU2xvdCxcbiAgICAgICAgd29ybGRQb3MsXG4gICAgICAgIHRoaXMubGFzdFZhbGlkT3JpZ2luLFxuICAgICAgICB0aGlzLmxhc3RQcmV2aWV3TGluZXMsXG4gICAgICApO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLmhhc1ZhbGlkT3JpZ2luID0gZmFsc2U7XG4gICAgICB0aGlzLmxhc3RQcmV2aWV3UiA9IC05OTk7XG4gICAgICB0aGlzLmxhc3RQcmV2aWV3QyA9IC05OTk7XG4gICAgICB0aGlzLmxhc3RQcmV2aWV3TGluZXMgPSBudWxsO1xuICAgICAgdGhpcy5zY2VuZU1nci51cGRhdGVEcmFnVmlzdWFsKHRoaXMuYWN0aXZlRHJhZ1Nsb3QsIHdvcmxkUG9zLCBudWxsLCBudWxsKTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIG9uUG9pbnRlclVwKGU6IFBvaW50ZXJFdmVudCk6IHZvaWQge1xuICAgIGlmICh0aGlzLmFjdGl2ZURyYWdTbG90ID09PSBudWxsIHx8IGUucG9pbnRlcklkICE9PSB0aGlzLmFjdGl2ZVBvaW50ZXJJZCkgcmV0dXJuO1xuXG4gICAgLy8gRmx1c2ggZmluYWwgcG9pbnRlciBjb29yZGluYXRlcyBiZWZvcmUgcmVsZWFzaW5nIHNvIHF1aWNrIGRyb3BzIGxhbmQgYWNjdXJhdGVseVxuICAgIGlmICh0aGlzLnBlbmRpbmdQb2ludGVyTW92ZSB8fCBlLmNsaWVudFggIT09IHRoaXMucGVuZGluZ1BvaW50ZXJYIHx8IGUuY2xpZW50WSAhPT0gdGhpcy5wZW5kaW5nUG9pbnRlclkpIHtcbiAgICAgIHRoaXMucGVuZGluZ1BvaW50ZXJNb3ZlID0gZmFsc2U7XG4gICAgICB0aGlzLnVwZGF0ZURyYWdGcm9tUG9pbnRlcihlLmNsaWVudFgsIGUuY2xpZW50WSk7XG4gICAgfVxuXG4gICAgY29uc3Qgc2xvdCA9IHRoaXMuYWN0aXZlRHJhZ1Nsb3Q7XG4gICAgY29uc3QgaGFkVmFsaWQgPSB0aGlzLmhhc1ZhbGlkT3JpZ2luO1xuICAgIGNvbnN0IG9yaWdpblIgPSB0aGlzLmxhc3RWYWxpZE9yaWdpbi5yO1xuICAgIGNvbnN0IG9yaWdpbkMgPSB0aGlzLmxhc3RWYWxpZE9yaWdpbi5jO1xuXG4gICAgdHJ5IHtcbiAgICAgIGlmICh0aGlzLmNhbnZhcy5oYXNQb2ludGVyQ2FwdHVyZShlLnBvaW50ZXJJZCkpIHtcbiAgICAgICAgdGhpcy5jYW52YXMucmVsZWFzZVBvaW50ZXJDYXB0dXJlKGUucG9pbnRlcklkKTtcbiAgICAgIH1cbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIElnbm9yZVxuICAgIH1cblxuICAgIHRoaXMuYWN0aXZlRHJhZ1Nsb3QgPSBudWxsO1xuICAgIHRoaXMuYWN0aXZlUG9pbnRlcklkID0gbnVsbDtcbiAgICB0aGlzLmhhc1ZhbGlkT3JpZ2luID0gZmFsc2U7XG4gICAgdGhpcy5sYXN0UHJldmlld1IgPSAtOTk5O1xuICAgIHRoaXMubGFzdFByZXZpZXdDID0gLTk5OTtcbiAgICB0aGlzLmxhc3RQcmV2aWV3TGluZXMgPSBudWxsO1xuICAgIHRoaXMuY2FudmFzLmNsYXNzTGlzdC5yZW1vdmUoJ2RyYWdnaW5nJyk7XG5cbiAgICBjb25zdCBwaWVjZSA9IHRoaXMudHJheVtzbG90XTtcbiAgICBpZiAoIXBpZWNlIHx8IHBpZWNlLnBsYWNlZCB8fCBwaWVjZS5mcm96ZW4pIHJldHVybjtcblxuICAgIGlmIChoYWRWYWxpZCAmJiBjYW5QbGFjZVNoYXBlKHRoaXMuZ3JpZCwgcGllY2Uuc2hhcGUsIG9yaWdpblIsIG9yaWdpbkMpKSB7XG4gICAgICB0aGlzLmV4ZWN1dGVQbGFjZW1lbnQoc2xvdCwgb3JpZ2luUiwgb3JpZ2luQyk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuc2NlbmVNZ3IucmV0dXJuVHJheVBpZWNlKHNsb3QpO1xuICAgICAgdGhpcy5zb3VuZC5wbGF5SW52YWxpZCgpO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgZXhlY3V0ZVBsYWNlbWVudChzbG90SW5kZXg6IG51bWJlciwgb3JpZ2luUm93OiBudW1iZXIsIG9yaWdpbkNvbDogbnVtYmVyKTogdm9pZCB7XG4gICAgY29uc3QgcGllY2UgPSB0aGlzLnRyYXlbc2xvdEluZGV4XTtcbiAgICBpZiAoIXBpZWNlIHx8IHBpZWNlLnBsYWNlZCB8fCBwaWVjZS5mcm96ZW4pIHJldHVybjtcblxuICAgIC8vIE1lYXN1cmUgYm9hcmQgdGlnaHRuZXNzIGJlZm9yZSBwbGFjZW1lbnQgdG8gZGV0ZWN0IHNtYXJ0L2NsdXRjaCBHZW5pdXMgcGxheXNcbiAgICBjb25zdCBvY2N1cGllZEJlZm9yZSA9IGNvdW50T2NjdXBpZWRDZWxscyh0aGlzLmdyaWQpO1xuICAgIGNvbnN0IHZhbGlkU3BvdHNCZWZvcmUgPSBjb3VudFZhbGlkUGxhY2VtZW50cyh0aGlzLmdyaWQsIHBpZWNlLnNoYXBlKTtcblxuICAgIHBpZWNlLnBsYWNlZCA9IHRydWU7XG4gICAgcGllY2UuZnJvemVuID0gZmFsc2U7XG4gICAgdGhpcy5zY2VuZU1nci5oaWRlVHJheVBpZWNlKHNsb3RJbmRleCk7XG5cbiAgICBjb25zdCByZXN1bHQgPSBjb21taXRQbGFjZW1lbnQodGhpcy5ncmlkLCBwaWVjZS5zaGFwZSwgcGllY2UuY29sb3JJZCwgb3JpZ2luUm93LCBvcmlnaW5Db2wpO1xuXG4gICAgLy8gQWRkIG5ld2x5IHBsYWNlZCBjdWJlcyB0byAzRCBib2FyZCB3aXRoIGJvdW5jZSBhbmltYXRpb24gKHplcm8gVmVjdG9yMyBhbGxvY2F0aW9ucylcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHJlc3VsdC5wbGFjZWRDZWxscy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgY2VsbCA9IHJlc3VsdC5wbGFjZWRDZWxsc1tpXTtcbiAgICAgIHRoaXMuc2NlbmVNZ3IuYWRkQm9hcmRDdWJlKGNlbGwuciwgY2VsbC5jLCBwaWVjZS5jb2xvcklkLCB0cnVlKTtcbiAgICB9XG5cbiAgICB0aGlzLnNvdW5kLnBsYXlQbGFjZSgpO1xuICAgIHRoaXMuc2NlbmVNZ3IudmZ4LnNwYXduUGxhY2VtZW50RHVzdChyZXN1bHQucGxhY2VkQ2VsbHMsIHRoaXMuYm91bmRDZWxsVG9Xb3JsZEludG8pO1xuICAgIHRoaXMuc2NlbmVNZ3IudHJpZ2dlckNhbWVyYVNoYWtlKDAuMDUpO1xuICAgIG5hdmlnYXRvci52aWJyYXRlPy4oMTIpO1xuXG4gICAgY29uc3QgbGluZXNDbGVhcmVkID0gcmVzdWx0LmNsZWFyZWRSb3dzLmxlbmd0aCArIHJlc3VsdC5jbGVhcmVkQ29scy5sZW5ndGg7XG4gICAgaWYgKGxpbmVzQ2xlYXJlZCA+IDApIHtcbiAgICAgIHRoaXMuY29tYm8gKz0gMTtcbiAgICAgIHRoaXMudG90YWxDbGVhcnMgKz0gMTtcbiAgICAgIHRoaXMuc2NvcmUgKz0gcmVzdWx0LnBvaW50c0Vhcm5lZDsgLy8gMSBibG9jayBjbGVhcmVkID0gMSBwb2ludFxuXG4gICAgICBpZiAodGhpcy5zY29yZSA+IHRoaXMuYmVzdFNjb3JlKSB7XG4gICAgICAgIHRoaXMuYmVzdFNjb3JlID0gdGhpcy5zY29yZTtcbiAgICAgICAgdGhpcy5pc05ld0Jlc3RUaGlzUnVuID0gdHJ1ZTtcbiAgICAgICAgdm9pZCBzYXZlU3RhdGUoQkVTVF9TQ09SRV9LRVksIHRoaXMuYmVzdFNjb3JlKS5jYXRjaCgoKSA9PiB1bmRlZmluZWQpO1xuICAgICAgfVxuXG4gICAgICAvLyBTbWFydC9jbHV0Y2ggR2VuaXVzIGNoZWNrOiBvbmx5IGluIHRyaWNreSBzaXR1YXRpb25zIChib2FyZCA+NjUlIGZ1bGwgb3IgMS0yIHZhbGlkIHNwb3RzIGxlZnQpLCBub3QgZXZlcnkgY2xlYXJcbiAgICAgIGNvbnN0IGlzQ3Jvd2RlZEJvYXJkID0gb2NjdXBpZWRCZWZvcmUgPj0gNDI7XG4gICAgICBjb25zdCBpc1RpZ2h0Rml0ID0gdmFsaWRTcG90c0JlZm9yZSA8PSAyICYmIG9jY3VwaWVkQmVmb3JlID49IDI0O1xuICAgICAgY29uc3QgaXNVbHRyYUNsdXRjaCA9IHZhbGlkU3BvdHNCZWZvcmUgPT09IDEgJiYgb2NjdXBpZWRCZWZvcmUgPj0gNDI7XG4gICAgICBjb25zdCBpc0dlbml1cyA9XG4gICAgICAgIChpc0Nyb3dkZWRCb2FyZCB8fCBpc1RpZ2h0Rml0KSAmJiAodGhpcy5nZW5pdXNDb29sZG93biA8PSAwIHx8IGlzVWx0cmFDbHV0Y2gpO1xuICAgICAgaWYgKGlzR2VuaXVzKSB7XG4gICAgICAgIHRoaXMuZ2VuaXVzQ29vbGRvd24gPSAyO1xuICAgICAgfSBlbHNlIGlmICh0aGlzLmdlbml1c0Nvb2xkb3duID4gMCkge1xuICAgICAgICB0aGlzLmdlbml1c0Nvb2xkb3duIC09IDE7XG4gICAgICB9XG5cbiAgICAgIC8vIFJlbW92ZSBjbGVhcmVkIGNlbGxzIGZyb20gM0QgYm9hcmQgYW5kIGRyb3AgZWFjaCAxeDEgYmxvY2sgaW5kaXZpZHVhbGx5IHN0cmFpZ2h0IGRvd25cbiAgICAgIHRoaXMuc2NlbmVNZ3IucmVtb3ZlQm9hcmRDZWxscyhyZXN1bHQuY2xlYXJlZENlbGxzKTtcbiAgICAgIHRoaXMuc2NlbmVNZ3IudmZ4LnNwYXduTGluZURyb3AoXG4gICAgICAgIHJlc3VsdC5jbGVhcmVkQ2VsbHMsXG4gICAgICAgIHJlc3VsdC5jbGVhcmVkUm93cyxcbiAgICAgICAgcmVzdWx0LmNsZWFyZWRDb2xzLFxuICAgICAgICB0aGlzLmJvdW5kQ2VsbFRvV29ybGRJbnRvLFxuICAgICAgKTtcbiAgICAgIHRoaXMuc291bmQucGxheUxpbmVEcm9wKGxpbmVzQ2xlYXJlZCwgdGhpcy5jb21ibywgcmVzdWx0LmNsZWFyZWRDZWxscy5sZW5ndGgpO1xuICAgICAgdGhpcy5zY2VuZU1nci50cmlnZ2VyQ2FtZXJhU2hha2UoMC4wOCArIE1hdGgubWluKGxpbmVzQ2xlYXJlZCwgMykgKiAwLjAzKTtcbiAgICAgIG5hdmlnYXRvci52aWJyYXRlPy4oWzE2LCAyMiwgMThdKTtcblxuICAgICAgdGhpcy51cGRhdGVTY29yZUh1ZCh0cnVlKTtcbiAgICAgIHRoaXMuc2hvd0JsYXN0Q2FsbG91dChsaW5lc0NsZWFyZWQsIHJlc3VsdC5wb2ludHNFYXJuZWQsIHRoaXMuY29tYm8sIGlzR2VuaXVzKTtcbiAgICB9IGVsc2Uge1xuICAgICAgLy8gU3RyZWFrIHJlc2V0cyBpZiBhIHBsYWNlbWVudCBkaWQgbm90IGNsZWFyIGFueSBsaW5lXG4gICAgICB0aGlzLmNvbWJvID0gMDtcbiAgICAgIGlmICh0aGlzLmxhc3RDb21ib0FjdGl2ZSkge1xuICAgICAgICB0aGlzLmxhc3RDb21ib0FjdGl2ZSA9IGZhbHNlO1xuICAgICAgICB0aGlzLmNvbWJvQmFkZ2UuY2xhc3NMaXN0LnJlbW92ZSgnYWN0aXZlJyk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gVXBkYXRlIGFkYXB0aXZlIGRpZmZpY3VsdHkgZGlyZWN0b3Igd2l0aCB0aGlzIHBsYWNlbWVudCdzIG91dGNvbWVcbiAgICBpZiAodGhpcy5kaXJlY3Rvci5vblBsYWNlbWVudChsaW5lc0NsZWFyZWQpKSB7XG4gICAgICB2b2lkIHNhdmVTdGF0ZShBREFQVElWRV9QUk9GSUxFX0tFWSwgdGhpcy5kaXJlY3Rvci5leHBvcnRQcm9maWxlKCkpLmNhdGNoKCgpID0+IHVuZGVmaW5lZCk7XG4gICAgfVxuXG4gICAgLy8gUmVmaWxsIHRyYXkgaWYgYWxsIDMgYmxvY2tzIGhhdmUgYmVlbiBwbGFjZWQsIHRoZW4gZXZhbHVhdGUgZnJlZXplL3VuZnJlZXplIG9uIHJlbWFpbmluZyBibG9ja3NcbiAgICBsZXQgYW55UGxheWFibGU6IGJvb2xlYW47XG4gICAgaWYgKHRoaXMudHJheS5ldmVyeSgocCkgPT4gcC5wbGFjZWQpKSB7XG4gICAgICB0aGlzLnRyYXkgPSB0aGlzLmRpcmVjdG9yLnNwYXduVHJheSh0aGlzLmdyaWQpO1xuICAgICAgY29uc3QgZnJlZXplRXZhbCA9IHVwZGF0ZVRyYXlGcm96ZW5TdGF0ZXModGhpcy5ncmlkLCB0aGlzLnRyYXkpO1xuICAgICAgdGhpcy5zY2VuZU1nci5zZXRUcmF5UGllY2VzKHRoaXMudHJheSk7XG4gICAgICBhbnlQbGF5YWJsZSA9IGZyZWV6ZUV2YWwuYW55UGxheWFibGU7XG4gICAgfSBlbHNlIHtcbiAgICAgIGNvbnN0IGZyZWV6ZUV2YWwgPSB1cGRhdGVUcmF5RnJvemVuU3RhdGVzKHRoaXMuZ3JpZCwgdGhpcy50cmF5KTtcbiAgICAgIHRoaXMuc2NlbmVNZ3Iuc3luY1RyYXlGcm96ZW5WaXN1YWxzKHRoaXMudHJheSwgZnJlZXplRXZhbC5uZXdseVVuZnJvemVuKTtcbiAgICAgIGlmIChmcmVlemVFdmFsLm5ld2x5VW5mcm96ZW4ubGVuZ3RoID4gMCkge1xuICAgICAgICB0aGlzLnNvdW5kLnBsYXlVbmZyZWV6ZSgpO1xuICAgICAgfVxuICAgICAgYW55UGxheWFibGUgPSBmcmVlemVFdmFsLmFueVBsYXlhYmxlO1xuICAgIH1cblxuICAgIC8vIENoZWNrIEdhbWUgT3ZlcjogYm9hcmQgY29tcGxldGVseSBmdWxsIE9SIGFsbCByZW1haW5pbmcgdHJheSBibG9ja3MgYXJlIGZyb3plbiAobm8gdmFsaWQgcGxhY2VtZW50KVxuICAgIGNvbnN0IGJvYXJkRnVsbCA9IGNvdW50T2NjdXBpZWRDZWxscyh0aGlzLmdyaWQpID49IEdSSURfU0laRSAqIEdSSURfU0laRTtcbiAgICBpZiAoYm9hcmRGdWxsIHx8ICFhbnlQbGF5YWJsZSkge1xuICAgICAgdGhpcy50cmlnZ2VyR2FtZU92ZXIoYm9hcmRGdWxsKTtcbiAgICB9XG5cbiAgICB0aGlzLnN5bmNIYW5kbGVTdGF0ZSgpO1xuICB9XG5cbiAgcHJpdmF0ZSBzaG93Qmxhc3RDYWxsb3V0KFxuICAgIGxpbmVzQ2xlYXJlZDogbnVtYmVyLFxuICAgIHBvaW50czogbnVtYmVyLFxuICAgIGNvbWJvOiBudW1iZXIsXG4gICAgaXNHZW5pdXM6IGJvb2xlYW4sXG4gICk6IHZvaWQge1xuICAgIGlmIChjb21ibyA+PSAyKSB7XG4gICAgICBjb25zdCBuZXh0VGV4dCA9IGBDT01CTyBcdTAwRDcke2NvbWJvfWA7XG4gICAgICBpZiAobmV4dFRleHQgIT09IHRoaXMubGFzdENvbWJvVGV4dCkge1xuICAgICAgICB0aGlzLmxhc3RDb21ib1RleHQgPSBuZXh0VGV4dDtcbiAgICAgICAgdGhpcy5jb21ib0JhZGdlLnRleHRDb250ZW50ID0gbmV4dFRleHQ7XG4gICAgICB9XG4gICAgICBpZiAoIXRoaXMubGFzdENvbWJvQWN0aXZlKSB7XG4gICAgICAgIHRoaXMubGFzdENvbWJvQWN0aXZlID0gdHJ1ZTtcbiAgICAgICAgdGhpcy5jb21ib0JhZGdlLmNsYXNzTGlzdC5hZGQoJ2FjdGl2ZScpO1xuICAgICAgfVxuICAgIH0gZWxzZSBpZiAodGhpcy5sYXN0Q29tYm9BY3RpdmUpIHtcbiAgICAgIHRoaXMubGFzdENvbWJvQWN0aXZlID0gZmFsc2U7XG4gICAgICB0aGlzLmNvbWJvQmFkZ2UuY2xhc3NMaXN0LnJlbW92ZSgnYWN0aXZlJyk7XG4gICAgfVxuXG4gICAgLy8gUHJhaXNlIHJ1bGVzOlxuICAgIC8vIC0gXCJHZW5pdXMhXCIgb25seSBvbiBzbWFydC9jbHV0Y2ggcGxhY2VtZW50cyBpbiB0cmlja3kgc2l0dWF0aW9uc1xuICAgIC8vIC0gXCJDcmF6eSFcIiBvbiA0KyBsaW5lcyBhdCBvbmNlIE9SIDR0aCsgY29uc2VjdXRpdmUgYmFjay10by1iYWNrIGNsZWFyXG4gICAgLy8gLSBcIkdyZWF0IVwiIG9uIDMgbGluZXMgYXQgb25jZSBPUiAzcmQgY29uc2VjdXRpdmUgYmFjay10by1iYWNrIGNsZWFyXG4gICAgLy8gLSBcIkdvb2QhXCIgb24gMiBsaW5lcyBhdCBvbmNlIE9SIDJuZCBjb25zZWN1dGl2ZSBiYWNrLXRvLWJhY2sgY2xlYXJcbiAgICAvLyAtIFwiV2VsbCFcIiBvbiAxIGxpbmUgY2xlYXJlZCAobm8gc3RyZWFrKVxuICAgIGxldCB3b3JkOiBzdHJpbmc7XG4gICAgbGV0IHByYWlzZVJhbms6IG51bWJlcjtcbiAgICBpZiAoaXNHZW5pdXMpIHtcbiAgICAgIHdvcmQgPSAnR2VuaXVzJztcbiAgICAgIHByYWlzZVJhbmsgPSA1O1xuICAgIH0gZWxzZSB7XG4gICAgICBwcmFpc2VSYW5rID0gTWF0aC5taW4oNCwgTWF0aC5tYXgoMSwgTWF0aC5tYXgobGluZXNDbGVhcmVkLCBjb21ibykpKTtcbiAgICAgIGNvbnN0IHByYWlzZVdvcmRzID0gWydXZWxsJywgJ0dvb2QnLCAnR3JlYXQnLCAnQ3JhenknXTtcbiAgICAgIHdvcmQgPSBwcmFpc2VXb3Jkc1twcmFpc2VSYW5rIC0gMV07XG4gICAgfVxuICAgIHRoaXMubGFzdENhbGxvdXQgPSB3b3JkO1xuXG4gICAgdGhpcy5ibGFzdENhbGxvdXRXb3JkLnRleHRDb250ZW50ID0gYCR7d29yZH0hYDtcbiAgICB0aGlzLmJsYXN0Q2FsbG91dFB0cy50ZXh0Q29udGVudCA9IGArJHtwb2ludHN9YDtcbiAgICB0aGlzLmJsYXN0Q2FsbG91dC5jbGFzc0xpc3QucmVtb3ZlKCdzaG93JywgJ3RpZXItMScsICd0aWVyLTInLCAndGllci0zJywgJ3RpZXItNCcsICd0aWVyLTUnKTtcbiAgICBpZiAodGhpcy5jYWxsb3V0UmFmSWQgIT09IDApIHtcbiAgICAgIGNhbmNlbEFuaW1hdGlvbkZyYW1lKHRoaXMuY2FsbG91dFJhZklkKTtcbiAgICB9XG4gICAgLy8gUmUtYWRkIG9uIG5leHQgYW5pbWF0aW9uIGZyYW1lIHRvIGF2b2lkIGEgc3luY2hyb25vdXMgbGF5b3V0IHJlZmxvdyBvbiB0aGUgY2xlYXIgZnJhbWVcbiAgICB0aGlzLmNhbGxvdXRSYWZJZCA9IHJlcXVlc3RBbmltYXRpb25GcmFtZSgoKSA9PiB7XG4gICAgICB0aGlzLmNhbGxvdXRSYWZJZCA9IDA7XG4gICAgICBpZiAoIXRoaXMuZGVzdHJveWVkICYmIHRoaXMuY2FsbG91dFRpbWVyID4gMCkge1xuICAgICAgICB0aGlzLmJsYXN0Q2FsbG91dC5jbGFzc0xpc3QuYWRkKCdzaG93JywgYHRpZXItJHtwcmFpc2VSYW5rfWApO1xuICAgICAgfVxuICAgIH0pO1xuICAgIHRoaXMuY2FsbG91dFRpbWVyID0gMS40NTtcblxuICAgIHRoaXMuc291bmQucGxheVByYWlzZVZvaWNlKHdvcmQpO1xuICB9XG5cbiAgcHJpdmF0ZSB1cGRhdGVTY29yZUh1ZChidW1wOiBib29sZWFuKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuc2NvcmUgIT09IHRoaXMubGFzdEh1ZFNjb3JlKSB7XG4gICAgICB0aGlzLmxhc3RIdWRTY29yZSA9IHRoaXMuc2NvcmU7XG4gICAgICB0aGlzLmh1ZFNjb3JlLnRleHRDb250ZW50ID0gU3RyaW5nKHRoaXMuc2NvcmUpO1xuICAgIH1cbiAgICBpZiAodGhpcy5iZXN0U2NvcmUgIT09IHRoaXMubGFzdEh1ZEJlc3QpIHtcbiAgICAgIHRoaXMubGFzdEh1ZEJlc3QgPSB0aGlzLmJlc3RTY29yZTtcbiAgICAgIHRoaXMuaHVkQmVzdC50ZXh0Q29udGVudCA9IFN0cmluZyh0aGlzLmJlc3RTY29yZSk7XG4gICAgfVxuXG4gICAgaWYgKHRoaXMuYmVzdFNjb3JlICE9PSB0aGlzLmxhc3RUaXRsZUJlc3QpIHtcbiAgICAgIHRoaXMubGFzdFRpdGxlQmVzdCA9IHRoaXMuYmVzdFNjb3JlO1xuICAgICAgaWYgKHRoaXMuYmVzdFNjb3JlID4gMCkge1xuICAgICAgICB0aGlzLnRpdGxlQmVzdFZhbC50ZXh0Q29udGVudCA9IFN0cmluZyh0aGlzLmJlc3RTY29yZSk7XG4gICAgICAgIHRoaXMudGl0bGVCZXN0UGlsbC5jbGFzc0xpc3QucmVtb3ZlKCdoaWRkZW4nKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHRoaXMudGl0bGVCZXN0UGlsbC5jbGFzc0xpc3QuYWRkKCdoaWRkZW4nKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBpZiAoYnVtcCkge1xuICAgICAgdGhpcy5odWRTY29yZS5jbGFzc0xpc3QuYWRkKCdidW1wJyk7XG4gICAgICB0aGlzLnNjb3JlQnVtcFRpbWVyID0gMC4yO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgdHJpZ2dlckdhbWVPdmVyKGJvYXJkRnVsbCA9IGZhbHNlKTogdm9pZCB7XG4gICAgdGhpcy5zY3JlZW4gPSAnZ2FtZW92ZXInO1xuICAgIHRoaXMuc291bmQucGxheUdhbWVPdmVyKCk7XG5cbiAgICBjb25zdCB1cGRhdGVkUHJvZmlsZSA9IHRoaXMuZGlyZWN0b3Iub25HYW1lT3ZlcigpO1xuICAgIHZvaWQgc2F2ZVN0YXRlKEFEQVBUSVZFX1BST0ZJTEVfS0VZLCB1cGRhdGVkUHJvZmlsZSkuY2F0Y2goKCkgPT4gdW5kZWZpbmVkKTtcblxuICAgIGlmICh0aGlzLnNjb3JlID4gdGhpcy5iZXN0U2NvcmUpIHtcbiAgICAgIHRoaXMuYmVzdFNjb3JlID0gdGhpcy5zY29yZTtcbiAgICAgIHRoaXMuaXNOZXdCZXN0VGhpc1J1biA9IHRydWU7XG4gICAgICB2b2lkIHNhdmVTdGF0ZShCRVNUX1NDT1JFX0tFWSwgdGhpcy5iZXN0U2NvcmUpLmNhdGNoKCgpID0+IHVuZGVmaW5lZCk7XG4gICAgfVxuXG4gICAgdGhpcy5nb1N1Yi50ZXh0Q29udGVudCA9IGJvYXJkRnVsbFxuICAgICAgPyAnVGhlIGJvYXJkIGlzIGNvbXBsZXRlbHkgZnVsbC4nXG4gICAgICA6ICdOb25lIG9mIHRoZSByZW1haW5pbmcgYmxvY2tzIGNhbiBmaXQgb24gdGhlIGJvYXJkLic7XG4gICAgdGhpcy5nb1Njb3JlLnRleHRDb250ZW50ID0gU3RyaW5nKHRoaXMuc2NvcmUpO1xuICAgIHRoaXMuZ29CZXN0LnRleHRDb250ZW50ID0gU3RyaW5nKHRoaXMuYmVzdFNjb3JlKTtcbiAgICB0aGlzLm5ld0Jlc3RUYWcuY2xhc3NMaXN0LnRvZ2dsZSgnaGlkZGVuJywgIXRoaXMuaXNOZXdCZXN0VGhpc1J1biB8fCB0aGlzLnNjb3JlID09PSAwKTtcblxuICAgIC8vIFNsaWdodCBzaW11bGF0aW9uLWRyaXZlbiBkZWxheSBzbyB0aGUgZmluYWwgYmxvY2sgc2V0dGxlcyBjbGVhbmx5IGJlZm9yZSBtb2RhbCBhcHBlYXJzXG4gICAgdGhpcy5nYW1lT3Zlck1vZGFsVGltZXIgPSAwLjQyO1xuICB9XG5cbiAgcHJpdmF0ZSBzdGVwU2ltdWxhdGlvbihkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgaWYgKHRoaXMucGVuZGluZ1BvaW50ZXJNb3ZlKSB7XG4gICAgICB0aGlzLnBlbmRpbmdQb2ludGVyTW92ZSA9IGZhbHNlO1xuICAgICAgdGhpcy51cGRhdGVEcmFnRnJvbVBvaW50ZXIodGhpcy5wZW5kaW5nUG9pbnRlclgsIHRoaXMucGVuZGluZ1BvaW50ZXJZKTtcbiAgICB9XG5cbiAgICBpZiAodGhpcy5zY29yZUJ1bXBUaW1lciA+IDApIHtcbiAgICAgIHRoaXMuc2NvcmVCdW1wVGltZXIgLT0gZHQ7XG4gICAgICBpZiAodGhpcy5zY29yZUJ1bXBUaW1lciA8PSAwKSB7XG4gICAgICAgIHRoaXMuc2NvcmVCdW1wVGltZXIgPSAwO1xuICAgICAgICB0aGlzLmh1ZFNjb3JlLmNsYXNzTGlzdC5yZW1vdmUoJ2J1bXAnKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBpZiAodGhpcy5jYWxsb3V0VGltZXIgPiAwKSB7XG4gICAgICB0aGlzLmNhbGxvdXRUaW1lciAtPSBkdDtcbiAgICAgIGlmICh0aGlzLmNhbGxvdXRUaW1lciA8PSAwKSB7XG4gICAgICAgIHRoaXMuY2FsbG91dFRpbWVyID0gMDtcbiAgICAgICAgdGhpcy5ibGFzdENhbGxvdXQuY2xhc3NMaXN0LnJlbW92ZSgnc2hvdycpO1xuICAgICAgfVxuICAgIH1cblxuICAgIGlmICh0aGlzLmdhbWVPdmVyTW9kYWxUaW1lciA+PSAwKSB7XG4gICAgICB0aGlzLmdhbWVPdmVyTW9kYWxUaW1lciAtPSBkdDtcbiAgICAgIGlmICh0aGlzLmdhbWVPdmVyTW9kYWxUaW1lciA8PSAwKSB7XG4gICAgICAgIHRoaXMuZ2FtZU92ZXJNb2RhbFRpbWVyID0gLTE7XG4gICAgICAgIGlmICh0aGlzLnNjcmVlbiA9PT0gJ2dhbWVvdmVyJykge1xuICAgICAgICAgIHRoaXMuZ2FtZW92ZXJPdmVybGF5LmNsYXNzTGlzdC5yZW1vdmUoJ2hpZGRlbicpO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgdGhpcy5zY2VuZU1nci51cGRhdGUoZHQpO1xuICB9XG5cbiAgcHJpdmF0ZSBsb29wID0gKG5vdzogbnVtYmVyKTogdm9pZCA9PiB7XG4gICAgdGhpcy5yYWZJZCA9IDA7XG4gICAgaWYgKHRoaXMuZGVzdHJveWVkIHx8IHRoaXMucGF1c2VkKSByZXR1cm47XG4gICAgdGhpcy5yYWZJZCA9IHJlcXVlc3RBbmltYXRpb25GcmFtZSh0aGlzLmxvb3ApO1xuXG4gICAgdGhpcy50aW1lci51cGRhdGUobm93KTtcbiAgICBjb25zdCByYXdEZWx0YU1zID0gdGhpcy50aW1lci5nZXREZWx0YSgpICogMTAwMDtcbiAgICBjb25zdCBkdCA9IE1hdGgubWluKHJhd0RlbHRhTXMgLyAxMDAwLCAwLjA1KTtcblxuICAgIHRoaXMuc3RlcFNpbXVsYXRpb24oZHQpO1xuXG4gICAgY29uc3QgdDAgPSBwZXJmb3JtYW5jZS5ub3coKTtcbiAgICB0aGlzLmlkbGVUaW1lU2luY2VSZW5kZXIgKz0gZHQ7XG4gICAgY29uc3QgZm9yY2VIZWFydGJlYXQgPSB0aGlzLmlkbGVUaW1lU2luY2VSZW5kZXIgPj0gMC4yNTtcbiAgICBjb25zdCBkaWRSZW5kZXIgPSB0aGlzLnNjZW5lTWdyLnJlbmRlcihmb3JjZUhlYXJ0YmVhdCk7XG4gICAgaWYgKGRpZFJlbmRlcikge1xuICAgICAgdGhpcy5pZGxlVGltZVNpbmNlUmVuZGVyID0gMDtcbiAgICAgIHRoaXMucmVuZGVyQ291bnQrKztcbiAgICAgIGNvbnN0IHJlbmRlck1zID0gcGVyZm9ybWFuY2Uubm93KCkgLSB0MDtcbiAgICAgIC8vIE9ubHkgc2FtcGxlIGFjdGl2ZSBhbmltYXRpb24gZnJhbWVzIChub3QgNEh6IGlkbGUgaGVhcnRiZWF0cykgZm9yIGFkYXB0aXZlIHF1YWxpdHkgc3RlcC1kb3duXG4gICAgICBpZiAoIWZvcmNlSGVhcnRiZWF0KSB7XG4gICAgICAgIGNvbnN0IGFjdGl2ZUZyYW1lTXMgPSBNYXRoLm1pbigxMDAsIE1hdGgubWF4KHJlbmRlck1zLCByYXdEZWx0YU1zKSk7XG4gICAgICAgIHRoaXMuZnJhbWVUaW1lU3VtTXMgKz0gYWN0aXZlRnJhbWVNcztcbiAgICAgICAgdGhpcy5mcmFtZVRpbWVTYW1wbGVzKys7XG4gICAgICAgIGlmICh0aGlzLmZyYW1lVGltZVNhbXBsZXMgPj0gUVVBTElUWV9TQU1QTEVfV0lORE9XKSB7XG4gICAgICAgICAgdGhpcy5hdmdGcmFtZU1zID0gdGhpcy5mcmFtZVRpbWVTdW1NcyAvIHRoaXMuZnJhbWVUaW1lU2FtcGxlcztcbiAgICAgICAgICB0aGlzLmZyYW1lVGltZVN1bU1zID0gMDtcbiAgICAgICAgICB0aGlzLmZyYW1lVGltZVNhbXBsZXMgPSAwO1xuICAgICAgICAgIGlmICh0aGlzLmF2Z0ZyYW1lTXMgPiBRVUFMSVRZX1NURVBET1dOX1RIUkVTSE9MRF9NUykge1xuICAgICAgICAgICAgaWYgKHRoaXMuc2NlbmVNZ3Iuc3RlcERvd25RdWFsaXR5KCkpIHtcbiAgICAgICAgICAgICAgdGhpcy5zeW5jSGFuZGxlU3RhdGUoKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5za2lwcGVkSWRsZUZyYW1lcysrO1xuICAgIH1cbiAgfTtcblxuICBwdWJsaWMgZ2V0TWV0cmljcygpOiBQZXJmb3JtYW5jZU1ldHJpY3Mge1xuICAgIGNvbnN0IGluZm8gPSB0aGlzLnNjZW5lTWdyLnJlbmRlcmVyLmluZm87XG4gICAgcmV0dXJuIHtcbiAgICAgIHF1YWxpdHlUaWVyOiB0aGlzLnNjZW5lTWdyLmdldFF1YWxpdHlUaWVyKCksXG4gICAgICBkcHI6IHRoaXMuc2NlbmVNZ3IuZ2V0QXBwbGllZERwcigpLFxuICAgICAgYXZnRnJhbWVNczogTnVtYmVyKHRoaXMuYXZnRnJhbWVNcy50b0ZpeGVkKDIpKSxcbiAgICAgIHJlbmRlckNvdW50OiB0aGlzLnJlbmRlckNvdW50LFxuICAgICAgc2tpcHBlZElkbGVGcmFtZXM6IHRoaXMuc2tpcHBlZElkbGVGcmFtZXMsXG4gICAgICBkcmF3Q2FsbHM6IGluZm8ucmVuZGVyLmNhbGxzLFxuICAgICAgZ2VvbWV0cmllczogaW5mby5tZW1vcnkuZ2VvbWV0cmllcyxcbiAgICAgIHRleHR1cmVzOiBpbmZvLm1lbW9yeS50ZXh0dXJlcyxcbiAgICAgIHBhdXNlZDogdGhpcy5wYXVzZWQsXG4gICAgfTtcbiAgfVxuXG4gIHB1YmxpYyBkZXN0cm95KCk6IHZvaWQge1xuICAgIGlmICh0aGlzLmRlc3Ryb3llZCkgcmV0dXJuO1xuICAgIHRoaXMuZGVzdHJveWVkID0gdHJ1ZTtcbiAgICB0aGlzLnBhdXNlZCA9IHRydWU7XG5cbiAgICB0aGlzLnN0b3BMb29wKCk7XG4gICAgaWYgKHRoaXMuY2FsbG91dFJhZklkICE9PSAwKSB7XG4gICAgICBjYW5jZWxBbmltYXRpb25GcmFtZSh0aGlzLmNhbGxvdXRSYWZJZCk7XG4gICAgICB0aGlzLmNhbGxvdXRSYWZJZCA9IDA7XG4gICAgfVxuICAgIGlmICh0aGlzLnJlc2l6ZVJhZklkICE9PSAwKSB7XG4gICAgICBjYW5jZWxBbmltYXRpb25GcmFtZSh0aGlzLnJlc2l6ZVJhZklkKTtcbiAgICAgIHRoaXMucmVzaXplUmFmSWQgPSAwO1xuICAgIH1cblxuICAgIHRoaXMuZXZlbnRBYm9ydC5hYm9ydCgpO1xuICAgIHRoaXMuc291bmQuZGlzcG9zZSgpO1xuICAgIHRoaXMuc2NlbmVNZ3IuZGlzcG9zZSgpO1xuXG4gICAgaWYgKHdpbmRvdy5nYW1lKSB7XG4gICAgICBkZWxldGUgd2luZG93LmdhbWU7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBzeW5jSGFuZGxlU3RhdGUoKTogdm9pZCB7XG4gICAgaWYgKCF3aW5kb3cuZ2FtZSkgcmV0dXJuO1xuICAgIGNvbnN0IHN0ID0gd2luZG93LmdhbWUuc3RhdGU7XG4gICAgY29uc3Qgc25hcCA9IHRoaXMuZGlyZWN0b3IuZ2V0U25hcHNob3QodGhpcy5ncmlkKTtcbiAgICBzdC5zY3JlZW4gPSB0aGlzLnNjcmVlbjtcbiAgICBzdC5zY29yZSA9IHRoaXMuc2NvcmU7XG4gICAgc3QuYmVzdFNjb3JlID0gdGhpcy5iZXN0U2NvcmU7XG4gICAgc3QuY29tYm8gPSB0aGlzLmNvbWJvO1xuICAgIHN0LnRvdGFsQ2xlYXJzID0gdGhpcy50b3RhbENsZWFycztcbiAgICBzdC5kaWZmaWN1bHR5TGV2ZWwgPSBzbmFwLmRpZmZpY3VsdHlMZXZlbDtcbiAgICBzdC5lZmZlY3RpdmVEaWZmaWN1bHR5ID0gc25hcC5lZmZlY3RpdmVEaWZmaWN1bHR5O1xuICAgIHN0LmFkYXB0aXZlUGhhc2UgPSBzbmFwLnBoYXNlO1xuICAgIHN0LndpblN0cmVhayA9IHNuYXAud2luU3RyZWFrO1xuICAgIHN0Lm1vdmVzV2l0aG91dENsZWFyID0gc25hcC5tb3Zlc1dpdGhvdXRDbGVhcjtcbiAgICBzdC5jb25zZWN1dGl2ZUxvc3NlcyA9IHNuYXAuY29uc2VjdXRpdmVMb3NzZXM7XG4gICAgc3QucmVsaWVmU3RyZW5ndGggPSBzbmFwLnJlbGllZlN0cmVuZ3RoO1xuICAgIHN0LmxpdmVzID0gdGhpcy5zY3JlZW4gPT09ICdnYW1lb3ZlcicgPyAwIDogMTtcbiAgICBsZXQgcmVtYWluaW5nID0gMDtcbiAgICBjb25zdCBmcm96ZW5TbG90cyA9IHN0LmZyb3plblNsb3RzO1xuICAgIGZyb3plblNsb3RzLmxlbmd0aCA9IHRoaXMudHJheS5sZW5ndGg7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLnRyYXkubGVuZ3RoOyBpKyspIHtcbiAgICAgIGlmICghdGhpcy50cmF5W2ldLnBsYWNlZCkgcmVtYWluaW5nKys7XG4gICAgICBmcm96ZW5TbG90c1tpXSA9ICF0aGlzLnRyYXlbaV0ucGxhY2VkICYmIHRoaXMudHJheVtpXS5mcm96ZW47XG4gICAgfVxuICAgIHN0LnRyYXlSZW1haW5pbmcgPSByZW1haW5pbmc7XG4gICAgc3Qub2NjdXBpZWRDZWxscyA9IGNvdW50T2NjdXBpZWRDZWxscyh0aGlzLmdyaWQpO1xuICAgIHN0Lmxhc3RDYWxsb3V0ID0gdGhpcy5sYXN0Q2FsbG91dDtcbiAgICBzdC5yZWFkeSA9IHRoaXMucmVhZHk7XG4gICAgc3QucGF1c2VkID0gdGhpcy5wYXVzZWQ7XG4gICAgc3QucXVhbGl0eVRpZXIgPSB0aGlzLnNjZW5lTWdyLmdldFF1YWxpdHlUaWVyKCk7XG4gIH1cblxuICBwcml2YXRlIHJlZ2lzdGVyV2luZG93SGFuZGxlKCk6IHZvaWQge1xuICAgIHdpbmRvdy5nYW1lID0ge1xuICAgICAgc3RhdGU6IHtcbiAgICAgICAgc2NyZWVuOiB0aGlzLnNjcmVlbixcbiAgICAgICAgc2NvcmU6IDAsXG4gICAgICAgIGJlc3RTY29yZTogMCxcbiAgICAgICAgY29tYm86IDAsXG4gICAgICAgIHRvdGFsQ2xlYXJzOiAwLFxuICAgICAgICBkaWZmaWN1bHR5TGV2ZWw6IDAsXG4gICAgICAgIGVmZmVjdGl2ZURpZmZpY3VsdHk6IDAuMDUsXG4gICAgICAgIGFkYXB0aXZlUGhhc2U6ICdvcGVuaW5nJyxcbiAgICAgICAgd2luU3RyZWFrOiAwLFxuICAgICAgICBtb3Zlc1dpdGhvdXRDbGVhcjogMCxcbiAgICAgICAgY29uc2VjdXRpdmVMb3NzZXM6IDAsXG4gICAgICAgIHJlbGllZlN0cmVuZ3RoOiAwLFxuICAgICAgICBsaXZlczogMSxcbiAgICAgICAgcGxheWVyOiB7IHg6IDAsIHk6IDAsIHo6IDAgfSxcbiAgICAgICAgdHJheVJlbWFpbmluZzogMCxcbiAgICAgICAgZnJvemVuU2xvdHM6IFtmYWxzZSwgZmFsc2UsIGZhbHNlXSxcbiAgICAgICAgb2NjdXBpZWRDZWxsczogMCxcbiAgICAgICAgbGFzdENhbGxvdXQ6ICcnLFxuICAgICAgICByZWFkeTogZmFsc2UsXG4gICAgICAgIHBhdXNlZDogZmFsc2UsXG4gICAgICAgIHF1YWxpdHlUaWVyOiB0aGlzLnNjZW5lTWdyLmdldFF1YWxpdHlUaWVyKCksXG4gICAgICB9LFxuICAgICAgc2ltOiAoc2Vjb25kczogbnVtYmVyKSA9PiB7XG4gICAgICAgIGlmICh0aGlzLmRlc3Ryb3llZCkgcmV0dXJuO1xuICAgICAgICBjb25zdCBzdGVwcyA9IE1hdGgubWF4KDEsIE1hdGgucm91bmQoc2Vjb25kcyAqIDYwKSk7XG4gICAgICAgIGNvbnN0IGR0ID0gc2Vjb25kcyAvIHN0ZXBzO1xuICAgICAgICBmb3IgKGxldCBpID0gMDsgaSA8IHN0ZXBzOyBpKyspIHtcbiAgICAgICAgICB0aGlzLnN0ZXBTaW11bGF0aW9uKE1hdGgubWluKGR0LCAwLjA1KSk7XG4gICAgICAgIH1cbiAgICAgICAgdGhpcy5zeW5jSGFuZGxlU3RhdGUoKTtcbiAgICAgICAgdGhpcy5zY2VuZU1nci5yZW5kZXIodHJ1ZSk7XG4gICAgICB9LFxuICAgICAgcGF1c2U6ICgpID0+IHtcbiAgICAgICAgdGhpcy5oYW5kbGVTdXNwZW5kKCk7XG4gICAgICB9LFxuICAgICAgcmVzdW1lOiAoKSA9PiB7XG4gICAgICAgIHRoaXMuaGFuZGxlUmVzdW1lKCk7XG4gICAgICB9LFxuICAgICAgZGVzdHJveTogKCkgPT4ge1xuICAgICAgICB0aGlzLmRlc3Ryb3koKTtcbiAgICAgIH0sXG4gICAgICBnZXRNZXRyaWNzOiAoKSA9PiB0aGlzLmdldE1ldHJpY3MoKSxcbiAgICAgIHN0YXJ0R2FtZTogKCkgPT4ge1xuICAgICAgICBpZiAodGhpcy5yZWFkeSAmJiAhdGhpcy5kZXN0cm95ZWQpIHRoaXMuc3RhcnROZXdHYW1lKCk7XG4gICAgICB9LFxuICAgICAgcmVzdGFydDogKCkgPT4ge1xuICAgICAgICBpZiAodGhpcy5yZWFkeSAmJiAhdGhpcy5kZXN0cm95ZWQpIHRoaXMuc3RhcnROZXdHYW1lKCk7XG4gICAgICB9LFxuICAgICAgcGxhY2VGaXJzdFZhbGlkOiAoKSA9PiB7XG4gICAgICAgIGlmICh0aGlzLmRlc3Ryb3llZCB8fCB0aGlzLnNjcmVlbiAhPT0gJ3BsYXlpbmcnKSByZXR1cm4gZmFsc2U7XG4gICAgICAgIGZvciAoY29uc3QgcGllY2Ugb2YgdGhpcy50cmF5KSB7XG4gICAgICAgICAgaWYgKHBpZWNlLnBsYWNlZCB8fCBwaWVjZS5mcm96ZW4pIGNvbnRpbnVlO1xuICAgICAgICAgIGNvbnN0IHBvcyA9IGZpbmRGaXJzdFZhbGlkUGxhY2VtZW50KHRoaXMuZ3JpZCwgcGllY2Uuc2hhcGUpO1xuICAgICAgICAgIGlmIChwb3MpIHtcbiAgICAgICAgICAgIHRoaXMuZXhlY3V0ZVBsYWNlbWVudChwaWVjZS5zbG90SW5kZXgsIHBvcy5yLCBwb3MuYyk7XG4gICAgICAgICAgICByZXR1cm4gdHJ1ZTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIGZhbHNlO1xuICAgICAgfSxcbiAgICAgIHRyaWdnZXJEZW1vQmxhc3Q6ICgpID0+IHtcbiAgICAgICAgaWYgKHRoaXMuZGVzdHJveWVkIHx8IHRoaXMuc2NyZWVuICE9PSAncGxheWluZycpIHJldHVybiBmYWxzZTtcbiAgICAgICAgLy8gRmlsbCByb3cgMyBjb2x1bW5zIDAuLjYgdGhlbiBkcm9wIGEgMXgxIGdvbGQgYmxvY2sgaW50byAoMywgNykgdG8gdHJpZ2dlciBhbiBpbW1lZGlhdGUgbGl2ZSBjbGVhclxuICAgICAgICBmb3IgKGxldCBjID0gMDsgYyA8IDc7IGMrKykge1xuICAgICAgICAgIGlmICghdGhpcy5ncmlkWzNdW2NdKSB7XG4gICAgICAgICAgICB0aGlzLmdyaWRbM11bY10gPSB7IGNvbG9ySWQ6ICdnb2xkJyB9O1xuICAgICAgICAgICAgdGhpcy5zY2VuZU1nci5hZGRCb2FyZEN1YmUoMywgYywgJ2dvbGQnLCBmYWxzZSk7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGRvdFNoYXBlID0gQUxMX1NIQVBFU1swXTsgLy8gMXgxIGRvdFxuICAgICAgICB0aGlzLnRyYXlbMF0gPSB7IHNsb3RJbmRleDogMCwgc2hhcGU6IGRvdFNoYXBlLCBjb2xvcklkOiAnZ29sZCcsIHBsYWNlZDogZmFsc2UsIGZyb3plbjogZmFsc2UgfTtcbiAgICAgICAgdGhpcy5leGVjdXRlUGxhY2VtZW50KDAsIDMsIDcpO1xuICAgICAgICByZXR1cm4gdHJ1ZTtcbiAgICAgIH0sXG4gICAgICBzZXR1cFNjZW5hcmlvOiAob2NjdXBpZWQ6IEFycmF5PFtudW1iZXIsIG51bWJlcl0+LCB0cmF5U2hhcGVJZHM6IHN0cmluZ1tdKSA9PiB7XG4gICAgICAgIGlmICh0aGlzLmRlc3Ryb3llZCB8fCB0aGlzLnNjcmVlbiAhPT0gJ3BsYXlpbmcnKSByZXR1cm4gZmFsc2U7XG4gICAgICAgIHRoaXMuZ3JpZCA9IGNyZWF0ZUVtcHR5R3JpZCgpO1xuICAgICAgICBmb3IgKGNvbnN0IFtyLCBjXSBvZiBvY2N1cGllZCkge1xuICAgICAgICAgIGlmIChyID49IDAgJiYgciA8IEdSSURfU0laRSAmJiBjID49IDAgJiYgYyA8IEdSSURfU0laRSkge1xuICAgICAgICAgICAgdGhpcy5ncmlkW3JdW2NdID0geyBjb2xvcklkOiAnZ29sZCcgfTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgdGhpcy5zY2VuZU1nci5zeW5jQm9hcmRGcm9tR3JpZCh0aGlzLmdyaWQpO1xuXG4gICAgICAgIGNvbnN0IHBpZWNlczogVHJheVBpZWNlW10gPSBbXTtcbiAgICAgICAgZm9yIChsZXQgc2xvdCA9IDA7IHNsb3QgPCAzOyBzbG90KyspIHtcbiAgICAgICAgICBjb25zdCBpZCA9IHRyYXlTaGFwZUlkc1tzbG90XTtcbiAgICAgICAgICBjb25zdCBmb3VuZCA9IEFMTF9TSEFQRVMuZmluZCgocykgPT4gcy5pZCA9PT0gaWQpID8/IEFMTF9TSEFQRVNbMF07XG4gICAgICAgICAgcGllY2VzLnB1c2goe1xuICAgICAgICAgICAgc2xvdEluZGV4OiBzbG90LFxuICAgICAgICAgICAgc2hhcGU6IGZvdW5kLFxuICAgICAgICAgICAgY29sb3JJZDogJ2dvbGQnLFxuICAgICAgICAgICAgcGxhY2VkOiBmYWxzZSxcbiAgICAgICAgICAgIGZyb3plbjogZmFsc2UsXG4gICAgICAgICAgfSk7XG4gICAgICAgIH1cbiAgICAgICAgdGhpcy50cmF5ID0gcGllY2VzO1xuICAgICAgICBjb25zdCBmcmVlemVFdmFsID0gdXBkYXRlVHJheUZyb3plblN0YXRlcyh0aGlzLmdyaWQsIHRoaXMudHJheSk7XG4gICAgICAgIHRoaXMuc2NlbmVNZ3Iuc2V0VHJheVBpZWNlcyh0aGlzLnRyYXkpO1xuICAgICAgICBjb25zdCBib2FyZEZ1bGwgPSBjb3VudE9jY3VwaWVkQ2VsbHModGhpcy5ncmlkKSA+PSBHUklEX1NJWkUgKiBHUklEX1NJWkU7XG4gICAgICAgIGlmIChib2FyZEZ1bGwgfHwgIWZyZWV6ZUV2YWwuYW55UGxheWFibGUpIHtcbiAgICAgICAgICB0aGlzLnRyaWdnZXJHYW1lT3Zlcihib2FyZEZ1bGwpO1xuICAgICAgICB9XG4gICAgICAgIHRoaXMuc3luY0hhbmRsZVN0YXRlKCk7XG4gICAgICAgIHRoaXMuc2NlbmVNZ3IucmVuZGVyKHRydWUpO1xuICAgICAgICByZXR1cm4gdHJ1ZTtcbiAgICAgIH0sXG4gICAgfTtcbiAgfVxufVxuXG4vLyBHdWFyZCBhZ2FpbnN0IGR1cGxpY2F0ZSBpbml0aWFsaXphdGlvbiBpZiBob3N0ZWQgV2ViVmlldyByZWxvYWRzIG9yIHJlLWV4ZWN1dGVzIGVudHJ5IHNjcmlwdFxuaWYgKHdpbmRvdy5nYW1lICYmIHR5cGVvZiB3aW5kb3cuZ2FtZS5kZXN0cm95ID09PSAnZnVuY3Rpb24nKSB7XG4gIHdpbmRvdy5nYW1lLmRlc3Ryb3koKTtcbn1cblxuY29uc3QgZ2FtZSA9IG5ldyBCbG9ja0J1cnN0R2FtZSgpO1xudm9pZCBnYW1lLmJvb3QoKTtcbiIsICIvKipcbiAqIEBmaWxlb3ZlcnZpZXcgUGxhdGZvcm0gc3RvcmFnZSwgYXV0by1zYXZlLCBhbmQgdG91Y2gtZ2FtZXBhZCBoZWxwZXJzIGZvclxuICogUGlsbG93Zm9ydCBXZWIgZ2FtZXMuXG4gKlxuICogV3JhcHMgYHdpbmRvdy5waWxsb3dmb3J0Py5zdG9yYWdlYCAod2l0aCBhIHNhZmUgYGxvY2FsU3RvcmFnZWAgZmFsbGJhY2sgZm9yXG4gKiBsb2NhbCBwbGF5dGVzdHMgYW5kIHN0YW5kYWxvbmUgcHJldmlld3MpIGFuZCBgd2luZG93LnBpbGxvd2ZvcnQ/LmdhbWVwYWRgXG4gKiBzbyBnYW1lcyBkbyBub3QgbmVlZCB0byByZS1pbXBsZW1lbnQgcGVyc2lzdGVuY2UgcGx1bWJpbmcgb3IgcmVhZCBTREsgYC5kLnRzYFxuICogZmlsZXMgb24gZXZlcnkgYnVpbGQuXG4gKi9cblxuLyoqIEEgdG91Y2gtZ2FtZXBhZCBidXR0b24gc3BlYyBtYXRjaGluZyBgcGlsbG93Zm9ydC9nYW1lcGFkLmQudHNgLiAqL1xuZXhwb3J0IHR5cGUgR2FtZXBhZEJ1dHRvbiA9IHRydWUgfCBzdHJpbmcgfCB7bGFiZWw6IHN0cmluZzsga2V5OiBzdHJpbmd9O1xuXG4vKiogVG91Y2gtZ2FtZXBhZCBjb250cm9sIGxheW91dCBtYXRjaGluZyBgcGlsbG93Zm9ydC9nYW1lcGFkLmQudHNgLiAqL1xuZXhwb3J0IGludGVyZmFjZSBHYW1lcGFkQ29udHJvbHMge1xuICBkcGFkPzogdHJ1ZSB8ICdhcnJvd3MnIHwgJ3dhc2QnO1xuICBhPzogR2FtZXBhZEJ1dHRvbjtcbiAgYj86IEdhbWVwYWRCdXR0b247XG4gIHg/OiBHYW1lcGFkQnV0dG9uO1xuICB5PzogR2FtZXBhZEJ1dHRvbjtcbiAgbG9vaz86IChkeDogbnVtYmVyLCBkeTogbnVtYmVyKSA9PiB2b2lkO1xuICB6b29tPzogdHJ1ZTtcbn1cblxuLyoqIE9wdGlvbnMgZm9yIHJlZ2lzdGVyQXV0b1NhdmUoKSwgbWF0Y2hpbmcgYHBpbGxvd2ZvcnQvc3RvcmFnZS5kLnRzYC4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXV0b1NhdmVPcHRpb25zIHtcbiAgLyoqIFBlcmlvZGljIHNhdmUgaW50ZXJ2YWwgaW4gbXMgKGRlZmF1bHQgMTAwMDAsIG1pbiAxMDAwOyAwIGRpc2FibGVzKS4gKi9cbiAgaW50ZXJ2YWxNcz86IG51bWJlcjtcbiAgLyoqIFdoZW4gc2V0LCBwZXJzaXN0cyB0aGUgY2FsbGJhY2sncyByZXR1cm4gdmFsdWUgdW5kZXIgdGhpcyBzaW5nbGUga2V5LiAqL1xuICBrZXk/OiBzdHJpbmc7XG59XG5cbi8qKiBDYWxsYmFjayBwYXNzZWQgdG8gcmVnaXN0ZXJBdXRvU2F2ZSgpLiAqL1xuZXhwb3J0IHR5cGUgQXV0b1NhdmVDYWxsYmFjayA9IChcbiAgcmVhc29uOiBzdHJpbmcsXG4pID0+XG4gIHwgUmVjb3JkPHN0cmluZywgdW5rbm93bj5cbiAgfCB1bmtub3duXG4gIHwgdm9pZFxuICB8IFByb21pc2U8UmVjb3JkPHN0cmluZywgdW5rbm93bj4gfCB1bmtub3duIHwgdm9pZD47XG5cbmludGVyZmFjZSBQaWxsb3dmb3J0U3RvcmFnZSB7XG4gIGdldDxUID0gdW5rbm93bj4oa2V5OiBzdHJpbmcsIGRlZmF1bHRWYWx1ZT86IFQpOiBQcm9taXNlPFQgfCBudWxsPjtcbiAgc2V0PFQ+KGtleTogc3RyaW5nLCB2YWx1ZTogVCk6IFByb21pc2U8VD47XG4gIGRlbGV0ZShrZXk6IHN0cmluZyk6IFByb21pc2U8dm9pZD47XG4gIG9uQXV0b1NhdmUoY2FsbGJhY2s6IEF1dG9TYXZlQ2FsbGJhY2ssIG9wdGlvbnM/OiBBdXRvU2F2ZU9wdGlvbnMpOiAoKSA9PiB2b2lkO1xufVxuXG5pbnRlcmZhY2UgUGlsbG93Zm9ydEdsb2JhbCB7XG4gIHN0b3JhZ2U/OiBQaWxsb3dmb3J0U3RvcmFnZTtcbiAgZ2FtZXBhZD86IHtcbiAgICBzZXRDb250cm9scyhjb250cm9sczogR2FtZXBhZENvbnRyb2xzIHwgbnVsbCk6IHZvaWQ7XG4gIH07XG59XG5cbi8qKlxuICogTWF4IHRpbWUgKG1zKSB0byB3YWl0IGZvciB0aGUgcGFyZW50LWZyYW1lIHN0b3JhZ2UgYnJpZGdlIGJlZm9yZSBmYWxsaW5nIGJhY2tcbiAqIHRvIGBsb2NhbFN0b3JhZ2VgLiBQcmV2ZW50cyAxNXMgZnJlZXplcyB3aGVuIGEgZ2FtZSBpcyBlbWJlZGRlZCBpbiBhbiBpZnJhbWVcbiAqIHdpdGhvdXQgUGlsbG93Zm9ydCdzIHN0b3JhZ2UgaG9zdCAoZS5nLiBaaXBsaW5lIFN4UyBvciBDcm93ZFBpeCkuXG4gKi9cbmNvbnN0IEhPU1RfU1RPUkFHRV9USU1FT1VUX01TID0gMjAwMDtcblxuLyoqIFN0b3JhZ2UgaW5zdGFuY2VzIHRoYXQgdGltZWQgb3V0IHdpdGggbm8gaG9zdCByZXNwb25kZXIgKGNpcmN1aXQgYnJlYWtlcikuICovXG5jb25zdCB0aW1lZE91dFN0b3JhZ2VzID0gbmV3IFdlYWtTZXQ8UGlsbG93Zm9ydFN0b3JhZ2U+KCk7XG5cbmZ1bmN0aW9uIGdldFBpbGxvd2ZvcnQoKTogUGlsbG93Zm9ydEdsb2JhbCB8IHVuZGVmaW5lZCB7XG4gIHJldHVybiAoZ2xvYmFsVGhpcyBhcyB7cGlsbG93Zm9ydD86IFBpbGxvd2ZvcnRHbG9iYWx9KS5waWxsb3dmb3J0O1xufVxuXG5mdW5jdGlvbiBjYWxsSG9zdFN0b3JhZ2U8VD4oXG4gIHN0b3JhZ2U6IFBpbGxvd2ZvcnRTdG9yYWdlLFxuICBmbjogKCkgPT4gUHJvbWlzZTxUPixcbik6IFByb21pc2U8VD4ge1xuICBpZiAodGltZWRPdXRTdG9yYWdlcy5oYXMoc3RvcmFnZSkpIHtcbiAgICByZXR1cm4gUHJvbWlzZS5yZWplY3QobmV3IEVycm9yKCdIb3N0IHN0b3JhZ2UgdGltZWQgb3V0JykpO1xuICB9XG4gIHJldHVybiBuZXcgUHJvbWlzZTxUPigocmVzb2x2ZSwgcmVqZWN0KSA9PiB7XG4gICAgbGV0IHNldHRsZWQgPSBmYWxzZTtcbiAgICBjb25zdCB0aW1lciA9IHNldFRpbWVvdXQoKCkgPT4ge1xuICAgICAgaWYgKHNldHRsZWQpIHJldHVybjtcbiAgICAgIHNldHRsZWQgPSB0cnVlO1xuICAgICAgdGltZWRPdXRTdG9yYWdlcy5hZGQoc3RvcmFnZSk7XG4gICAgICBjb25zb2xlLndhcm4oXG4gICAgICAgICdbd2ViLWtpdF0gaG9zdCBzdG9yYWdlIHRpbWVkIG91dDsgZmFsbGluZyBiYWNrIHRvIGxvY2FsU3RvcmFnZSBmb3IgdGhpcyBzZXNzaW9uLicsXG4gICAgICApO1xuICAgICAgcmVqZWN0KG5ldyBFcnJvcignSG9zdCBzdG9yYWdlIHRpbWVkIG91dCcpKTtcbiAgICB9LCBIT1NUX1NUT1JBR0VfVElNRU9VVF9NUyk7XG5cbiAgICBQcm9taXNlLnJlc29sdmUoKVxuICAgICAgLnRoZW4oZm4pXG4gICAgICAudGhlbihcbiAgICAgICAgKHZhbHVlKSA9PiB7XG4gICAgICAgICAgY2xlYXJUaW1lb3V0KHRpbWVyKTtcbiAgICAgICAgICBpZiAoIXNldHRsZWQpIHtcbiAgICAgICAgICAgIHNldHRsZWQgPSB0cnVlO1xuICAgICAgICAgICAgcmVzb2x2ZSh2YWx1ZSk7XG4gICAgICAgICAgfVxuICAgICAgICB9LFxuICAgICAgICAoZXJyKSA9PiB7XG4gICAgICAgICAgY2xlYXJUaW1lb3V0KHRpbWVyKTtcbiAgICAgICAgICBpZiAoIXNldHRsZWQpIHtcbiAgICAgICAgICAgIHNldHRsZWQgPSB0cnVlO1xuICAgICAgICAgICAgcmVqZWN0KGVycik7XG4gICAgICAgICAgfVxuICAgICAgICB9LFxuICAgICAgKTtcbiAgfSk7XG59XG5cbmZ1bmN0aW9uIHJlYWRMb2NhbFN0b3JhZ2U8VD4oa2V5OiBzdHJpbmcsIGRlZmF1bHRWYWx1ZTogVCk6IFQge1xuICB0cnkge1xuICAgIGNvbnN0IHJhdyA9IGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5nZXRJdGVtKGtleSk7XG4gICAgaWYgKHJhdyA9PT0gbnVsbCB8fCByYXcgPT09IHVuZGVmaW5lZCkgcmV0dXJuIGRlZmF1bHRWYWx1ZTtcbiAgICByZXR1cm4gSlNPTi5wYXJzZShyYXcpIGFzIFQ7XG4gIH0gY2F0Y2gge1xuICAgIHJldHVybiBkZWZhdWx0VmFsdWU7XG4gIH1cbn1cblxuZnVuY3Rpb24gd3JpdGVMb2NhbFN0b3JhZ2Uoa2V5OiBzdHJpbmcsIHZhbHVlOiB1bmtub3duKTogdm9pZCB7XG4gIHRyeSB7XG4gICAgaWYgKHZhbHVlID09PSB1bmRlZmluZWQpIHtcbiAgICAgIGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5yZW1vdmVJdGVtKGtleSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGNvbnN0IHNlcmlhbGl6ZWQgPSBKU09OLnN0cmluZ2lmeSh2YWx1ZSk7XG4gICAgaWYgKHNlcmlhbGl6ZWQgIT09IHVuZGVmaW5lZCkge1xuICAgICAgZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LnNldEl0ZW0oa2V5LCBzZXJpYWxpemVkKTtcbiAgICB9XG4gIH0gY2F0Y2gge1xuICAgIC8vIE9wYXF1ZSBibG9iOiBpZnJhbWVzIGFuZCBxdW90YSBlcnJvcnMgdGhyb3c7IGlnbm9yZSBzYWZlbHkuXG4gIH1cbn1cblxuLyoqXG4gKiBSZWFkcyBwZXJzaXN0ZWQgSlNPTiBmb3IgYGtleWAsIGZhbGxpbmcgYmFjayB0byBgbG9jYWxTdG9yYWdlYCBhbmQgdGhlblxuICogYGRlZmF1bHRWYWx1ZWAgd2hlbiBtaXNzaW5nIG9yIHVucmVhZGFibGUuXG4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBsb2FkU3RhdGU8VD4oa2V5OiBzdHJpbmcsIGRlZmF1bHRWYWx1ZTogVCk6IFByb21pc2U8VD4ge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8uZ2V0KSB7XG4gICAgdHJ5IHtcbiAgICAgIGNvbnN0IHZhbHVlID0gYXdhaXQgY2FsbEhvc3RTdG9yYWdlKHN0b3JhZ2UsICgpID0+XG4gICAgICAgIHN0b3JhZ2UuZ2V0PFQ+KGtleSwgZGVmYXVsdFZhbHVlKSxcbiAgICAgICk7XG4gICAgICByZXR1cm4gdmFsdWUgPT09IG51bGwgfHwgdmFsdWUgPT09IHVuZGVmaW5lZCA/IGRlZmF1bHRWYWx1ZSA6IHZhbHVlO1xuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gRmFsbCB0aHJvdWdoIHRvIGxvY2FsU3RvcmFnZSBmYWxsYmFjay5cbiAgICB9XG4gIH1cbiAgcmV0dXJuIHJlYWRMb2NhbFN0b3JhZ2Uoa2V5LCBkZWZhdWx0VmFsdWUpO1xufVxuXG4vKipcbiAqIFBlcnNpc3RzIEpTT04tc2VyaWFsaXphYmxlIGB2YWx1ZWAgdW5kZXIgYGtleWAgdmlhIHBsYXRmb3JtIHN0b3JhZ2UsIGZhbGxpbmdcbiAqIGJhY2sgdG8gYGxvY2FsU3RvcmFnZWAuIE5ldmVyIHRocm93cyBvbiBzdG9yYWdlIHVuYXZhaWxhYmlsaXR5LlxuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gc2F2ZVN0YXRlPFQ+KGtleTogc3RyaW5nLCB2YWx1ZTogVCk6IFByb21pc2U8VD4ge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8uc2V0KSB7XG4gICAgdHJ5IHtcbiAgICAgIHJldHVybiBhd2FpdCBjYWxsSG9zdFN0b3JhZ2Uoc3RvcmFnZSwgKCkgPT4gc3RvcmFnZS5zZXQoa2V5LCB2YWx1ZSkpO1xuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gRmFsbCB0aHJvdWdoIHRvIGxvY2FsU3RvcmFnZSBmYWxsYmFjay5cbiAgICB9XG4gIH1cbiAgd3JpdGVMb2NhbFN0b3JhZ2Uoa2V5LCB2YWx1ZSk7XG4gIHJldHVybiB2YWx1ZTtcbn1cblxuLyoqIERlbGV0ZXMgYGtleWAgZnJvbSBwbGF0Zm9ybSBzdG9yYWdlIChvciBgbG9jYWxTdG9yYWdlYCBmYWxsYmFjaykuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gZGVsZXRlU3RhdGUoa2V5OiBzdHJpbmcpOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3Qgc3RvcmFnZSA9IGdldFBpbGxvd2ZvcnQoKT8uc3RvcmFnZTtcbiAgaWYgKHN0b3JhZ2U/LmRlbGV0ZSkge1xuICAgIHRyeSB7XG4gICAgICBhd2FpdCBjYWxsSG9zdFN0b3JhZ2Uoc3RvcmFnZSwgKCkgPT4gc3RvcmFnZS5kZWxldGUoa2V5KSk7XG4gICAgICByZXR1cm47XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBGYWxsIHRocm91Z2ggdG8gbG9jYWxTdG9yYWdlIGZhbGxiYWNrLlxuICAgIH1cbiAgfVxuICB0cnkge1xuICAgIGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5yZW1vdmVJdGVtKGtleSk7XG4gIH0gY2F0Y2gge1xuICAgIC8vIElnbm9yZSBpbiBvcGFxdWUgaWZyYW1lcy5cbiAgfVxufVxuXG5mdW5jdGlvbiBtaXJyb3JBdXRvU2F2ZVRvTG9jYWxTdG9yYWdlKFxuICBkYXRhOiB1bmtub3duLFxuICBvcHRpb25zOiBBdXRvU2F2ZU9wdGlvbnMsXG4pOiB2b2lkIHtcbiAgaWYgKGRhdGEgPT09IHVuZGVmaW5lZCB8fCBkYXRhID09PSBudWxsKSByZXR1cm47XG4gIGlmIChvcHRpb25zLmtleSkge1xuICAgIHdyaXRlTG9jYWxTdG9yYWdlKG9wdGlvbnMua2V5LCBkYXRhKTtcbiAgfSBlbHNlIGlmICh0eXBlb2YgZGF0YSA9PT0gJ29iamVjdCcgJiYgIUFycmF5LmlzQXJyYXkoZGF0YSkpIHtcbiAgICBmb3IgKGNvbnN0IFtrLCB2XSBvZiBPYmplY3QuZW50cmllcyhkYXRhIGFzIFJlY29yZDxzdHJpbmcsIHVua25vd24+KSkge1xuICAgICAgaWYgKHYgIT09IHVuZGVmaW5lZCkgd3JpdGVMb2NhbFN0b3JhZ2Uoaywgdik7XG4gICAgfVxuICB9XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHBlcnNpc3RBdXRvU2F2ZVJlc3VsdChcbiAgZGF0YTogdW5rbm93bixcbiAgb3B0aW9uczogQXV0b1NhdmVPcHRpb25zLFxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGlmIChkYXRhID09PSB1bmRlZmluZWQgfHwgZGF0YSA9PT0gbnVsbCkgcmV0dXJuO1xuICBpZiAob3B0aW9ucy5rZXkpIHtcbiAgICBhd2FpdCBzYXZlU3RhdGUob3B0aW9ucy5rZXksIGRhdGEpO1xuICB9IGVsc2UgaWYgKHR5cGVvZiBkYXRhID09PSAnb2JqZWN0JyAmJiAhQXJyYXkuaXNBcnJheShkYXRhKSkge1xuICAgIGF3YWl0IFByb21pc2UuYWxsKFxuICAgICAgT2JqZWN0LmVudHJpZXMoZGF0YSBhcyBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPilcbiAgICAgICAgLmZpbHRlcigoWywgdl0pID0+IHYgIT09IHVuZGVmaW5lZClcbiAgICAgICAgLm1hcCgoW2ssIHZdKSA9PiBzYXZlU3RhdGUoaywgdikpLFxuICAgICk7XG4gIH1cbn1cblxuLyoqXG4gKiBSZWdpc3RlcnMgYW4gYXV0by1zYXZlIGNhbGxiYWNrIHVzaW5nIGBwaWxsb3dmb3J0LnN0b3JhZ2Uub25BdXRvU2F2ZWAgd2hlblxuICogYXZhaWxhYmxlLCBvciBmYWxscyBiYWNrIHRvIGB2aXNpYmlsaXR5Y2hhbmdlYCwgYHBhZ2VoaWRlYCwgYW5kIGEgcGVyaW9kaWNcbiAqIHRpbWVyIHdyaXRpbmcgdGhyb3VnaCBgc2F2ZVN0YXRlYC4gUmV0dXJucyBgdW5zdWJzY3JpYmUoKWAuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiByZWdpc3RlckF1dG9TYXZlKFxuICBjYWxsYmFjazogQXV0b1NhdmVDYWxsYmFjayxcbiAgb3B0aW9uczogQXV0b1NhdmVPcHRpb25zID0ge30sXG4pOiAoKSA9PiB2b2lkIHtcbiAgY29uc3Qgc3RvcmFnZSA9IGdldFBpbGxvd2ZvcnQoKT8uc3RvcmFnZTtcbiAgaWYgKHN0b3JhZ2U/Lm9uQXV0b1NhdmUgJiYgIXRpbWVkT3V0U3RvcmFnZXMuaGFzKHN0b3JhZ2UpKSB7XG4gICAgcmV0dXJuIHN0b3JhZ2Uub25BdXRvU2F2ZShhc3luYyAocmVhc29uKSA9PiB7XG4gICAgICBjb25zdCBkYXRhID0gYXdhaXQgY2FsbGJhY2socmVhc29uKTtcbiAgICAgIGlmICh0aW1lZE91dFN0b3JhZ2VzLmhhcyhzdG9yYWdlKSkge1xuICAgICAgICBhd2FpdCBwZXJzaXN0QXV0b1NhdmVSZXN1bHQoZGF0YSwgb3B0aW9ucyk7XG4gICAgICAgIHJldHVybiB1bmRlZmluZWQ7XG4gICAgICB9XG4gICAgICAvLyBNaXJyb3IgdG8gbG9jYWxTdG9yYWdlIChjYXVnaHQgbm8tb3AgaW4gcmVhbCBQaWxsb3dmb3J0IGdhbWUgaWZyYW1lcylcbiAgICAgIC8vIHNvIGhvc3RsZXNzIGlmcmFtZXMgc3RpbGwgcGVyc2lzdCBpZiBubyBlYXJsaWVyIHJlYWQgdGltZWQgb3V0LCB3aGlsZVxuICAgICAgLy8gcmV0dXJuaW5nIGBkYXRhYCBwcmVzZXJ2ZXMgc3RvcmFnZS5qcydzIHNldEJhdGNoICsgZmx1c2hJbW1lZGlhdGUuXG4gICAgICBtaXJyb3JBdXRvU2F2ZVRvTG9jYWxTdG9yYWdlKGRhdGEsIG9wdGlvbnMpO1xuICAgICAgcmV0dXJuIGRhdGE7XG4gICAgfSwgb3B0aW9ucyk7XG4gIH1cblxuICBsZXQgZGlzcG9zZWQgPSBmYWxzZTtcbiAgY29uc3QgcnVuID0gYXN5bmMgKHJlYXNvbjogc3RyaW5nKSA9PiB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm47XG4gICAgdHJ5IHtcbiAgICAgIGNvbnN0IGRhdGEgPSBhd2FpdCBjYWxsYmFjayhyZWFzb24pO1xuICAgICAgYXdhaXQgcGVyc2lzdEF1dG9TYXZlUmVzdWx0KGRhdGEsIG9wdGlvbnMpO1xuICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICBjb25zb2xlLmVycm9yKCdbd2ViLWtpdF0gYXV0by1zYXZlOicsIGVycm9yKTtcbiAgICB9XG4gIH07XG5cbiAgY29uc3QgYWJvcnQgPSBuZXcgQWJvcnRDb250cm9sbGVyKCk7XG4gIGNvbnN0IGxpc3RlbmVyT3B0cyA9IHtzaWduYWw6IGFib3J0LnNpZ25hbH07XG4gIGNvbnN0IGRvYyA9IChnbG9iYWxUaGlzIGFzIHtkb2N1bWVudD86IERvY3VtZW50fSkuZG9jdW1lbnQ7XG4gIGNvbnN0IHdpbiA9IChnbG9iYWxUaGlzIGFzIHt3aW5kb3c/OiBXaW5kb3d9KS53aW5kb3c7XG4gIGRvYz8uYWRkRXZlbnRMaXN0ZW5lcihcbiAgICAndmlzaWJpbGl0eWNoYW5nZScsXG4gICAgKCkgPT4ge1xuICAgICAgaWYgKGRvYz8udmlzaWJpbGl0eVN0YXRlID09PSAnaGlkZGVuJykgdm9pZCBydW4oJ3Zpc2liaWxpdHljaGFuZ2UnKTtcbiAgICB9LFxuICAgIGxpc3RlbmVyT3B0cyxcbiAgKTtcbiAgd2luPy5hZGRFdmVudExpc3RlbmVyKCdwYWdlaGlkZScsICgpID0+IHZvaWQgcnVuKCdwYWdlaGlkZScpLCBsaXN0ZW5lck9wdHMpO1xuXG4gIGNvbnN0IHJhd0ludGVydmFsID0gb3B0aW9ucy5pbnRlcnZhbE1zID8/IDEwMDAwO1xuICBsZXQgdGltZXI6IFJldHVyblR5cGU8dHlwZW9mIHNldEludGVydmFsPiB8IG51bGwgPSBudWxsO1xuICBpZiAoTnVtYmVyLmlzRmluaXRlKHJhd0ludGVydmFsKSAmJiByYXdJbnRlcnZhbCA+IDApIHtcbiAgICBjb25zdCBjbGFtcGVkTXMgPSBNYXRoLm1heCgxMDAwLCByYXdJbnRlcnZhbCk7XG4gICAgdGltZXIgPSBzZXRJbnRlcnZhbCgoKSA9PiB2b2lkIHJ1bignaW50ZXJ2YWwnKSwgY2xhbXBlZE1zKTtcbiAgfVxuXG4gIHJldHVybiAoKSA9PiB7XG4gICAgZGlzcG9zZWQgPSB0cnVlO1xuICAgIGFib3J0LmFib3J0KCk7XG4gICAgaWYgKHRpbWVyICE9PSBudWxsKSBjbGVhckludGVydmFsKHRpbWVyKTtcbiAgfTtcbn1cblxuLyoqXG4gKiBTaG93cyBvciB1cGRhdGVzIHRvdWNoIGNvbnRyb2xzIG9uIHBob25lcywgb3IgaGlkZXMgdGhlbSB3aGVuIGBudWxsYC5cbiAqIFNhZmUgbm8tb3Agd2hlbiB0aGUgdG91Y2gtZ2FtZXBhZCBzY3JpcHQgaXMgbm90IGxvYWRlZC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHNldFRvdWNoQ29udHJvbHMoY29udHJvbHM6IEdhbWVwYWRDb250cm9scyB8IG51bGwpOiB2b2lkIHtcbiAgdHJ5IHtcbiAgICAoXG4gICAgICBnbG9iYWxUaGlzIGFzIHtwaWxsb3dmb3J0PzogUGlsbG93Zm9ydEdsb2JhbH1cbiAgICApLnBpbGxvd2ZvcnQ/LmdhbWVwYWQ/LnNldENvbnRyb2xzKGNvbnRyb2xzKTtcbiAgfSBjYXRjaCB7XG4gICAgLy8gSWdub3JlIGlmIHRvdWNoLWdhbWVwYWQgaG9zdCBzY3JpcHQgaXMgdW5hdmFpbGFibGUuXG4gIH1cbn1cbiIsICIvKipcbiAqIEBmaWxlb3ZlcnZpZXcgRW5naW5lLWFnbm9zdGljIFdlYiBBdWRpbyBwbHVtYmluZyBmb3IgUGlsbG93Zm9ydCBXZWIgZ2FtZXMuXG4gKlxuICogSGFuZGxlcyBmaXJzdC1nZXN0dXJlIEF1ZGlvQ29udGV4dCB1bmxvY2ssIGlmcmFtZS1zYWZlIGBmZXRjaChzdHJpbmcpYCBhdWRpb1xuICogbG9hZGluZywgbG9vcGluZyBCR00gd2l0aCBjcm9zc2ZhZGUvc3RvcCwgcmF0ZS1saW1pdGVkIG9uZS1zaG90IFNGWCwgdm9sdW1lXG4gKiBidXNlcywgYW5kIG9wdGlvbmFsIG11dGUgcGVyc2lzdGVuY2UuIENvbnRhaW5zIG5vIHByZXNldCBzb3VuZHM7IGV4cG9zZXNcbiAqIGBjb250ZXh0YCBhbmQgYHNmeEdhaW5gL2BiZ21HYWluYCBzbyBnYW1lcyB3aXRoIGN1c3RvbSBXZWIgQXVkaW8gc3ludGhzIGNhblxuICogY29ubmVjdCBpbnRvIHRoZSBzYW1lIHVubG9ja2VkLCBtdXRlLWF3YXJlIGJ1cy5cbiAqL1xuXG5pbXBvcnQge2xvYWRTdGF0ZSwgc2F2ZVN0YXRlfSBmcm9tICdAcGlsbG93Zm9ydC93ZWIta2l0L3BsYXRmb3JtJztcblxuLyoqIE9wdGlvbnMgZm9yIGNyZWF0ZUF1ZGlvKCkuICovXG5leHBvcnQgaW50ZXJmYWNlIEF1ZGlvT3B0aW9ucyB7XG4gIC8qKiBJbml0aWFsIEJHTSBidXMgZ2FpbiBpbiBbMCwgMV0uIERlZmF1bHQgMC41LiAqL1xuICBiZ21Wb2x1bWU/OiBudW1iZXI7XG4gIC8qKiBJbml0aWFsIFNGWCBidXMgZ2FpbiBpbiBbMCwgMV0uIERlZmF1bHQgMC44LiAqL1xuICBzZnhWb2x1bWU/OiBudW1iZXI7XG4gIC8qKiBJbml0aWFsIG11dGUgc3RhdGUgKG92ZXJyaWRkZW4gaWYgYG11dGVTdG9yYWdlS2V5YCBoYXMgYSBzYXZlZCB2YWx1ZSkuICovXG4gIG11dGVkPzogYm9vbGVhbjtcbiAgLyoqIFdoZW4gc2V0LCBsb2FkcyBhbmQgcGVyc2lzdHMgdGhlIG11dGUgYm9vbGVhbiB1bmRlciB0aGlzIHN0b3JhZ2Uga2V5LiAqL1xuICBtdXRlU3RvcmFnZUtleT86IHN0cmluZztcbiAgLyoqIERlZmF1bHQgbWluaW11bSBtcyBiZXR3ZWVuIGlkZW50aWNhbCBTRlggcGxheXMuIERlZmF1bHQgNDAuICovXG4gIGRlZmF1bHRTZnhNaW5HYXBNcz86IG51bWJlcjtcbiAgLyoqIFRlc3QgaG9vayBmb3Igc3VwcGx5aW5nIGEgZmFrZSBBdWRpb0NvbnRleHQuICovXG4gIGNyZWF0ZUNvbnRleHQ/OiAoKSA9PiBBdWRpb0NvbnRleHQ7XG4gIC8qKiBUZXN0IGhvb2sgZm9yIHRoZSBtb25vdG9uaWMgY2xvY2sgKG1zKS4gRGVmYXVsdHMgdG8gYHBlcmZvcm1hbmNlLm5vd2AuICovXG4gIG5vdz86ICgpID0+IG51bWJlcjtcbn1cblxuLyoqIE9wdGlvbnMgZm9yIHBsYXlCZ20oKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQmdtUGxheU9wdGlvbnMge1xuICBsb29wPzogYm9vbGVhbjtcbiAgLyoqIFBlci10cmFjayBnYWluIG11bHRpcGxpZXIgaW4gWzAsIDFdLiBEZWZhdWx0IDEuICovXG4gIHZvbHVtZT86IG51bWJlcjtcbiAgLyoqIE9wdGlvbmFsIGZhZGUtaW4vb3V0IGR1cmF0aW9uIGluIG1zLiBEZWZhdWx0IDAuICovXG4gIGZhZGVNcz86IG51bWJlcjtcbn1cblxuLyoqIE9wdGlvbnMgZm9yIHBsYXlTZngoKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgU2Z4UGxheU9wdGlvbnMge1xuICAvKiogUGVyLXBsYXkgZ2FpbiBtdWx0aXBsaWVyIGluIFswLCAxXS4gRGVmYXVsdCAxLiAqL1xuICB2b2x1bWU/OiBudW1iZXI7XG4gIC8qKiBCYXNlIHBsYXliYWNrIHJhdGUuIERlZmF1bHQgMS4gKi9cbiAgcmF0ZT86IG51bWJlcjtcbiAgLyoqIFJhbmRvbSBcdTAwQjEgcGxheWJhY2sgcmF0ZSBzcHJlYWQgKGUuZy4gMC4wOCBcdTIxOTIgW3JhdGUtMC4wOCwgcmF0ZSswLjA4XSkuICovXG4gIGppdHRlcj86IG51bWJlcjtcbiAgLyoqIE1pbmltdW0gbXMgYmV0d2VlbiBwbGF5cyBvZiB0aGUgc2FtZSBrZXkuIERlZmF1bHRzIHRvIGBkZWZhdWx0U2Z4TWluR2FwTXNgLiAqL1xuICBtaW5HYXBNcz86IG51bWJlcjtcbn1cblxuLyoqIEhhbmRsZSByZXR1cm5lZCBieSBjcmVhdGVBdWRpbygpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBBdWRpb01hbmFnZXIge1xuICAvKiogVW5sb2NrZWQgQXVkaW9Db250ZXh0IChudWxsIGJlZm9yZSBmaXJzdCB1bmxvY2sgb3Igd2hlbiB1bnN1cHBvcnRlZCkuICovXG4gIHJlYWRvbmx5IGNvbnRleHQ6IEF1ZGlvQ29udGV4dCB8IG51bGw7XG4gIC8qKiBCR00gZ2FpbiBidXMgZm9yIGN1c3RvbSByb3V0aW5nLiAqL1xuICByZWFkb25seSBiZ21HYWluOiBHYWluTm9kZSB8IG51bGw7XG4gIC8qKiBTRlggZ2FpbiBidXMgZm9yIGN1c3RvbSBXZWIgQXVkaW8gc3ludGhzLiAqL1xuICByZWFkb25seSBzZnhHYWluOiBHYWluTm9kZSB8IG51bGw7XG4gIC8qKiBMYXppbHkgY3JlYXRlcyBhbmQgcmVzdW1lcyB0aGUgQXVkaW9Db250ZXh0OyBzYWZlIHRvIGNhbGwgcmVwZWF0ZWRseS4gKi9cbiAgdW5sb2NrKCk6IFByb21pc2U8dm9pZD47XG4gIC8qKiBQcmVsb2FkcyBuYW1lZCBhdWRpbyBVUkxzIGluIHBhcmFsbGVsOyBuZXZlciByZWplY3RzIG9uIG1pc3NpbmcgZmlsZXMuICovXG4gIGxvYWQoXG4gICAgdHJhY2tzOiBSZWNvcmQ8c3RyaW5nLCBzdHJpbmcgfCBVUkw+LFxuICApOiBQcm9taXNlPHtsb2FkZWQ6IHN0cmluZ1tdOyBmYWlsZWQ6IHN0cmluZ1tdfT47XG4gIC8qKiBQbGF5cyBhIHByZWxvYWRlZCBrZXkgb3IgVVJMIGFzIGxvb3BpbmcgQkdNLiAqL1xuICBwbGF5QmdtKGtleU9yVXJsOiBzdHJpbmcsIG9wdGlvbnM/OiBCZ21QbGF5T3B0aW9ucyk6IHZvaWQ7XG4gIC8qKiBTdG9wcyBhY3RpdmUgQkdNICh3aXRoIG9wdGlvbmFsIGZhZGUtb3V0IGluIG1zKS4gKi9cbiAgc3RvcEJnbShmYWRlTXM/OiBudW1iZXIpOiB2b2lkO1xuICAvKiogUGxheXMgYSBwcmVsb2FkZWQga2V5IG9yIFVSTCBhcyBhIG9uZS1zaG90IFNGWC4gKi9cbiAgcGxheVNmeChrZXlPclVybDogc3RyaW5nLCBvcHRpb25zPzogU2Z4UGxheU9wdGlvbnMpOiB2b2lkO1xuICBzZXRNdXRlZChtdXRlZDogYm9vbGVhbik6IHZvaWQ7XG4gIHRvZ2dsZU11dGUoKTogYm9vbGVhbjtcbiAgaXNNdXRlZCgpOiBib29sZWFuO1xuICBzZXRCZ21Wb2x1bWUodm9sdW1lOiBudW1iZXIpOiB2b2lkO1xuICBzZXRTZnhWb2x1bWUodm9sdW1lOiBudW1iZXIpOiB2b2lkO1xuICAvKiogU3RvcHMgYXVkaW8sIHJlbW92ZXMgZ2VzdHVyZSBsaXN0ZW5lcnMsIGFuZCBjbG9zZXMgdGhlIEF1ZGlvQ29udGV4dC4gKi9cbiAgZGlzcG9zZSgpOiB2b2lkO1xufVxuXG5mdW5jdGlvbiBjbGFtcDAxKHY6IG51bWJlcik6IG51bWJlciB7XG4gIHJldHVybiBOdW1iZXIuaXNGaW5pdGUodikgPyBNYXRoLm1pbigxLCBNYXRoLm1heCgwLCB2KSkgOiAwO1xufVxuXG5hc3luYyBmdW5jdGlvbiByZWFkU2F2ZWRNdXRlKGtleTogc3RyaW5nKTogUHJvbWlzZTxib29sZWFuIHwgbnVsbD4ge1xuICBjb25zdCB2YWwgPSBhd2FpdCBsb2FkU3RhdGU8Ym9vbGVhbiB8IG51bGw+KGtleSwgbnVsbCk7XG4gIHJldHVybiB0eXBlb2YgdmFsID09PSAnYm9vbGVhbicgPyB2YWwgOiBudWxsO1xufVxuXG5mdW5jdGlvbiB3cml0ZVNhdmVkTXV0ZShrZXk6IHN0cmluZywgbXV0ZWQ6IGJvb2xlYW4pOiB2b2lkIHtcbiAgdm9pZCBzYXZlU3RhdGUoa2V5LCBtdXRlZCk7XG59XG5cbi8qKiBDcmVhdGVzIGFuIGVuZ2luZS1hZ25vc3RpYyBXZWIgQXVkaW8gbWFuYWdlciB3aXRoIGF1dG9tYXRpYyBnZXN0dXJlIHVubG9jay4gKi9cbmV4cG9ydCBmdW5jdGlvbiBjcmVhdGVBdWRpbyhvcHRpb25zOiBBdWRpb09wdGlvbnMgPSB7fSk6IEF1ZGlvTWFuYWdlciB7XG4gIGxldCBiZ21Wb2x1bWUgPSBjbGFtcDAxKG9wdGlvbnMuYmdtVm9sdW1lID8/IDAuNSk7XG4gIGxldCBzZnhWb2x1bWUgPSBjbGFtcDAxKG9wdGlvbnMuc2Z4Vm9sdW1lID8/IDAuOCk7XG4gIGxldCBtdXRlZCA9IEJvb2xlYW4ob3B0aW9ucy5tdXRlZCA/PyBmYWxzZSk7XG4gIGNvbnN0IG11dGVTdG9yYWdlS2V5ID0gb3B0aW9ucy5tdXRlU3RvcmFnZUtleTtcbiAgY29uc3QgZGVmYXVsdFNmeE1pbkdhcE1zID0gTWF0aC5tYXgoMCwgb3B0aW9ucy5kZWZhdWx0U2Z4TWluR2FwTXMgPz8gNDApO1xuICBjb25zdCBub3cgPSBvcHRpb25zLm5vdyA/PyAoKCkgPT4gcGVyZm9ybWFuY2Uubm93KCkpO1xuXG4gIGxldCBjdHg6IEF1ZGlvQ29udGV4dCB8IG51bGwgPSBudWxsO1xuICBsZXQgbWFzdGVyR2FpbjogR2Fpbk5vZGUgfCBudWxsID0gbnVsbDtcbiAgbGV0IGJnbUdhaW46IEdhaW5Ob2RlIHwgbnVsbCA9IG51bGw7XG4gIGxldCBzZnhHYWluOiBHYWluTm9kZSB8IG51bGwgPSBudWxsO1xuICBsZXQgZGlzcG9zZWQgPSBmYWxzZTtcbiAgbGV0IG11dGVFeHBsaWNpdGx5U2V0ID0gZmFsc2U7XG5cbiAgY29uc3QgcmF3Qnl0ZXMgPSBuZXcgTWFwPHN0cmluZywgQXJyYXlCdWZmZXI+KCk7XG4gIGNvbnN0IGRlY29kZWQgPSBuZXcgTWFwPHN0cmluZywgQXVkaW9CdWZmZXI+KCk7XG4gIGNvbnN0IHBlbmRpbmdMb2FkcyA9IG5ldyBNYXA8c3RyaW5nLCBQcm9taXNlPHZvaWQ+PigpO1xuICBjb25zdCByZWdpc3RlcmVkS2V5cyA9IG5ldyBTZXQ8c3RyaW5nPigpO1xuICBjb25zdCBwZW5kaW5nRGVjb2RlcyA9IG5ldyBNYXA8c3RyaW5nLCBQcm9taXNlPEF1ZGlvQnVmZmVyIHwgbnVsbD4+KCk7XG4gIGNvbnN0IGxhc3RTZnhBdCA9IG5ldyBNYXA8c3RyaW5nLCBudW1iZXI+KCk7XG5cbiAgbGV0IGN1cnJlbnRCZ206IHtcbiAgICBrZXk6IHN0cmluZztcbiAgICBzb3VyY2U6IEF1ZGlvQnVmZmVyU291cmNlTm9kZTtcbiAgICBnYWluOiBHYWluTm9kZTtcbiAgfSB8IG51bGwgPSBudWxsO1xuICBsZXQgcGVuZGluZ0JnbToge2tleTogc3RyaW5nOyBvcHRzOiBCZ21QbGF5T3B0aW9uc30gfCBudWxsID0gbnVsbDtcbiAgbGV0IGxvYWRpbmdCZ21LZXk6IHN0cmluZyB8IG51bGwgPSBudWxsO1xuICBsZXQgYmdtR2VuZXJhdGlvbiA9IDA7XG5cbiAgaWYgKG11dGVTdG9yYWdlS2V5KSB7XG4gICAgdm9pZCByZWFkU2F2ZWRNdXRlKG11dGVTdG9yYWdlS2V5KS50aGVuKChzYXZlZCkgPT4ge1xuICAgICAgaWYgKCFkaXNwb3NlZCAmJiAhbXV0ZUV4cGxpY2l0bHlTZXQgJiYgc2F2ZWQgIT09IG51bGwpIHtcbiAgICAgICAgbXV0ZWQgPSBzYXZlZDtcbiAgICAgICAgc3luY0dhaW5zKCk7XG4gICAgICB9XG4gICAgfSk7XG4gIH1cblxuICBmdW5jdGlvbiBzeW5jR2FpbnMoKTogdm9pZCB7XG4gICAgaWYgKG1hc3RlckdhaW4pIG1hc3RlckdhaW4uZ2Fpbi52YWx1ZSA9IG11dGVkID8gMCA6IDE7XG4gICAgaWYgKGJnbUdhaW4pIGJnbUdhaW4uZ2Fpbi52YWx1ZSA9IGJnbVZvbHVtZTtcbiAgICBpZiAoc2Z4R2Fpbikgc2Z4R2Fpbi5nYWluLnZhbHVlID0gc2Z4Vm9sdW1lO1xuICB9XG5cbiAgZnVuY3Rpb24gZW5zdXJlQ29udGV4dCgpOiBBdWRpb0NvbnRleHQgfCBudWxsIHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgIGlmIChjdHgpIHJldHVybiBjdHg7XG4gICAgY29uc3QgY3RvciA9XG4gICAgICBvcHRpb25zLmNyZWF0ZUNvbnRleHQgPz9cbiAgICAgICgoKSA9PiB7XG4gICAgICAgIGNvbnN0IEF1ZGlvQ3R4ID1cbiAgICAgICAgICBnbG9iYWxUaGlzLkF1ZGlvQ29udGV4dCA/P1xuICAgICAgICAgIChnbG9iYWxUaGlzIGFzIHt3ZWJraXRBdWRpb0NvbnRleHQ/OiB0eXBlb2YgQXVkaW9Db250ZXh0fSlcbiAgICAgICAgICAgIC53ZWJraXRBdWRpb0NvbnRleHQ7XG4gICAgICAgIGlmICghQXVkaW9DdHgpIHRocm93IG5ldyBFcnJvcignQXVkaW9Db250ZXh0IHVuYXZhaWxhYmxlJyk7XG4gICAgICAgIHJldHVybiBuZXcgQXVkaW9DdHgoKTtcbiAgICAgIH0pO1xuICAgIHRyeSB7XG4gICAgICBjdHggPSBjdG9yKCk7XG4gICAgICBtYXN0ZXJHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGJnbUdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgc2Z4R2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBiZ21HYWluLmNvbm5lY3QobWFzdGVyR2Fpbik7XG4gICAgICBzZnhHYWluLmNvbm5lY3QobWFzdGVyR2Fpbik7XG4gICAgICBtYXN0ZXJHYWluLmNvbm5lY3QoY3R4LmRlc3RpbmF0aW9uKTtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgICAgcmV0dXJuIGN0eDtcbiAgICB9IGNhdGNoIHtcbiAgICAgIGN0eCA9IG51bGw7XG4gICAgICByZXR1cm4gbnVsbDtcbiAgICB9XG4gIH1cblxuICBhc3luYyBmdW5jdGlvbiBmZXRjaEJ5dGVzKHVybDogc3RyaW5nIHwgVVJMKTogUHJvbWlzZTxBcnJheUJ1ZmZlciB8IG51bGw+IHtcbiAgICB0cnkge1xuICAgICAgLy8gUGxhaW4gc3RyaW5nIGZldGNoKCkgd29ya3MgaW5zaWRlIHRoZSBibG9iOiBwcmV2aWV3IGlmcmFtZSBicmlkZ2UuXG4gICAgICBjb25zdCByZXMgPSBhd2FpdCBmZXRjaChTdHJpbmcodXJsKSk7XG4gICAgICBpZiAoIXJlcy5vaykgcmV0dXJuIG51bGw7XG4gICAgICByZXR1cm4gYXdhaXQgcmVzLmFycmF5QnVmZmVyKCk7XG4gICAgfSBjYXRjaCB7XG4gICAgICByZXR1cm4gbnVsbDtcbiAgICB9XG4gIH1cblxuICBhc3luYyBmdW5jdGlvbiByZXNvbHZlQnVmZmVyKGtleU9yVXJsOiBzdHJpbmcpOiBQcm9taXNlPEF1ZGlvQnVmZmVyIHwgbnVsbD4ge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgY29uc3QgY2FjaGVkID0gZGVjb2RlZC5nZXQoa2V5T3JVcmwpO1xuICAgIGlmIChjYWNoZWQpIHJldHVybiBjYWNoZWQ7XG4gICAgY29uc3QgaW5mbGlnaHQgPSBwZW5kaW5nRGVjb2Rlcy5nZXQoa2V5T3JVcmwpO1xuICAgIGlmIChpbmZsaWdodCkgcmV0dXJuIGluZmxpZ2h0O1xuXG4gICAgY29uc3QgdGFzayA9IChhc3luYyAoKSA9PiB7XG4gICAgICB0cnkge1xuICAgICAgICBjb25zdCBwZW5kaW5nTG9hZCA9IHBlbmRpbmdMb2Fkcy5nZXQoa2V5T3JVcmwpO1xuICAgICAgICBpZiAocGVuZGluZ0xvYWQpIHtcbiAgICAgICAgICBhd2FpdCBwZW5kaW5nTG9hZDtcbiAgICAgICAgICBpZiAoZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgICAgICAgIGNvbnN0IGFmdGVyTG9hZCA9IGRlY29kZWQuZ2V0KGtleU9yVXJsKTtcbiAgICAgICAgICBpZiAoYWZ0ZXJMb2FkKSByZXR1cm4gYWZ0ZXJMb2FkO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGF1ZGlvQ3R4ID0gZW5zdXJlQ29udGV4dCgpO1xuICAgICAgICBpZiAoIWF1ZGlvQ3R4KSByZXR1cm4gbnVsbDtcbiAgICAgICAgbGV0IGJ5dGVzID0gcmF3Qnl0ZXMuZ2V0KGtleU9yVXJsKTtcbiAgICAgICAgaWYgKCFieXRlcykge1xuICAgICAgICAgIGlmIChyZWdpc3RlcmVkS2V5cy5oYXMoa2V5T3JVcmwpKSByZXR1cm4gbnVsbDtcbiAgICAgICAgICBjb25zdCBmZXRjaGVkID0gYXdhaXQgZmV0Y2hCeXRlcyhrZXlPclVybCk7XG4gICAgICAgICAgaWYgKCFmZXRjaGVkIHx8IGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICAgICAgICBieXRlcyA9IGZldGNoZWQ7XG4gICAgICAgIH1cbiAgICAgICAgLy8gU2xpY2Ugc28gZGVjb2RlQXVkaW9EYXRhIGRldGFjaGluZyB0aGUgYnVmZmVyIGRvZXMgbm90IGNvcnJ1cHQgY2FjaGUuXG4gICAgICAgIGNvbnN0IGJ1ZiA9IGF3YWl0IGF1ZGlvQ3R4LmRlY29kZUF1ZGlvRGF0YShieXRlcy5zbGljZSgwKSk7XG4gICAgICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgICAgIHJhd0J5dGVzLmRlbGV0ZShrZXlPclVybCk7XG4gICAgICAgIGRlY29kZWQuc2V0KGtleU9yVXJsLCBidWYpO1xuICAgICAgICByZXR1cm4gYnVmO1xuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIHJhd0J5dGVzLmRlbGV0ZShrZXlPclVybCk7XG4gICAgICAgIHJldHVybiBudWxsO1xuICAgICAgfSBmaW5hbGx5IHtcbiAgICAgICAgcGVuZGluZ0RlY29kZXMuZGVsZXRlKGtleU9yVXJsKTtcbiAgICAgIH1cbiAgICB9KSgpO1xuICAgIHBlbmRpbmdEZWNvZGVzLnNldChrZXlPclVybCwgdGFzayk7XG4gICAgcmV0dXJuIHRhc2s7XG4gIH1cblxuICBmdW5jdGlvbiBzdG9wQmdtKGZhZGVNcyA9IDApOiB2b2lkIHtcbiAgICBiZ21HZW5lcmF0aW9uKys7XG4gICAgcGVuZGluZ0JnbSA9IG51bGw7XG4gICAgbG9hZGluZ0JnbUtleSA9IG51bGw7XG4gICAgaWYgKCFjdXJyZW50QmdtKSByZXR1cm47XG4gICAgY29uc3QgYWN0aXZlID0gY3VycmVudEJnbTtcbiAgICBjdXJyZW50QmdtID0gbnVsbDtcbiAgICB0cnkge1xuICAgICAgaWYgKGZhZGVNcyA+IDAgJiYgY3R4ICYmIGFjdGl2ZS5nYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUpIHtcbiAgICAgICAgY29uc3QgdCA9IGN0eC5jdXJyZW50VGltZTtcbiAgICAgICAgYWN0aXZlLmdhaW4uZ2Fpbi5jYW5jZWxTY2hlZHVsZWRWYWx1ZXM/Lih0KTtcbiAgICAgICAgYWN0aXZlLmdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZT8uKGFjdGl2ZS5nYWluLmdhaW4udmFsdWUsIHQpO1xuICAgICAgICBhY3RpdmUuZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDAsIHQgKyBmYWRlTXMgLyAxMDAwKTtcbiAgICAgICAgYWN0aXZlLnNvdXJjZS5zdG9wKHQgKyBmYWRlTXMgLyAxMDAwKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGFjdGl2ZS5zb3VyY2Uuc3RvcCgpO1xuICAgICAgfVxuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gU291cmNlIG1heSBhbHJlYWR5IGhhdmUgZW5kZWQuXG4gICAgfVxuICB9XG5cbiAgZnVuY3Rpb24gc3RhcnRCZ21Ob3coa2V5OiBzdHJpbmcsIG9wdHM6IEJnbVBsYXlPcHRpb25zLCBnZW46IG51bWJlcik6IHZvaWQge1xuICAgIGxvYWRpbmdCZ21LZXkgPSBrZXk7XG4gICAgdm9pZCByZXNvbHZlQnVmZmVyKGtleSkudGhlbigoYnVmZmVyKSA9PiB7XG4gICAgICBpZiAoZ2VuID09PSBiZ21HZW5lcmF0aW9uICYmIGxvYWRpbmdCZ21LZXkgPT09IGtleSkge1xuICAgICAgICBsb2FkaW5nQmdtS2V5ID0gbnVsbDtcbiAgICAgIH1cbiAgICAgIGlmIChkaXNwb3NlZCB8fCBnZW4gIT09IGJnbUdlbmVyYXRpb24gfHwgIWJ1ZmZlciB8fCAhY3R4IHx8ICFiZ21HYWluKSB7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGlmIChjdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnKSB7XG4gICAgICAgIHBlbmRpbmdCZ20gPSB7a2V5LCBvcHRzfTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgY29uc3Qgc291cmNlID0gY3R4LmNyZWF0ZUJ1ZmZlclNvdXJjZSgpO1xuICAgICAgY29uc3QgZ2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBjb25zdCB0YXJnZXRWb2wgPSBjbGFtcDAxKG9wdHMudm9sdW1lID8/IDEpO1xuICAgICAgc291cmNlLmJ1ZmZlciA9IGJ1ZmZlcjtcbiAgICAgIHNvdXJjZS5sb29wID0gb3B0cy5sb29wID8/IHRydWU7XG4gICAgICBzb3VyY2UuY29ubmVjdChnYWluKTtcbiAgICAgIGdhaW4uY29ubmVjdChiZ21HYWluKTtcbiAgICAgIGNvbnN0IGZhZGVNcyA9IE1hdGgubWF4KDAsIG9wdHMuZmFkZU1zID8/IDApO1xuICAgICAgaWYgKGZhZGVNcyA+IDAgJiYgZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKSB7XG4gICAgICAgIGNvbnN0IHQgPSBjdHguY3VycmVudFRpbWU7XG4gICAgICAgIGdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZT8uKDAsIHQpO1xuICAgICAgICBnYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUodGFyZ2V0Vm9sLCB0ICsgZmFkZU1zIC8gMTAwMCk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBnYWluLmdhaW4udmFsdWUgPSB0YXJnZXRWb2w7XG4gICAgICB9XG4gICAgICBzb3VyY2Uub25lbmRlZCA9ICgpID0+IHtcbiAgICAgICAgaWYgKGN1cnJlbnRCZ20/LnNvdXJjZSA9PT0gc291cmNlKSB7XG4gICAgICAgICAgY3VycmVudEJnbSA9IG51bGw7XG4gICAgICAgIH1cbiAgICAgIH07XG4gICAgICBzb3VyY2Uuc3RhcnQoKTtcbiAgICAgIGN1cnJlbnRCZ20gPSB7a2V5LCBzb3VyY2UsIGdhaW59O1xuICAgIH0pO1xuICB9XG5cbiAgZnVuY3Rpb24gcGxheUJnbShrZXlPclVybDogc3RyaW5nLCBvcHRzOiBCZ21QbGF5T3B0aW9ucyA9IHt9KTogdm9pZCB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm47XG4gICAgaWYgKGN1cnJlbnRCZ20/LmtleSA9PT0ga2V5T3JVcmwgfHwgbG9hZGluZ0JnbUtleSA9PT0ga2V5T3JVcmwpIHJldHVybjtcbiAgICBzdG9wQmdtKG9wdHMuZmFkZU1zID8/IDApO1xuICAgIGNvbnN0IGdlbiA9ICsrYmdtR2VuZXJhdGlvbjtcbiAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICBpZiAoIWF1ZGlvQ3R4IHx8IGF1ZGlvQ3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJykge1xuICAgICAgcGVuZGluZ0JnbSA9IHtrZXk6IGtleU9yVXJsLCBvcHRzfTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgc3RhcnRCZ21Ob3coa2V5T3JVcmwsIG9wdHMsIGdlbik7XG4gIH1cblxuICBhc3luYyBmdW5jdGlvbiB1bmxvY2soKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm47XG4gICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgaWYgKCFhdWRpb0N0eCkgcmV0dXJuO1xuICAgIGlmIChhdWRpb0N0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcpIHtcbiAgICAgIHRyeSB7XG4gICAgICAgIGF3YWl0IGF1ZGlvQ3R4LnJlc3VtZSgpO1xuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKGF1ZGlvQ3R4LnN0YXRlID09PSAncnVubmluZycpIHtcbiAgICAgIGFib3J0LmFib3J0KCk7XG4gICAgICBpZiAocGVuZGluZ0JnbSAmJiAhZGlzcG9zZWQpIHtcbiAgICAgICAgY29uc3Qge2tleSwgb3B0c30gPSBwZW5kaW5nQmdtO1xuICAgICAgICBwZW5kaW5nQmdtID0gbnVsbDtcbiAgICAgICAgc3RhcnRCZ21Ob3coa2V5LCBvcHRzLCBiZ21HZW5lcmF0aW9uKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBjb25zdCBhYm9ydCA9IG5ldyBBYm9ydENvbnRyb2xsZXIoKTtcbiAgY29uc3Qgd2luID0gKGdsb2JhbFRoaXMgYXMge3dpbmRvdz86IFdpbmRvd30pLndpbmRvdztcbiAgaWYgKHdpbj8uYWRkRXZlbnRMaXN0ZW5lcikge1xuICAgIGNvbnN0IG9uR2VzdHVyZSA9ICgpID0+IHtcbiAgICAgIHZvaWQgdW5sb2NrKCk7XG4gICAgfTtcbiAgICB3aW4uYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcmRvd24nLCBvbkdlc3R1cmUsIHtzaWduYWw6IGFib3J0LnNpZ25hbH0pO1xuICAgIHdpbi5hZGRFdmVudExpc3RlbmVyKCdrZXlkb3duJywgb25HZXN0dXJlLCB7c2lnbmFsOiBhYm9ydC5zaWduYWx9KTtcbiAgfVxuXG4gIHJldHVybiB7XG4gICAgZ2V0IGNvbnRleHQoKSB7XG4gICAgICByZXR1cm4gY3R4O1xuICAgIH0sXG4gICAgZ2V0IGJnbUdhaW4oKSB7XG4gICAgICByZXR1cm4gYmdtR2FpbjtcbiAgICB9LFxuICAgIGdldCBzZnhHYWluKCkge1xuICAgICAgcmV0dXJuIHNmeEdhaW47XG4gICAgfSxcbiAgICB1bmxvY2ssXG4gICAgYXN5bmMgbG9hZCh0cmFja3MpIHtcbiAgICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIHtsb2FkZWQ6IFtdLCBmYWlsZWQ6IE9iamVjdC5rZXlzKHRyYWNrcyl9O1xuICAgICAgY29uc3QgbG9hZGVkOiBzdHJpbmdbXSA9IFtdO1xuICAgICAgY29uc3QgZmFpbGVkOiBzdHJpbmdbXSA9IFtdO1xuICAgICAgYXdhaXQgUHJvbWlzZS5hbGwoXG4gICAgICAgIE9iamVjdC5lbnRyaWVzKHRyYWNrcykubWFwKChba2V5LCB1cmxdKSA9PiB7XG4gICAgICAgICAgcmVnaXN0ZXJlZEtleXMuYWRkKGtleSk7XG4gICAgICAgICAgY29uc3QgdGFzayA9IChhc3luYyAoKSA9PiB7XG4gICAgICAgICAgICBjb25zdCBieXRlcyA9IGF3YWl0IGZldGNoQnl0ZXModXJsKTtcbiAgICAgICAgICAgIGlmICghYnl0ZXMgfHwgZGlzcG9zZWQpIHtcbiAgICAgICAgICAgICAgZmFpbGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKGN0eCkge1xuICAgICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGNvbnN0IGJ1ZiA9IGF3YWl0IGN0eC5kZWNvZGVBdWRpb0RhdGEoYnl0ZXMuc2xpY2UoMCkpO1xuICAgICAgICAgICAgICAgIGlmIChkaXNwb3NlZCkge1xuICAgICAgICAgICAgICAgICAgZmFpbGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgZGVjb2RlZC5zZXQoa2V5LCBidWYpO1xuICAgICAgICAgICAgICAgIGxvYWRlZC5wdXNoKGtleSk7XG4gICAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgICB9IGNhdGNoIHtcbiAgICAgICAgICAgICAgICBmYWlsZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmF3Qnl0ZXMuc2V0KGtleSwgYnl0ZXMpO1xuICAgICAgICAgICAgbG9hZGVkLnB1c2goa2V5KTtcbiAgICAgICAgICB9KSgpO1xuICAgICAgICAgIGNvbnN0IHRyYWNrZWQgPSB0YXNrLmZpbmFsbHkoKCkgPT4ge1xuICAgICAgICAgICAgaWYgKHBlbmRpbmdMb2Fkcy5nZXQoa2V5KSA9PT0gdHJhY2tlZCkge1xuICAgICAgICAgICAgICBwZW5kaW5nTG9hZHMuZGVsZXRlKGtleSk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfSk7XG4gICAgICAgICAgcGVuZGluZ0xvYWRzLnNldChrZXksIHRyYWNrZWQpO1xuICAgICAgICAgIHJldHVybiB0cmFja2VkO1xuICAgICAgICB9KSxcbiAgICAgICk7XG4gICAgICByZXR1cm4ge2xvYWRlZCwgZmFpbGVkfTtcbiAgICB9LFxuICAgIHBsYXlCZ20sXG4gICAgc3RvcEJnbSxcbiAgICBwbGF5U2Z4KGtleU9yVXJsLCBvcHRzID0ge30pIHtcbiAgICAgIGlmIChkaXNwb3NlZCB8fCBtdXRlZCkgcmV0dXJuO1xuICAgICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgICBpZiAoIWF1ZGlvQ3R4IHx8IGF1ZGlvQ3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJyB8fCAhc2Z4R2FpbikgcmV0dXJuO1xuICAgICAgY29uc3QgbWluR2FwID0gb3B0cy5taW5HYXBNcyA/PyBkZWZhdWx0U2Z4TWluR2FwTXM7XG4gICAgICBjb25zdCB0ID0gbm93KCk7XG4gICAgICBjb25zdCBwcmV2ID0gbGFzdFNmeEF0LmdldChrZXlPclVybCk7XG4gICAgICBpZiAobWluR2FwID4gMCAmJiBwcmV2ICE9PSB1bmRlZmluZWQgJiYgdCAtIHByZXYgPCBtaW5HYXApIHJldHVybjtcbiAgICAgIGxhc3RTZnhBdC5zZXQoa2V5T3JVcmwsIHQpO1xuXG4gICAgICB2b2lkIHJlc29sdmVCdWZmZXIoa2V5T3JVcmwpLnRoZW4oKGJ1ZmZlcikgPT4ge1xuICAgICAgICBpZiAoZGlzcG9zZWQgfHwgbXV0ZWQgfHwgIWJ1ZmZlciB8fCAhY3R4IHx8ICFzZnhHYWluKSByZXR1cm47XG4gICAgICAgIGNvbnN0IHNvdXJjZSA9IGN0eC5jcmVhdGVCdWZmZXJTb3VyY2UoKTtcbiAgICAgICAgY29uc3QgZ2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICAgIHNvdXJjZS5idWZmZXIgPSBidWZmZXI7XG4gICAgICAgIGNvbnN0IGJhc2VSYXRlID0gb3B0cy5yYXRlID8/IDE7XG4gICAgICAgIGNvbnN0IGppdHRlciA9IG9wdHMuaml0dGVyID8/IDA7XG4gICAgICAgIGlmIChzb3VyY2UucGxheWJhY2tSYXRlKSB7XG4gICAgICAgICAgc291cmNlLnBsYXliYWNrUmF0ZS52YWx1ZSA9XG4gICAgICAgICAgICBqaXR0ZXIgPiAwXG4gICAgICAgICAgICAgID8gTWF0aC5tYXgoMC4yNSwgYmFzZVJhdGUgKyAoTWF0aC5yYW5kb20oKSAqIDIgLSAxKSAqIGppdHRlcilcbiAgICAgICAgICAgICAgOiBiYXNlUmF0ZTtcbiAgICAgICAgfVxuICAgICAgICBnYWluLmdhaW4udmFsdWUgPSBjbGFtcDAxKG9wdHMudm9sdW1lID8/IDEpO1xuICAgICAgICBzb3VyY2UuY29ubmVjdChnYWluKTtcbiAgICAgICAgZ2Fpbi5jb25uZWN0KHNmeEdhaW4pO1xuICAgICAgICBzb3VyY2Uuc3RhcnQoKTtcbiAgICAgIH0pO1xuICAgIH0sXG4gICAgc2V0TXV0ZWQobmV4dCkge1xuICAgICAgbXV0ZUV4cGxpY2l0bHlTZXQgPSB0cnVlO1xuICAgICAgbXV0ZWQgPSBCb29sZWFuKG5leHQpO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgICBpZiAobXV0ZVN0b3JhZ2VLZXkpIHdyaXRlU2F2ZWRNdXRlKG11dGVTdG9yYWdlS2V5LCBtdXRlZCk7XG4gICAgfSxcbiAgICB0b2dnbGVNdXRlKCkge1xuICAgICAgbXV0ZUV4cGxpY2l0bHlTZXQgPSB0cnVlO1xuICAgICAgbXV0ZWQgPSAhbXV0ZWQ7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIGlmIChtdXRlU3RvcmFnZUtleSkgd3JpdGVTYXZlZE11dGUobXV0ZVN0b3JhZ2VLZXksIG11dGVkKTtcbiAgICAgIHJldHVybiBtdXRlZDtcbiAgICB9LFxuICAgIGlzTXV0ZWQ6ICgpID0+IG11dGVkLFxuICAgIHNldEJnbVZvbHVtZSh2b2x1bWUpIHtcbiAgICAgIGJnbVZvbHVtZSA9IGNsYW1wMDEodm9sdW1lKTtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgIH0sXG4gICAgc2V0U2Z4Vm9sdW1lKHZvbHVtZSkge1xuICAgICAgc2Z4Vm9sdW1lID0gY2xhbXAwMSh2b2x1bWUpO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgfSxcbiAgICBkaXNwb3NlKCkge1xuICAgICAgZGlzcG9zZWQgPSB0cnVlO1xuICAgICAgc3RvcEJnbSgpO1xuICAgICAgYWJvcnQuYWJvcnQoKTtcbiAgICAgIGNvbnN0IHRvQ2xvc2UgPSBjdHg7XG4gICAgICBjdHggPSBudWxsO1xuICAgICAgbWFzdGVyR2FpbiA9IG51bGw7XG4gICAgICBiZ21HYWluID0gbnVsbDtcbiAgICAgIHNmeEdhaW4gPSBudWxsO1xuICAgICAgdm9pZCB0b0Nsb3NlPy5jbG9zZT8uKCkuY2F0Y2goKCkgPT4ge30pO1xuICAgIH0sXG4gIH07XG59XG4iLCAiaW1wb3J0IHsgY3JlYXRlQXVkaW8sIHR5cGUgQXVkaW9NYW5hZ2VyIH0gZnJvbSAnQHBpbGxvd2ZvcnQvd2ViLWtpdC9hdWRpbyc7XG5cbmNvbnN0IFBSQUlTRV9WT0lDRV9VUkxTOiBSZWNvcmQ8c3RyaW5nLCBzdHJpbmc+ID0ge1xuICB3ZWxsOiAnYXNzZXRzL2F1ZGlvL3ZvX3dlbGwubXAzJyxcbiAgZ29vZDogJ2Fzc2V0cy9hdWRpby92b19nb29kLm1wMycsXG4gIGdyZWF0OiAnYXNzZXRzL2F1ZGlvL3ZvX2dyZWF0Lm1wMycsXG4gIGNyYXp5OiAnYXNzZXRzL2F1ZGlvL3ZvX2NyYXp5Lm1wMycsXG4gIGdlbml1czogJ2Fzc2V0cy9hdWRpby92b19nZW5pdXMubXAzJyxcbn07XG5cbmNvbnN0IE1BTEVfVk9JQ0VfSElOVFMgPSBbXG4gICdtYWxlJyxcbiAgJ2RhdmlkJyxcbiAgJ21hcmsnLFxuICAnZGFuaWVsJyxcbiAgJ2FsZXgnLFxuICAnYWFyb24nLFxuICAnYXJ0aHVyJyxcbiAgJ2dlb3JnZScsXG4gICdqYW1lcycsXG4gICdvbGl2ZXInLFxuICAncnlhbicsXG4gICdndXknLFxuICAnYW5kcmV3JyxcbiAgJ2JyaWFuJyxcbiAgJ2NocmlzdG9waGVyJyxcbiAgJ2VyaWMnLFxuICAnZnJlZCcsXG4gICd0aG9tYXMnLFxuICAnbWF0dGhldycsXG4gICdsaWFtJyxcbiAgJ25vYWgnLFxuXTtcblxuZXhwb3J0IGNsYXNzIFNvdW5kQ29udHJvbGxlciB7XG4gIHByaXZhdGUgYXVkaW86IEF1ZGlvTWFuYWdlcjtcbiAgcHJpdmF0ZSBsb2FkZWQgPSBmYWxzZTtcbiAgcHJpdmF0ZSBiZ21TdGFydGVkID0gZmFsc2U7XG5cbiAgLy8gUHJlbG9hZGVkIHJhdyBNUDMgYnl0ZXMgJiBkZWNvZGVkIEF1ZGlvQnVmZmVycyBmb3IgY3Jpc3Agbm9uLW92ZXJsYXBwaW5nIG1hbGUgcHJhaXNlIGNhbGxvdXRzXG4gIHByaXZhdGUgcHJhaXNlUmF3Qnl0ZXMgPSBuZXcgTWFwPHN0cmluZywgQXJyYXlCdWZmZXI+KCk7XG4gIHByaXZhdGUgcHJhaXNlQnVmZmVycyA9IG5ldyBNYXA8c3RyaW5nLCBBdWRpb0J1ZmZlcj4oKTtcbiAgcHJpdmF0ZSBwcmFpc2VEZWNvZGVQcm9taXNlcyA9IG5ldyBNYXA8c3RyaW5nLCBQcm9taXNlPEF1ZGlvQnVmZmVyIHwgbnVsbD4+KCk7XG4gIHByaXZhdGUgcHJhaXNlRGVjb2RlU3RhcnRlZCA9IGZhbHNlO1xuICBwcml2YXRlIHZvaWNlQ29tcHJlc3NvcjogRHluYW1pY3NDb21wcmVzc29yTm9kZSB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIGFjdGl2ZVByYWlzZVNvdXJjZTogQXVkaW9CdWZmZXJTb3VyY2VOb2RlIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgYWN0aXZlUHJhaXNlR2FpbjogR2Fpbk5vZGUgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBwcmFpc2VQbGF5VG9rZW4gPSAwO1xuICBwcml2YXRlIHByZWZlcnJlZE1hbGVWb2ljZTogU3BlZWNoU3ludGhlc2lzVm9pY2UgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSB1c2VkU3BlZWNoRmFsbGJhY2sgPSBmYWxzZTtcbiAgcHJpdmF0ZSB2b2ljZXNDaGFuZ2VkSGFuZGxlcjogKCgpID0+IHZvaWQpIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgZGlzY29ubmVjdFRpbWVycyA9IG5ldyBTZXQ8bnVtYmVyPigpO1xuICBwcml2YXRlIGRpc3Bvc2VkID0gZmFsc2U7XG5cbiAgY29uc3RydWN0b3IoKSB7XG4gICAgdGhpcy5hdWRpbyA9IGNyZWF0ZUF1ZGlvKHtcbiAgICAgIGJnbVZvbHVtZTogMC4yNCxcbiAgICAgIHNmeFZvbHVtZTogMC44NCxcbiAgICAgIG11dGVkOiBmYWxzZSxcbiAgICAgIGRlZmF1bHRTZnhNaW5HYXBNczogMjUsXG4gICAgICAvLyBQbGF5YmFjayBsYXRlbmN5IGhpbnQgZ2l2ZXMgdGhlIGF1ZGlvIHRocmVhZCBhIGNvbWZvcnRhYmxlIGJ1ZmZlciBzbyBCR00gYW5kIHZvaWNlIG5ldmVyIGNyYWNrbGUgZHVyaW5nIFdlYkdMIGZyYW1lc1xuICAgICAgY3JlYXRlQ29udGV4dDogKCkgPT4ge1xuICAgICAgICBjb25zdCBBdWRpb0N0eCA9XG4gICAgICAgICAgZ2xvYmFsVGhpcy5BdWRpb0NvbnRleHQgPz9cbiAgICAgICAgICAoZ2xvYmFsVGhpcyBhcyB7IHdlYmtpdEF1ZGlvQ29udGV4dD86IHR5cGVvZiBBdWRpb0NvbnRleHQgfSkud2Via2l0QXVkaW9Db250ZXh0O1xuICAgICAgICBpZiAoIUF1ZGlvQ3R4KSB0aHJvdyBuZXcgRXJyb3IoJ0F1ZGlvQ29udGV4dCB1bmF2YWlsYWJsZScpO1xuICAgICAgICB0cnkge1xuICAgICAgICAgIHJldHVybiBuZXcgQXVkaW9DdHgoeyBsYXRlbmN5SGludDogJ3BsYXliYWNrJyB9KTtcbiAgICAgICAgfSBjYXRjaCB7XG4gICAgICAgICAgcmV0dXJuIG5ldyBBdWRpb0N0eCgpO1xuICAgICAgICB9XG4gICAgICB9LFxuICAgIH0pO1xuICAgIHRoaXMuaW5pdFNwZWVjaFZvaWNlcygpO1xuICB9XG5cbiAgcHJpdmF0ZSBlbnN1cmVWb2ljZUJ1cyhjdHg6IEF1ZGlvQ29udGV4dCwgc2Z4R2FpbjogR2Fpbk5vZGUpOiBBdWRpb05vZGUge1xuICAgIGlmICh0aGlzLnZvaWNlQ29tcHJlc3NvciAmJiB0aGlzLnZvaWNlQ29tcHJlc3Nvci5jb250ZXh0ID09PSBjdHgpIHtcbiAgICAgIHJldHVybiB0aGlzLnZvaWNlQ29tcHJlc3NvcjtcbiAgICB9XG4gICAgLy8gR2VudGxlIGxpbWl0ZXIvY29tcHJlc3NvciBwcmV2ZW50cyBkaWdpdGFsIGNsaXBwaW5nIHdoZW4gcHJhaXNlIHZvaWNlIG92ZXJsYXBzIHdpdGggd29vZCBkcm9wL2NoaW1lIFNGWFxuICAgIGNvbnN0IGNvbXAgPSBjdHguY3JlYXRlRHluYW1pY3NDb21wcmVzc29yKCk7XG4gICAgY29tcC50aHJlc2hvbGQudmFsdWUgPSAtODtcbiAgICBjb21wLmtuZWUudmFsdWUgPSAxMDtcbiAgICBjb21wLnJhdGlvLnZhbHVlID0gNDtcbiAgICBjb21wLmF0dGFjay52YWx1ZSA9IDAuMDAzO1xuICAgIGNvbXAucmVsZWFzZS52YWx1ZSA9IDAuMTI7XG4gICAgY29tcC5jb25uZWN0KHNmeEdhaW4pO1xuICAgIHRoaXMudm9pY2VDb21wcmVzc29yID0gY29tcDtcbiAgICByZXR1cm4gY29tcDtcbiAgfVxuXG4gIHByaXZhdGUgaW5pdFNwZWVjaFZvaWNlcygpOiB2b2lkIHtcbiAgICBpZiAodHlwZW9mIHdpbmRvdyA9PT0gJ3VuZGVmaW5lZCcgfHwgISgnc3BlZWNoU3ludGhlc2lzJyBpbiB3aW5kb3cpKSByZXR1cm47XG4gICAgY29uc3QgcGlja1ZvaWNlID0gKCk6IHZvaWQgPT4ge1xuICAgICAgaWYgKHRoaXMuZGlzcG9zZWQpIHJldHVybjtcbiAgICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IHZvaWNlcyA9IHdpbmRvdy5zcGVlY2hTeW50aGVzaXMuZ2V0Vm9pY2VzKCk7XG4gICAgICAgIGlmICghdm9pY2VzIHx8IHZvaWNlcy5sZW5ndGggPT09IDApIHJldHVybjtcbiAgICAgICAgY29uc3QgZW5Wb2ljZXMgPSB2b2ljZXMuZmlsdGVyKCh2KSA9PiB2LmxhbmcudG9Mb3dlckNhc2UoKS5zdGFydHNXaXRoKCdlbicpKTtcbiAgICAgICAgY29uc3QgcG9vbCA9IGVuVm9pY2VzLmxlbmd0aCA+IDAgPyBlblZvaWNlcyA6IHZvaWNlcztcbiAgICAgICAgY29uc3QgbWFsZSA9XG4gICAgICAgICAgcG9vbC5maW5kKCh2KSA9PiB7XG4gICAgICAgICAgICBjb25zdCBuYW1lID0gdi5uYW1lLnRvTG93ZXJDYXNlKCk7XG4gICAgICAgICAgICByZXR1cm4gTUFMRV9WT0lDRV9ISU5UUy5zb21lKChoaW50KSA9PiBuYW1lLmluY2x1ZGVzKGhpbnQpKTtcbiAgICAgICAgICB9KSA/PyBwb29sWzBdO1xuICAgICAgICB0aGlzLnByZWZlcnJlZE1hbGVWb2ljZSA9IG1hbGUgPz8gbnVsbDtcbiAgICAgIH0gY2F0Y2gge1xuICAgICAgICAvLyBJZ25vcmUgc3BlZWNoU3ludGhlc2lzIGVycm9ycyBvbiByZXN0cmljdGVkIFdlYlZpZXdzXG4gICAgICB9XG4gICAgfTtcbiAgICB0aGlzLnZvaWNlc0NoYW5nZWRIYW5kbGVyID0gcGlja1ZvaWNlO1xuICAgIHBpY2tWb2ljZSgpO1xuICAgIHdpbmRvdy5zcGVlY2hTeW50aGVzaXMuYWRkRXZlbnRMaXN0ZW5lcj8uKCd2b2ljZXNjaGFuZ2VkJywgcGlja1ZvaWNlKTtcbiAgfVxuXG4gIGFzeW5jIHByZWxvYWQoKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgaWYgKHRoaXMubG9hZGVkIHx8IHRoaXMuZGlzcG9zZWQpIHJldHVybjtcbiAgICBjb25zdCBsb2FkQ29yZSA9IHRoaXMuYXVkaW9cbiAgICAgIC5sb2FkKHtcbiAgICAgICAgYmdtOiAnYXNzZXRzL2F1ZGlvL2JnbV93b3Jrc2hvcC5tcDMnLFxuICAgICAgICBwaWNrdXA6ICdhc3NldHMvYXVkaW8vc2Z4X3BpY2t1cC53YXYnLFxuICAgICAgICBwbGFjZTogJ2Fzc2V0cy9hdWRpby9zZnhfcGxhY2Uud2F2JyxcbiAgICAgICAgaW52YWxpZDogJ2Fzc2V0cy9hdWRpby9zZnhfaW52YWxpZC53YXYnLFxuICAgICAgICB3b29kRHJvcDogJ2Fzc2V0cy9hdWRpby9zZnhfd29vZF9kcm9wLndhdicsXG4gICAgICAgIGNoaW1lOiAnYXNzZXRzL2F1ZGlvL3NmeF9jaGltZS53YXYnLFxuICAgICAgICBjbGljazogJ2Fzc2V0cy9hdWRpby9zZnhfY2xpY2sud2F2JyxcbiAgICAgICAgZ2FtZW92ZXI6ICdhc3NldHMvYXVkaW8vc2Z4X2dhbWVvdmVyLndhdicsXG4gICAgICB9KVxuICAgICAgLmNhdGNoKCgpID0+ICh7IGxvYWRlZDogW10sIGZhaWxlZDogW10gfSkpO1xuXG4gICAgLy8gRmV0Y2ggcHJhaXNlIHZvaWNlIE1QM3MgaW4gcGFyYWxsZWwgd2l0aG91dCBibG9ja2luZyBib290IGlmIGFueSBmYWlsXG4gICAgY29uc3QgbG9hZFByYWlzZSA9IFByb21pc2UuYWxsKFxuICAgICAgT2JqZWN0LmVudHJpZXMoUFJBSVNFX1ZPSUNFX1VSTFMpLm1hcChhc3luYyAoW2tleSwgdXJsXSkgPT4ge1xuICAgICAgICB0cnkge1xuICAgICAgICAgIGNvbnN0IHJlcyA9IGF3YWl0IGZldGNoKHVybCk7XG4gICAgICAgICAgaWYgKHJlcy5vayAmJiAhdGhpcy5kaXNwb3NlZCkge1xuICAgICAgICAgICAgdGhpcy5wcmFpc2VSYXdCeXRlcy5zZXQoa2V5LCBhd2FpdCByZXMuYXJyYXlCdWZmZXIoKSk7XG4gICAgICAgICAgfVxuICAgICAgICB9IGNhdGNoIHtcbiAgICAgICAgICAvLyBGYWxsYmFjayB0byBzcGVlY2hTeW50aGVzaXMgaWYgYXNzZXQgZmV0Y2ggZmFpbHNcbiAgICAgICAgfVxuICAgICAgfSksXG4gICAgKTtcblxuICAgIGF3YWl0IFByb21pc2UuYWxsKFtsb2FkQ29yZSwgbG9hZFByYWlzZV0pO1xuICAgIGlmICghdGhpcy5kaXNwb3NlZCkge1xuICAgICAgdGhpcy5sb2FkZWQgPSB0cnVlO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgZGVjb2RlU2luZ2xlUHJhaXNlKGtleTogc3RyaW5nLCBjdHg6IEF1ZGlvQ29udGV4dCk6IFByb21pc2U8QXVkaW9CdWZmZXIgfCBudWxsPiB7XG4gICAgY29uc3QgZXhpc3RpbmcgPSB0aGlzLnByYWlzZUJ1ZmZlcnMuZ2V0KGtleSk7XG4gICAgaWYgKGV4aXN0aW5nKSByZXR1cm4gUHJvbWlzZS5yZXNvbHZlKGV4aXN0aW5nKTtcblxuICAgIGNvbnN0IGluZmxpZ2h0ID0gdGhpcy5wcmFpc2VEZWNvZGVQcm9taXNlcy5nZXQoa2V5KTtcbiAgICBpZiAoaW5mbGlnaHQpIHJldHVybiBpbmZsaWdodDtcblxuICAgIGNvbnN0IGJ5dGVzID0gdGhpcy5wcmFpc2VSYXdCeXRlcy5nZXQoa2V5KTtcbiAgICBpZiAoIWJ5dGVzKSByZXR1cm4gUHJvbWlzZS5yZXNvbHZlKG51bGwpO1xuXG4gICAgY29uc3QgcCA9IGN0eFxuICAgICAgLmRlY29kZUF1ZGlvRGF0YShieXRlcy5zbGljZSgwKSlcbiAgICAgIC50aGVuKChidWYpID0+IHtcbiAgICAgICAgdGhpcy5wcmFpc2VCdWZmZXJzLnNldChrZXksIGJ1Zik7XG4gICAgICAgIHRoaXMucHJhaXNlUmF3Qnl0ZXMuZGVsZXRlKGtleSk7XG4gICAgICAgIHRoaXMucHJhaXNlRGVjb2RlUHJvbWlzZXMuZGVsZXRlKGtleSk7XG4gICAgICAgIHJldHVybiBidWY7XG4gICAgICB9KVxuICAgICAgLmNhdGNoKCgpID0+IHtcbiAgICAgICAgdGhpcy5wcmFpc2VEZWNvZGVQcm9taXNlcy5kZWxldGUoa2V5KTtcbiAgICAgICAgcmV0dXJuIG51bGw7XG4gICAgICB9KTtcblxuICAgIHRoaXMucHJhaXNlRGVjb2RlUHJvbWlzZXMuc2V0KGtleSwgcCk7XG4gICAgcmV0dXJuIHA7XG4gIH1cblxuICAvKipcbiAgICogRGVjb2RlcyBhbGwgNSBzaG9ydCBwcmFpc2Ugdm9pY2UgTVAzcyByaWdodCBhZnRlciB1bmxvY2sgc28gdGhlIHZlcnkgZmlyc3QgY2xlYXJcbiAgICogYWx3YXlzIHBsYXlzIHRoZSBjcmlzcCByZWNvcmRlZCBtYWxlIHZvaWNlIHdpdGggemVybyByb2JvdGljIGZhbGxiYWNrLlxuICAgKi9cbiAgcHJpdmF0ZSBkZWNvZGVQcmFpc2VCdWZmZXJzT25jZSgpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5wcmFpc2VEZWNvZGVTdGFydGVkKSByZXR1cm47XG4gICAgY29uc3QgY3R4ID0gdGhpcy5hdWRpby5jb250ZXh0O1xuICAgIGlmICghY3R4KSByZXR1cm47XG4gICAgdGhpcy5wcmFpc2VEZWNvZGVTdGFydGVkID0gdHJ1ZTtcblxuICAgIGZvciAoY29uc3Qga2V5IG9mIEFycmF5LmZyb20odGhpcy5wcmFpc2VSYXdCeXRlcy5rZXlzKCkpKSB7XG4gICAgICB2b2lkIHRoaXMuZGVjb2RlU2luZ2xlUHJhaXNlKGtleSwgY3R4KTtcbiAgICB9XG4gIH1cblxuICB1bmxvY2tBbmRTdGFydEJnbSgpOiB2b2lkIHtcbiAgICBjb25zdCBjdHggPSB0aGlzLmF1ZGlvLmNvbnRleHQ7XG4gICAgLy8gRmFzdCBwYXRoOiBhbHJlYWR5IHVubG9ja2VkLCBydW5uaW5nLCBhbmQgQkdNIHN0YXJ0ZWQgXHUyMDE0IHplcm8gd29yayBvbiBzdWJzZXF1ZW50IHBvaW50ZXJkb3duc1xuICAgIGlmICh0aGlzLmJnbVN0YXJ0ZWQgJiYgY3R4ICYmIGN0eC5zdGF0ZSA9PT0gJ3J1bm5pbmcnKSB7XG4gICAgICBpZiAoIXRoaXMucHJhaXNlRGVjb2RlU3RhcnRlZCkge1xuICAgICAgICB0aGlzLmRlY29kZVByYWlzZUJ1ZmZlcnNPbmNlKCk7XG4gICAgICB9XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgdm9pZCB0aGlzLmF1ZGlvLnVubG9jaygpLnRoZW4oKCkgPT4ge1xuICAgICAgdGhpcy5kZWNvZGVQcmFpc2VCdWZmZXJzT25jZSgpO1xuICAgIH0pO1xuXG4gICAgaWYgKCF0aGlzLmJnbVN0YXJ0ZWQgJiYgdGhpcy5sb2FkZWQpIHtcbiAgICAgIHRoaXMuYmdtU3RhcnRlZCA9IHRydWU7XG4gICAgICB0aGlzLmF1ZGlvLnBsYXlCZ20oJ2JnbScsIHsgbG9vcDogdHJ1ZSwgdm9sdW1lOiAxLjAsIGZhZGVNczogNjAwIH0pO1xuICAgIH1cbiAgfVxuXG4gIGlzTXV0ZWQoKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMuYXVkaW8uaXNNdXRlZCgpO1xuICB9XG5cbiAgdG9nZ2xlTXV0ZSgpOiBib29sZWFuIHtcbiAgICB2b2lkIHRoaXMuYXVkaW8udW5sb2NrKCkudGhlbigoKSA9PiB7XG4gICAgICB0aGlzLmRlY29kZVByYWlzZUJ1ZmZlcnNPbmNlKCk7XG4gICAgfSk7XG4gICAgY29uc3QgbXV0ZWQgPSB0aGlzLmF1ZGlvLnRvZ2dsZU11dGUoKTtcbiAgICBpZiAobXV0ZWQpIHtcbiAgICAgIHRoaXMuc3RvcFByYWlzZVZvaWNlKCk7XG4gICAgfSBlbHNlIGlmICghdGhpcy5iZ21TdGFydGVkICYmIHRoaXMubG9hZGVkKSB7XG4gICAgICB0aGlzLmJnbVN0YXJ0ZWQgPSB0cnVlO1xuICAgICAgdGhpcy5hdWRpby5wbGF5QmdtKCdiZ20nLCB7IGxvb3A6IHRydWUsIHZvbHVtZTogMS4wLCBmYWRlTXM6IDQwMCB9KTtcbiAgICB9XG4gICAgcmV0dXJuIG11dGVkO1xuICB9XG5cbiAgc3RvcFByYWlzZVZvaWNlKCk6IHZvaWQge1xuICAgIHRoaXMucHJhaXNlUGxheVRva2VuICs9IDE7XG4gICAgY29uc3QgcHJldlNyYyA9IHRoaXMuYWN0aXZlUHJhaXNlU291cmNlO1xuICAgIGNvbnN0IHByZXZHYWluID0gdGhpcy5hY3RpdmVQcmFpc2VHYWluO1xuICAgIHRoaXMuYWN0aXZlUHJhaXNlU291cmNlID0gbnVsbDtcbiAgICB0aGlzLmFjdGl2ZVByYWlzZUdhaW4gPSBudWxsO1xuXG4gICAgaWYgKHByZXZTcmMgJiYgcHJldkdhaW4pIHtcbiAgICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IGN0eCA9IHByZXZHYWluLmNvbnRleHQ7XG4gICAgICAgIGNvbnN0IG5vdyA9IGN0eC5jdXJyZW50VGltZTtcbiAgICAgICAgcHJldlNyYy5vbmVuZGVkID0gbnVsbDtcbiAgICAgICAgcHJldkdhaW4uZ2Fpbi5jYW5jZWxTY2hlZHVsZWRWYWx1ZXMobm93KTtcbiAgICAgICAgcHJldkdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZShwcmV2R2Fpbi5nYWluLnZhbHVlLCBub3cpO1xuICAgICAgICBwcmV2R2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAwMSwgbm93ICsgMC4wMTUpO1xuICAgICAgICBwcmV2U3JjLnN0b3Aobm93ICsgMC4wMTgpO1xuICAgICAgICBjb25zdCB0aW1lcklkID0gd2luZG93LnNldFRpbWVvdXQoKCkgPT4ge1xuICAgICAgICAgIHRoaXMuZGlzY29ubmVjdFRpbWVycy5kZWxldGUodGltZXJJZCk7XG4gICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIHByZXZTcmMuZGlzY29ubmVjdCgpO1xuICAgICAgICAgICAgcHJldkdhaW4uZGlzY29ubmVjdCgpO1xuICAgICAgICAgIH0gY2F0Y2gge1xuICAgICAgICAgICAgLy8gQWxyZWFkeSBkaXNjb25uZWN0ZWRcbiAgICAgICAgICB9XG4gICAgICAgIH0sIDMwKTtcbiAgICAgICAgdGhpcy5kaXNjb25uZWN0VGltZXJzLmFkZCh0aW1lcklkKTtcbiAgICAgIH0gY2F0Y2gge1xuICAgICAgICB0cnkge1xuICAgICAgICAgIHByZXZTcmMuc3RvcCgpO1xuICAgICAgICAgIHByZXZTcmMuZGlzY29ubmVjdCgpO1xuICAgICAgICAgIHByZXZHYWluLmRpc2Nvbm5lY3QoKTtcbiAgICAgICAgfSBjYXRjaCB7XG4gICAgICAgICAgLy8gQWxyZWFkeSBzdG9wcGVkXG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gICAgLy8gT25seSB0b3VjaCBPUyBzcGVlY2hTeW50aGVzaXMgaWYgd2UgYWN0dWFsbHkgdXNlZCB0aGUgZmFsbGJhY2sgKGF2b2lkcyBhdWRpbyBkdWNraW5nL2dsaXRjaGVzKVxuICAgIGlmICh0aGlzLnVzZWRTcGVlY2hGYWxsYmFjayAmJiB0eXBlb2Ygd2luZG93ICE9PSAndW5kZWZpbmVkJyAmJiAnc3BlZWNoU3ludGhlc2lzJyBpbiB3aW5kb3cpIHtcbiAgICAgIHRoaXMudXNlZFNwZWVjaEZhbGxiYWNrID0gZmFsc2U7XG4gICAgICB0cnkge1xuICAgICAgICB3aW5kb3cuc3BlZWNoU3ludGhlc2lzLmNhbmNlbCgpO1xuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIC8vIElnbm9yZVxuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgc3RhcnRWb2ljZUJ1ZmZlcihcbiAgICBjdHg6IEF1ZGlvQ29udGV4dCxcbiAgICBzZnhHYWluOiBHYWluTm9kZSxcbiAgICBidWY6IEF1ZGlvQnVmZmVyLFxuICAgIHRva2VuOiBudW1iZXIsXG4gICk6IHZvaWQge1xuICAgIGlmICh0b2tlbiAhPT0gdGhpcy5wcmFpc2VQbGF5VG9rZW4gfHwgdGhpcy5hdWRpby5pc011dGVkKCkpIHJldHVybjtcbiAgICBpZiAoY3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJykge1xuICAgICAgdm9pZCBjdHgucmVzdW1lKCk7XG4gICAgfVxuICAgIGNvbnN0IHZvaWNlQnVzID0gdGhpcy5lbnN1cmVWb2ljZUJ1cyhjdHgsIHNmeEdhaW4pO1xuICAgIGNvbnN0IHNyYyA9IGN0eC5jcmVhdGVCdWZmZXJTb3VyY2UoKTtcbiAgICBzcmMuYnVmZmVyID0gYnVmO1xuXG4gICAgY29uc3QgZ2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgLy8gU2xpZ2h0IDgwbXMgb2Zmc2V0IGxldHMgdGhlIGNyaXNwIGhhcmR3b29kIGJ1cnN0IGNsYWNrIGxhbmQgY2xlYW5seSBiZWZvcmUgdGhlIG1vdGl2YXRpbmcgdm9pY2UgZW50ZXJzLFxuICAgIC8vIHNvIGJvdGggdGhlIHJlYWxpc3RpYyB3b29kZW4gc291bmQgYW5kIHRoZSBtYWxlIHZvaWNlIHNoaW5lIGNsZWFybHkgd2l0aG91dCBtYXNraW5nLlxuICAgIGNvbnN0IHN0YXJ0QXQgPSBjdHguY3VycmVudFRpbWUgKyAwLjA4O1xuICAgIGdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZSgwLjAwMDEsIHN0YXJ0QXQpO1xuICAgIGdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSgxLjAsIHN0YXJ0QXQgKyAwLjAxKTtcblxuICAgIHNyYy5jb25uZWN0KGdhaW4pO1xuICAgIGdhaW4uY29ubmVjdCh2b2ljZUJ1cyk7XG4gICAgc3JjLm9uZW5kZWQgPSAoKSA9PiB7XG4gICAgICBpZiAodGhpcy5hY3RpdmVQcmFpc2VTb3VyY2UgPT09IHNyYykge1xuICAgICAgICB0aGlzLmFjdGl2ZVByYWlzZVNvdXJjZSA9IG51bGw7XG4gICAgICAgIHRoaXMuYWN0aXZlUHJhaXNlR2FpbiA9IG51bGw7XG4gICAgICB9XG4gICAgICB0cnkge1xuICAgICAgICBzcmMuZGlzY29ubmVjdCgpO1xuICAgICAgICBnYWluLmRpc2Nvbm5lY3QoKTtcbiAgICAgIH0gY2F0Y2gge1xuICAgICAgICAvLyBJZ25vcmVcbiAgICAgIH1cbiAgICB9O1xuICAgIHRoaXMuYWN0aXZlUHJhaXNlU291cmNlID0gc3JjO1xuICAgIHRoaXMuYWN0aXZlUHJhaXNlR2FpbiA9IGdhaW47XG4gICAgc3JjLnN0YXJ0KHN0YXJ0QXQpO1xuICB9XG5cbiAgLyoqXG4gICAqIFNwZWFrcyBhIG1vdGl2YXRpbmcgcHJhaXNlIHdvcmQgKFwiV2VsbFwiLCBcIkdvb2RcIiwgXCJHcmVhdFwiLCBcIkNyYXp5XCIsIFwiR2VuaXVzXCIpXG4gICAqIGluIGEgY3Jpc3AsIGNsZWFyLCBlbmNvdXJhZ2luZyBtYWxlIHZvaWNlLCBzbW9vdGhseSBmYWRpbmcgb3V0IGFueSBwcmlvciB1dHRlcmFuY2UuXG4gICAqL1xuICBwbGF5UHJhaXNlVm9pY2Uod29yZDogc3RyaW5nKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuYXVkaW8uaXNNdXRlZCgpKSByZXR1cm47XG4gICAgdGhpcy5zdG9wUHJhaXNlVm9pY2UoKTtcblxuICAgIGNvbnN0IHRva2VuID0gdGhpcy5wcmFpc2VQbGF5VG9rZW47XG4gICAgY29uc3Qga2V5ID0gd29yZC50cmltKCkudG9Mb3dlckNhc2UoKTtcbiAgICBjb25zdCBjdHggPSB0aGlzLmF1ZGlvLmNvbnRleHQ7XG4gICAgY29uc3Qgc2Z4R2FpbiA9IHRoaXMuYXVkaW8uc2Z4R2FpbjtcbiAgICBjb25zdCBidWYgPSB0aGlzLnByYWlzZUJ1ZmZlcnMuZ2V0KGtleSk7XG5cbiAgICBpZiAoY3R4ICYmIHNmeEdhaW4gJiYgYnVmKSB7XG4gICAgICB0aGlzLnN0YXJ0Vm9pY2VCdWZmZXIoY3R4LCBzZnhHYWluLCBidWYsIHRva2VuKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICAvLyBJZiByYXcgYnl0ZXMgYXJlIHJlYWR5IGJ1dCBub3QgeWV0IGRlY29kZWQsIGRlY29kZSBvbiBkZW1hbmQgYW5kIHBsYXkgY2xlYW5seVxuICAgIGlmIChjdHggJiYgc2Z4R2FpbiAmJiAodGhpcy5wcmFpc2VSYXdCeXRlcy5oYXMoa2V5KSB8fCB0aGlzLnByYWlzZURlY29kZVByb21pc2VzLmhhcyhrZXkpKSkge1xuICAgICAgdm9pZCB0aGlzLmRlY29kZVNpbmdsZVByYWlzZShrZXksIGN0eCkudGhlbigoZGVjb2RlZCkgPT4ge1xuICAgICAgICBpZiAoZGVjb2RlZCkge1xuICAgICAgICAgIHRoaXMuc3RhcnRWb2ljZUJ1ZmZlcihjdHgsIHNmeEdhaW4sIGRlY29kZWQsIHRva2VuKTtcbiAgICAgICAgfVxuICAgICAgfSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgLy8gRmFsbGJhY2sgdG8gYnJvd3NlciBTcGVlY2hTeW50aGVzaXMgQVBJIG9ubHkgaWYgYXVkaW8gYXNzZXRzIGZhaWxlZCB0byBsb2FkXG4gICAgaWYgKHR5cGVvZiB3aW5kb3cgIT09ICd1bmRlZmluZWQnICYmICdzcGVlY2hTeW50aGVzaXMnIGluIHdpbmRvdykge1xuICAgICAgdHJ5IHtcbiAgICAgICAgdGhpcy51c2VkU3BlZWNoRmFsbGJhY2sgPSB0cnVlO1xuICAgICAgICBjb25zdCB1dHRlciA9IG5ldyBTcGVlY2hTeW50aGVzaXNVdHRlcmFuY2UoYCR7d29yZH0hYCk7XG4gICAgICAgIGlmICh0aGlzLnByZWZlcnJlZE1hbGVWb2ljZSkge1xuICAgICAgICAgIHV0dGVyLnZvaWNlID0gdGhpcy5wcmVmZXJyZWRNYWxlVm9pY2U7XG4gICAgICAgIH1cbiAgICAgICAgdXR0ZXIubGFuZyA9ICdlbi1VUyc7XG4gICAgICAgIHV0dGVyLnBpdGNoID0gMC45NjtcbiAgICAgICAgdXR0ZXIucmF0ZSA9IDEuMDtcbiAgICAgICAgdXR0ZXIudm9sdW1lID0gMC45NTtcbiAgICAgICAgd2luZG93LnNwZWVjaFN5bnRoZXNpcy5zcGVhayh1dHRlcik7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgLy8gSWdub3JlIGlmIHVuYXZhaWxhYmxlXG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcGxheVBpY2t1cCgpOiB2b2lkIHtcbiAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ3BpY2t1cCcsIHsgdm9sdW1lOiAwLjYyLCByYXRlOiAxLjAsIGppdHRlcjogMC4wNSB9KTtcbiAgfVxuXG4gIHBsYXlQbGFjZSgpOiB2b2lkIHtcbiAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ3BsYWNlJywgeyB2b2x1bWU6IDAuNzgsIHJhdGU6IDEuMCwgaml0dGVyOiAwLjA0IH0pO1xuICB9XG5cbiAgcGxheUludmFsaWQoKTogdm9pZCB7XG4gICAgdGhpcy5hdWRpby5wbGF5U2Z4KCdpbnZhbGlkJywgeyB2b2x1bWU6IDAuNTgsIHJhdGU6IDAuOTgsIGppdHRlcjogMC4wNCB9KTtcbiAgfVxuXG4gIHByaXZhdGUgZHJvcENsYWNrVGltZXJzOiBudW1iZXJbXSA9IFtdO1xuXG4gIHByaXZhdGUgY2xlYXJEcm9wQ2xhY2tzKCk6IHZvaWQge1xuICAgIGZvciAoY29uc3QgaWQgb2YgdGhpcy5kcm9wQ2xhY2tUaW1lcnMpIHtcbiAgICAgIHdpbmRvdy5jbGVhclRpbWVvdXQoaWQpO1xuICAgIH1cbiAgICB0aGlzLmRyb3BDbGFja1RpbWVycy5sZW5ndGggPSAwO1xuICB9XG5cbiAgcGxheUxpbmVEcm9wKGxpbmVzQ2xlYXJlZDogbnVtYmVyLCBjb21ibzogbnVtYmVyLCBjbGVhcmVkQmxvY2tDb3VudCA9IDgpOiB2b2lkIHtcbiAgICB0aGlzLmNsZWFyRHJvcENsYWNrcygpO1xuXG4gICAgLy8gUHJpbWFyeSBjcmlzcCBoYXJkd29vZCBibG9jayBidXJzdCBjbGFjayBpbW1lZGlhdGVseSBvbiBsaW5lIGNsZWFyXG4gICAgY29uc3QgZHJvcFJhdGUgPSAwLjk3ICsgTWF0aC5taW4obGluZXNDbGVhcmVkLCA0KSAqIDAuMDM7XG4gICAgdGhpcy5hdWRpby5wbGF5U2Z4KCd3b29kRHJvcCcsIHsgdm9sdW1lOiAwLjk2LCByYXRlOiBkcm9wUmF0ZSwgaml0dGVyOiAwLjAzNSwgbWluR2FwTXM6IDAgfSk7XG5cbiAgICAvLyBTdGFnZ2VyZWQgcmVhbGlzdGljIHdvb2RlbiBibG9jayBjbGFja3MgbWF0Y2hpbmcgdGhlIHNlcGFyYXRpbmcgdHVtYmxpbmcgaGFyZHdvb2QgY3ViZXNcbiAgICBjb25zdCBjbGFja0NvdW50ID0gTWF0aC5taW4oNSwgTWF0aC5tYXgoMywgTWF0aC5yb3VuZChjbGVhcmVkQmxvY2tDb3VudCAvIDIuMikpKTtcbiAgICBjb25zdCBwaXRjaE9mZnNldHMgPSBbMS4wOSwgMC45MiwgMS4xNiwgMC44OCwgMS4wNF07XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjbGFja0NvdW50OyBpKyspIHtcbiAgICAgIGNvbnN0IGRlbGF5TXMgPSA0MiArIGkgKiA0NDtcbiAgICAgIGNvbnN0IHZvbCA9IE1hdGgubWF4KDAuMzYsIDAuNzYgLSBpICogMC4wOSk7XG4gICAgICBjb25zdCByYXRlID0gcGl0Y2hPZmZzZXRzW2kgJSBwaXRjaE9mZnNldHMubGVuZ3RoXTtcbiAgICAgIGNvbnN0IHNmeEtleSA9IGkgJSAzID09PSAxID8gJ3BsYWNlJyA6ICd3b29kRHJvcCc7XG4gICAgICBjb25zdCB0aW1lcklkID0gd2luZG93LnNldFRpbWVvdXQoKCkgPT4ge1xuICAgICAgICBpZiAoIXRoaXMuYXVkaW8uaXNNdXRlZCgpKSB7XG4gICAgICAgICAgdGhpcy5hdWRpby5wbGF5U2Z4KHNmeEtleSwgeyB2b2x1bWU6IHZvbCwgcmF0ZSwgaml0dGVyOiAwLjA0NSwgbWluR2FwTXM6IDAgfSk7XG4gICAgICAgIH1cbiAgICAgIH0sIGRlbGF5TXMpO1xuICAgICAgdGhpcy5kcm9wQ2xhY2tUaW1lcnMucHVzaCh0aW1lcklkKTtcbiAgICB9XG5cbiAgICAvLyBTdWJ0bGUgd29vZGVuIG1hcmltYmEgY2hpbWUgbGF5ZXJlZCBzb2Z0bHkgdW5kZXJuZWF0aCBzbyBoYXJkd29vZCBjbGFja3Mgc3RheSBmcm9udCBhbmQgY2VudGVyXG4gICAgY29uc3QgY2hpbWVSYXRlID0gTWF0aC5taW4oMS40LCAwLjk4ICsgKE1hdGgubWF4KDEsIGNvbWJvKSAtIDEpICogMC4wNyArIChsaW5lc0NsZWFyZWQgLSAxKSAqIDAuMDQpO1xuICAgIHRoaXMuYXVkaW8ucGxheVNmeCgnY2hpbWUnLCB7IHZvbHVtZTogMC4yMiwgcmF0ZTogY2hpbWVSYXRlLCBqaXR0ZXI6IDAuMDIgfSk7XG4gIH1cblxuICBwbGF5VW5mcmVlemUoKTogdm9pZCB7XG4gICAgdGhpcy5hdWRpby5wbGF5U2Z4KCdwaWNrdXAnLCB7IHZvbHVtZTogMC40NiwgcmF0ZTogMS4yNCwgaml0dGVyOiAwLjAzIH0pO1xuICB9XG5cbiAgcGxheUNsaWNrKCk6IHZvaWQge1xuICAgIHRoaXMuYXVkaW8ucGxheVNmeCgnY2xpY2snLCB7IHZvbHVtZTogMC42OCwgcmF0ZTogMS4wLCBqaXR0ZXI6IDAuMDQgfSk7XG4gIH1cblxuICBwbGF5R2FtZU92ZXIoKTogdm9pZCB7XG4gICAgdGhpcy5jbGVhckRyb3BDbGFja3MoKTtcbiAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ2dhbWVvdmVyJywgeyB2b2x1bWU6IDAuNzYsIHJhdGU6IDEuMCB9KTtcbiAgfVxuXG4gIHN1c3BlbmQoKTogdm9pZCB7XG4gICAgdGhpcy5jbGVhckRyb3BDbGFja3MoKTtcbiAgICB0aGlzLnN0b3BQcmFpc2VWb2ljZSgpO1xuICAgIGNvbnN0IGN0eCA9IHRoaXMuYXVkaW8uY29udGV4dDtcbiAgICBpZiAoY3R4ICYmIGN0eC5zdGF0ZSA9PT0gJ3J1bm5pbmcnKSB7XG4gICAgICB2b2lkIGN0eC5zdXNwZW5kKCk7XG4gICAgfVxuICB9XG5cbiAgcmVzdW1lKCk6IHZvaWQge1xuICAgIGNvbnN0IGN0eCA9IHRoaXMuYXVkaW8uY29udGV4dDtcbiAgICBpZiAoY3R4ICYmIGN0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcgJiYgIXRoaXMuYXVkaW8uaXNNdXRlZCgpKSB7XG4gICAgICB2b2lkIGN0eC5yZXN1bWUoKTtcbiAgICB9XG4gIH1cblxuICBkaXNwb3NlKCk6IHZvaWQge1xuICAgIGlmICh0aGlzLmRpc3Bvc2VkKSByZXR1cm47XG4gICAgdGhpcy5kaXNwb3NlZCA9IHRydWU7XG4gICAgdGhpcy5jbGVhckRyb3BDbGFja3MoKTtcbiAgICB0aGlzLnN0b3BQcmFpc2VWb2ljZSgpO1xuICAgIGZvciAoY29uc3QgaWQgb2YgdGhpcy5kaXNjb25uZWN0VGltZXJzKSB7XG4gICAgICB3aW5kb3cuY2xlYXJUaW1lb3V0KGlkKTtcbiAgICB9XG4gICAgdGhpcy5kaXNjb25uZWN0VGltZXJzLmNsZWFyKCk7XG4gICAgaWYgKHRoaXMudm9pY2VzQ2hhbmdlZEhhbmRsZXIgJiYgdHlwZW9mIHdpbmRvdyAhPT0gJ3VuZGVmaW5lZCcgJiYgJ3NwZWVjaFN5bnRoZXNpcycgaW4gd2luZG93KSB7XG4gICAgICB0cnkge1xuICAgICAgICB3aW5kb3cuc3BlZWNoU3ludGhlc2lzLnJlbW92ZUV2ZW50TGlzdGVuZXI/Ligndm9pY2VzY2hhbmdlZCcsIHRoaXMudm9pY2VzQ2hhbmdlZEhhbmRsZXIpO1xuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIC8vIElnbm9yZVxuICAgICAgfVxuICAgICAgdGhpcy52b2ljZXNDaGFuZ2VkSGFuZGxlciA9IG51bGw7XG4gICAgfVxuICAgIGlmICh0aGlzLnZvaWNlQ29tcHJlc3Nvcikge1xuICAgICAgdHJ5IHtcbiAgICAgICAgdGhpcy52b2ljZUNvbXByZXNzb3IuZGlzY29ubmVjdCgpO1xuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIC8vIElnbm9yZVxuICAgICAgfVxuICAgICAgdGhpcy52b2ljZUNvbXByZXNzb3IgPSBudWxsO1xuICAgIH1cbiAgICB0aGlzLnByYWlzZVJhd0J5dGVzLmNsZWFyKCk7XG4gICAgdGhpcy5wcmFpc2VCdWZmZXJzLmNsZWFyKCk7XG4gICAgdGhpcy5wcmFpc2VEZWNvZGVQcm9taXNlcy5jbGVhcigpO1xuICAgIHRoaXMuYXVkaW8uZGlzcG9zZSgpO1xuICB9XG59XG4iLCAiaW1wb3J0IHR5cGUgeyBDZWxsQ29vcmQsIFBvbHlvbWlub1NoYXBlLCBXb29kQ29sb3JJZCwgV29vZENvbG9yU3BlYyB9IGZyb20gJy4vdHlwZXMnO1xuXG5leHBvcnQgY29uc3QgV09PRF9DT0xPUlM6IFJlY29yZDxXb29kQ29sb3JJZCwgV29vZENvbG9yU3BlYz4gPSB7XG4gIGdvbGQ6IHtcbiAgICBpZDogJ2dvbGQnLFxuICAgIGhleDogMHhmZmZmZmYsXG4gICAgZW1pc3NpdmVIZXg6IDB4MmMyMDEwLFxuICAgIGNsZWFyY29hdDogMC4wNixcbiAgICByb3VnaG5lc3M6IDAuNzgsXG4gICAgbWV0YWxuZXNzOiAwLjAsXG4gIH0sXG59O1xuXG5leHBvcnQgY29uc3QgV09PRF9DT0xPUl9JRFM6IFdvb2RDb2xvcklkW10gPSBbJ2dvbGQnXTtcblxuZnVuY3Rpb24gbWFrZVNoYXBlKFxuICBpZDogc3RyaW5nLFxuICB0aWVyOiAwIHwgMSB8IDIsXG4gIGF3a3dhcmRuZXNzOiBudW1iZXIsXG4gIGNvb3JkczogQXJyYXk8W251bWJlciwgbnVtYmVyXT4sXG4pOiBQb2x5b21pbm9TaGFwZSB7XG4gIGNvbnN0IG1pblIgPSBNYXRoLm1pbiguLi5jb29yZHMubWFwKChbcl0pID0+IHIpKTtcbiAgY29uc3QgbWluQyA9IE1hdGgubWluKC4uLmNvb3Jkcy5tYXAoKFssIGNdKSA9PiBjKSk7XG4gIGNvbnN0IGNlbGxzOiBDZWxsQ29vcmRbXSA9IGNvb3Jkcy5tYXAoKFtyLCBjXSkgPT4gKHsgcjogciAtIG1pblIsIGM6IGMgLSBtaW5DIH0pKTtcbiAgY29uc3Qgcm93cyA9IE1hdGgubWF4KC4uLmNlbGxzLm1hcCgocCkgPT4gcC5yKSkgKyAxO1xuICBjb25zdCBjb2xzID0gTWF0aC5tYXgoLi4uY2VsbHMubWFwKChwKSA9PiBwLmMpKSArIDE7XG4gIHJldHVybiB7IGlkLCB0aWVyLCBhd2t3YXJkbmVzcywgY2VsbHMsIHJvd3MsIGNvbHMgfTtcbn1cblxuZXhwb3J0IGNvbnN0IEFMTF9TSEFQRVM6IFBvbHlvbWlub1NoYXBlW10gPSBbXG4gIC8vIC0tLSBUSUVSIDA6IEVhc3kgKDEtNCBzbWFsbCBjb21wYWN0IHNoYXBlcykgLS0tXG4gIG1ha2VTaGFwZSgnZG90XzEnLCAwLCAwLjAsIFtbMCwgMF1dKSxcbiAgbWFrZVNoYXBlKCdkb21pbm9faCcsIDAsIDAuMTIsIFtbMCwgMF0sIFswLCAxXV0pLFxuICBtYWtlU2hhcGUoJ2RvbWlub192JywgMCwgMC4xMiwgW1swLCAwXSwgWzEsIDBdXSksXG4gIG1ha2VTaGFwZSgnYmFyM19oJywgMCwgMC4yNCwgW1swLCAwXSwgWzAsIDFdLCBbMCwgMl1dKSxcbiAgbWFrZVNoYXBlKCdiYXIzX3YnLCAwLCAwLjI0LCBbWzAsIDBdLCBbMSwgMF0sIFsyLCAwXV0pLFxuICBtYWtlU2hhcGUoJ2Nvcm5lcl90bCcsIDAsIDAuMzAsIFtbMCwgMF0sIFswLCAxXSwgWzEsIDBdXSksXG4gIG1ha2VTaGFwZSgnY29ybmVyX3RyJywgMCwgMC4zMCwgW1swLCAwXSwgWzAsIDFdLCBbMSwgMV1dKSxcbiAgbWFrZVNoYXBlKCdjb3JuZXJfYmwnLCAwLCAwLjMwLCBbWzAsIDBdLCBbMSwgMF0sIFsxLCAxXV0pLFxuICBtYWtlU2hhcGUoJ2Nvcm5lcl9icicsIDAsIDAuMzAsIFtbMCwgMV0sIFsxLCAwXSwgWzEsIDFdXSksXG4gIG1ha2VTaGFwZSgnc3FfMngyJywgMCwgMC4yOCwgW1swLCAwXSwgWzAsIDFdLCBbMSwgMF0sIFsxLCAxXV0pLFxuXG4gIC8vIC0tLSBUSUVSIDE6IE1lZGl1bSAoVGV0cm9taW5vZXMgJiAyeDMgYmxvY2tzKSAtLS1cbiAgbWFrZVNoYXBlKCdiYXI0X2gnLCAxLCAwLjQ0LCBbWzAsIDBdLCBbMCwgMV0sIFswLCAyXSwgWzAsIDNdXSksXG4gIG1ha2VTaGFwZSgnYmFyNF92JywgMSwgMC40NCwgW1swLCAwXSwgWzEsIDBdLCBbMiwgMF0sIFszLCAwXV0pLFxuICBtYWtlU2hhcGUoJ0xfMCcsIDEsIDAuNTAsIFtbMCwgMF0sIFsxLCAwXSwgWzIsIDBdLCBbMiwgMV1dKSxcbiAgbWFrZVNoYXBlKCdMXzkwJywgMSwgMC41MCwgW1swLCAwXSwgWzAsIDFdLCBbMCwgMl0sIFsxLCAwXV0pLFxuICBtYWtlU2hhcGUoJ0xfMTgwJywgMSwgMC41MCwgW1swLCAwXSwgWzAsIDFdLCBbMSwgMV0sIFsyLCAxXV0pLFxuICBtYWtlU2hhcGUoJ0xfMjcwJywgMSwgMC41MCwgW1swLCAyXSwgWzEsIDBdLCBbMSwgMV0sIFsxLCAyXV0pLFxuICBtYWtlU2hhcGUoJ0pfMCcsIDEsIDAuNTAsIFtbMCwgMV0sIFsxLCAxXSwgWzIsIDBdLCBbMiwgMV1dKSxcbiAgbWFrZVNoYXBlKCdKXzkwJywgMSwgMC41MCwgW1swLCAwXSwgWzEsIDBdLCBbMSwgMV0sIFsxLCAyXV0pLFxuICBtYWtlU2hhcGUoJ0pfMTgwJywgMSwgMC41MCwgW1swLCAwXSwgWzAsIDFdLCBbMSwgMF0sIFsyLCAwXV0pLFxuICBtYWtlU2hhcGUoJ0pfMjcwJywgMSwgMC41MCwgW1swLCAwXSwgWzAsIDFdLCBbMCwgMl0sIFsxLCAyXV0pLFxuICBtYWtlU2hhcGUoJ1RfMCcsIDEsIDAuNTYsIFtbMCwgMF0sIFswLCAxXSwgWzAsIDJdLCBbMSwgMV1dKSxcbiAgbWFrZVNoYXBlKCdUXzkwJywgMSwgMC41NiwgW1swLCAxXSwgWzEsIDBdLCBbMSwgMV0sIFsyLCAxXV0pLFxuICBtYWtlU2hhcGUoJ1RfMTgwJywgMSwgMC41NiwgW1swLCAxXSwgWzEsIDBdLCBbMSwgMV0sIFsxLCAyXV0pLFxuICBtYWtlU2hhcGUoJ1RfMjcwJywgMSwgMC41NiwgW1swLCAwXSwgWzEsIDBdLCBbMSwgMV0sIFsyLCAwXV0pLFxuICBtYWtlU2hhcGUoJ1NfaCcsIDEsIDAuNjgsIFtbMCwgMV0sIFswLCAyXSwgWzEsIDBdLCBbMSwgMV1dKSxcbiAgbWFrZVNoYXBlKCdTX3YnLCAxLCAwLjY4LCBbWzAsIDBdLCBbMSwgMF0sIFsxLCAxXSwgWzIsIDFdXSksXG4gIG1ha2VTaGFwZSgnWl9oJywgMSwgMC42OCwgW1swLCAwXSwgWzAsIDFdLCBbMSwgMV0sIFsxLCAyXV0pLFxuICBtYWtlU2hhcGUoJ1pfdicsIDEsIDAuNjgsIFtbMCwgMV0sIFsxLCAwXSwgWzEsIDFdLCBbMiwgMF1dKSxcbiAgbWFrZVNoYXBlKCdyZWN0XzJ4MycsIDEsIDAuNzIsIFtbMCwgMF0sIFswLCAxXSwgWzAsIDJdLCBbMSwgMF0sIFsxLCAxXSwgWzEsIDJdXSksXG4gIG1ha2VTaGFwZSgncmVjdF8zeDInLCAxLCAwLjcyLCBbWzAsIDBdLCBbMCwgMV0sIFsxLCAwXSwgWzEsIDFdLCBbMiwgMF0sIFsyLCAxXV0pLFxuXG4gIC8vIC0tLSBUSUVSIDI6IEhhcmQgKFBlbnRvbWlub2VzLCBCaWcgTCwgM3gzIFNxdWFyZSwgNS1iYXJzKSAtLS1cbiAgbWFrZVNoYXBlKCdiYXI1X2gnLCAyLCAwLjc4LCBbWzAsIDBdLCBbMCwgMV0sIFswLCAyXSwgWzAsIDNdLCBbMCwgNF1dKSxcbiAgbWFrZVNoYXBlKCdiYXI1X3YnLCAyLCAwLjc4LCBbWzAsIDBdLCBbMSwgMF0sIFsyLCAwXSwgWzMsIDBdLCBbNCwgMF1dKSxcbiAgbWFrZVNoYXBlKCdiaWdMX3RsJywgMiwgMC44NSwgW1swLCAwXSwgWzAsIDFdLCBbMCwgMl0sIFsxLCAwXSwgWzIsIDBdXSksXG4gIG1ha2VTaGFwZSgnYmlnTF90cicsIDIsIDAuODUsIFtbMCwgMF0sIFswLCAxXSwgWzAsIDJdLCBbMSwgMl0sIFsyLCAyXV0pLFxuICBtYWtlU2hhcGUoJ2JpZ0xfYmwnLCAyLCAwLjg1LCBbWzAsIDBdLCBbMSwgMF0sIFsyLCAwXSwgWzIsIDFdLCBbMiwgMl1dKSxcbiAgbWFrZVNoYXBlKCdiaWdMX2JyJywgMiwgMC44NSwgW1swLCAyXSwgWzEsIDJdLCBbMiwgMF0sIFsyLCAxXSwgWzIsIDJdXSksXG4gIG1ha2VTaGFwZSgncGx1c181JywgMiwgMC45MiwgW1swLCAxXSwgWzEsIDBdLCBbMSwgMV0sIFsxLCAyXSwgWzIsIDFdXSksXG4gIG1ha2VTaGFwZSgnVV8wJywgMiwgMC45MiwgW1swLCAwXSwgWzAsIDJdLCBbMSwgMF0sIFsxLCAxXSwgWzEsIDJdXSksXG4gIG1ha2VTaGFwZSgnVV8xODAnLCAyLCAwLjkyLCBbWzAsIDBdLCBbMCwgMV0sIFswLCAyXSwgWzEsIDBdLCBbMSwgMl1dKSxcbiAgbWFrZVNoYXBlKCdUX2JpZycsIDIsIDAuODgsIFtbMCwgMF0sIFswLCAxXSwgWzAsIDJdLCBbMSwgMV0sIFsyLCAxXV0pLFxuICBtYWtlU2hhcGUoJ1dfc3RhaXInLCAyLCAwLjk1LCBbWzAsIDBdLCBbMSwgMF0sIFsxLCAxXSwgWzIsIDFdLCBbMiwgMl1dKSxcbiAgbWFrZVNoYXBlKCdzcV8zeDMnLCAyLCAxLjAsIFtcbiAgICBbMCwgMF0sIFswLCAxXSwgWzAsIDJdLFxuICAgIFsxLCAwXSwgWzEsIDFdLCBbMSwgMl0sXG4gICAgWzIsIDBdLCBbMiwgMV0sIFsyLCAyXSxcbiAgXSksXG5dO1xuXG5leHBvcnQgY29uc3QgVElFUl8wID0gQUxMX1NIQVBFUy5maWx0ZXIoKHMpID0+IHMudGllciA9PT0gMCk7XG5leHBvcnQgY29uc3QgVElFUl8xID0gQUxMX1NIQVBFUy5maWx0ZXIoKHMpID0+IHMudGllciA9PT0gMSk7XG5leHBvcnQgY29uc3QgVElFUl8yID0gQUxMX1NIQVBFUy5maWx0ZXIoKHMpID0+IHMudGllciA9PT0gMik7XG5cbi8qKlxuICogUHJvZ3Jlc3NpdmUgZGlmZmljdWx0eSB3ZWlnaHRzIGJhc2VkIG9uIHRvdGFsIGJsYXN0cy9jbGVhcnMgc28gZmFyLlxuICogQWZ0ZXIgZXZlcnkgYmxhc3QsIGVhc3kgMXgxLzJ4MSBzaGFwZXMgYmVjb21lIHJhcmVyIGFuZCBjb21wbGV4IHNoYXBlcyBncm93IG1vcmUgY29tbW9uLlxuICovXG5leHBvcnQgZnVuY3Rpb24gcGlja1dlaWdodGVkU2hhcGUodG90YWxDbGVhcnM6IG51bWJlciwgcm5nOiAoKSA9PiBudW1iZXIgPSBNYXRoLnJhbmRvbSk6IFBvbHlvbWlub1NoYXBlIHtcbiAgY29uc3QgbGV2ZWwgPSBNYXRoLm1pbih0b3RhbENsZWFycywgMTQpO1xuICAvLyBTdGFydDogNjIlIFRpZXIgMCwgMzQlIFRpZXIgMSwgNCUgVGllciAyXG4gIC8vIEJ5IGNsZWFyIDEwKzogMTIlIFRpZXIgMCwgNDAlIFRpZXIgMSwgNDglIFRpZXIgMlxuICBjb25zdCB3MCA9IE1hdGgubWF4KDAuMTAsIDAuNjIgLSBsZXZlbCAqIDAuMDQ4KTtcbiAgY29uc3QgdzIgPSBNYXRoLm1pbigwLjUyLCAwLjA0ICsgbGV2ZWwgKiAwLjA0Mik7XG4gIGNvbnN0IHcxID0gTWF0aC5tYXgoMC4yNSwgMS4wIC0gdzAgLSB3Mik7XG4gIGNvbnN0IHRvdGFsID0gdzAgKyB3MSArIHcyO1xuICBjb25zdCByb2xsID0gcm5nKCkgKiB0b3RhbDtcblxuICBsZXQgcG9vbDogUG9seW9taW5vU2hhcGVbXTtcbiAgaWYgKHJvbGwgPCB3MCkge1xuICAgIHBvb2wgPSBUSUVSXzA7XG4gICAgLy8gQWZ0ZXIgNCsgY2xlYXJzLCBmdXJ0aGVyIGRvd24td2VpZ2h0IHRoZSAxeDEgZG90IHNvIGl0J3MgcmFyZVxuICAgIGlmICh0b3RhbENsZWFycyA+PSA0ICYmIHJuZygpIDwgMC43KSB7XG4gICAgICBwb29sID0gVElFUl8wLmZpbHRlcigocykgPT4gcy5jZWxscy5sZW5ndGggPj0gMik7XG4gICAgfVxuICB9IGVsc2UgaWYgKHJvbGwgPCB3MCArIHcxKSB7XG4gICAgcG9vbCA9IFRJRVJfMTtcbiAgfSBlbHNlIHtcbiAgICBwb29sID0gVElFUl8yO1xuICB9XG5cbiAgcmV0dXJuIHBvb2xbTWF0aC5mbG9vcihybmcoKSAqIHBvb2wubGVuZ3RoKV07XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBwaWNrUmFuZG9tQ29sb3Iocm5nOiAoKSA9PiBudW1iZXIgPSBNYXRoLnJhbmRvbSk6IFdvb2RDb2xvcklkIHtcbiAgcmV0dXJuIFdPT0RfQ09MT1JfSURTW01hdGguZmxvb3Iocm5nKCkgKiBXT09EX0NPTE9SX0lEUy5sZW5ndGgpXTtcbn1cbiIsICJpbXBvcnQgeyBwaWNrUmFuZG9tQ29sb3IsIHBpY2tXZWlnaHRlZFNoYXBlIH0gZnJvbSAnLi9zaGFwZXMnO1xuaW1wb3J0IHR5cGUge1xuICBDZWxsQ29vcmQsXG4gIFBsYWNlZENlbGwsXG4gIFBsYWNlbWVudFJlc3VsdCxcbiAgUG9seW9taW5vU2hhcGUsXG4gIFRyYXlQaWVjZSxcbiAgV29vZENvbG9ySWQsXG59IGZyb20gJy4vdHlwZXMnO1xuXG5leHBvcnQgY29uc3QgR1JJRF9TSVpFID0gODtcblxuZXhwb3J0IHR5cGUgQm9hcmRHcmlkID0gQXJyYXk8QXJyYXk8UGxhY2VkQ2VsbCB8IG51bGw+PjtcblxuZXhwb3J0IGZ1bmN0aW9uIGNyZWF0ZUVtcHR5R3JpZCgpOiBCb2FyZEdyaWQge1xuICByZXR1cm4gQXJyYXkuZnJvbSh7IGxlbmd0aDogR1JJRF9TSVpFIH0sICgpID0+XG4gICAgQXJyYXkuZnJvbSh7IGxlbmd0aDogR1JJRF9TSVpFIH0sICgpID0+IG51bGwpLFxuICApO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gY2xvbmVHcmlkKGdyaWQ6IEJvYXJkR3JpZCk6IEJvYXJkR3JpZCB7XG4gIHJldHVybiBncmlkLm1hcCgocm93KSA9PiByb3cuc2xpY2UoKSk7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBjYW5QbGFjZVNoYXBlKFxuICBncmlkOiBCb2FyZEdyaWQsXG4gIHNoYXBlOiBQb2x5b21pbm9TaGFwZSxcbiAgb3JpZ2luUm93OiBudW1iZXIsXG4gIG9yaWdpbkNvbDogbnVtYmVyLFxuKTogYm9vbGVhbiB7XG4gIGZvciAoY29uc3QgY2VsbCBvZiBzaGFwZS5jZWxscykge1xuICAgIGNvbnN0IHIgPSBvcmlnaW5Sb3cgKyBjZWxsLnI7XG4gICAgY29uc3QgYyA9IG9yaWdpbkNvbCArIGNlbGwuYztcbiAgICBpZiAociA8IDAgfHwgciA+PSBHUklEX1NJWkUgfHwgYyA8IDAgfHwgYyA+PSBHUklEX1NJWkUpIHtcbiAgICAgIHJldHVybiBmYWxzZTtcbiAgICB9XG4gICAgaWYgKGdyaWRbcl1bY10gIT09IG51bGwpIHtcbiAgICAgIHJldHVybiBmYWxzZTtcbiAgICB9XG4gIH1cbiAgcmV0dXJuIHRydWU7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBjYW5TaGFwZUZpdEFueXdoZXJlKGdyaWQ6IEJvYXJkR3JpZCwgc2hhcGU6IFBvbHlvbWlub1NoYXBlKTogYm9vbGVhbiB7XG4gIGNvbnN0IG1heFIgPSBHUklEX1NJWkUgLSBzaGFwZS5yb3dzO1xuICBjb25zdCBtYXhDID0gR1JJRF9TSVpFIC0gc2hhcGUuY29scztcbiAgZm9yIChsZXQgciA9IDA7IHIgPD0gbWF4UjsgcisrKSB7XG4gICAgZm9yIChsZXQgYyA9IDA7IGMgPD0gbWF4QzsgYysrKSB7XG4gICAgICBpZiAoY2FuUGxhY2VTaGFwZShncmlkLCBzaGFwZSwgciwgYykpIHtcbiAgICAgICAgcmV0dXJuIHRydWU7XG4gICAgICB9XG4gICAgfVxuICB9XG4gIHJldHVybiBmYWxzZTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGNvdW50VmFsaWRQbGFjZW1lbnRzKGdyaWQ6IEJvYXJkR3JpZCwgc2hhcGU6IFBvbHlvbWlub1NoYXBlKTogbnVtYmVyIHtcbiAgbGV0IGNvdW50ID0gMDtcbiAgY29uc3QgbWF4UiA9IEdSSURfU0laRSAtIHNoYXBlLnJvd3M7XG4gIGNvbnN0IG1heEMgPSBHUklEX1NJWkUgLSBzaGFwZS5jb2xzO1xuICBmb3IgKGxldCByID0gMDsgciA8PSBtYXhSOyByKyspIHtcbiAgICBmb3IgKGxldCBjID0gMDsgYyA8PSBtYXhDOyBjKyspIHtcbiAgICAgIGlmIChjYW5QbGFjZVNoYXBlKGdyaWQsIHNoYXBlLCByLCBjKSkge1xuICAgICAgICBjb3VudCsrO1xuICAgICAgfVxuICAgIH1cbiAgfVxuICByZXR1cm4gY291bnQ7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBmaW5kRmlyc3RWYWxpZFBsYWNlbWVudChcbiAgZ3JpZDogQm9hcmRHcmlkLFxuICBzaGFwZTogUG9seW9taW5vU2hhcGUsXG4pOiBDZWxsQ29vcmQgfCBudWxsIHtcbiAgY29uc3QgbWF4UiA9IEdSSURfU0laRSAtIHNoYXBlLnJvd3M7XG4gIGNvbnN0IG1heEMgPSBHUklEX1NJWkUgLSBzaGFwZS5jb2xzO1xuICBmb3IgKGxldCByID0gMDsgciA8PSBtYXhSOyByKyspIHtcbiAgICBmb3IgKGxldCBjID0gMDsgYyA8PSBtYXhDOyBjKyspIHtcbiAgICAgIGlmIChjYW5QbGFjZVNoYXBlKGdyaWQsIHNoYXBlLCByLCBjKSkge1xuICAgICAgICByZXR1cm4geyByLCBjIH07XG4gICAgICB9XG4gICAgfVxuICB9XG4gIHJldHVybiBudWxsO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gaGFzQW55VmFsaWRNb3ZlKGdyaWQ6IEJvYXJkR3JpZCwgdHJheTogVHJheVBpZWNlW10pOiBib29sZWFuIHtcbiAgZm9yIChjb25zdCBwaWVjZSBvZiB0cmF5KSB7XG4gICAgaWYgKCFwaWVjZS5wbGFjZWQgJiYgY2FuU2hhcGVGaXRBbnl3aGVyZShncmlkLCBwaWVjZS5zaGFwZSkpIHtcbiAgICAgIHJldHVybiB0cnVlO1xuICAgIH1cbiAgfVxuICByZXR1cm4gZmFsc2U7XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgVHJheUZyZWV6ZUV2YWwge1xuICBuZXdseUZyb3plbjogbnVtYmVyW107XG4gIG5ld2x5VW5mcm96ZW46IG51bWJlcltdO1xuICBhbnlQbGF5YWJsZTogYm9vbGVhbjtcbn1cblxuLyoqXG4gKiBFdmFsdWF0ZXMgZXZlcnkgcmVtYWluaW5nICh1bnBsYWNlZCkgdHJheSBibG9jayBhZ2FpbnN0IHRoZSBjdXJyZW50IDh4OCBib2FyZC5cbiAqIEJsb2NrcyB3aXRoIG5vIHZhbGlkIHBsYWNlbWVudCBhcmUgZnJvemVuOyBwcmV2aW91c2x5IGZyb3plbiBibG9ja3MgdGhhdCBub3cgZml0XG4gKiAoZS5nLiBhZnRlciBhIGxpbmUgY2xlYXIgb3BlbnMgdXAgc3BhY2UpIGFyZSBhdXRvbWF0aWNhbGx5IHVuZnJvemVuLlxuICovXG5leHBvcnQgZnVuY3Rpb24gdXBkYXRlVHJheUZyb3plblN0YXRlcyhncmlkOiBCb2FyZEdyaWQsIHRyYXk6IFRyYXlQaWVjZVtdKTogVHJheUZyZWV6ZUV2YWwge1xuICBjb25zdCBuZXdseUZyb3plbjogbnVtYmVyW10gPSBbXTtcbiAgY29uc3QgbmV3bHlVbmZyb3plbjogbnVtYmVyW10gPSBbXTtcbiAgbGV0IGFueVBsYXlhYmxlID0gZmFsc2U7XG5cbiAgZm9yIChjb25zdCBwaWVjZSBvZiB0cmF5KSB7XG4gICAgaWYgKHBpZWNlLnBsYWNlZCkge1xuICAgICAgcGllY2UuZnJvemVuID0gZmFsc2U7XG4gICAgICBjb250aW51ZTtcbiAgICB9XG4gICAgY29uc3QgY2FuRml0ID0gY2FuU2hhcGVGaXRBbnl3aGVyZShncmlkLCBwaWVjZS5zaGFwZSk7XG4gICAgY29uc3QgbmV4dEZyb3plbiA9ICFjYW5GaXQ7XG4gICAgaWYgKG5leHRGcm96ZW4gJiYgIXBpZWNlLmZyb3plbikge1xuICAgICAgbmV3bHlGcm96ZW4ucHVzaChwaWVjZS5zbG90SW5kZXgpO1xuICAgIH0gZWxzZSBpZiAoIW5leHRGcm96ZW4gJiYgcGllY2UuZnJvemVuKSB7XG4gICAgICBuZXdseVVuZnJvemVuLnB1c2gocGllY2Uuc2xvdEluZGV4KTtcbiAgICB9XG4gICAgcGllY2UuZnJvemVuID0gbmV4dEZyb3plbjtcbiAgICBpZiAoIW5leHRGcm96ZW4pIHtcbiAgICAgIGFueVBsYXlhYmxlID0gdHJ1ZTtcbiAgICB9XG4gIH1cblxuICByZXR1cm4geyBuZXdseUZyb3plbiwgbmV3bHlVbmZyb3plbiwgYW55UGxheWFibGUgfTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGNvdW50T2NjdXBpZWRDZWxscyhncmlkOiBCb2FyZEdyaWQpOiBudW1iZXIge1xuICBsZXQgY291bnQgPSAwO1xuICBmb3IgKGxldCByID0gMDsgciA8IEdSSURfU0laRTsgcisrKSB7XG4gICAgZm9yIChsZXQgYyA9IDA7IGMgPCBHUklEX1NJWkU7IGMrKykge1xuICAgICAgaWYgKGdyaWRbcl1bY10gIT09IG51bGwpIGNvdW50Kys7XG4gICAgfVxuICB9XG4gIHJldHVybiBjb3VudDtcbn1cblxuLy8gUmV1c2FibGUgc2NyYXRjaCBhcnJheXMgZm9yIHplcm8tYWxsb2NhdGlvbiBsaW5lIGNvbXBsZXRpb24gcHJldmlldyAmIGNsZWFyaW5nXG5jb25zdCBfcHJldmlld1Jvd3M6IG51bWJlcltdID0gW107XG5jb25zdCBfcHJldmlld0NvbHM6IG51bWJlcltdID0gW107XG5jb25zdCBfcGxhY2VkTWFzayA9IG5ldyBVaW50OEFycmF5KEdSSURfU0laRSAqIEdSSURfU0laRSk7XG5jb25zdCBfY2xlYXJNYXNrID0gbmV3IFVpbnQ4QXJyYXkoR1JJRF9TSVpFICogR1JJRF9TSVpFKTtcblxuLyoqXG4gKiBaZXJvLWFsbG9jYXRpb24gdmVyc2lvbiBvZiBmaW5kQmVzdFZhbGlkUGxhY2VtZW50IHRoYXQgd3JpdGVzIGludG8gYG91dGAgYW5kIHJldHVybnMgdHJ1ZSBpZiB2YWxpZC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGZpbmRCZXN0VmFsaWRQbGFjZW1lbnRJbnRvKFxuICBncmlkOiBCb2FyZEdyaWQsXG4gIHNoYXBlOiBQb2x5b21pbm9TaGFwZSxcbiAgZmxvYXRSOiBudW1iZXIsXG4gIGZsb2F0QzogbnVtYmVyLFxuICBvdXQ6IENlbGxDb29yZCxcbiAgbWF4UmFkaXVzID0gMC42OCxcbik6IGJvb2xlYW4ge1xuICBjb25zdCBiYXNlUiA9IE1hdGgucm91bmQoZmxvYXRSKTtcbiAgY29uc3QgYmFzZUMgPSBNYXRoLnJvdW5kKGZsb2F0Qyk7XG4gIGlmIChjYW5QbGFjZVNoYXBlKGdyaWQsIHNoYXBlLCBiYXNlUiwgYmFzZUMpKSB7XG4gICAgb3V0LnIgPSBiYXNlUjtcbiAgICBvdXQuYyA9IGJhc2VDO1xuICAgIHJldHVybiB0cnVlO1xuICB9XG5cbiAgbGV0IGJlc3RSID0gLTE7XG4gIGxldCBiZXN0QyA9IC0xO1xuICBsZXQgYmVzdERpc3RTcSA9IG1heFJhZGl1cyAqIG1heFJhZGl1cztcblxuICBmb3IgKGxldCBkciA9IC0xOyBkciA8PSAxOyBkcisrKSB7XG4gICAgZm9yIChsZXQgZGMgPSAtMTsgZGMgPD0gMTsgZGMrKykge1xuICAgICAgaWYgKGRyID09PSAwICYmIGRjID09PSAwKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IHIgPSBiYXNlUiArIGRyO1xuICAgICAgY29uc3QgYyA9IGJhc2VDICsgZGM7XG4gICAgICBjb25zdCBkaXN0U3EgPSAociAtIGZsb2F0UikgKiAociAtIGZsb2F0UikgKyAoYyAtIGZsb2F0QykgKiAoYyAtIGZsb2F0Qyk7XG4gICAgICBpZiAoZGlzdFNxIDwgYmVzdERpc3RTcSAmJiBjYW5QbGFjZVNoYXBlKGdyaWQsIHNoYXBlLCByLCBjKSkge1xuICAgICAgICBiZXN0RGlzdFNxID0gZGlzdFNxO1xuICAgICAgICBiZXN0UiA9IHI7XG4gICAgICAgIGJlc3RDID0gYztcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBpZiAoYmVzdFIgPj0gMCkge1xuICAgIG91dC5yID0gYmVzdFI7XG4gICAgb3V0LmMgPSBiZXN0QztcbiAgICByZXR1cm4gdHJ1ZTtcbiAgfVxuICByZXR1cm4gZmFsc2U7XG59XG5cbi8qKlxuICogRmluZHMgdGhlIG5lYXJlc3QgdmFsaWQgZ3JpZCBvcmlnaW4gdG8gZmxvYXRpbmctcG9pbnQgKGZsb2F0UiwgZmxvYXRDKSB3aXRoaW4gYSBzbWFsbFxuICogbWFnbmV0aWMgc25hcCByYWRpdXMgc28gbnVkZ2luZyBhIGJsb2NrIG5lYXIgZWRnZXMgb3IgbmVpZ2hib3JzIG5ldmVyIGZsaWNrZXJzIG9mZi5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGZpbmRCZXN0VmFsaWRQbGFjZW1lbnQoXG4gIGdyaWQ6IEJvYXJkR3JpZCxcbiAgc2hhcGU6IFBvbHlvbWlub1NoYXBlLFxuICBmbG9hdFI6IG51bWJlcixcbiAgZmxvYXRDOiBudW1iZXIsXG4gIG1heFJhZGl1cyA9IDAuNjgsXG4pOiBDZWxsQ29vcmQgfCBudWxsIHtcbiAgY29uc3Qgb3V0OiBDZWxsQ29vcmQgPSB7IHI6IDAsIGM6IDAgfTtcbiAgcmV0dXJuIGZpbmRCZXN0VmFsaWRQbGFjZW1lbnRJbnRvKGdyaWQsIHNoYXBlLCBmbG9hdFIsIGZsb2F0Qywgb3V0LCBtYXhSYWRpdXMpID8gb3V0IDogbnVsbDtcbn1cblxuLyoqXG4gKiBQcmV2aWV3IHdoaWNoIHJvd3MgYW5kIGNvbHVtbnMgd291bGQgY29tcGxldGUgaWYgYHNoYXBlYCB3ZXJlIHBsYWNlZCBhdCAob3JpZ2luUm93LCBvcmlnaW5Db2wpLlxuICogWmVybyBwZXItY2FsbCBoZWFwIGFsbG9jYXRpb25zLlxuICovXG5leHBvcnQgZnVuY3Rpb24gcHJldmlld0NvbXBsZXRlZExpbmVzKFxuICBncmlkOiBCb2FyZEdyaWQsXG4gIHNoYXBlOiBQb2x5b21pbm9TaGFwZSxcbiAgb3JpZ2luUm93OiBudW1iZXIsXG4gIG9yaWdpbkNvbDogbnVtYmVyLFxuKTogeyByb3dzOiBudW1iZXJbXTsgY29sczogbnVtYmVyW10gfSB7XG4gIF9wbGFjZWRNYXNrLmZpbGwoMCk7XG4gIGZvciAobGV0IGkgPSAwOyBpIDwgc2hhcGUuY2VsbHMubGVuZ3RoOyBpKyspIHtcbiAgICBjb25zdCBjZWxsID0gc2hhcGUuY2VsbHNbaV07XG4gICAgY29uc3QgciA9IG9yaWdpblJvdyArIGNlbGwucjtcbiAgICBjb25zdCBjID0gb3JpZ2luQ29sICsgY2VsbC5jO1xuICAgIGlmIChyID49IDAgJiYgciA8IEdSSURfU0laRSAmJiBjID49IDAgJiYgYyA8IEdSSURfU0laRSkge1xuICAgICAgX3BsYWNlZE1hc2tbciAqIEdSSURfU0laRSArIGNdID0gMTtcbiAgICB9XG4gIH1cblxuICBfcHJldmlld1Jvd3MubGVuZ3RoID0gMDtcbiAgX3ByZXZpZXdDb2xzLmxlbmd0aCA9IDA7XG5cbiAgZm9yIChsZXQgciA9IDA7IHIgPCBHUklEX1NJWkU7IHIrKykge1xuICAgIGxldCBmdWxsID0gdHJ1ZTtcbiAgICBjb25zdCByb3dPZmYgPSByICogR1JJRF9TSVpFO1xuICAgIGZvciAobGV0IGMgPSAwOyBjIDwgR1JJRF9TSVpFOyBjKyspIHtcbiAgICAgIGlmIChncmlkW3JdW2NdID09PSBudWxsICYmIF9wbGFjZWRNYXNrW3Jvd09mZiArIGNdID09PSAwKSB7XG4gICAgICAgIGZ1bGwgPSBmYWxzZTtcbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG4gICAgfVxuICAgIGlmIChmdWxsKSBfcHJldmlld1Jvd3MucHVzaChyKTtcbiAgfVxuXG4gIGZvciAobGV0IGMgPSAwOyBjIDwgR1JJRF9TSVpFOyBjKyspIHtcbiAgICBsZXQgZnVsbCA9IHRydWU7XG4gICAgZm9yIChsZXQgciA9IDA7IHIgPCBHUklEX1NJWkU7IHIrKykge1xuICAgICAgaWYgKGdyaWRbcl1bY10gPT09IG51bGwgJiYgX3BsYWNlZE1hc2tbciAqIEdSSURfU0laRSArIGNdID09PSAwKSB7XG4gICAgICAgIGZ1bGwgPSBmYWxzZTtcbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG4gICAgfVxuICAgIGlmIChmdWxsKSBfcHJldmlld0NvbHMucHVzaChjKTtcbiAgfVxuXG4gIHJldHVybiB7IHJvd3M6IF9wcmV2aWV3Um93cywgY29sczogX3ByZXZpZXdDb2xzIH07XG59XG5cbi8qKlxuICogQ29tbWl0cyBhIHBpZWNlIG9udG8gdGhlIGdyaWQsIGRldGVjdHMgYW55IGZ1bGwgcm93cyBvciBjb2x1bW5zLCBjbGVhcnMgdGhlbSxcbiAqIGFuZCByZXR1cm5zIGV4YWN0IHBvaW50cyAoMSBibG9jayBibGFzdGVkID0gMSBwb2ludCkuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBjb21taXRQbGFjZW1lbnQoXG4gIGdyaWQ6IEJvYXJkR3JpZCxcbiAgc2hhcGU6IFBvbHlvbWlub1NoYXBlLFxuICBjb2xvcklkOiBXb29kQ29sb3JJZCxcbiAgb3JpZ2luUm93OiBudW1iZXIsXG4gIG9yaWdpbkNvbDogbnVtYmVyLFxuKTogUGxhY2VtZW50UmVzdWx0IHtcbiAgY29uc3QgcGxhY2VkQ2VsbHM6IENlbGxDb29yZFtdID0gW107XG4gIGZvciAobGV0IGkgPSAwOyBpIDwgc2hhcGUuY2VsbHMubGVuZ3RoOyBpKyspIHtcbiAgICBjb25zdCBjZWxsID0gc2hhcGUuY2VsbHNbaV07XG4gICAgY29uc3QgciA9IG9yaWdpblJvdyArIGNlbGwucjtcbiAgICBjb25zdCBjID0gb3JpZ2luQ29sICsgY2VsbC5jO1xuICAgIGdyaWRbcl1bY10gPSB7IGNvbG9ySWQgfTtcbiAgICBwbGFjZWRDZWxscy5wdXNoKHsgciwgYyB9KTtcbiAgfVxuXG4gIGNvbnN0IGNsZWFyZWRSb3dzOiBudW1iZXJbXSA9IFtdO1xuICBjb25zdCBjbGVhcmVkQ29sczogbnVtYmVyW10gPSBbXTtcblxuICBmb3IgKGxldCByID0gMDsgciA8IEdSSURfU0laRTsgcisrKSB7XG4gICAgbGV0IGZ1bGwgPSB0cnVlO1xuICAgIGNvbnN0IHJvdyA9IGdyaWRbcl07XG4gICAgZm9yIChsZXQgYyA9IDA7IGMgPCBHUklEX1NJWkU7IGMrKykge1xuICAgICAgaWYgKHJvd1tjXSA9PT0gbnVsbCkge1xuICAgICAgICBmdWxsID0gZmFsc2U7XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuICAgIH1cbiAgICBpZiAoZnVsbCkgY2xlYXJlZFJvd3MucHVzaChyKTtcbiAgfVxuXG4gIGZvciAobGV0IGMgPSAwOyBjIDwgR1JJRF9TSVpFOyBjKyspIHtcbiAgICBsZXQgZnVsbCA9IHRydWU7XG4gICAgZm9yIChsZXQgciA9IDA7IHIgPCBHUklEX1NJWkU7IHIrKykge1xuICAgICAgaWYgKGdyaWRbcl1bY10gPT09IG51bGwpIHtcbiAgICAgICAgZnVsbCA9IGZhbHNlO1xuICAgICAgICBicmVhaztcbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKGZ1bGwpIGNsZWFyZWRDb2xzLnB1c2goYyk7XG4gIH1cblxuICBjb25zdCBjbGVhcmVkQ2VsbHM6IEFycmF5PENlbGxDb29yZCAmIHsgY29sb3JJZDogV29vZENvbG9ySWQgfT4gPSBbXTtcbiAgaWYgKGNsZWFyZWRSb3dzLmxlbmd0aCA+IDAgfHwgY2xlYXJlZENvbHMubGVuZ3RoID4gMCkge1xuICAgIF9jbGVhck1hc2suZmlsbCgwKTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IGNsZWFyZWRSb3dzLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCByID0gY2xlYXJlZFJvd3NbaV07XG4gICAgICBjb25zdCByb3dPZmYgPSByICogR1JJRF9TSVpFO1xuICAgICAgY29uc3Qgcm93ID0gZ3JpZFtyXTtcbiAgICAgIGZvciAobGV0IGMgPSAwOyBjIDwgR1JJRF9TSVpFOyBjKyspIHtcbiAgICAgICAgY29uc3QgaWR4ID0gcm93T2ZmICsgYztcbiAgICAgICAgaWYgKF9jbGVhck1hc2tbaWR4XSA9PT0gMCkge1xuICAgICAgICAgIGNvbnN0IGNlbGwgPSByb3dbY107XG4gICAgICAgICAgaWYgKGNlbGwpIHtcbiAgICAgICAgICAgIF9jbGVhck1hc2tbaWR4XSA9IDE7XG4gICAgICAgICAgICBjbGVhcmVkQ2VsbHMucHVzaCh7IHIsIGMsIGNvbG9ySWQ6IGNlbGwuY29sb3JJZCB9KTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjbGVhcmVkQ29scy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgYyA9IGNsZWFyZWRDb2xzW2ldO1xuICAgICAgZm9yIChsZXQgciA9IDA7IHIgPCBHUklEX1NJWkU7IHIrKykge1xuICAgICAgICBjb25zdCBpZHggPSByICogR1JJRF9TSVpFICsgYztcbiAgICAgICAgaWYgKF9jbGVhck1hc2tbaWR4XSA9PT0gMCkge1xuICAgICAgICAgIGNvbnN0IGNlbGwgPSBncmlkW3JdW2NdO1xuICAgICAgICAgIGlmIChjZWxsKSB7XG4gICAgICAgICAgICBfY2xlYXJNYXNrW2lkeF0gPSAxO1xuICAgICAgICAgICAgY2xlYXJlZENlbGxzLnB1c2goeyByLCBjLCBjb2xvcklkOiBjZWxsLmNvbG9ySWQgfSk7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjbGVhcmVkQ2VsbHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IGNlbGwgPSBjbGVhcmVkQ2VsbHNbaV07XG4gICAgICBncmlkW2NlbGwucl1bY2VsbC5jXSA9IG51bGw7XG4gICAgfVxuICB9XG5cbiAgLy8gMSBibG9jayBibGFzdGVkID0gMSBwb2ludFxuICBjb25zdCBwb2ludHNFYXJuZWQgPSBjbGVhcmVkQ2VsbHMubGVuZ3RoO1xuXG4gIHJldHVybiB7XG4gICAgcGxhY2VkQ2VsbHMsXG4gICAgY2xlYXJlZFJvd3MsXG4gICAgY2xlYXJlZENvbHMsXG4gICAgY2xlYXJlZENlbGxzLFxuICAgIHBvaW50c0Vhcm5lZCxcbiAgfTtcbn1cblxuLyoqXG4gKiBTcGF3bnMgMyBuZXcgYmxvY2tzIGZvciB0aGUgYm90dG9tIHRyYXkgd2l0aCBwcm9ncmVzc2l2ZSBkaWZmaWN1bHR5LlxuICogVXNlcyBkaXN0aW5jdCBjb2xvcnMgYWNyb3NzIHRoZSAzIHNsb3RzIGZvciBjcmlzcCB2aXN1YWwgdmFyaWV0eS5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHNwYXduVHJheVBpZWNlcyhcbiAgZ3JpZDogQm9hcmRHcmlkLFxuICB0b3RhbENsZWFyczogbnVtYmVyLFxuICBybmc6ICgpID0+IG51bWJlciA9IE1hdGgucmFuZG9tLFxuKTogVHJheVBpZWNlW10ge1xuICBjb25zdCBwaWVjZXM6IFRyYXlQaWVjZVtdID0gW107XG5cbiAgZm9yIChsZXQgc2xvdCA9IDA7IHNsb3QgPCAzOyBzbG90KyspIHtcbiAgICBsZXQgc2hhcGUgPSBwaWNrV2VpZ2h0ZWRTaGFwZSh0b3RhbENsZWFycywgcm5nKTtcbiAgICAvLyBBdm9pZCBpZGVudGljYWwgc2hhcGVzIGFjcm9zcyBhbGwgMyBzbG90c1xuICAgIGxldCBndWFyZCA9IDA7XG4gICAgd2hpbGUgKGd1YXJkIDwgOCAmJiBwaWVjZXMuc29tZSgocCkgPT4gcC5zaGFwZS5pZCA9PT0gc2hhcGUuaWQpKSB7XG4gICAgICBzaGFwZSA9IHBpY2tXZWlnaHRlZFNoYXBlKHRvdGFsQ2xlYXJzLCBybmcpO1xuICAgICAgZ3VhcmQrKztcbiAgICB9XG5cbiAgICBjb25zdCBjb2xvcklkID0gcGlja1JhbmRvbUNvbG9yKHJuZyk7XG5cbiAgICBwaWVjZXMucHVzaCh7XG4gICAgICBzbG90SW5kZXg6IHNsb3QsXG4gICAgICBzaGFwZSxcbiAgICAgIGNvbG9ySWQsXG4gICAgICBwbGFjZWQ6IGZhbHNlLFxuICAgICAgZnJvemVuOiBmYWxzZSxcbiAgICB9KTtcbiAgfVxuXG4gIC8vIElmIHRoZSBib2FyZCBpcyByZWxhdGl2ZWx5IG9wZW4gKDwgNDQgY2VsbHMgb2NjdXBpZWQpIGFuZCBub25lIG9mIHRoZSAzIGZpdCxcbiAgLy8gdHJ5IGEgZmV3IHJlLXJvbGxzIG9uIHNsb3QgMSBzbyBmcmVzaCB0cmF5cyBmZWVsIGZhaXIgd2l0aG91dCBicmVha2luZyByZWFsIGdhbWUtb3Zlci5cbiAgaWYgKGNvdW50T2NjdXBpZWRDZWxscyhncmlkKSA8IDQ0ICYmICFoYXNBbnlWYWxpZE1vdmUoZ3JpZCwgcGllY2VzKSkge1xuICAgIGZvciAobGV0IGF0dGVtcHQgPSAwOyBhdHRlbXB0IDwgMTI7IGF0dGVtcHQrKykge1xuICAgICAgY29uc3QgY2FuZGlkYXRlID0gcGlja1dlaWdodGVkU2hhcGUoTWF0aC5tYXgoMCwgdG90YWxDbGVhcnMgLSAyKSwgcm5nKTtcbiAgICAgIGlmIChjYW5TaGFwZUZpdEFueXdoZXJlKGdyaWQsIGNhbmRpZGF0ZSkpIHtcbiAgICAgICAgcGllY2VzWzFdLnNoYXBlID0gY2FuZGlkYXRlO1xuICAgICAgICBicmVhaztcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICByZXR1cm4gcGllY2VzO1xufVxuIiwgImltcG9ydCB7XG4gIEdSSURfU0laRSxcbiAgY2FuUGxhY2VTaGFwZSxcbiAgY2xvbmVHcmlkLFxuICBjb21taXRQbGFjZW1lbnQsXG4gIGNvdW50T2NjdXBpZWRDZWxscyxcbiAgcHJldmlld0NvbXBsZXRlZExpbmVzLFxuICB0eXBlIEJvYXJkR3JpZCxcbn0gZnJvbSAnLi9ib2FyZExvZ2ljJztcbmltcG9ydCB7IEFMTF9TSEFQRVMsIHBpY2tSYW5kb21Db2xvciB9IGZyb20gJy4vc2hhcGVzJztcbmltcG9ydCB0eXBlIHtcbiAgQWRhcHRpdmVQaGFzZSxcbiAgQWRhcHRpdmVQcm9maWxlLFxuICBBZGFwdGl2ZVNuYXBzaG90LFxuICBDZWxsQ29vcmQsXG4gIFBvbHlvbWlub1NoYXBlLFxuICBUcmF5UGllY2UsXG59IGZyb20gJy4vdHlwZXMnO1xuXG5pbnRlcmZhY2UgU2hhcGVCb2FyZEV2YWwge1xuICBzaGFwZTogUG9seW9taW5vU2hhcGU7XG4gIHZhbGlkQ291bnQ6IG51bWJlcjtcbiAgbWF4TGluZXNDbGVhcmVkOiBudW1iZXI7XG4gIGJlc3RDbGVhclBvczogQ2VsbENvb3JkIHwgbnVsbDtcbiAgYmVzdENsZWFyU2NvcmU6IG51bWJlcjtcbiAgYmVzdFNldHVwUG9zOiBDZWxsQ29vcmQgfCBudWxsO1xuICBiZXN0U2V0dXBTY29yZTogbnVtYmVyO1xufVxuXG5jb25zdCBQUk9CRV9TSEFQRV9JRFMgPSBuZXcgU2V0KFtcbiAgJ3NxXzJ4MicsXG4gICdiYXIzX2gnLFxuICAnYmFyM192JyxcbiAgJ2JhcjRfaCcsXG4gICdiYXI0X3YnLFxuICAnTF8wJyxcbiAgJ1RfMCcsXG4gICdzcV8zeDMnLFxuXSk7XG5cbmNvbnN0IE9QRU5JTkdfRVhDTFVERURfSURTID0gbmV3IFNldChbXG4gICdzcV8zeDMnLFxuICAnV19zdGFpcicsXG4gICdwbHVzXzUnLFxuICAnVV8wJyxcbiAgJ1VfMTgwJyxcbiAgJ1RfYmlnJyxcbiAgJ2JpZ0xfdGwnLFxuICAnYmlnTF90cicsXG4gICdiaWdMX2JsJyxcbiAgJ2JpZ0xfYnInLFxuXSk7XG5cbmNvbnN0IERPUEFNSU5FX1dBVkUgPSBbLTAuMDQsIDAuMDUsIDAuMDksIC0wLjEwXSBhcyBjb25zdDtcblxuZnVuY3Rpb24gY2xhbXAodjogbnVtYmVyLCBsbzogbnVtYmVyLCBoaTogbnVtYmVyKTogbnVtYmVyIHtcbiAgcmV0dXJuIHYgPCBsbyA/IGxvIDogdiA+IGhpID8gaGkgOiB2O1xufVxuXG4vLyBSZXVzYWJsZSBzY3JhdGNoIGJ1ZmZlcnMgZm9yIHplcm8tYWxsb2NhdGlvbiByb3cvY29sIGZpbGwgY291bnRzIGR1cmluZyBib2FyZCBldmFsdWF0aW9uXG5jb25zdCBfcm93Q291bnRzID0gbmV3IEludDhBcnJheShHUklEX1NJWkUpO1xuY29uc3QgX2NvbENvdW50cyA9IG5ldyBJbnQ4QXJyYXkoR1JJRF9TSVpFKTtcblxuLyoqXG4gKiBFdmFsdWF0ZXMgZXZlcnkgc2hhcGUgaW4gQUxMX1NIQVBFUyBhZ2FpbnN0IHRoZSBjdXJyZW50IDh4OCBib2FyZC5cbiAqIFJ1bnMgaW4gPCAwLjI1bXMgYW5kIGZpbmRzIGV4YWN0IGxpbmUtY2xlYXJpbmcgZml0cyBhcyB3ZWxsIGFzIGNsZWFuIHNldHVwIGZpdHMuXG4gKi9cbmZ1bmN0aW9uIGV2YWx1YXRlU2hhcGVzT25HcmlkKGdyaWQ6IEJvYXJkR3JpZCk6IFNoYXBlQm9hcmRFdmFsW10ge1xuICAvLyBQcmVjb21wdXRlIGN1cnJlbnQgcm93IGFuZCBjb2x1bW4gZmlsbCBjb3VudHMgZm9yIGZhc3Qgc2V0dXAgc2NvcmluZ1xuICBfcm93Q291bnRzLmZpbGwoMCk7XG4gIF9jb2xDb3VudHMuZmlsbCgwKTtcbiAgZm9yIChsZXQgciA9IDA7IHIgPCBHUklEX1NJWkU7IHIrKykge1xuICAgIGNvbnN0IHJvdyA9IGdyaWRbcl07XG4gICAgZm9yIChsZXQgYyA9IDA7IGMgPCBHUklEX1NJWkU7IGMrKykge1xuICAgICAgaWYgKHJvd1tjXSAhPT0gbnVsbCkge1xuICAgICAgICBfcm93Q291bnRzW3JdKys7XG4gICAgICAgIF9jb2xDb3VudHNbY10rKztcbiAgICAgIH1cbiAgICB9XG4gIH1cbiAgY29uc3Qgcm93Q291bnRzID0gX3Jvd0NvdW50cztcbiAgY29uc3QgY29sQ291bnRzID0gX2NvbENvdW50cztcblxuICBjb25zdCBldmFsczogU2hhcGVCb2FyZEV2YWxbXSA9IFtdO1xuXG4gIGZvciAobGV0IHNJZHggPSAwOyBzSWR4IDwgQUxMX1NIQVBFUy5sZW5ndGg7IHNJZHgrKykge1xuICAgIGNvbnN0IHNoYXBlID0gQUxMX1NIQVBFU1tzSWR4XTtcbiAgICBjb25zdCBtYXhSID0gR1JJRF9TSVpFIC0gc2hhcGUucm93cztcbiAgICBjb25zdCBtYXhDID0gR1JJRF9TSVpFIC0gc2hhcGUuY29scztcblxuICAgIGxldCB2YWxpZENvdW50ID0gMDtcbiAgICBsZXQgbWF4TGluZXNDbGVhcmVkID0gMDtcbiAgICBsZXQgYmVzdENsZWFyUG9zOiBDZWxsQ29vcmQgfCBudWxsID0gbnVsbDtcbiAgICBsZXQgYmVzdENsZWFyU2NvcmUgPSAtMWU5O1xuICAgIGxldCBiZXN0U2V0dXBQb3M6IENlbGxDb29yZCB8IG51bGwgPSBudWxsO1xuICAgIGxldCBiZXN0U2V0dXBTY29yZSA9IC0xZTk7XG5cbiAgICBmb3IgKGxldCByID0gMDsgciA8PSBtYXhSOyByKyspIHtcbiAgICAgIGZvciAobGV0IGMgPSAwOyBjIDw9IG1heEM7IGMrKykge1xuICAgICAgICBpZiAoIWNhblBsYWNlU2hhcGUoZ3JpZCwgc2hhcGUsIHIsIGMpKSBjb250aW51ZTtcbiAgICAgICAgdmFsaWRDb3VudCsrO1xuXG4gICAgICAgIGNvbnN0IHByZXZpZXcgPSBwcmV2aWV3Q29tcGxldGVkTGluZXMoZ3JpZCwgc2hhcGUsIHIsIGMpO1xuICAgICAgICBjb25zdCBsaW5lcyA9IHByZXZpZXcucm93cy5sZW5ndGggKyBwcmV2aWV3LmNvbHMubGVuZ3RoO1xuXG4gICAgICAgIC8vIENvbXB1dGUgaG93IHdlbGwgdGhpcyBwbGFjZW1lbnQgYWxpZ25zIHdpdGggZXhpc3RpbmcgZmlsbGVkIHJvd3MvY29scyBhbmQgYm9yZGVyc1xuICAgICAgICBsZXQgbGluZUFmZmluaXR5ID0gMDtcbiAgICAgICAgbGV0IGFkamFjZW50TmVpZ2hib3JzID0gMDtcbiAgICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBzaGFwZS5jZWxscy5sZW5ndGg7IGkrKykge1xuICAgICAgICAgIGNvbnN0IGNyID0gciArIHNoYXBlLmNlbGxzW2ldLnI7XG4gICAgICAgICAgY29uc3QgY2MgPSBjICsgc2hhcGUuY2VsbHNbaV0uYztcbiAgICAgICAgICBjb25zdCByRmlsbCA9IHJvd0NvdW50c1tjcl07XG4gICAgICAgICAgY29uc3QgY0ZpbGwgPSBjb2xDb3VudHNbY2NdO1xuICAgICAgICAgIGlmIChyRmlsbCA+PSA0KSBsaW5lQWZmaW5pdHkgKz0gKHJGaWxsIC0gMykgKiAyLjI7XG4gICAgICAgICAgaWYgKGNGaWxsID49IDQpIGxpbmVBZmZpbml0eSArPSAoY0ZpbGwgLSAzKSAqIDIuMjtcbiAgICAgICAgICAvLyBDb3VudCBvcnRob2dvbmFsIG5laWdoYm9ycyAob2NjdXBpZWQgb3IgYm9hcmQgZWRnZSkgdG8gcHJlZmVyIHNudWcsIG5vbi1mcmFnbWVudGluZyBmaXRzXG4gICAgICAgICAgaWYgKGNyID09PSAwIHx8IGdyaWRbY3IgLSAxXVtjY10gIT09IG51bGwpIGFkamFjZW50TmVpZ2hib3JzKys7XG4gICAgICAgICAgaWYgKGNyID09PSBHUklEX1NJWkUgLSAxIHx8IGdyaWRbY3IgKyAxXVtjY10gIT09IG51bGwpIGFkamFjZW50TmVpZ2hib3JzKys7XG4gICAgICAgICAgaWYgKGNjID09PSAwIHx8IGdyaWRbY3JdW2NjIC0gMV0gIT09IG51bGwpIGFkamFjZW50TmVpZ2hib3JzKys7XG4gICAgICAgICAgaWYgKGNjID09PSBHUklEX1NJWkUgLSAxIHx8IGdyaWRbY3JdW2NjICsgMV0gIT09IG51bGwpIGFkamFjZW50TmVpZ2hib3JzKys7XG4gICAgICAgIH1cblxuICAgICAgICBjb25zdCBzbnVnbmVzcyA9IGFkamFjZW50TmVpZ2hib3JzIC8gKHNoYXBlLmNlbGxzLmxlbmd0aCAqIDQpO1xuICAgICAgICBjb25zdCBzZXR1cFNjb3JlID0gbGluZUFmZmluaXR5ICsgc251Z25lc3MgKiA2ICsgc2hhcGUuY2VsbHMubGVuZ3RoICogMC40O1xuXG4gICAgICAgIGlmIChsaW5lcyA+IDApIHtcbiAgICAgICAgICBjb25zdCBjbGVhclNjb3JlID0gbGluZXMgKiA0MCArIHNldHVwU2NvcmU7XG4gICAgICAgICAgaWYgKGxpbmVzID4gbWF4TGluZXNDbGVhcmVkIHx8IChsaW5lcyA9PT0gbWF4TGluZXNDbGVhcmVkICYmIGNsZWFyU2NvcmUgPiBiZXN0Q2xlYXJTY29yZSkpIHtcbiAgICAgICAgICAgIG1heExpbmVzQ2xlYXJlZCA9IGxpbmVzO1xuICAgICAgICAgICAgYmVzdENsZWFyU2NvcmUgPSBjbGVhclNjb3JlO1xuICAgICAgICAgICAgYmVzdENsZWFyUG9zID0geyByLCBjIH07XG4gICAgICAgICAgfVxuICAgICAgICB9XG5cbiAgICAgICAgaWYgKHNldHVwU2NvcmUgPiBiZXN0U2V0dXBTY29yZSkge1xuICAgICAgICAgIGJlc3RTZXR1cFNjb3JlID0gc2V0dXBTY29yZTtcbiAgICAgICAgICBiZXN0U2V0dXBQb3MgPSB7IHIsIGMgfTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIGV2YWxzLnB1c2goe1xuICAgICAgc2hhcGUsXG4gICAgICB2YWxpZENvdW50LFxuICAgICAgbWF4TGluZXNDbGVhcmVkLFxuICAgICAgYmVzdENsZWFyUG9zLFxuICAgICAgYmVzdENsZWFyU2NvcmUsXG4gICAgICBiZXN0U2V0dXBQb3MsXG4gICAgICBiZXN0U2V0dXBTY29yZSxcbiAgICB9KTtcbiAgfVxuXG4gIHJldHVybiBldmFscztcbn1cblxuLyoqXG4gKiBQaWNrcyBvbmUgaXRlbSBmcm9tIGEgd2VpZ2h0ZWQgbGlzdCB1c2luZyBgcm5nYC5cbiAqL1xuZnVuY3Rpb24gcGlja1dlaWdodGVkPFQ+KFxuICBpdGVtczogQXJyYXk8eyBpdGVtOiBUOyB3ZWlnaHQ6IG51bWJlciB9PixcbiAgcm5nOiAoKSA9PiBudW1iZXIsXG4pOiBUIHwgbnVsbCB7XG4gIGxldCB0b3RhbCA9IDA7XG4gIGZvciAobGV0IGkgPSAwOyBpIDwgaXRlbXMubGVuZ3RoOyBpKyspIHtcbiAgICBpZiAoaXRlbXNbaV0ud2VpZ2h0ID4gMCkgdG90YWwgKz0gaXRlbXNbaV0ud2VpZ2h0O1xuICB9XG4gIGlmICh0b3RhbCA8PSAwKSByZXR1cm4gaXRlbXMubGVuZ3RoID4gMCA/IGl0ZW1zWzBdLml0ZW0gOiBudWxsO1xuXG4gIGxldCByb2xsID0gcm5nKCkgKiB0b3RhbDtcbiAgZm9yIChsZXQgaSA9IDA7IGkgPCBpdGVtcy5sZW5ndGg7IGkrKykge1xuICAgIGNvbnN0IHcgPSBpdGVtc1tpXS53ZWlnaHQ7XG4gICAgaWYgKHcgPD0gMCkgY29udGludWU7XG4gICAgcm9sbCAtPSB3O1xuICAgIGlmIChyb2xsIDw9IDApIHJldHVybiBpdGVtc1tpXS5pdGVtO1xuICB9XG4gIHJldHVybiBpdGVtc1tpdGVtcy5sZW5ndGggLSAxXS5pdGVtO1xufVxuXG4vKipcbiAqIEFkYXB0aXZlLCBkb3BhbWluZS1iYWxhbmNlZCBkaWZmaWN1bHR5IGFuZCBibG9jay1zcGF3bmluZyBkaXJlY3RvciBmb3IgQmxvY2sgQnVyc3QuXG4gKlxuICogQ29yZSBwaWxsYXJzOlxuICogMS4gU21vb3RoIG1lZGl1bS1wYWNlZCBlYXN5LXRvLWhhcmRlciBwcm9ncmVzc2lvbiBmcm9tIGdhbWUgc3RhcnQuXG4gKiAyLiBXaW4tc3RyZWFrIGVzY2FsYXRpb246IGNvbnNlY3V0aXZlIGNsZWFycyAmIGhpZ2ggYnVyc3QgZGVuc2l0eSByYW1wIHVwIHNoYXBlIGNvbXBsZXhpdHlcbiAqICAgIGFuZCByZWR1Y2UgZWFzeSBmcmVlYmllcy5cbiAqIDMuIExvc3MgJiBzdHJ1Z2dsZSByZWxpZWY6IGRyb3VnaHQsIGNyb3dkZWQvbmVhci1sb3NzIGJvYXJkcywgYW5kIGNvbnNlY3V0aXZlIHF1aWNrIGxvc3Nlc1xuICogICAgdHJpZ2dlciBib2FyZC1hd2FyZSBleGFjdC1maXQgYWRqdXN0bWVudHMgdGhhdCBmaXQgY2xlYW5seSBhbmQgc2V0IHVwIHNhdGlzZnlpbmcgY2xlYXJzLlxuICogNC4gSHVtYW4gZG9wYW1pbmUgZmxvdyBwYWNpbmc6IHNhd3Rvb3RoIHRlbnNpb24tcGVhay1wYXlvZmYgd2F2ZXMsIHZhcmlhYmxlLXJhdGlvIGNvbWViYWNrXG4gKiAgICBtb21lbnRzLCBhbmQgcGxheWFibGUtdHJheSBmYWlybmVzcyB3aXRob3V0IHJlbW92aW5nIHJlYWwgR2FtZSBPdmVyIHN0YWtlcy5cbiAqL1xuZXhwb3J0IGNsYXNzIERpZmZpY3VsdHlEaXJlY3RvciB7XG4gIC8vIFBlci1ydW4gdGVsZW1ldHJ5XG4gIHByaXZhdGUgdHJheXNTcGF3bmVkID0gMDtcbiAgcHJpdmF0ZSBwbGFjZW1lbnRzID0gMDtcbiAgcHJpdmF0ZSB0b3RhbENsZWFycyA9IDA7XG4gIHByaXZhdGUgdG90YWxMaW5lc0NsZWFyZWQgPSAwO1xuICBwcml2YXRlIHdpblN0cmVhayA9IDA7XG4gIHByaXZhdGUgYmVzdFdpblN0cmVhayA9IDA7XG4gIHByaXZhdGUgbW92ZXNXaXRob3V0Q2xlYXIgPSAwO1xuICBwcml2YXRlIHRyYXlzV2l0aG91dENsZWFyID0gMDtcbiAgcHJpdmF0ZSByZWNlbnRDbGVhcnM6IG51bWJlcltdID0gW107IC8vIHJvbGxpbmcgd2luZG93IG9mIGxhc3QgNiBwbGFjZW1lbnRzICgxID0gY2xlYXIsIDAgPSBub25lKVxuICBwcml2YXRlIHJlbGllZkNvb2xkb3duID0gMDtcbiAgcHJpdmF0ZSBkb3RDb29sZG93biA9IDA7XG5cbiAgLy8gQ3Jvc3MtcnVuIGFkYXB0aXZlIG1lbW9yeVxuICBwcml2YXRlIGNvbnNlY3V0aXZlTG9zc2VzID0gMDtcbiAgcHJpdmF0ZSByZWNlbnRBdmdDbGVhcnMgPSA2O1xuXG4gIHB1YmxpYyBoeWRyYXRlUHJvZmlsZShwcm9maWxlOiBQYXJ0aWFsPEFkYXB0aXZlUHJvZmlsZT4gfCBudWxsIHwgdW5kZWZpbmVkKTogdm9pZCB7XG4gICAgaWYgKCFwcm9maWxlKSByZXR1cm47XG4gICAgaWYgKHR5cGVvZiBwcm9maWxlLmNvbnNlY3V0aXZlTG9zc2VzID09PSAnbnVtYmVyJyAmJiBOdW1iZXIuaXNGaW5pdGUocHJvZmlsZS5jb25zZWN1dGl2ZUxvc3NlcykpIHtcbiAgICAgIHRoaXMuY29uc2VjdXRpdmVMb3NzZXMgPSBjbGFtcChNYXRoLmZsb29yKHByb2ZpbGUuY29uc2VjdXRpdmVMb3NzZXMpLCAwLCA0KTtcbiAgICB9XG4gICAgaWYgKHR5cGVvZiBwcm9maWxlLnJlY2VudEF2Z0NsZWFycyA9PT0gJ251bWJlcicgJiYgTnVtYmVyLmlzRmluaXRlKHByb2ZpbGUucmVjZW50QXZnQ2xlYXJzKSkge1xuICAgICAgdGhpcy5yZWNlbnRBdmdDbGVhcnMgPSBjbGFtcChwcm9maWxlLnJlY2VudEF2Z0NsZWFycywgMCwgNDApO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBleHBvcnRQcm9maWxlKCk6IEFkYXB0aXZlUHJvZmlsZSB7XG4gICAgcmV0dXJuIHtcbiAgICAgIGNvbnNlY3V0aXZlTG9zc2VzOiB0aGlzLmNvbnNlY3V0aXZlTG9zc2VzLFxuICAgICAgcmVjZW50QXZnQ2xlYXJzOiBOdW1iZXIodGhpcy5yZWNlbnRBdmdDbGVhcnMudG9GaXhlZCgyKSksXG4gICAgfTtcbiAgfVxuXG4gIHB1YmxpYyBvbk5ld0dhbWUoKTogdm9pZCB7XG4gICAgdGhpcy50cmF5c1NwYXduZWQgPSAwO1xuICAgIHRoaXMucGxhY2VtZW50cyA9IDA7XG4gICAgdGhpcy50b3RhbENsZWFycyA9IDA7XG4gICAgdGhpcy50b3RhbExpbmVzQ2xlYXJlZCA9IDA7XG4gICAgdGhpcy53aW5TdHJlYWsgPSAwO1xuICAgIHRoaXMuYmVzdFdpblN0cmVhayA9IDA7XG4gICAgdGhpcy5tb3Zlc1dpdGhvdXRDbGVhciA9IDA7XG4gICAgdGhpcy50cmF5c1dpdGhvdXRDbGVhciA9IDA7XG4gICAgdGhpcy5yZWNlbnRDbGVhcnMgPSBbXTtcbiAgICB0aGlzLnJlbGllZkNvb2xkb3duID0gMDtcbiAgICB0aGlzLmRvdENvb2xkb3duID0gMDtcbiAgfVxuXG4gIC8qKlxuICAgKiBDYWxsIGFmdGVyIGVhY2ggcGllY2UgcGxhY2VtZW50LiBSZXR1cm5zIHRydWUgaWYgY3Jvc3MtcnVuIHByb2ZpbGUgY2hhbmdlZCBhbmQgc2hvdWxkIGJlIHNhdmVkLlxuICAgKi9cbiAgcHVibGljIG9uUGxhY2VtZW50KGxpbmVzQ2xlYXJlZDogbnVtYmVyKTogYm9vbGVhbiB7XG4gICAgdGhpcy5wbGFjZW1lbnRzKys7XG4gICAgdGhpcy5yZWNlbnRDbGVhcnMucHVzaChsaW5lc0NsZWFyZWQgPiAwID8gMSA6IDApO1xuICAgIGlmICh0aGlzLnJlY2VudENsZWFycy5sZW5ndGggPiA2KSB7XG4gICAgICB0aGlzLnJlY2VudENsZWFycy5zaGlmdCgpO1xuICAgIH1cblxuICAgIGxldCBwcm9maWxlQ2hhbmdlZCA9IGZhbHNlO1xuXG4gICAgaWYgKGxpbmVzQ2xlYXJlZCA+IDApIHtcbiAgICAgIHRoaXMudG90YWxDbGVhcnMrKztcbiAgICAgIHRoaXMudG90YWxMaW5lc0NsZWFyZWQgKz0gbGluZXNDbGVhcmVkO1xuICAgICAgdGhpcy53aW5TdHJlYWsrKztcbiAgICAgIGlmICh0aGlzLndpblN0cmVhayA+IHRoaXMuYmVzdFdpblN0cmVhaykge1xuICAgICAgICB0aGlzLmJlc3RXaW5TdHJlYWsgPSB0aGlzLndpblN0cmVhaztcbiAgICAgIH1cbiAgICAgIHRoaXMubW92ZXNXaXRob3V0Q2xlYXIgPSAwO1xuICAgICAgdGhpcy50cmF5c1dpdGhvdXRDbGVhciA9IDA7XG5cbiAgICAgIC8vIE9uY2UgdGhlIHBsYXllciBoaXRzIGEgc3Ryb25nIGdyb292ZSwgY2xlYXIgdGhlIGNyb3NzLXJ1biBsb3NzIGN1c2hpb25cbiAgICAgIGlmICh0aGlzLmNvbnNlY3V0aXZlTG9zc2VzID4gMCAmJiAodGhpcy50b3RhbENsZWFycyA+PSA4IHx8IHRoaXMud2luU3RyZWFrID49IDMpKSB7XG4gICAgICAgIHRoaXMuY29uc2VjdXRpdmVMb3NzZXMgPSAwO1xuICAgICAgICBwcm9maWxlQ2hhbmdlZCA9IHRydWU7XG4gICAgICB9XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMud2luU3RyZWFrID0gMDtcbiAgICAgIHRoaXMubW92ZXNXaXRob3V0Q2xlYXIrKztcbiAgICB9XG5cbiAgICByZXR1cm4gcHJvZmlsZUNoYW5nZWQ7XG4gIH1cblxuICAvKipcbiAgICogQ2FsbCB3aGVuIGEgcnVuIGVuZHMgaW4gR2FtZSBPdmVyIHRvIHVwZGF0ZSBjcm9zcy1ydW4gbG9zcyByZWxpZWYgc3RhdGUuXG4gICAqL1xuICBwdWJsaWMgb25HYW1lT3ZlcigpOiBBZGFwdGl2ZVByb2ZpbGUge1xuICAgIHRoaXMucmVjZW50QXZnQ2xlYXJzID0gdGhpcy5yZWNlbnRBdmdDbGVhcnMgKiAwLjY1ICsgdGhpcy50b3RhbENsZWFycyAqIDAuMzU7XG5cbiAgICBpZiAodGhpcy50b3RhbENsZWFycyA8IDcpIHtcbiAgICAgIHRoaXMuY29uc2VjdXRpdmVMb3NzZXMgPSBjbGFtcCh0aGlzLmNvbnNlY3V0aXZlTG9zc2VzICsgMSwgMCwgNCk7XG4gICAgfSBlbHNlIGlmICh0aGlzLnRvdGFsQ2xlYXJzID49IDEwKSB7XG4gICAgICB0aGlzLmNvbnNlY3V0aXZlTG9zc2VzID0gMDtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5jb25zZWN1dGl2ZUxvc3NlcyA9IE1hdGgubWF4KDAsIHRoaXMuY29uc2VjdXRpdmVMb3NzZXMgLSAxKTtcbiAgICB9XG5cbiAgICByZXR1cm4gdGhpcy5leHBvcnRQcm9maWxlKCk7XG4gIH1cblxuICAvKipcbiAgICogQ29tcHV0ZXMgdGhlIGxpdmUgYWRhcHRpdmUgZGlmZmljdWx0eSBzbmFwc2hvdCBmcm9tIGN1cnJlbnQgcnVuIHN0YXRlIGFuZCBvcHRpb25hbCBncmlkLlxuICAgKi9cbiAgcHVibGljIGdldFNuYXBzaG90KGdyaWQ/OiBCb2FyZEdyaWQpOiBBZGFwdGl2ZVNuYXBzaG90IHtcbiAgICBjb25zdCBvY2N1cGllZCA9IGdyaWQgPyBjb3VudE9jY3VwaWVkQ2VsbHMoZ3JpZCkgOiAwO1xuICAgIGNvbnN0IG9jY3VwYW5jeVJhdGlvID0gb2NjdXBpZWQgLyAoR1JJRF9TSVpFICogR1JJRF9TSVpFKTtcblxuICAgIC8vIDEuIFNtb290aCBFYXN5LXRvLUhhcmRlciBCYXNlbGluZSBQcm9ncmVzc2lvbiAobWVkaXVtIHBhY2UpXG4gICAgLy8gUmVhY2hlcyB+MC4zNSBhcm91bmQgdHJheSA2IC8gNSBjbGVhcnMsIH4wLjYyIGFyb3VuZCB0cmF5IDEyIC8gMTAgY2xlYXJzLCBhc3ltcHRvdGVzIH4wLjg2XG4gICAgY29uc3QgbGluZWFyUHJvZ3Jlc3MgPSB0aGlzLnRyYXlzU3Bhd25lZCAqIDAuMDMyICsgdGhpcy50b3RhbENsZWFycyAqIDAuMDI4O1xuICAgIGNvbnN0IGJhc2VEaWZmaWN1bHR5ID0gY2xhbXAoMC4wNSArIDAuODIgKiAoMSAtIE1hdGguZXhwKC1saW5lYXJQcm9ncmVzcyAqIDEuMzUpKSwgMC4wNSwgMC44Nyk7XG5cbiAgICAvLyAyLiBXaW4tU3RyZWFrIEVzY2FsYXRpb24gUHJlc3N1cmVcbiAgICBsZXQgc3RyZWFrUHJlc3N1cmUgPSAwO1xuICAgIGlmICh0aGlzLndpblN0cmVhayA9PT0gMSkge1xuICAgICAgc3RyZWFrUHJlc3N1cmUgKz0gMC4wMztcbiAgICB9IGVsc2UgaWYgKHRoaXMud2luU3RyZWFrID09PSAyKSB7XG4gICAgICBzdHJlYWtQcmVzc3VyZSArPSAwLjEyO1xuICAgIH0gZWxzZSBpZiAodGhpcy53aW5TdHJlYWsgPT09IDMpIHtcbiAgICAgIHN0cmVha1ByZXNzdXJlICs9IDAuMjI7XG4gICAgfSBlbHNlIGlmICh0aGlzLndpblN0cmVhayA+PSA0KSB7XG4gICAgICBzdHJlYWtQcmVzc3VyZSArPSAwLjMxICsgTWF0aC5taW4oMC4xMiwgKHRoaXMud2luU3RyZWFrIC0gNCkgKiAwLjA0KTtcbiAgICB9XG5cbiAgICBjb25zdCByZWNlbnRDbGVhckNvdW50ID0gdGhpcy5yZWNlbnRDbGVhcnMucmVkdWNlKChhY2MsIHYpID0+IGFjYyArIHYsIDApO1xuICAgIGlmIChyZWNlbnRDbGVhckNvdW50ID49IDMpIHtcbiAgICAgIHN0cmVha1ByZXNzdXJlICs9IChyZWNlbnRDbGVhckNvdW50IC0gMikgKiAwLjA0NTtcbiAgICB9XG4gICAgLy8gRG9taW5hdGluZyB3aXRoIGFuIG9wZW4gYm9hcmQgYWZ0ZXIgb3BlbmluZyAtPiByYWlzZSBjaGFsbGVuZ2VcbiAgICBpZiAodGhpcy50cmF5c1NwYXduZWQgPj0gMyAmJiBvY2N1cGFuY3lSYXRpbyA8IDAuMzAgJiYgcmVjZW50Q2xlYXJDb3VudCA+PSAyKSB7XG4gICAgICBzdHJlYWtQcmVzc3VyZSArPSAwLjA3O1xuICAgIH1cbiAgICBzdHJlYWtQcmVzc3VyZSA9IGNsYW1wKHN0cmVha1ByZXNzdXJlLCAwLCAwLjQ1KTtcblxuICAgIC8vIDMuIExvc3MgLyBTdHJ1Z2dsZSBSZWxpZWYgU3RyZW5ndGhcbiAgICBsZXQgcmVsaWVmUmF3ID0gMDtcblxuICAgIC8vIDNhLiBEcm91Z2h0IHJlbGllZiAoY29uc2VjdXRpdmUgcGxhY2VtZW50cyB3aXRob3V0IGFueSBsaW5lIGNsZWFyKVxuICAgIGlmICh0aGlzLm1vdmVzV2l0aG91dENsZWFyID49IDQpIHtcbiAgICAgIHJlbGllZlJhdyArPSBjbGFtcCgodGhpcy5tb3Zlc1dpdGhvdXRDbGVhciAtIDMpICogMC4xMiwgMCwgMC41Mik7XG4gICAgfVxuICAgIGlmICh0aGlzLnRyYXlzV2l0aG91dENsZWFyID49IDIpIHtcbiAgICAgIHJlbGllZlJhdyArPSAwLjE0O1xuICAgIH1cblxuICAgIC8vIDNiLiBDcm93ZGVkIC8gTmVhci1sb3NzIGJvYXJkIHJlbGllZlxuICAgIGlmIChvY2N1cGFuY3lSYXRpbyA+PSAwLjQ4KSB7XG4gICAgICByZWxpZWZSYXcgKz0gY2xhbXAoKG9jY3VwYW5jeVJhdGlvIC0gMC40OCkgKiAxLjY1LCAwLCAwLjQ1KTtcbiAgICB9XG4gICAgaWYgKG9jY3VwYW5jeVJhdGlvID49IDAuNjYpIHtcbiAgICAgIHJlbGllZlJhdyArPSBjbGFtcCgob2NjdXBhbmN5UmF0aW8gLSAwLjY2KSAqIDIuMiwgMCwgMC4zNSk7XG4gICAgfVxuXG4gICAgLy8gM2MuIExvdyBib2FyZCBtb2JpbGl0eSBwcm9iZSAob25seSB3aGVuIGdyaWQgaXMgcHJvdmlkZWQpXG4gICAgaWYgKGdyaWQgJiYgb2NjdXBpZWQgPj0gMjYpIHtcbiAgICAgIGxldCBmaXR0aW5nUHJvYmVzID0gMDtcbiAgICAgIGxldCB0b3RhbFByb2JlcyA9IDA7XG4gICAgICBmb3IgKGxldCBpID0gMDsgaSA8IEFMTF9TSEFQRVMubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgY29uc3QgcyA9IEFMTF9TSEFQRVNbaV07XG4gICAgICAgIGlmICghUFJPQkVfU0hBUEVfSURTLmhhcyhzLmlkKSkgY29udGludWU7XG4gICAgICAgIHRvdGFsUHJvYmVzKys7XG4gICAgICAgIGxldCBmaXRzID0gZmFsc2U7XG4gICAgICAgIGNvbnN0IG1heFIgPSBHUklEX1NJWkUgLSBzLnJvd3M7XG4gICAgICAgIGNvbnN0IG1heEMgPSBHUklEX1NJWkUgLSBzLmNvbHM7XG4gICAgICAgIG91dGVyOiBmb3IgKGxldCByID0gMDsgciA8PSBtYXhSOyByKyspIHtcbiAgICAgICAgICBmb3IgKGxldCBjID0gMDsgYyA8PSBtYXhDOyBjKyspIHtcbiAgICAgICAgICAgIGlmIChjYW5QbGFjZVNoYXBlKGdyaWQsIHMsIHIsIGMpKSB7XG4gICAgICAgICAgICAgIGZpdHMgPSB0cnVlO1xuICAgICAgICAgICAgICBicmVhayBvdXRlcjtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGZpdHMpIGZpdHRpbmdQcm9iZXMrKztcbiAgICAgIH1cbiAgICAgIGNvbnN0IG1vYmlsaXR5ID0gdG90YWxQcm9iZXMgPiAwID8gZml0dGluZ1Byb2JlcyAvIHRvdGFsUHJvYmVzIDogMTtcbiAgICAgIGlmIChtb2JpbGl0eSA8PSAwLjM1KSB7XG4gICAgICAgIHJlbGllZlJhdyArPSAoMC4zNSAtIG1vYmlsaXR5KSAqIDAuODU7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gM2QuIENyb3NzLXJ1biBjb25zZWN1dGl2ZSBsb3NzZXMgY3VzaGlvbiAoc3Ryb25nZXN0IGluIGVhcmx5LXRvLW1pZCB0cmF5cylcbiAgICBpZiAodGhpcy5jb25zZWN1dGl2ZUxvc3NlcyA+IDApIHtcbiAgICAgIGNvbnN0IGVhcmx5RmFjdG9yID0gY2xhbXAoMS4wIC0gdGhpcy50cmF5c1NwYXduZWQgKiAwLjA4LCAwLjM1LCAxLjApO1xuICAgICAgcmVsaWVmUmF3ICs9IHRoaXMuY29uc2VjdXRpdmVMb3NzZXMgKiAwLjEzICogZWFybHlGYWN0b3I7XG4gICAgfVxuXG4gICAgLy8gU3VwcHJlc3MgcmVsaWVmIGR1cmluZyBhY3RpdmUgd2luIHN0cmVha3MgdW5sZXNzIGJvYXJkIGlzIGNyaXRpY2FsbHkgcGFja2VkXG4gICAgaWYgKHRoaXMud2luU3RyZWFrID49IDIgJiYgb2NjdXBhbmN5UmF0aW8gPCAwLjcyKSB7XG4gICAgICByZWxpZWZSYXcgKj0gMC4yNTtcbiAgICB9XG5cbiAgICAvLyBNaWxkbHkgZGFtcGVuIGNvbnNlY3V0aXZlIHJlbGllZiB0cmF5cyB1bmxlc3MgYm9hcmQgaXMgaW4gaW1tZWRpYXRlIG5lYXItbG9zcyBkYW5nZXJcbiAgICBpZiAodGhpcy5yZWxpZWZDb29sZG93biA+IDAgJiYgb2NjdXBhbmN5UmF0aW8gPCAwLjY4KSB7XG4gICAgICByZWxpZWZSYXcgKj0gMC42NTtcbiAgICB9XG5cbiAgICBjb25zdCByZWxpZWZTdHJlbmd0aCA9IGNsYW1wKHJlbGllZlJhdywgMCwgMS4wKTtcblxuICAgIC8vIDQuIERvcGFtaW5lIFNhd3Rvb3RoIEZsb3cgV2F2ZSAoVGVuc2lvbiAtPiBQZWFrIC0+IFJlbGVhc2UpXG4gICAgbGV0IGZsb3dXYXZlID0gMDtcbiAgICBpZiAodGhpcy50cmF5c1NwYXduZWQgPj0gMikge1xuICAgICAgY29uc3Qgd2F2ZVZhbCA9IERPUEFNSU5FX1dBVkVbKHRoaXMudHJheXNTcGF3bmVkIC0gMikgJSBET1BBTUlORV9XQVZFLmxlbmd0aF07XG4gICAgICAvLyBEb24ndCBhZGQgYXJ0aWZpY2lhbCB0ZW5zaW9uIHNwaWtlcyB3aGVuIHBsYXllciBpcyBhbHJlYWR5IHN0cnVnZ2xpbmdcbiAgICAgIGZsb3dXYXZlID0gcmVsaWVmU3RyZW5ndGggPj0gMC40NSAmJiB3YXZlVmFsID4gMCA/IDAgOiB3YXZlVmFsO1xuICAgIH1cblxuICAgIC8vIDUuIEZpbmFsIEVmZmVjdGl2ZSBEaWZmaWN1bHR5XG4gICAgY29uc3QgZWZmZWN0aXZlRGlmZmljdWx0eSA9IGNsYW1wKFxuICAgICAgYmFzZURpZmZpY3VsdHkgKyBzdHJlYWtQcmVzc3VyZSAtIHJlbGllZlN0cmVuZ3RoICogMC41OCArIGZsb3dXYXZlLFxuICAgICAgMC4wMixcbiAgICAgIDEuMCxcbiAgICApO1xuXG4gICAgLy8gQ2xhc3NpZnkgY3VycmVudCBhZGFwdGl2ZSBwaGFzZVxuICAgIGxldCBwaGFzZTogQWRhcHRpdmVQaGFzZSA9ICdmbG93JztcbiAgICBpZiAodGhpcy50cmF5c1NwYXduZWQgPCAyICYmIHRoaXMuY29uc2VjdXRpdmVMb3NzZXMgPCAyKSB7XG4gICAgICBwaGFzZSA9ICdvcGVuaW5nJztcbiAgICB9IGVsc2UgaWYgKG9jY3VwYW5jeVJhdGlvID49IDAuNjQgJiYgcmVsaWVmU3RyZW5ndGggPj0gMC41Mikge1xuICAgICAgcGhhc2UgPSAnY2x1dGNoJztcbiAgICB9IGVsc2UgaWYgKHJlbGllZlN0cmVuZ3RoID49IDAuMzYpIHtcbiAgICAgIHBoYXNlID0gJ3JlbGllZic7XG4gICAgfSBlbHNlIGlmIChzdHJlYWtQcmVzc3VyZSA+PSAwLjE0KSB7XG4gICAgICBwaGFzZSA9ICdlc2NhbGF0aW9uJztcbiAgICB9XG5cbiAgICByZXR1cm4ge1xuICAgICAgZWZmZWN0aXZlRGlmZmljdWx0eTogTnVtYmVyKGVmZmVjdGl2ZURpZmZpY3VsdHkudG9GaXhlZCgzKSksXG4gICAgICBkaWZmaWN1bHR5TGV2ZWw6IE51bWJlcigoZWZmZWN0aXZlRGlmZmljdWx0eSAqIDE0KS50b0ZpeGVkKDEpKSxcbiAgICAgIHBoYXNlLFxuICAgICAgYmFzZURpZmZpY3VsdHk6IE51bWJlcihiYXNlRGlmZmljdWx0eS50b0ZpeGVkKDMpKSxcbiAgICAgIHN0cmVha1ByZXNzdXJlOiBOdW1iZXIoc3RyZWFrUHJlc3N1cmUudG9GaXhlZCgzKSksXG4gICAgICByZWxpZWZTdHJlbmd0aDogTnVtYmVyKHJlbGllZlN0cmVuZ3RoLnRvRml4ZWQoMykpLFxuICAgICAgZmxvd1dhdmU6IE51bWJlcihmbG93V2F2ZS50b0ZpeGVkKDMpKSxcbiAgICAgIHdpblN0cmVhazogdGhpcy53aW5TdHJlYWssXG4gICAgICBtb3Zlc1dpdGhvdXRDbGVhcjogdGhpcy5tb3Zlc1dpdGhvdXRDbGVhcixcbiAgICAgIGNvbnNlY3V0aXZlTG9zc2VzOiB0aGlzLmNvbnNlY3V0aXZlTG9zc2VzLFxuICAgICAgdHJheXNTcGF3bmVkOiB0aGlzLnRyYXlzU3Bhd25lZCxcbiAgICB9O1xuICB9XG5cbiAgLyoqXG4gICAqIFNwYXducyBhIDMtcGllY2UgdHJheSB1c2luZyBib2FyZC1hd2FyZSBleGFjdC1maXQgYW5hbHlzaXMsIHdpbi1zdHJlYWsgZXNjYWxhdGlvbixcbiAgICogc3RydWdnbGUvbG9zcyByZWxpZWYsIGFuZCBkb3BhbWluZSBmbG93IHBhY2luZy5cbiAgICovXG4gIHB1YmxpYyBzcGF3blRyYXkoZ3JpZDogQm9hcmRHcmlkLCBybmc6ICgpID0+IG51bWJlciA9IE1hdGgucmFuZG9tKTogVHJheVBpZWNlW10ge1xuICAgIGNvbnN0IHNuYXAgPSB0aGlzLmdldFNuYXBzaG90KGdyaWQpO1xuICAgIGNvbnN0IG9jY3VwaWVkID0gY291bnRPY2N1cGllZENlbGxzKGdyaWQpO1xuICAgIGNvbnN0IHdhdmVJbmRleCA9IHRoaXMudHJheXNTcGF3bmVkID49IDIgPyAodGhpcy50cmF5c1NwYXduZWQgLSAyKSAlIERPUEFNSU5FX1dBVkUubGVuZ3RoIDogLTE7XG4gICAgY29uc3QgaXNQYXlvZmZXYXZlID0gd2F2ZUluZGV4ID09PSAzICYmIHNuYXAucGhhc2UgIT09ICdlc2NhbGF0aW9uJztcblxuICAgIGNvbnN0IGNob3NlblNoYXBlczogUG9seW9taW5vU2hhcGVbXSA9IFtdO1xuICAgIGNvbnN0IHVzZWRJZHMgPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgICBsZXQgc2ltR3JpZCA9IGNsb25lR3JpZChncmlkKTtcblxuICAgIGNvbnN0IHBpY2tOZXh0U2xvdCA9IChzbG90SWR4OiBudW1iZXIpOiBQb2x5b21pbm9TaGFwZSA9PiB7XG4gICAgICBjb25zdCBldmFscyA9IGV2YWx1YXRlU2hhcGVzT25HcmlkKHNpbUdyaWQpO1xuICAgICAgY29uc3QgZml0dGluZyA9IGV2YWxzLmZpbHRlcigoZSkgPT4gZS52YWxpZENvdW50ID4gMCk7XG5cbiAgICAgIC8vIElmIG5vdGhpbmcgYXQgYWxsIGZpdHMgb24gc2ltR3JpZCwgZmFsbCBiYWNrIHRvIGEgZ2VuZXJhbCB3ZWlnaHRlZCBzaGFwZVxuICAgICAgaWYgKGZpdHRpbmcubGVuZ3RoID09PSAwKSB7XG4gICAgICAgIGNvbnN0IGZhbGxiYWNrID0gdGhpcy5waWNrR2VuZXJhbFNoYXBlKGV2YWxzLCBzbmFwLCB1c2VkSWRzLCBybmcpO1xuICAgICAgICByZXR1cm4gZmFsbGJhY2s7XG4gICAgICB9XG5cbiAgICAgIGxldCBzZWxlY3RlZEV2YWw6IFNoYXBlQm9hcmRFdmFsIHwgbnVsbCA9IG51bGw7XG5cbiAgICAgIGlmIChzbmFwLnBoYXNlID09PSAnY2x1dGNoJyB8fCBzbmFwLnBoYXNlID09PSAncmVsaWVmJykge1xuICAgICAgICBzZWxlY3RlZEV2YWwgPSB0aGlzLnBpY2tSZWxpZWZTbG90KGZpdHRpbmcsIHNuYXAsIHNsb3RJZHgsIHVzZWRJZHMsIHJuZyk7XG4gICAgICB9IGVsc2UgaWYgKHNuYXAucGhhc2UgPT09ICdlc2NhbGF0aW9uJykge1xuICAgICAgICBzZWxlY3RlZEV2YWwgPSB0aGlzLnBpY2tFc2NhbGF0aW9uU2xvdChldmFscywgZml0dGluZywgc25hcCwgc2xvdElkeCwgb2NjdXBpZWQsIHVzZWRJZHMsIHJuZyk7XG4gICAgICB9IGVsc2UgaWYgKHNuYXAucGhhc2UgPT09ICdvcGVuaW5nJykge1xuICAgICAgICBzZWxlY3RlZEV2YWwgPSB0aGlzLnBpY2tPcGVuaW5nU2xvdChmaXR0aW5nLCB0aGlzLnRyYXlzU3Bhd25lZCwgc2xvdElkeCwgdXNlZElkcywgcm5nKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHNlbGVjdGVkRXZhbCA9IHRoaXMucGlja0Zsb3dTbG90KGZpdHRpbmcsIHNuYXAsIHNsb3RJZHgsIGlzUGF5b2ZmV2F2ZSwgdXNlZElkcywgcm5nKTtcbiAgICAgIH1cblxuICAgICAgY29uc3QgZmluYWxFdmFsID0gc2VsZWN0ZWRFdmFsID8/IGZpdHRpbmdbTWF0aC5mbG9vcihybmcoKSAqIGZpdHRpbmcubGVuZ3RoKV07XG5cbiAgICAgIC8vIEFkdmFuY2Ugc2ltdWxhdGVkIGJvYXJkIHVzaW5nIHRoaXMgcGllY2UncyBiZXN0IHBsYWNlbWVudCBzbyBzdWJzZXF1ZW50IHNsb3RzXG4gICAgICAvLyBmb3JtIGEgZ2VudWluZSBwbGF5YWJsZSBtdWx0aS1waWVjZSBzZXF1ZW5jZSFcbiAgICAgIGNvbnN0IHNpbVBvcyA9IGZpbmFsRXZhbC5iZXN0Q2xlYXJQb3MgPz8gZmluYWxFdmFsLmJlc3RTZXR1cFBvcztcbiAgICAgIGlmIChzaW1Qb3MgJiYgY2FuUGxhY2VTaGFwZShzaW1HcmlkLCBmaW5hbEV2YWwuc2hhcGUsIHNpbVBvcy5yLCBzaW1Qb3MuYykpIHtcbiAgICAgICAgY29tbWl0UGxhY2VtZW50KHNpbUdyaWQsIGZpbmFsRXZhbC5zaGFwZSwgJ2dvbGQnLCBzaW1Qb3Muciwgc2ltUG9zLmMpO1xuICAgICAgfVxuXG4gICAgICByZXR1cm4gZmluYWxFdmFsLnNoYXBlO1xuICAgIH07XG5cbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDM7IGkrKykge1xuICAgICAgY29uc3Qgc2hhcGUgPSBwaWNrTmV4dFNsb3QoaSk7XG4gICAgICBjaG9zZW5TaGFwZXMucHVzaChzaGFwZSk7XG4gICAgICB1c2VkSWRzLmFkZChzaGFwZS5pZCk7XG4gICAgfVxuXG4gICAgLy8gQW50aS1mcnVzdHJhdGlvbiBQbGF5YWJpbGl0eSBDaGVjayBvbiB0aGUgUkVBTCBpbml0aWFsIGdyaWQ6XG4gICAgLy8gRW5zdXJlIGF0IGxlYXN0IDEgcGllY2UgaW4gdGhlIHRyYXkgY2FuIGJlIHBsYWNlZCByaWdodCBub3cgaWYgQU5ZIHNoYXBlIGZpdHMgb24gdGhlIHJlYWwgZ3JpZCxcbiAgICAvLyBleGNlcHQgZHVyaW5nIGhpZ2gtc3RyZWFrIGxhdGUtZ2FtZSBwcmVzc3VyZSBvbiBhIGNyaXRpY2FsbHkgamFtbWVkIGJvYXJkICg+PSA1MiBjZWxscykuXG4gICAgY29uc3QgYW55Rml0c0luaXRpYWwgPSBjaG9zZW5TaGFwZXMuc29tZSgocykgPT4ge1xuICAgICAgY29uc3QgbWF4UiA9IEdSSURfU0laRSAtIHMucm93cztcbiAgICAgIGNvbnN0IG1heEMgPSBHUklEX1NJWkUgLSBzLmNvbHM7XG4gICAgICBmb3IgKGxldCByID0gMDsgciA8PSBtYXhSOyByKyspIHtcbiAgICAgICAgZm9yIChsZXQgYyA9IDA7IGMgPD0gbWF4QzsgYysrKSB7XG4gICAgICAgICAgaWYgKGNhblBsYWNlU2hhcGUoZ3JpZCwgcywgciwgYykpIHJldHVybiB0cnVlO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgICByZXR1cm4gZmFsc2U7XG4gICAgfSk7XG5cbiAgICBjb25zdCBhbGxvd0Vhcm5lZERlYWRsb2NrID0gc25hcC5waGFzZSA9PT0gJ2VzY2FsYXRpb24nICYmIG9jY3VwaWVkID49IDUyO1xuICAgIGlmICghYW55Rml0c0luaXRpYWwgJiYgIWFsbG93RWFybmVkRGVhZGxvY2spIHtcbiAgICAgIGNvbnN0IHJlYWxFdmFscyA9IGV2YWx1YXRlU2hhcGVzT25HcmlkKGdyaWQpLmZpbHRlcigoZSkgPT4gZS52YWxpZENvdW50ID4gMCk7XG4gICAgICBpZiAocmVhbEV2YWxzLmxlbmd0aCA+IDApIHtcbiAgICAgICAgLy8gUHJlZmVyIGFuIGV4YWN0LWZpdCBwaWVjZSB0aGF0IGNsZWFycyBhIGxpbmUgb3IgZml0cyBzbnVnbHlcbiAgICAgICAgcmVhbEV2YWxzLnNvcnQoKGEsIGIpID0+IHtcbiAgICAgICAgICBpZiAoYi5tYXhMaW5lc0NsZWFyZWQgIT09IGEubWF4TGluZXNDbGVhcmVkKSByZXR1cm4gYi5tYXhMaW5lc0NsZWFyZWQgLSBhLm1heExpbmVzQ2xlYXJlZDtcbiAgICAgICAgICByZXR1cm4gYi5iZXN0U2V0dXBTY29yZSAtIGEuYmVzdFNldHVwU2NvcmU7XG4gICAgICAgIH0pO1xuICAgICAgICBjb25zdCByZXNjdWVQb29sID0gcmVhbEV2YWxzLnNsaWNlKDAsIE1hdGgubWluKDQsIHJlYWxFdmFscy5sZW5ndGgpKTtcbiAgICAgICAgY29uc3QgcmVzY3VlID0gcmVzY3VlUG9vbFtNYXRoLmZsb29yKHJuZygpICogcmVzY3VlUG9vbC5sZW5ndGgpXTtcbiAgICAgICAgY2hvc2VuU2hhcGVzWzFdID0gcmVzY3VlLnNoYXBlO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIFNodWZmbGUgdGhlIDMgY2hvc2VuIHNoYXBlcyBzbyB0aGUgZXhhY3QtZml0IC8gaGVybyBwaWVjZSBpc24ndCBhbHdheXMgaW4gc2xvdCAwXG4gICAgZm9yIChsZXQgaSA9IGNob3NlblNoYXBlcy5sZW5ndGggLSAxOyBpID4gMDsgaS0tKSB7XG4gICAgICBjb25zdCBqID0gTWF0aC5mbG9vcihybmcoKSAqIChpICsgMSkpO1xuICAgICAgY29uc3QgdG1wID0gY2hvc2VuU2hhcGVzW2ldO1xuICAgICAgY2hvc2VuU2hhcGVzW2ldID0gY2hvc2VuU2hhcGVzW2pdO1xuICAgICAgY2hvc2VuU2hhcGVzW2pdID0gdG1wO1xuICAgIH1cblxuICAgIC8vIFVwZGF0ZSB0cmF5LWxldmVsIGRpcmVjdG9yIGNvdW50ZXJzXG4gICAgdGhpcy50cmF5c1NwYXduZWQrKztcbiAgICBpZiAodGhpcy5tb3Zlc1dpdGhvdXRDbGVhciA+PSAzKSB7XG4gICAgICB0aGlzLnRyYXlzV2l0aG91dENsZWFyKys7XG4gICAgfVxuICAgIGlmIChzbmFwLnBoYXNlID09PSAnY2x1dGNoJyB8fCBzbmFwLnBoYXNlID09PSAncmVsaWVmJykge1xuICAgICAgdGhpcy5yZWxpZWZDb29sZG93biA9IDE7XG4gICAgfSBlbHNlIGlmICh0aGlzLnJlbGllZkNvb2xkb3duID4gMCkge1xuICAgICAgdGhpcy5yZWxpZWZDb29sZG93bi0tO1xuICAgIH1cblxuICAgIGlmIChjaG9zZW5TaGFwZXMuc29tZSgocykgPT4gcy5pZCA9PT0gJ2RvdF8xJykpIHtcbiAgICAgIHRoaXMuZG90Q29vbGRvd24gPSAyO1xuICAgIH0gZWxzZSBpZiAodGhpcy5kb3RDb29sZG93biA+IDApIHtcbiAgICAgIHRoaXMuZG90Q29vbGRvd24tLTtcbiAgICB9XG5cbiAgICByZXR1cm4gY2hvc2VuU2hhcGVzLm1hcCgoc2hhcGUsIHNsb3RJbmRleCkgPT4gKHtcbiAgICAgIHNsb3RJbmRleCxcbiAgICAgIHNoYXBlLFxuICAgICAgY29sb3JJZDogcGlja1JhbmRvbUNvbG9yKHJuZyksXG4gICAgICBwbGFjZWQ6IGZhbHNlLFxuICAgICAgZnJvemVuOiBmYWxzZSxcbiAgICB9KSk7XG4gIH1cblxuICAvKipcbiAgICogUmVsaWVmIC8gQ2x1dGNoIE1vZGU6XG4gICAqIEFuYWx5c2VzIHRoZSA4eDggYm9hcmQgdG8gb2ZmZXIgZXhhY3QtZml0IHBpZWNlcyB0aGF0IGNvbXBsZXRlIG5lYXItZnVsbCByb3dzL2NvbHNcbiAgICogb3IgY2xlYW5seSB1bmxvY2sgdGlnaHQgcG9ja2V0cyBmb3IgYSBzYXRpc2Z5aW5nIGNvbWViYWNrIGNsZWFyLlxuICAgKi9cbiAgcHJpdmF0ZSBwaWNrUmVsaWVmU2xvdChcbiAgICBmaXR0aW5nOiBTaGFwZUJvYXJkRXZhbFtdLFxuICAgIHNuYXA6IEFkYXB0aXZlU25hcHNob3QsXG4gICAgc2xvdElkeDogbnVtYmVyLFxuICAgIHVzZWRJZHM6IFNldDxzdHJpbmc+LFxuICAgIHJuZzogKCkgPT4gbnVtYmVyLFxuICApOiBTaGFwZUJvYXJkRXZhbCB7XG4gICAgY29uc3QgY2FuZGlkYXRlcyA9IGZpdHRpbmcuZmlsdGVyKChlKSA9PiAhdXNlZElkcy5oYXMoZS5zaGFwZS5pZCkpO1xuICAgIGNvbnN0IHBvb2wgPSBjYW5kaWRhdGVzLmxlbmd0aCA+IDAgPyBjYW5kaWRhdGVzIDogZml0dGluZztcblxuICAgIC8vIFNsb3QgMCAoYW5kIFNsb3QgMSBpbiBjbHV0Y2ggLyBzdHJvbmcgcmVsaWVmKTogaHVudCBmb3IgZXhhY3QgbGluZS1jbGVhcmluZyBmaXRzIVxuICAgIGNvbnN0IHdhbnRFeGFjdENsZWFyID0gc2xvdElkeCA9PT0gMCB8fCAoc2xvdElkeCA9PT0gMSAmJiBzbmFwLnJlbGllZlN0cmVuZ3RoID49IDAuNTgpO1xuICAgIGlmICh3YW50RXhhY3RDbGVhcikge1xuICAgICAgY29uc3QgY2xlYXJlcnMgPSBwb29sLmZpbHRlcigoZSkgPT4gZS5tYXhMaW5lc0NsZWFyZWQgPiAwKTtcbiAgICAgIGlmIChjbGVhcmVycy5sZW5ndGggPiAwKSB7XG4gICAgICAgIGNvbnN0IHdlaWdodGVkID0gY2xlYXJlcnMubWFwKChlKSA9PiB7XG4gICAgICAgICAgLy8gU3Ryb25nbHkgcmV3YXJkIG11bHRpLWxpbmUgY29tZWJhY2sgY2xlYXJzIChodWdlIGRvcGFtaW5lIGhpdCEpXG4gICAgICAgICAgbGV0IHcgPSAxMCArIGUubWF4TGluZXNDbGVhcmVkICogMjIgKyBNYXRoLm1heCgwLCBlLmJlc3RDbGVhclNjb3JlICogMC4wOCk7XG4gICAgICAgICAgLy8gUHJlZmVyIG5hdHVyYWwgMlx1MjAxMzQgY2VsbCBleGFjdCBmaXRzIG92ZXIgc3BhbW1pbmcgMXgxIGRvdCB1bmxlc3MgcmVsaWVmIGlzIGV4dHJlbWVcbiAgICAgICAgICBpZiAoZS5zaGFwZS5pZCA9PT0gJ2RvdF8xJykge1xuICAgICAgICAgICAgdyAqPSBzbmFwLnJlbGllZlN0cmVuZ3RoID49IDAuNzggPyAxLjAgOiB0aGlzLmRvdENvb2xkb3duID4gMCA/IDAuMTggOiAwLjQ1O1xuICAgICAgICAgIH0gZWxzZSBpZiAoZS5zaGFwZS5jZWxscy5sZW5ndGggPj0gMiAmJiBlLnNoYXBlLmNlbGxzLmxlbmd0aCA8PSA0KSB7XG4gICAgICAgICAgICB3ICo9IDEuMzU7XG4gICAgICAgICAgfVxuICAgICAgICAgIHJldHVybiB7IGl0ZW06IGUsIHdlaWdodDogdyB9O1xuICAgICAgICB9KTtcbiAgICAgICAgY29uc3QgcGlja2VkID0gcGlja1dlaWdodGVkKHdlaWdodGVkLCBybmcpO1xuICAgICAgICBpZiAocGlja2VkKSByZXR1cm4gcGlja2VkO1xuICAgICAgfVxuXG4gICAgICAvLyBObyBzaW5nbGUtcGllY2UgY2xlYXIgZXhpc3RzIHJpZ2h0IG5vdyAtPiBwaWNrIHRoZSBiZXN0IGV4YWN0IGdhcC1maWxsZXIgdGhhdCBhZHZhbmNlcyBuZWFyLWZ1bGwgbGluZXNcbiAgICAgIGNvbnN0IHNvcnRlZFNldHVwID0gWy4uLnBvb2xdLnNvcnQoKGEsIGIpID0+IGIuYmVzdFNldHVwU2NvcmUgLSBhLmJlc3RTZXR1cFNjb3JlKTtcbiAgICAgIGNvbnN0IHRvcFNldHVwID0gc29ydGVkU2V0dXAuc2xpY2UoMCwgTWF0aC5taW4oNiwgc29ydGVkU2V0dXAubGVuZ3RoKSk7XG4gICAgICBjb25zdCB3ZWlnaHRlZCA9IHRvcFNldHVwLm1hcCgoZSwgaWR4KSA9PiB7XG4gICAgICAgIGxldCB3ID0gKHRvcFNldHVwLmxlbmd0aCAtIGlkeCkgKiA0ICsgTWF0aC5tYXgoMSwgZS5iZXN0U2V0dXBTY29yZSAqIDAuMjUpO1xuICAgICAgICBpZiAoZS5zaGFwZS50aWVyID09PSAwKSB3ICo9IDEuNTtcbiAgICAgICAgaWYgKGUuc2hhcGUudGllciA9PT0gMikgdyAqPSAwLjI1O1xuICAgICAgICBpZiAoZS5zaGFwZS5pZCA9PT0gJ2RvdF8xJyAmJiB0aGlzLmRvdENvb2xkb3duID4gMCAmJiBzbmFwLnJlbGllZlN0cmVuZ3RoIDwgMC43NSkge1xuICAgICAgICAgIHcgKj0gMC4yNTtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4geyBpdGVtOiBlLCB3ZWlnaHQ6IHcgfTtcbiAgICAgIH0pO1xuICAgICAgY29uc3QgcGlja2VkID0gcGlja1dlaWdodGVkKHdlaWdodGVkLCBybmcpO1xuICAgICAgaWYgKHBpY2tlZCkgcmV0dXJuIHBpY2tlZDtcbiAgICB9XG5cbiAgICAvLyBDb21wYW5pb24gc2xvdDogZnJpZW5kbHksIGNsZWFuIHNoYXBlIG1hdGNoZWQgdG8gcmVkdWNlZCBkaWZmaWN1bHR5IHNvIHRoZSB0cmF5IGZlZWxzIG5hdHVyYWxcbiAgICByZXR1cm4gdGhpcy5waWNrRGlmZmljdWx0eU1hdGNoZWQocG9vbCwgTWF0aC5tYXgoMC4wNSwgc25hcC5lZmZlY3RpdmVEaWZmaWN1bHR5ICogMC43NSksIHJuZywgdHJ1ZSk7XG4gIH1cblxuICAvKipcbiAgICogV2luLVN0cmVhayBFc2NhbGF0aW9uIE1vZGU6XG4gICAqIFJhbXBzIHVwIGF3a3dhcmQsIGxhcmdlciBUaWVyIDEgJiBUaWVyIDIgc2hhcGVzIGFuZCByZWR1Y2VzIGVhc3kgZnJlZWJpZXNcbiAgICogc28gbWFpbnRhaW5pbmcgYSBob3QgYnVyc3Qgc3RyZWFrIGZlZWxzIGdlbnVpbmVseSBjaGFsbGVuZ2luZyBhbmQgZWFybmVkLlxuICAgKi9cbiAgcHJpdmF0ZSBwaWNrRXNjYWxhdGlvblNsb3QoXG4gICAgYWxsRXZhbHM6IFNoYXBlQm9hcmRFdmFsW10sXG4gICAgZml0dGluZzogU2hhcGVCb2FyZEV2YWxbXSxcbiAgICBzbmFwOiBBZGFwdGl2ZVNuYXBzaG90LFxuICAgIHNsb3RJZHg6IG51bWJlcixcbiAgICBvY2N1cGllZDogbnVtYmVyLFxuICAgIHVzZWRJZHM6IFNldDxzdHJpbmc+LFxuICAgIHJuZzogKCkgPT4gbnVtYmVyLFxuICApOiBTaGFwZUJvYXJkRXZhbCB7XG4gICAgLy8gT24gc2xvdCAyIHdoZW4gYm9hcmQgaXMgZmFpcmx5IG9wZW4sIG9jY2FzaW9uYWxseSBhbGxvdyBhIGNoYWxsZW5naW5nIHNoYXBlIGV2ZW4gaWYgdGlnaHRcbiAgICBjb25zdCBiYXNlUG9vbCA9IChzbG90SWR4ID09PSAyICYmIG9jY3VwaWVkIDwgMzYgPyBhbGxFdmFscyA6IGZpdHRpbmcpLmZpbHRlcihcbiAgICAgIChlKSA9PiAhdXNlZElkcy5oYXMoZS5zaGFwZS5pZCksXG4gICAgKTtcbiAgICBjb25zdCBwb29sID0gYmFzZVBvb2wubGVuZ3RoID4gMCA/IGJhc2VQb29sIDogZml0dGluZztcblxuICAgIGNvbnN0IHRhcmdldEF3a3dhcmQgPSBjbGFtcCgwLjQ1ICsgc25hcC5lZmZlY3RpdmVEaWZmaWN1bHR5ICogMC40OCArIHNuYXAuc3RyZWFrUHJlc3N1cmUgKiAwLjI1LCAwLjQ1LCAwLjk2KTtcblxuICAgIGNvbnN0IHdlaWdodGVkID0gcG9vbC5tYXAoKGUpID0+IHtcbiAgICAgIGNvbnN0IGRpc3QgPSBNYXRoLmFicyhlLnNoYXBlLmF3a3dhcmRuZXNzIC0gdGFyZ2V0QXdrd2FyZCk7XG4gICAgICBsZXQgdyA9IE1hdGguZXhwKC1kaXN0ICogZGlzdCAqIDUuNSk7XG5cbiAgICAgIC8vIFN0cm9uZ2x5IGJvb3N0IFRpZXIgMiBhbmQgYXdrd2FyZCBUaWVyIDEgZHVyaW5nIGhvdCBzdHJlYWtzXG4gICAgICBpZiAoZS5zaGFwZS50aWVyID09PSAyKSB3ICo9IDEuNTUgKyBzbmFwLnN0cmVha1ByZXNzdXJlICogMS40O1xuICAgICAgZWxzZSBpZiAoZS5zaGFwZS50aWVyID09PSAxKSB3ICo9IDEuMTU7XG4gICAgICBlbHNlIHcgKj0gMC4yODtcblxuICAgICAgLy8gU3VwcHJlc3MgZWFzeSBmcmVlYmllIDF4MSAvIDJ4MSBwaWVjZXMgb24gaG90IHN0cmVha3NcbiAgICAgIGlmIChlLnNoYXBlLmlkID09PSAnZG90XzEnKSB3ICo9IDAuMDQ7XG4gICAgICBlbHNlIGlmIChlLnNoYXBlLmNlbGxzLmxlbmd0aCA9PT0gMikgdyAqPSAwLjE4O1xuXG4gICAgICAvLyBSZWR1Y2Ugb2J2aW91cyB3aWRlLW9wZW4gaW5zdGFudC1jbGVhciBoYW5kb3V0cyBkdXJpbmcgaGlnaCB3aW4gc3RyZWFrc1xuICAgICAgaWYgKHNuYXAud2luU3RyZWFrID49IDMgJiYgZS5tYXhMaW5lc0NsZWFyZWQgPiAwICYmIGUudmFsaWRDb3VudCA+IDEwKSB7XG4gICAgICAgIHcgKj0gMC40MjtcbiAgICAgIH1cblxuICAgICAgLy8gU2xpZ2h0bHkgcHJlZmVyIHNoYXBlcyB3aXRoIHRpZ2h0ZXIgcGxhY2VtZW50IGNvdW50cyAoMi4uMTQgc3BvdHMpIGZvciBnZW51aW5lIHNwYXRpYWwgY2hhbGxlbmdlXG4gICAgICBpZiAoZS52YWxpZENvdW50ID49IDEgJiYgZS52YWxpZENvdW50IDw9IDE0KSB7XG4gICAgICAgIHcgKj0gMS4yNTtcbiAgICAgIH1cblxuICAgICAgcmV0dXJuIHsgaXRlbTogZSwgd2VpZ2h0OiBNYXRoLm1heCgwLjAwMSwgdykgfTtcbiAgICB9KTtcblxuICAgIHJldHVybiBwaWNrV2VpZ2h0ZWQod2VpZ2h0ZWQsIHJuZykgPz8gcG9vbFswXTtcbiAgfVxuXG4gIC8qKlxuICAgKiBPcGVuaW5nIE1vZGUgKFRyYXlzIDBcdTIwMTMxKTpcbiAgICogU21vb3RoLCBpbnZpdGluZyBzdGFydCB0aGF0IGF2b2lkcyBicnV0YWwgVGllciAyIHNoYXBlcyBhbmQgZ2l2ZXMgdGhlIHBsYXllclxuICAgKiBhIHF1aWNrLCBjbGVhbiBlYXJseSBjbGVhciBvbiBUcmF5IDEgdG8gc3BhcmsgaW1tZWRpYXRlIG1vbWVudHVtLlxuICAgKi9cbiAgcHJpdmF0ZSBwaWNrT3BlbmluZ1Nsb3QoXG4gICAgZml0dGluZzogU2hhcGVCb2FyZEV2YWxbXSxcbiAgICB0cmF5SWR4OiBudW1iZXIsXG4gICAgc2xvdElkeDogbnVtYmVyLFxuICAgIHVzZWRJZHM6IFNldDxzdHJpbmc+LFxuICAgIHJuZzogKCkgPT4gbnVtYmVyLFxuICApOiBTaGFwZUJvYXJkRXZhbCB7XG4gICAgbGV0IHBvb2wgPSBmaXR0aW5nLmZpbHRlcigoZSkgPT4gIXVzZWRJZHMuaGFzKGUuc2hhcGUuaWQpICYmICFPUEVOSU5HX0VYQ0xVREVEX0lEUy5oYXMoZS5zaGFwZS5pZCkpO1xuICAgIGlmIChwb29sLmxlbmd0aCA9PT0gMCkgcG9vbCA9IGZpdHRpbmc7XG5cbiAgICAvLyBPbiBUcmF5IDEsIHNsb3QgMDogZ2VudGx5IGJvb3N0IHNoYXBlcyB0aGF0IGNhbiBjb21wbGV0ZSBhIGxpbmUgb3IgY2xlYW5seSBhZHZhbmNlIFRyYXkgMCdzIHdvcmtcbiAgICBpZiAodHJheUlkeCA9PT0gMSAmJiBzbG90SWR4ID09PSAwKSB7XG4gICAgICBjb25zdCBjbGVhcmVycyA9IHBvb2wuZmlsdGVyKChlKSA9PiBlLm1heExpbmVzQ2xlYXJlZCA+IDAgJiYgZS5zaGFwZS5pZCAhPT0gJ2RvdF8xJyk7XG4gICAgICBpZiAoY2xlYXJlcnMubGVuZ3RoID4gMCAmJiBybmcoKSA8IDAuNzIpIHtcbiAgICAgICAgcmV0dXJuIGNsZWFyZXJzW01hdGguZmxvb3Iocm5nKCkgKiBjbGVhcmVycy5sZW5ndGgpXTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBTbW9vdGggb3BlbmluZyB0YXJnZXQgZGlmZmljdWx0eTogfjAuMjIgb24gdHJheSAwLCB+MC4zNCBvbiB0cmF5IDFcbiAgICBjb25zdCB0YXJnZXREaWZmID0gdHJheUlkeCA9PT0gMCA/IDAuMjIgOiAwLjM0O1xuICAgIHJldHVybiB0aGlzLnBpY2tEaWZmaWN1bHR5TWF0Y2hlZChwb29sLCB0YXJnZXREaWZmLCBybmcsIGZhbHNlKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBGbG93IE1vZGUgKEJhbGFuY2VkIE1lZGl1bSBQcm9ncmVzc2lvbiArIERvcGFtaW5lIFNhd3Rvb3RoIFdhdmUpOlxuICAgKiBNYXRjaGVzIGVmZmVjdGl2ZURpZmZpY3VsdHkgd2hpbGUgZGVsaXZlcmluZyBzdWJ0bGUgcGF5b2ZmIG9wcG9ydHVuaXRpZXMgb24gd2F2ZSBwaGFzZSAzLlxuICAgKi9cbiAgcHJpdmF0ZSBwaWNrRmxvd1Nsb3QoXG4gICAgZml0dGluZzogU2hhcGVCb2FyZEV2YWxbXSxcbiAgICBzbmFwOiBBZGFwdGl2ZVNuYXBzaG90LFxuICAgIHNsb3RJZHg6IG51bWJlcixcbiAgICBpc1BheW9mZldhdmU6IGJvb2xlYW4sXG4gICAgdXNlZElkczogU2V0PHN0cmluZz4sXG4gICAgcm5nOiAoKSA9PiBudW1iZXIsXG4gICk6IFNoYXBlQm9hcmRFdmFsIHtcbiAgICBjb25zdCBjYW5kaWRhdGVzID0gZml0dGluZy5maWx0ZXIoKGUpID0+ICF1c2VkSWRzLmhhcyhlLnNoYXBlLmlkKSk7XG4gICAgY29uc3QgcG9vbCA9IGNhbmRpZGF0ZXMubGVuZ3RoID4gMCA/IGNhbmRpZGF0ZXMgOiBmaXR0aW5nO1xuXG4gICAgLy8gRG9wYW1pbmUgcGF5b2ZmIHdpbmRvdzogb24gZXZlcnkgNHRoIHRyYXkncyBzbG90IDAsIGdlbnRseSBmYXZvciBhIHJld2FyZGluZyBjbGVhci9zZXR1cCBwaWVjZVxuICAgIGlmIChpc1BheW9mZldhdmUgJiYgc2xvdElkeCA9PT0gMCAmJiBybmcoKSA8IDAuNjIpIHtcbiAgICAgIGNvbnN0IGNsZWFyZXJzID0gcG9vbC5maWx0ZXIoKGUpID0+IGUubWF4TGluZXNDbGVhcmVkID4gMCAmJiBlLnNoYXBlLmlkICE9PSAnZG90XzEnKTtcbiAgICAgIGlmIChjbGVhcmVycy5sZW5ndGggPiAwKSB7XG4gICAgICAgIGNvbnN0IHdlaWdodGVkID0gY2xlYXJlcnMubWFwKChlKSA9PiAoe1xuICAgICAgICAgIGl0ZW06IGUsXG4gICAgICAgICAgd2VpZ2h0OiA1ICsgZS5tYXhMaW5lc0NsZWFyZWQgKiA4ICsgKDEgLSBNYXRoLmFicyhlLnNoYXBlLmF3a3dhcmRuZXNzIC0gc25hcC5lZmZlY3RpdmVEaWZmaWN1bHR5KSkgKiA2LFxuICAgICAgICB9KSk7XG4gICAgICAgIGNvbnN0IHBpY2tlZCA9IHBpY2tXZWlnaHRlZCh3ZWlnaHRlZCwgcm5nKTtcbiAgICAgICAgaWYgKHBpY2tlZCkgcmV0dXJuIHBpY2tlZDtcbiAgICAgIH1cbiAgICB9XG5cbiAgICByZXR1cm4gdGhpcy5waWNrRGlmZmljdWx0eU1hdGNoZWQocG9vbCwgc25hcC5lZmZlY3RpdmVEaWZmaWN1bHR5LCBybmcsIGZhbHNlKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBQaWNrcyBhIHNoYXBlIHdob3NlIGludHJpbnNpYyBhd2t3YXJkbmVzcy90aWVyIG1hdGNoZXMgYHRhcmdldERpZmZpY3VsdHkgXHUyMjA4IFswLCAxXWAuXG4gICAqL1xuICBwcml2YXRlIHBpY2tEaWZmaWN1bHR5TWF0Y2hlZChcbiAgICBwb29sOiBTaGFwZUJvYXJkRXZhbFtdLFxuICAgIHRhcmdldERpZmZpY3VsdHk6IG51bWJlcixcbiAgICBybmc6ICgpID0+IG51bWJlcixcbiAgICBwcmVmZXJIZWxwZnVsOiBib29sZWFuLFxuICApOiBTaGFwZUJvYXJkRXZhbCB7XG4gICAgY29uc3Qgd2VpZ2h0ZWQgPSBwb29sLm1hcCgoZSkgPT4ge1xuICAgICAgY29uc3QgZGlzdCA9IE1hdGguYWJzKGUuc2hhcGUuYXdrd2FyZG5lc3MgLSB0YXJnZXREaWZmaWN1bHR5KTtcbiAgICAgIC8vIEdhdXNzaWFuIGJlbGwgY2VudGVyZWQgb24gdGFyZ2V0RGlmZmljdWx0eSBzbyBkaWZmaWN1bHR5IHJhbXBzIHNtb290aGx5XG4gICAgICBsZXQgdyA9IE1hdGguZXhwKC1kaXN0ICogZGlzdCAqIDQuOCk7XG5cbiAgICAgIC8vIEtlZXAgMXgxIGRvdCByYXJlIHVubGVzcyBleHBsaWNpdGx5IG5lZWRlZFxuICAgICAgaWYgKGUuc2hhcGUuaWQgPT09ICdkb3RfMScpIHtcbiAgICAgICAgaWYgKHRoaXMuZG90Q29vbGRvd24gPiAwKSB3ICo9IDAuMTI7XG4gICAgICAgIGVsc2UgaWYgKHRhcmdldERpZmZpY3VsdHkgPiAwLjM1KSB3ICo9IDAuMjI7XG4gICAgICAgIGVsc2UgdyAqPSAwLjQ1O1xuICAgICAgfVxuXG4gICAgICBpZiAocHJlZmVySGVscGZ1bCkge1xuICAgICAgICBpZiAoZS5tYXhMaW5lc0NsZWFyZWQgPiAwKSB3ICo9IDEuNDU7XG4gICAgICAgIGlmIChlLmJlc3RTZXR1cFNjb3JlID4gOCkgdyAqPSAxLjI7XG4gICAgICB9XG5cbiAgICAgIHJldHVybiB7IGl0ZW06IGUsIHdlaWdodDogTWF0aC5tYXgoMC4wMDIsIHcpIH07XG4gICAgfSk7XG5cbiAgICByZXR1cm4gcGlja1dlaWdodGVkKHdlaWdodGVkLCBybmcpID8/IHBvb2xbMF07XG4gIH1cblxuICBwcml2YXRlIHBpY2tHZW5lcmFsU2hhcGUoXG4gICAgZXZhbHM6IFNoYXBlQm9hcmRFdmFsW10sXG4gICAgc25hcDogQWRhcHRpdmVTbmFwc2hvdCxcbiAgICB1c2VkSWRzOiBTZXQ8c3RyaW5nPixcbiAgICBybmc6ICgpID0+IG51bWJlcixcbiAgKTogUG9seW9taW5vU2hhcGUge1xuICAgIGNvbnN0IHBvb2wgPSBldmFscy5maWx0ZXIoKGUpID0+ICF1c2VkSWRzLmhhcyhlLnNoYXBlLmlkKSk7XG4gICAgcmV0dXJuIHRoaXMucGlja0RpZmZpY3VsdHlNYXRjaGVkKHBvb2wubGVuZ3RoID4gMCA/IHBvb2wgOiBldmFscywgc25hcC5lZmZlY3RpdmVEaWZmaWN1bHR5LCBybmcsIGZhbHNlKS5zaGFwZTtcbiAgfVxufVxuIiwgImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcbmltcG9ydCB7IEdMVEZMb2FkZXIgfSBmcm9tICd0aHJlZS9hZGRvbnMvbG9hZGVycy9HTFRGTG9hZGVyLmpzJztcbmltcG9ydCB7IG1lcmdlR2VvbWV0cmllcyB9IGZyb20gJ3RocmVlL2FkZG9ucy91dGlscy9CdWZmZXJHZW9tZXRyeVV0aWxzLmpzJztcbmltcG9ydCB7IEdSSURfU0laRSwgdHlwZSBCb2FyZEdyaWQgfSBmcm9tICcuL2JvYXJkTG9naWMnO1xuaW1wb3J0IHsgV09PRF9DT0xPUlMsIFdPT0RfQ09MT1JfSURTIH0gZnJvbSAnLi9zaGFwZXMnO1xuaW1wb3J0IHsgd2FybXVwU2hhZGVycyB9IGZyb20gJy4vc2hhZGVyV2FybXVwJztcbmltcG9ydCB0eXBlIHsgQ2VsbENvb3JkLCBQb2x5b21pbm9TaGFwZSwgUXVhbGl0eVRpZXIsIFRyYXlQaWVjZSwgV29vZENvbG9ySWQgfSBmcm9tICcuL3R5cGVzJztcbmltcG9ydCB7IEJsYXN0VmZ4U3lzdGVtIH0gZnJvbSAnLi92ZngnO1xuXG4vLyBCb2FyZCBsYXlvdXQgY29uc3RhbnRzIGluIHdvcmxkIHVuaXRzXG5leHBvcnQgY29uc3QgQk9BUkRfQ0VOVEVSX1ogPSAtMS40NTtcbmV4cG9ydCBjb25zdCBDRUxMX1NJWkUgPSAxLjA7XG5leHBvcnQgY29uc3QgQk9BUkRfRkxPT1JfWSA9IDAuMjg7XG5leHBvcnQgY29uc3QgVFJBWV9DRU5URVJfWiA9IDUuNDU7XG5leHBvcnQgY29uc3QgVFJBWV9TTE9UX1ggPSBbLTMuMTUsIDAuMCwgMy4xNV07XG5leHBvcnQgY29uc3QgVFJBWV9SRVNUX1NDQUxFID0gMC41NjtcbmV4cG9ydCBjb25zdCBEUkFHX0xJRlRfWSA9IDEuNTU7XG5leHBvcnQgY29uc3QgRFJBR19TQ0FMRSA9IDEuMDM7XG5cbmNvbnN0IFRPVEFMX0NFTExTID0gR1JJRF9TSVpFICogR1JJRF9TSVpFO1xuY29uc3QgTUFYX0NFTExTX1BFUl9QSUVDRSA9IDk7XG5cbmludGVyZmFjZSBUcmF5VmlzdWFsIHtcbiAgc2xvdEluZGV4OiBudW1iZXI7XG4gIGdyb3VwOiBUSFJFRS5Hcm91cDtcbiAgY3ViZXM6IFRIUkVFLk1lc2hbXTtcbiAgcGllY2U6IFRyYXlQaWVjZTtcbiAgcmVzdFBvczogVEhSRUUuVmVjdG9yMztcbiAgdGFyZ2V0UG9zOiBUSFJFRS5WZWN0b3IzO1xuICBjdXJyZW50UG9zOiBUSFJFRS5WZWN0b3IzO1xuICBiYXNlUmVzdFNjYWxlOiBudW1iZXI7XG4gIHRhcmdldFNjYWxlOiBudW1iZXI7XG4gIGN1cnJlbnRTY2FsZTogbnVtYmVyO1xuICBzcGF3bkFuaW1UOiBudW1iZXI7IC8vIDAuLjEgZW50cmFuY2UgcG9wXG4gIG51ZGdlVDogbnVtYmVyOyAvLyAxLi4wIGxvY2tlZC1ibG9jayBob3Jpem9udGFsIHdpZ2dsZVxuICBmcm96ZW5BcHBsaWVkOiBib29sZWFuO1xuICBzZXR0bGVkOiBib29sZWFuO1xufVxuXG5leHBvcnQgY2xhc3MgV29vZFNjZW5lTWFuYWdlciB7XG4gIHB1YmxpYyByZWFkb25seSByZW5kZXJlcjogVEhSRUUuV2ViR0xSZW5kZXJlcjtcbiAgcHVibGljIHJlYWRvbmx5IHNjZW5lOiBUSFJFRS5TY2VuZTtcbiAgcHVibGljIHJlYWRvbmx5IGNhbWVyYTogVEhSRUUuUGVyc3BlY3RpdmVDYW1lcmE7XG4gIHB1YmxpYyB2ZnghOiBCbGFzdFZmeFN5c3RlbTtcblxuICBwcml2YXRlIGNhbnZhczogSFRNTENhbnZhc0VsZW1lbnQ7XG4gIHByaXZhdGUgY2FudmFzUmVjdDogRE9NUmVjdDtcbiAgcHJpdmF0ZSBpc01vYmlsZTogYm9vbGVhbjtcbiAgcHJpdmF0ZSBxdWFsaXR5VGllcjogUXVhbGl0eVRpZXI7XG4gIHByaXZhdGUgbGFzdFZpZXdwb3J0VyA9IDA7XG4gIHByaXZhdGUgbGFzdFZpZXdwb3J0SCA9IDA7XG4gIHByaXZhdGUgbGFzdEFwcGxpZWREcHIgPSAwO1xuICBwcml2YXRlIGtleUxpZ2h0ITogVEhSRUUuRGlyZWN0aW9uYWxMaWdodDtcblxuICBwcml2YXRlIGN1YmVHZW9tZXRyeSE6IFRIUkVFLkJ1ZmZlckdlb21ldHJ5O1xuICBwcml2YXRlIGJsb2NrTWF0ZXJpYWxzID0gbmV3IE1hcDxXb29kQ29sb3JJZCwgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWw+KCk7XG4gIHByaXZhdGUgZnJvemVuQmxvY2tNYXRlcmlhbCE6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsO1xuXG4gIC8vIFNpbmdsZSBJbnN0YW5jZWRNZXNoIGZvciBhbGwgNjQgYm9hcmQgY2VsbHMgKDEgZHJhdyBjYWxsIGluc3RlYWQgb2YgdXAgdG8gNjQhKVxuICBwcml2YXRlIGJvYXJkSW5zdGFuY2VkTWVzaCE6IFRIUkVFLkluc3RhbmNlZE1lc2g7XG4gIHByaXZhdGUgY2VsbERlY2FsczogVEhSRUUuSW5zdGFuY2VkTWVzaCB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIGNlbGxPY2N1cGllZCA9IG5ldyBVaW50OEFycmF5KFRPVEFMX0NFTExTKTtcbiAgcHJpdmF0ZSBjZWxsQm91bmNlVCA9IG5ldyBGbG9hdDMyQXJyYXkoVE9UQUxfQ0VMTFMpO1xuICBwcml2YXRlIGJvdW5jaW5nSW5kaWNlczogbnVtYmVyW10gPSBbXTtcbiAgcHJpdmF0ZSBib2FyZER1bW15ID0gbmV3IFRIUkVFLk9iamVjdDNEKCk7XG4gIHByaXZhdGUgemVyb01hdHJpeCA9IG5ldyBUSFJFRS5NYXRyaXg0KCkubWFrZVNjYWxlKDAsIDAsIDApO1xuXG4gIC8vIFBvb2xlZCB0cmF5IHNsb3RzICgzIGdyb3VwcyB4IDkgY3ViZXMpIGZvciB6ZXJvIG1lc2gvZ3JvdXAgYWxsb2NhdGlvbnMgZHVyaW5nIGdhbWVwbGF5XG4gIHByaXZhdGUgdHJheUdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHByaXZhdGUgdHJheVNsb3RHcm91cHM6IFRIUkVFLkdyb3VwW10gPSBbXTtcbiAgcHJpdmF0ZSB0cmF5U2xvdEN1YmVzOiBUSFJFRS5NZXNoW11bXSA9IFtdO1xuICBwcml2YXRlIHRyYXlWaXN1YWxQb29sOiBBcnJheTxUcmF5VmlzdWFsIHwgbnVsbD4gPSBbbnVsbCwgbnVsbCwgbnVsbF07XG4gIHByaXZhdGUgdHJheVZpc3VhbHM6IEFycmF5PFRyYXlWaXN1YWwgfCBudWxsPiA9IFtudWxsLCBudWxsLCBudWxsXTtcbiAgcHJpdmF0ZSBhY3RpdmVEcmFnU2xvdDogbnVtYmVyIHwgbnVsbCA9IG51bGw7XG5cbiAgcHJpdmF0ZSBnaG9zdEdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHByaXZhdGUgZ2hvc3RNZXNoZXM6IFRIUkVFLk1lc2hbXSA9IFtdO1xuICBwcml2YXRlIGdob3N0TWF0ZXJpYWwhOiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbDtcbiAgcHJpdmF0ZSBnaG9zdEJsYXN0TWF0ZXJpYWwhOiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbDtcbiAgcHJpdmF0ZSBsYXN0R2hvc3RSID0gLTk5OTtcbiAgcHJpdmF0ZSBsYXN0R2hvc3RDID0gLTk5OTtcbiAgcHJpdmF0ZSBsYXN0R2hvc3RCbGFzdCA9IGZhbHNlO1xuICBwcml2YXRlIGdob3N0VmlzaWJsZSA9IGZhbHNlO1xuXG4gIHByaXZhdGUgbGluZUhpZ2hsaWdodEdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHByaXZhdGUgbGluZUhpZ2hsaWdodE1lc2hlczogVEhSRUUuTWVzaFtdID0gW107XG5cbiAgcHJpdmF0ZSBkcmFnU2hhZG93TWVzaCE6IFRIUkVFLk1lc2g7XG4gIHByaXZhdGUgZHJhZ1NoYWRvd01hdCE6IFRIUkVFLlNoYWRlck1hdGVyaWFsO1xuXG4gIHByaXZhdGUgY2FtZXJhQmFzZVBvcyA9IG5ldyBUSFJFRS5WZWN0b3IzKDAsIDE3LjUsIDQuOSk7XG4gIHByaXZhdGUgY2FtZXJhVGFyZ2V0ID0gbmV3IFRIUkVFLlZlY3RvcjMoMCwgMC4xLCAxLjM1KTtcbiAgcHJpdmF0ZSBzaGFrZUludGVuc2l0eSA9IDA7XG4gIHByaXZhdGUgc2hha2VUaW1lID0gMDtcblxuICBwcml2YXRlIGRyYWdQbGFuZSA9IG5ldyBUSFJFRS5QbGFuZShuZXcgVEhSRUUuVmVjdG9yMygwLCAxLCAwKSwgLUJPQVJEX0ZMT09SX1kpO1xuICBwcml2YXRlIHJheWNhc3RlciA9IG5ldyBUSFJFRS5SYXljYXN0ZXIoKTtcbiAgcHJpdmF0ZSBwb2ludGVyTmRjID0gbmV3IFRIUkVFLlZlY3RvcjIoKTtcbiAgcHJpdmF0ZSBkcmFnSGl0VmVjID0gbmV3IFRIUkVFLlZlY3RvcjMoKTtcbiAgcHJpdmF0ZSB0bXBWZWMzID0gbmV3IFRIUkVFLlZlY3RvcjMoKTtcbiAgcHJpdmF0ZSB0bXBTbmFwVmVjID0gbmV3IFRIUkVFLlZlY3RvcjMoKTtcblxuICAvLyBUcmFja2VkIEdQVSByZXNvdXJjZXMgZm9yIGRldGVybWluaXN0aWMgZGlzcG9zYWwgb24gZXhpdFxuICBwcml2YXRlIGxvYWRlZFRleHR1cmVzOiBUSFJFRS5UZXh0dXJlW10gPSBbXTtcbiAgcHJpdmF0ZSBkaXNwb3NhYmxlR2VvbWV0cmllczogVEhSRUUuQnVmZmVyR2VvbWV0cnlbXSA9IFtdO1xuICBwcml2YXRlIGRpc3Bvc2FibGVNYXRlcmlhbHM6IFRIUkVFLk1hdGVyaWFsW10gPSBbXTtcbiAgcHJpdmF0ZSBlbnZSZW5kZXJUYXJnZXQ6IFRIUkVFLldlYkdMUmVuZGVyVGFyZ2V0IHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgc2hhZG93c0RpcnR5ID0gdHJ1ZTtcbiAgcHJpdmF0ZSBuZWVkc1JlbmRlciA9IHRydWU7XG4gIHByaXZhdGUgZGlzcG9zZWQgPSBmYWxzZTtcblxuICBjb25zdHJ1Y3RvcihjYW52YXM6IEhUTUxDYW52YXNFbGVtZW50KSB7XG4gICAgdGhpcy5jYW52YXMgPSBjYW52YXM7XG4gICAgdGhpcy5jYW52YXNSZWN0ID0gY2FudmFzLmdldEJvdW5kaW5nQ2xpZW50UmVjdCgpO1xuICAgIHRoaXMuaXNNb2JpbGUgPVxuICAgICAgd2luZG93LmlubmVyV2lkdGggPD0gNTAwIHx8XG4gICAgICAodHlwZW9mIG1hdGNoTWVkaWEgPT09ICdmdW5jdGlvbicgJiYgbWF0Y2hNZWRpYSgnKHBvaW50ZXI6IGNvYXJzZSknKS5tYXRjaGVzKTtcbiAgICB0aGlzLnF1YWxpdHlUaWVyID0gdGhpcy5kZXRlY3RJbml0aWFsUXVhbGl0eVRpZXIoKTtcblxuICAgIHRoaXMucmVuZGVyZXIgPSBuZXcgVEhSRUUuV2ViR0xSZW5kZXJlcih7XG4gICAgICBjYW52YXMsXG4gICAgICBhbnRpYWxpYXM6IHRoaXMucXVhbGl0eVRpZXIgIT09ICdsb3cnLFxuICAgICAgcG93ZXJQcmVmZXJlbmNlOiAnaGlnaC1wZXJmb3JtYW5jZScsXG4gICAgfSk7XG4gICAgdGhpcy5hcHBseVBpeGVsUmF0aW8oKTtcbiAgICB0aGlzLnJlbmRlcmVyLm91dHB1dENvbG9yU3BhY2UgPSBUSFJFRS5TUkdCQ29sb3JTcGFjZTtcbiAgICB0aGlzLnJlbmRlcmVyLnRvbmVNYXBwaW5nID0gVEhSRUUuQUNFU0ZpbG1pY1RvbmVNYXBwaW5nO1xuICAgIHRoaXMucmVuZGVyZXIudG9uZU1hcHBpbmdFeHBvc3VyZSA9IDEuMDg7XG4gICAgdGhpcy5yZW5kZXJlci5zaGFkb3dNYXAuZW5hYmxlZCA9IHRydWU7XG4gICAgdGhpcy5yZW5kZXJlci5zaGFkb3dNYXAudHlwZSA9IFRIUkVFLlBDRlNoYWRvd01hcDtcbiAgICAvLyBPbmx5IHJlLXJlbmRlciB0aGUgc2hhZG93IG1hcCB3aGVuIGJsb2NrcyBvciB0cmF5IHBpZWNlcyBhY3R1YWxseSBtb3ZlXG4gICAgdGhpcy5yZW5kZXJlci5zaGFkb3dNYXAuYXV0b1VwZGF0ZSA9IGZhbHNlO1xuICAgIHRoaXMucmVuZGVyZXIuc2hhZG93TWFwLm5lZWRzVXBkYXRlID0gdHJ1ZTtcblxuICAgIHRoaXMuc2NlbmUgPSBuZXcgVEhSRUUuU2NlbmUoKTtcbiAgICB0aGlzLnNjZW5lLmJhY2tncm91bmQgPSBuZXcgVEhSRUUuQ29sb3IoMHgyODE4MGUpO1xuXG4gICAgdGhpcy5jYW1lcmEgPSBuZXcgVEhSRUUuUGVyc3BlY3RpdmVDYW1lcmEoMjgsIDEsIDAuNSwgMTAwKTtcbiAgICB0aGlzLmNhbWVyYS51cC5zZXQoMCwgMCwgLTEpO1xuICAgIHRoaXMuc2V0dXBMaWdodGluZygpO1xuXG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy50cmF5R3JvdXApO1xuICAgIHRoaXMuc2NlbmUuYWRkKHRoaXMuZ2hvc3RHcm91cCk7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5saW5lSGlnaGxpZ2h0R3JvdXApO1xuXG4gICAgdGhpcy5yZXNpemUoKTtcbiAgfVxuXG4gIHByaXZhdGUgZGV0ZWN0SW5pdGlhbFF1YWxpdHlUaWVyKCk6IFF1YWxpdHlUaWVyIHtcbiAgICBjb25zdCBjb3JlcyA9IG5hdmlnYXRvci5oYXJkd2FyZUNvbmN1cnJlbmN5IHx8IDQ7XG4gICAgY29uc3QgbWVtID0gKG5hdmlnYXRvciBhcyB7IGRldmljZU1lbW9yeT86IG51bWJlciB9KS5kZXZpY2VNZW1vcnk7XG4gICAgaWYgKCh0eXBlb2YgbWVtID09PSAnbnVtYmVyJyAmJiBtZW0gPD0gMikgfHwgY29yZXMgPD0gMikge1xuICAgICAgcmV0dXJuICdsb3cnO1xuICAgIH1cbiAgICBpZiAodGhpcy5pc01vYmlsZSAmJiAoKHR5cGVvZiBtZW0gPT09ICdudW1iZXInICYmIG1lbSA8PSA0KSB8fCBjb3JlcyA8PSA0KSkge1xuICAgICAgcmV0dXJuICdtZWRpdW0nO1xuICAgIH1cbiAgICByZXR1cm4gJ2hpZ2gnO1xuICB9XG5cbiAgcHJpdmF0ZSBnZXREcHJDYXAoKTogbnVtYmVyIHtcbiAgICBpZiAodGhpcy5xdWFsaXR5VGllciA9PT0gJ2xvdycpIHJldHVybiAxLjA7XG4gICAgaWYgKHRoaXMucXVhbGl0eVRpZXIgPT09ICdtZWRpdW0nKSByZXR1cm4gMS4yNTtcbiAgICByZXR1cm4gdGhpcy5pc01vYmlsZSA/IDEuNSA6IDIuMDtcbiAgfVxuXG4gIHByaXZhdGUgYXBwbHlQaXhlbFJhdGlvKCk6IHZvaWQge1xuICAgIGNvbnN0IGRwciA9IE1hdGgubWluKHdpbmRvdy5kZXZpY2VQaXhlbFJhdGlvIHx8IDEsIHRoaXMuZ2V0RHByQ2FwKCkpO1xuICAgIGlmIChkcHIgIT09IHRoaXMubGFzdEFwcGxpZWREcHIpIHtcbiAgICAgIHRoaXMubGFzdEFwcGxpZWREcHIgPSBkcHI7XG4gICAgICB0aGlzLnJlbmRlcmVyLnNldFBpeGVsUmF0aW8oZHByKTtcbiAgICAgIHRoaXMubmVlZHNSZW5kZXIgPSB0cnVlO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBnZXRRdWFsaXR5VGllcigpOiBRdWFsaXR5VGllciB7XG4gICAgcmV0dXJuIHRoaXMucXVhbGl0eVRpZXI7XG4gIH1cblxuICBwdWJsaWMgZ2V0QXBwbGllZERwcigpOiBudW1iZXIge1xuICAgIHJldHVybiB0aGlzLmxhc3RBcHBsaWVkRHByIHx8IHRoaXMucmVuZGVyZXIuZ2V0UGl4ZWxSYXRpbygpO1xuICB9XG5cbiAgLyoqXG4gICAqIER5bmFtaWNhbGx5IHN0ZXBzIGRvd24gdmlzdWFsIGZpZGVsaXR5IHRpZXIgb24gd2Vha2VyIGRldmljZXMgaWYgc3VzdGFpbmVkIGFjdGl2ZSBmcmFtZSB0aW1lcyBleGNlZWQgYnVkZ2V0LlxuICAgKi9cbiAgcHVibGljIHN0ZXBEb3duUXVhbGl0eSgpOiBib29sZWFuIHtcbiAgICBpZiAodGhpcy5xdWFsaXR5VGllciA9PT0gJ2xvdycpIHJldHVybiBmYWxzZTtcbiAgICBjb25zdCBuZXh0OiBRdWFsaXR5VGllciA9IHRoaXMucXVhbGl0eVRpZXIgPT09ICdoaWdoJyA/ICdtZWRpdW0nIDogJ2xvdyc7XG4gICAgdGhpcy5xdWFsaXR5VGllciA9IG5leHQ7XG4gICAgdGhpcy5hcHBseVBpeGVsUmF0aW8oKTtcblxuICAgIGlmIChuZXh0ID09PSAnbG93JyAmJiB0aGlzLmtleUxpZ2h0ICYmIHRoaXMua2V5TGlnaHQuc2hhZG93Lm1hcFNpemUueCA+IDUxMikge1xuICAgICAgdGhpcy5rZXlMaWdodC5zaGFkb3cubWFwU2l6ZS5zZXQoNTEyLCA1MTIpO1xuICAgICAgaWYgKHRoaXMua2V5TGlnaHQuc2hhZG93Lm1hcCkge1xuICAgICAgICB0aGlzLmtleUxpZ2h0LnNoYWRvdy5tYXAuZGlzcG9zZSgpO1xuICAgICAgICB0aGlzLmtleUxpZ2h0LnNoYWRvdy5tYXAgPSBudWxsO1xuICAgICAgfVxuICAgICAgdGhpcy5zaGFkb3dzRGlydHkgPSB0cnVlO1xuICAgIH1cbiAgICBpZiAodGhpcy52ZngpIHtcbiAgICAgIHRoaXMudmZ4LnNldExvd1F1YWxpdHkobmV4dCA9PT0gJ2xvdycpO1xuICAgIH1cbiAgICB0aGlzLm5lZWRzUmVuZGVyID0gdHJ1ZTtcbiAgICByZXR1cm4gdHJ1ZTtcbiAgfVxuXG4gIHB1YmxpYyBtYXJrRGlydHkoKTogdm9pZCB7XG4gICAgdGhpcy5uZWVkc1JlbmRlciA9IHRydWU7XG4gIH1cblxuICBwcml2YXRlIHNldHVwTGlnaHRpbmcoKTogdm9pZCB7XG4gICAgLy8gV2FybSBzdW5saXQgd29vZHNob3AgaGVtaXNwaGVyZSBib3VuY2VcbiAgICBjb25zdCBoZW1pID0gbmV3IFRIUkVFLkhlbWlzcGhlcmVMaWdodCgweGZmZjVlMCwgMHg1MjM0MWEsIDAuOTYpO1xuICAgIHRoaXMuc2NlbmUuYWRkKGhlbWkpO1xuXG4gICAgLy8gUHJpbWFyeSB0b3AtbGVmdCBvdmVyaGVhZCBuYXR1cmFsIGRheWxpZ2h0IHdpdGggdGlnaHQgc2hhZG93IGZydXN0dW0gc2l6ZWQgdG8gZGV2aWNlIHRpZXJcbiAgICBjb25zdCBzaGFkb3dTaXplID0gdGhpcy5xdWFsaXR5VGllciA9PT0gJ2xvdycgPyA1MTIgOiAxMDI0O1xuICAgIGNvbnN0IGtleUxpZ2h0ID0gbmV3IFRIUkVFLkRpcmVjdGlvbmFsTGlnaHQoMHhmZmY1ZTIsIDIuNDIpO1xuICAgIGtleUxpZ2h0LnBvc2l0aW9uLnNldCgtNi4wLCAxMC42LCAtNy4yKTtcbiAgICBrZXlMaWdodC50YXJnZXQucG9zaXRpb24uc2V0KDAsIDAsIDAuOCk7XG4gICAga2V5TGlnaHQuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAga2V5TGlnaHQuc2hhZG93Lm1hcFNpemUuc2V0KHNoYWRvd1NpemUsIHNoYWRvd1NpemUpO1xuICAgIGtleUxpZ2h0LnNoYWRvdy5jYW1lcmEubmVhciA9IDQ7XG4gICAga2V5TGlnaHQuc2hhZG93LmNhbWVyYS5mYXIgPSAzNjtcbiAgICBrZXlMaWdodC5zaGFkb3cuY2FtZXJhLmxlZnQgPSAtOS41O1xuICAgIGtleUxpZ2h0LnNoYWRvdy5jYW1lcmEucmlnaHQgPSA5LjU7XG4gICAga2V5TGlnaHQuc2hhZG93LmNhbWVyYS50b3AgPSAxMS41O1xuICAgIGtleUxpZ2h0LnNoYWRvdy5jYW1lcmEuYm90dG9tID0gLTEwLjU7XG4gICAga2V5TGlnaHQuc2hhZG93LmJpYXMgPSAtMC4wMDA1O1xuICAgIGtleUxpZ2h0LnNoYWRvdy5ub3JtYWxCaWFzID0gMC4wMjtcbiAgICB0aGlzLmtleUxpZ2h0ID0ga2V5TGlnaHQ7XG4gICAgdGhpcy5zY2VuZS5hZGQoa2V5TGlnaHQpO1xuICAgIHRoaXMuc2NlbmUuYWRkKGtleUxpZ2h0LnRhcmdldCk7XG5cbiAgICAvLyBHZW50bGUgb3Bwb3NpdGUgYm91bmNlIGZpbGwgc28gc2hhZGVkIGJvdHRvbS9yaWdodCBiZXZlbHMgc3RheSB3YXJtIGhvbmV5LWNhcmFtZWwgd29vZFxuICAgIGNvbnN0IGZpbGxMaWdodCA9IG5ldyBUSFJFRS5EaXJlY3Rpb25hbExpZ2h0KDB4ZmZkY2E0LCAwLjM2KTtcbiAgICBmaWxsTGlnaHQucG9zaXRpb24uc2V0KDUuNiwgOS4yLCA1LjYpO1xuICAgIGZpbGxMaWdodC5jYXN0U2hhZG93ID0gZmFsc2U7XG4gICAgdGhpcy5zY2VuZS5hZGQoZmlsbExpZ2h0KTtcbiAgfVxuXG4gIHByaXZhdGUgc3RhdGljIG5vcm1hbGl6ZUZvck1lcmdlKGdlbzogVEhSRUUuQnVmZmVyR2VvbWV0cnkpOiBUSFJFRS5CdWZmZXJHZW9tZXRyeSB7XG4gICAgY29uc3QgZyA9IGdlby5pbmRleCA/IGdlby50b05vbkluZGV4ZWQoKSA6IGdlby5jbG9uZSgpO1xuICAgIC8vIEtlZXAgb25seSBzdGFuZGFyZCBwb3NpdGlvbiwgbm9ybWFsLCB1diBzbyBtZXJnZUdlb21ldHJpZXMgbmV2ZXIgbWlzbWF0Y2hlcyBhdHRyaWJ1dGVzXG4gICAgZm9yIChjb25zdCBrZXkgb2YgT2JqZWN0LmtleXMoZy5hdHRyaWJ1dGVzKSkge1xuICAgICAgaWYgKGtleSAhPT0gJ3Bvc2l0aW9uJyAmJiBrZXkgIT09ICdub3JtYWwnICYmIGtleSAhPT0gJ3V2Jykge1xuICAgICAgICBnLmRlbGV0ZUF0dHJpYnV0ZShrZXkpO1xuICAgICAgfVxuICAgIH1cbiAgICByZXR1cm4gZztcbiAgfVxuXG4gIHByaXZhdGUgc3RhdGljIGRpc3Bvc2VPYmplY3RUcmVlKHJvb3Q6IFRIUkVFLk9iamVjdDNEKTogdm9pZCB7XG4gICAgcm9vdC50cmF2ZXJzZSgoY2hpbGQpID0+IHtcbiAgICAgIGlmIChjaGlsZCBpbnN0YW5jZW9mIFRIUkVFLk1lc2gpIHtcbiAgICAgICAgY2hpbGQuZ2VvbWV0cnk/LmRpc3Bvc2UoKTtcbiAgICAgICAgaWYgKEFycmF5LmlzQXJyYXkoY2hpbGQubWF0ZXJpYWwpKSB7XG4gICAgICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjaGlsZC5tYXRlcmlhbC5sZW5ndGg7IGkrKykge1xuICAgICAgICAgICAgY2hpbGQubWF0ZXJpYWxbaV0/LmRpc3Bvc2UoKTtcbiAgICAgICAgICB9XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgY2hpbGQubWF0ZXJpYWw/LmRpc3Bvc2UoKTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH0pO1xuICB9XG5cbiAgYXN5bmMgaW5pdEFzc2V0cygpOiBQcm9taXNlPHZvaWQ+IHtcbiAgICBpZiAodGhpcy5kaXNwb3NlZCkgcmV0dXJuO1xuICAgIGNvbnN0IHRleExvYWRlciA9IG5ldyBUSFJFRS5UZXh0dXJlTG9hZGVyKCk7XG4gICAgY29uc3QgZ2x0ZkxvYWRlciA9IG5ldyBHTFRGTG9hZGVyKCk7XG4gICAgY29uc3QgdGllckFuaXNvQ2FwID0gdGhpcy5xdWFsaXR5VGllciA9PT0gJ2xvdycgPyAxIDogdGhpcy5xdWFsaXR5VGllciA9PT0gJ21lZGl1bScgPyAyIDogNDtcbiAgICBjb25zdCBtYXhBbmlzbyA9IE1hdGgubWluKHRpZXJBbmlzb0NhcCwgdGhpcy5yZW5kZXJlci5jYXBhYmlsaXRpZXMuZ2V0TWF4QW5pc290cm9weSgpKTtcblxuICAgIGNvbnN0IGxvYWRUZXggPSAoXG4gICAgICB1cmw6IHN0cmluZyxcbiAgICAgIGlzQ29sb3I6IGJvb2xlYW4sXG4gICAgICByZXBlYXQgPSAxLFxuICAgICAgdHJhY2sgPSB0cnVlLFxuICAgICk6IFByb21pc2U8VEhSRUUuVGV4dHVyZSB8IG51bGw+ID0+XG4gICAgICBuZXcgUHJvbWlzZSgocmVzb2x2ZSkgPT4ge1xuICAgICAgICB0ZXhMb2FkZXIubG9hZChcbiAgICAgICAgICB1cmwsXG4gICAgICAgICAgKHRleCkgPT4ge1xuICAgICAgICAgICAgaWYgKHRoaXMuZGlzcG9zZWQpIHtcbiAgICAgICAgICAgICAgdGV4LmRpc3Bvc2UoKTtcbiAgICAgICAgICAgICAgcmVzb2x2ZShudWxsKTtcbiAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgdGV4LndyYXBTID0gVEhSRUUuUmVwZWF0V3JhcHBpbmc7XG4gICAgICAgICAgICB0ZXgud3JhcFQgPSBUSFJFRS5SZXBlYXRXcmFwcGluZztcbiAgICAgICAgICAgIHRleC5yZXBlYXQuc2V0KHJlcGVhdCwgcmVwZWF0KTtcbiAgICAgICAgICAgIHRleC5hbmlzb3Ryb3B5ID0gbWF4QW5pc287XG4gICAgICAgICAgICBpZiAoaXNDb2xvcikge1xuICAgICAgICAgICAgICB0ZXguY29sb3JTcGFjZSA9IFRIUkVFLlNSR0JDb2xvclNwYWNlO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKHRyYWNrKSB7XG4gICAgICAgICAgICAgIHRoaXMubG9hZGVkVGV4dHVyZXMucHVzaCh0ZXgpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmVzb2x2ZSh0ZXgpO1xuICAgICAgICAgIH0sXG4gICAgICAgICAgdW5kZWZpbmVkLFxuICAgICAgICAgICgpID0+IHJlc29sdmUobnVsbCksXG4gICAgICAgICk7XG4gICAgICB9KTtcblxuICAgIGNvbnN0IFtcbiAgICAgIHRhYmxlQ29sb3IsXG4gICAgICB0YWJsZU5vcm1hbCxcbiAgICAgIHRhYmxlUm91Z2gsXG4gICAgICBib2FyZENvbG9yLFxuICAgICAgYm9hcmROb3JtYWwsXG4gICAgICBib2FyZFJvdWdoLFxuICAgICAgYmxvY2tDb2xvcixcbiAgICAgIGJsb2NrTm9ybWFsLFxuICAgICAgYmxvY2tSb3VnaCxcbiAgICAgIHN0dWRpb0VudixcbiAgICAgIGJvYXJkR2x0ZixcbiAgICAgIGN1YmVHbHRmLFxuICAgIF0gPSBhd2FpdCBQcm9taXNlLmFsbChbXG4gICAgICBsb2FkVGV4KCdhc3NldHMvdGV4dHVyZXMvdGFibGVfd29vZC5wbmcnLCB0cnVlLCA0KSxcbiAgICAgIGxvYWRUZXgoJ2Fzc2V0cy90ZXh0dXJlcy90YWJsZV93b29kX25vcm1hbC5kYXRhLnBuZycsIGZhbHNlLCA0KSxcbiAgICAgIGxvYWRUZXgoJ2Fzc2V0cy90ZXh0dXJlcy90YWJsZV93b29kX3JvdWdobmVzcy5kYXRhLnBuZycsIGZhbHNlLCA0KSxcbiAgICAgIGxvYWRUZXgoJ2Fzc2V0cy90ZXh0dXJlcy9ib2FyZF93b29kLnBuZycsIHRydWUsIDEpLFxuICAgICAgbG9hZFRleCgnYXNzZXRzL3RleHR1cmVzL2JvYXJkX3dvb2Rfbm9ybWFsLmRhdGEucG5nJywgZmFsc2UsIDEpLFxuICAgICAgbG9hZFRleCgnYXNzZXRzL3RleHR1cmVzL2JvYXJkX3dvb2Rfcm91Z2huZXNzLmRhdGEucG5nJywgZmFsc2UsIDEpLFxuICAgICAgbG9hZFRleCgnYXNzZXRzL3RleHR1cmVzL2Jsb2NrX3dvb2QucG5nJywgdHJ1ZSwgMSksXG4gICAgICBsb2FkVGV4KCdhc3NldHMvdGV4dHVyZXMvYmxvY2tfd29vZF9ub3JtYWwuZGF0YS5wbmcnLCBmYWxzZSwgMSksXG4gICAgICBsb2FkVGV4KCdhc3NldHMvdGV4dHVyZXMvYmxvY2tfd29vZF9yb3VnaG5lc3MuZGF0YS5wbmcnLCBmYWxzZSwgMSksXG4gICAgICBsb2FkVGV4KCdhc3NldHMvdGV4dHVyZXMvc3R1ZGlvX2Vudi5wbmcnLCB0cnVlLCAxLCBmYWxzZSksXG4gICAgICBnbHRmTG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL21vZGVscy93b29kX2JvYXJkLmdsYicpLmNhdGNoKCgpID0+IG51bGwpLFxuICAgICAgZ2x0ZkxvYWRlci5sb2FkQXN5bmMoJ2Fzc2V0cy9tb2RlbHMvd29vZF9jdWJlLmdsYicpLmNhdGNoKCgpID0+IG51bGwpLFxuICAgIF0pO1xuXG4gICAgaWYgKHRoaXMuZGlzcG9zZWQpIHtcbiAgICAgIHN0dWRpb0Vudj8uZGlzcG9zZSgpO1xuICAgICAgaWYgKGJvYXJkR2x0ZikgV29vZFNjZW5lTWFuYWdlci5kaXNwb3NlT2JqZWN0VHJlZShib2FyZEdsdGYuc2NlbmUpO1xuICAgICAgaWYgKGN1YmVHbHRmKSBXb29kU2NlbmVNYW5hZ2VyLmRpc3Bvc2VPYmplY3RUcmVlKGN1YmVHbHRmLnNjZW5lKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICAvLyBCYWtlIGVxdWlyZWN0YW5ndWxhciBzdHVkaW8gZW52aXJvbm1lbnQgZm9yIHNvZnQgbmF0dXJhbCB3b29kc2hvcCBhbWJpZW50IHJlZmxlY3Rpb25zLFxuICAgIC8vIHRoZW4gaW1tZWRpYXRlbHkgZGlzcG9zZSB0aGUgc291cmNlIHRleHR1cmUgdG8gZnJlZSBWUkFNLlxuICAgIGlmIChzdHVkaW9FbnYpIHtcbiAgICAgIHN0dWRpb0Vudi5tYXBwaW5nID0gVEhSRUUuRXF1aXJlY3Rhbmd1bGFyUmVmbGVjdGlvbk1hcHBpbmc7XG4gICAgICBjb25zdCBwbXJlbSA9IG5ldyBUSFJFRS5QTVJFTUdlbmVyYXRvcih0aGlzLnJlbmRlcmVyKTtcbiAgICAgIGNvbnN0IGVudlJUID0gcG1yZW0uZnJvbUVxdWlyZWN0YW5ndWxhcihzdHVkaW9FbnYpO1xuICAgICAgdGhpcy5lbnZSZW5kZXJUYXJnZXQgPSBlbnZSVDtcbiAgICAgIHRoaXMuc2NlbmUuZW52aXJvbm1lbnQgPSBlbnZSVC50ZXh0dXJlO1xuICAgICAgdGhpcy5zY2VuZS5lbnZpcm9ubWVudEludGVuc2l0eSA9IDAuNTI7XG4gICAgICBwbXJlbS5kaXNwb3NlKCk7XG4gICAgICBzdHVkaW9FbnYuZGlzcG9zZSgpO1xuICAgIH1cblxuICAgIC8vIDEuIFdhcm0gZGFyayB3YWxudXQgdGFibGV0b3Agc3VyZmFjZVxuICAgIGNvbnN0IHRhYmxlR2VvID0gbmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoNDIsIDQyKTtcbiAgICB0YWJsZUdlby5yb3RhdGVYKC1NYXRoLlBJIC8gMik7XG4gICAgY29uc3QgdGFibGVNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgbWFwOiB0YWJsZUNvbG9yLFxuICAgICAgbm9ybWFsTWFwOiB0YWJsZU5vcm1hbCxcbiAgICAgIG5vcm1hbFNjYWxlOiBuZXcgVEhSRUUuVmVjdG9yMigwLjU1LCAwLjU1KSxcbiAgICAgIHJvdWdobmVzc01hcDogdGFibGVSb3VnaCxcbiAgICAgIHJvdWdobmVzczogMC43MixcbiAgICAgIG1ldGFsbmVzczogMC4wMixcbiAgICAgIGNvbG9yOiBuZXcgVEhSRUUuQ29sb3IoMHhiODhiNjgpLFxuICAgIH0pO1xuICAgIHRoaXMuZGlzcG9zYWJsZUdlb21ldHJpZXMucHVzaCh0YWJsZUdlbyk7XG4gICAgdGhpcy5kaXNwb3NhYmxlTWF0ZXJpYWxzLnB1c2godGFibGVNYXQpO1xuICAgIGNvbnN0IHRhYmxlTWVzaCA9IG5ldyBUSFJFRS5NZXNoKHRhYmxlR2VvLCB0YWJsZU1hdCk7XG4gICAgdGFibGVNZXNoLnBvc2l0aW9uLnNldCgwLCAwLCAwKTtcbiAgICB0YWJsZU1lc2gucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgdGhpcy5zY2VuZS5hZGQodGFibGVNZXNoKTtcblxuICAgIC8vIDIuIChObyBzZXBhcmF0ZSB0cmF5IGJveCBcdTIwMTQgdGhlIDMgc3Bhd25hYmxlIGJsb2NrcyBzaXQgZGlyZWN0bHkgb24gdGhlIHdvb2RlbiB0YWJsZSBzdXJmYWNlKVxuXG4gICAgLy8gMy4gQ2FydmVkIDh4OCB3b29kZW4gYm9hcmQgZnJvbSBCbGVuZGVyIEdMQiBcdTIwMTQgbWVyZ2UgZnJhbWUgKyAxNCBncmlkIHJpYnMgaW50byAxIGRyYXcgY2FsbFxuICAgIGNvbnN0IGJvYXJkRnJhbWVNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgbWFwOiBib2FyZENvbG9yLFxuICAgICAgbm9ybWFsTWFwOiBib2FyZE5vcm1hbCxcbiAgICAgIG5vcm1hbFNjYWxlOiBuZXcgVEhSRUUuVmVjdG9yMigwLjU1LCAwLjU1KSxcbiAgICAgIHJvdWdobmVzc01hcDogYm9hcmRSb3VnaCxcbiAgICAgIHJvdWdobmVzczogMC40NCxcbiAgICAgIG1ldGFsbmVzczogMC4wMixcbiAgICAgIGNvbG9yOiBuZXcgVEhSRUUuQ29sb3IoMHhkNGE0NzIpLFxuICAgIH0pO1xuICAgIGNvbnN0IGJvYXJkV2VsbE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBtYXA6IHRhYmxlQ29sb3IsXG4gICAgICBub3JtYWxNYXA6IHRhYmxlTm9ybWFsLFxuICAgICAgbm9ybWFsU2NhbGU6IG5ldyBUSFJFRS5WZWN0b3IyKDAuNCwgMC40KSxcbiAgICAgIHJvdWdobmVzc01hcDogdGFibGVSb3VnaCxcbiAgICAgIHJvdWdobmVzczogMC44NSxcbiAgICAgIG1ldGFsbmVzczogMC4wLFxuICAgICAgY29sb3I6IG5ldyBUSFJFRS5Db2xvcigweDZiNDcyZCksXG4gICAgfSk7XG4gICAgdGhpcy5kaXNwb3NhYmxlTWF0ZXJpYWxzLnB1c2goYm9hcmRGcmFtZU1hdCwgYm9hcmRXZWxsTWF0KTtcblxuICAgIGlmIChib2FyZEdsdGYpIHtcbiAgICAgIGNvbnN0IGJvYXJkTW9kZWwgPSBib2FyZEdsdGYuc2NlbmU7XG4gICAgICBib2FyZE1vZGVsLnBvc2l0aW9uLnNldCgwLCAwLCBCT0FSRF9DRU5URVJfWik7XG4gICAgICBib2FyZE1vZGVsLnVwZGF0ZU1hdHJpeFdvcmxkKHRydWUpO1xuXG4gICAgICBjb25zdCBmcmFtZUdlb3M6IFRIUkVFLkJ1ZmZlckdlb21ldHJ5W10gPSBbXTtcbiAgICAgIGNvbnN0IHdlbGxHZW9zOiBUSFJFRS5CdWZmZXJHZW9tZXRyeVtdID0gW107XG4gICAgICBib2FyZE1vZGVsLnRyYXZlcnNlKChjaGlsZCkgPT4ge1xuICAgICAgICBpZiAoY2hpbGQgaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICAgICAgY29uc3QgbWF0ID0gY2hpbGQubWF0ZXJpYWwgYXMgVEhSRUUuTWF0ZXJpYWw7XG4gICAgICAgICAgY29uc3QgZyA9IFdvb2RTY2VuZU1hbmFnZXIubm9ybWFsaXplRm9yTWVyZ2UoY2hpbGQuZ2VvbWV0cnkpO1xuICAgICAgICAgIGcuYXBwbHlNYXRyaXg0KGNoaWxkLm1hdHJpeFdvcmxkKTtcbiAgICAgICAgICBpZiAobWF0ICYmIG1hdC5uYW1lID09PSAnQm9hcmRXZWxsTWF0Jykge1xuICAgICAgICAgICAgd2VsbEdlb3MucHVzaChnKTtcbiAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgZnJhbWVHZW9zLnB1c2goZyk7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9KTtcblxuICAgICAgaWYgKHdlbGxHZW9zLmxlbmd0aCA+IDApIHtcbiAgICAgICAgY29uc3QgbWVyZ2VkV2VsbCA9IG1lcmdlR2VvbWV0cmllcyh3ZWxsR2VvcywgZmFsc2UpO1xuICAgICAgICBmb3IgKGNvbnN0IGcgb2Ygd2VsbEdlb3MpIGcuZGlzcG9zZSgpO1xuICAgICAgICBpZiAobWVyZ2VkV2VsbCkge1xuICAgICAgICAgIHRoaXMuZGlzcG9zYWJsZUdlb21ldHJpZXMucHVzaChtZXJnZWRXZWxsKTtcbiAgICAgICAgICBjb25zdCB3ZWxsTWVzaCA9IG5ldyBUSFJFRS5NZXNoKG1lcmdlZFdlbGwsIGJvYXJkV2VsbE1hdCk7XG4gICAgICAgICAgd2VsbE1lc2guY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgICAgd2VsbE1lc2gucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICAgICAgdGhpcy5zY2VuZS5hZGQod2VsbE1lc2gpO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgICBpZiAoZnJhbWVHZW9zLmxlbmd0aCA+IDApIHtcbiAgICAgICAgY29uc3QgbWVyZ2VkRnJhbWUgPSBtZXJnZUdlb21ldHJpZXMoZnJhbWVHZW9zLCBmYWxzZSk7XG4gICAgICAgIGZvciAoY29uc3QgZyBvZiBmcmFtZUdlb3MpIGcuZGlzcG9zZSgpO1xuICAgICAgICBpZiAobWVyZ2VkRnJhbWUpIHtcbiAgICAgICAgICB0aGlzLmRpc3Bvc2FibGVHZW9tZXRyaWVzLnB1c2gobWVyZ2VkRnJhbWUpO1xuICAgICAgICAgIGNvbnN0IGZyYW1lTWVzaCA9IG5ldyBUSFJFRS5NZXNoKG1lcmdlZEZyYW1lLCBib2FyZEZyYW1lTWF0KTtcbiAgICAgICAgICBmcmFtZU1lc2guY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgICAgZnJhbWVNZXNoLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgICAgIHRoaXMuc2NlbmUuYWRkKGZyYW1lTWVzaCk7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIC8vIFJlbGVhc2Ugc291cmNlIEdMVEYgZ2VvbWV0cmllcyAmIG1hdGVyaWFscyBpbW1lZGlhdGVseSBhZnRlciBtZXJnZVxuICAgICAgV29vZFNjZW5lTWFuYWdlci5kaXNwb3NlT2JqZWN0VHJlZShib2FyZE1vZGVsKTtcbiAgICB9IGVsc2Uge1xuICAgICAgLy8gUmVzaWxpZW50IHByb2NlZHVyYWwgZmFsbGJhY2sgaWYgd29vZF9ib2FyZC5nbGIgZmFpbGVkIHRvIGxvYWRcbiAgICAgIGNvbnN0IGZhbGxiYWNrQm9hcmRHZW8gPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoOS4wLCAwLjI4LCA5LjApO1xuICAgICAgdGhpcy5kaXNwb3NhYmxlR2VvbWV0cmllcy5wdXNoKGZhbGxiYWNrQm9hcmRHZW8pO1xuICAgICAgY29uc3QgZmFsbGJhY2tCb2FyZCA9IG5ldyBUSFJFRS5NZXNoKGZhbGxiYWNrQm9hcmRHZW8sIGJvYXJkRnJhbWVNYXQpO1xuICAgICAgZmFsbGJhY2tCb2FyZC5wb3NpdGlvbi5zZXQoMCwgMC4xNCwgQk9BUkRfQ0VOVEVSX1opO1xuICAgICAgZmFsbGJhY2tCb2FyZC5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICAgIHRoaXMuc2NlbmUuYWRkKGZhbGxiYWNrQm9hcmQpO1xuICAgIH1cblxuICAgIC8vIFN1YnRsZSBzb2Z0IGlubmVyIGNlbGwtc2hhZG93IGRlY2FscyBpbnNpZGUgZWFjaCBvZiB0aGUgNjQgcmVjZXNzZWQgYm94ZXNcbiAgICBjb25zdCBpbm5lclNoYWRvd01hdCA9IHRoaXMuY3JlYXRlSW5uZXJDZWxsU2hhZG93TWF0ZXJpYWwoKTtcbiAgICBjb25zdCBpbm5lclNoYWRvd0dlbyA9IG5ldyBUSFJFRS5QbGFuZUdlb21ldHJ5KDAuOTIsIDAuOTIpO1xuICAgIGlubmVyU2hhZG93R2VvLnJvdGF0ZVgoLU1hdGguUEkgLyAyKTtcbiAgICB0aGlzLmRpc3Bvc2FibGVHZW9tZXRyaWVzLnB1c2goaW5uZXJTaGFkb3dHZW8pO1xuICAgIHRoaXMuZGlzcG9zYWJsZU1hdGVyaWFscy5wdXNoKGlubmVyU2hhZG93TWF0KTtcbiAgICBjb25zdCBjZWxsRGVjYWxzID0gbmV3IFRIUkVFLkluc3RhbmNlZE1lc2goaW5uZXJTaGFkb3dHZW8sIGlubmVyU2hhZG93TWF0LCBUT1RBTF9DRUxMUyk7XG4gICAgY29uc3QgZHVtbXkgPSBuZXcgVEhSRUUuT2JqZWN0M0QoKTtcbiAgICBsZXQgaWR4ID0gMDtcbiAgICBmb3IgKGxldCByID0gMDsgciA8IEdSSURfU0laRTsgcisrKSB7XG4gICAgICBmb3IgKGxldCBjID0gMDsgYyA8IEdSSURfU0laRTsgYysrKSB7XG4gICAgICAgIHRoaXMuY2VsbFRvV29ybGRJbnRvKHIsIGMsIHRoaXMudG1wVmVjMyk7XG4gICAgICAgIGR1bW15LnBvc2l0aW9uLnNldCh0aGlzLnRtcFZlYzMueCwgQk9BUkRfRkxPT1JfWSArIDAuMDA2LCB0aGlzLnRtcFZlYzMueik7XG4gICAgICAgIGR1bW15LnVwZGF0ZU1hdHJpeCgpO1xuICAgICAgICBjZWxsRGVjYWxzLnNldE1hdHJpeEF0KGlkeCsrLCBkdW1teS5tYXRyaXgpO1xuICAgICAgfVxuICAgIH1cbiAgICBjZWxsRGVjYWxzLmluc3RhbmNlTWF0cml4Lm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgICB0aGlzLmNlbGxEZWNhbHMgPSBjZWxsRGVjYWxzO1xuICAgIHRoaXMuc2NlbmUuYWRkKGNlbGxEZWNhbHMpO1xuXG4gICAgLy8gNC4gRXh0cmFjdCBiZXZlbGVkIHdvb2QgY3ViZSBnZW9tZXRyeSBhbmQgZGlzcG9zZSBzb3VyY2UgR0xURiBpbW1lZGlhdGVseVxuICAgIGlmIChjdWJlR2x0Zikge1xuICAgICAgY3ViZUdsdGYuc2NlbmUudHJhdmVyc2UoKGNoaWxkKSA9PiB7XG4gICAgICAgIGlmIChjaGlsZCBpbnN0YW5jZW9mIFRIUkVFLk1lc2ggJiYgIXRoaXMuY3ViZUdlb21ldHJ5KSB7XG4gICAgICAgICAgdGhpcy5jdWJlR2VvbWV0cnkgPSBjaGlsZC5nZW9tZXRyeS5jbG9uZSgpO1xuICAgICAgICB9XG4gICAgICB9KTtcbiAgICAgIFdvb2RTY2VuZU1hbmFnZXIuZGlzcG9zZU9iamVjdFRyZWUoY3ViZUdsdGYuc2NlbmUpO1xuICAgIH1cbiAgICBpZiAoIXRoaXMuY3ViZUdlb21ldHJ5KSB7XG4gICAgICB0aGlzLmN1YmVHZW9tZXRyeSA9IG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjkyLCAwLjU2LCAwLjkyKTtcbiAgICAgIHRoaXMuY3ViZUdlb21ldHJ5LnRyYW5zbGF0ZSgwLCAwLjI4LCAwKTtcbiAgICB9XG4gICAgdGhpcy5kaXNwb3NhYmxlR2VvbWV0cmllcy5wdXNoKHRoaXMuY3ViZUdlb21ldHJ5KTtcblxuICAgIC8vIDUuIEJ1aWxkIHVsdHJhLXJlYWxpc3RpYyBoYW5kLXNhbmRlZCBzYXRpbi1sYWNxdWVyZWQgY2FydmVkIGJsb25kZSBtYXBsZSB3b29kIG1hdGVyaWFsXG4gICAgLy8gS2VlcHMgTWVzaFN0YW5kYXJkTWF0ZXJpYWwgZm9yIDYwIEZQUyBtb2JpbGUgcGVyZm9ybWFuY2Ugd2hpbGUgbWF4aW1pemluZyBub3JtYWwgcmVsaWVmICYgYmV2ZWwgc2hlZW5cbiAgICBmb3IgKGNvbnN0IGNvbG9ySWQgb2YgV09PRF9DT0xPUl9JRFMpIHtcbiAgICAgIGNvbnN0IHNwZWMgPSBXT09EX0NPTE9SU1tjb2xvcklkXTtcbiAgICAgIGNvbnN0IG1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiBuZXcgVEhSRUUuQ29sb3Ioc3BlYy5oZXgpLFxuICAgICAgICBtYXA6IGJsb2NrQ29sb3IsXG4gICAgICAgIG5vcm1hbE1hcDogYmxvY2tOb3JtYWwsXG4gICAgICAgIG5vcm1hbFNjYWxlOiBuZXcgVEhSRUUuVmVjdG9yMigwLjg4LCAwLjg4KSxcbiAgICAgICAgcm91Z2huZXNzTWFwOiBibG9ja1JvdWdoLFxuICAgICAgICByb3VnaG5lc3M6IDAuNDgsXG4gICAgICAgIG1ldGFsbmVzczogc3BlYy5tZXRhbG5lc3MsXG4gICAgICAgIGVudk1hcEludGVuc2l0eTogMC43MixcbiAgICAgICAgZW1pc3NpdmU6IG5ldyBUSFJFRS5Db2xvcihzcGVjLmVtaXNzaXZlSGV4KSxcbiAgICAgICAgZW1pc3NpdmVJbnRlbnNpdHk6IDAuMDQsXG4gICAgICB9KTtcbiAgICAgIHRoaXMuYmxvY2tNYXRlcmlhbHMuc2V0KGNvbG9ySWQsIG1hdCk7XG4gICAgICB0aGlzLmRpc3Bvc2FibGVNYXRlcmlhbHMucHVzaChtYXQpO1xuICAgIH1cblxuICAgIC8vIDVhLiBEaW1tZWQgZnJvc3RlZCB3b29kIG1hdGVyaWFsIGZvciBmcm96ZW4gKGN1cnJlbnRseSB1bnBsYWNlYWJsZSkgdHJheSBibG9ja3NcbiAgICB0aGlzLmZyb3plbkJsb2NrTWF0ZXJpYWwgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IG5ldyBUSFJFRS5Db2xvcigweDZkN2E4NyksXG4gICAgICBtYXA6IGJsb2NrQ29sb3IsXG4gICAgICBub3JtYWxNYXA6IGJsb2NrTm9ybWFsLFxuICAgICAgbm9ybWFsU2NhbGU6IG5ldyBUSFJFRS5WZWN0b3IyKDAuNTUsIDAuNTUpLFxuICAgICAgcm91Z2huZXNzTWFwOiBibG9ja1JvdWdoLFxuICAgICAgcm91Z2huZXNzOiAwLjg0LFxuICAgICAgbWV0YWxuZXNzOiAwLjA4LFxuICAgICAgZW52TWFwSW50ZW5zaXR5OiAwLjI4LFxuICAgICAgZW1pc3NpdmU6IG5ldyBUSFJFRS5Db2xvcigweDFiMzA0MiksXG4gICAgICBlbWlzc2l2ZUludGVuc2l0eTogMC4yNCxcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgb3BhY2l0eTogMC41LFxuICAgIH0pO1xuICAgIHRoaXMuZGlzcG9zYWJsZU1hdGVyaWFscy5wdXNoKHRoaXMuZnJvemVuQmxvY2tNYXRlcmlhbCk7XG5cbiAgICAvLyA1Yi4gU2luZ2xlIEluc3RhbmNlZE1lc2ggZm9yIGFsbCA2NCBwbGFjZWQgYm9hcmQgY3ViZXMgKDEgZHJhdyBjYWxsIGluc3RlYWQgb2YgNjQhKVxuICAgIC8vIFByZS1wb3B1bGF0ZSBzdWJ0bGUgbmF0dXJhbCBtYXBsZSBwbGFuayB0aW50IHZhcmlhdGlvbiAoXHUwMEIxMyUpIGJlZm9yZSBzaGFkZXIgd2FybXVwXG4gICAgY29uc3QgZ29sZE1hdCA9IHRoaXMuYmxvY2tNYXRlcmlhbHMuZ2V0KCdnb2xkJykhO1xuICAgIHRoaXMuYm9hcmRJbnN0YW5jZWRNZXNoID0gbmV3IFRIUkVFLkluc3RhbmNlZE1lc2godGhpcy5jdWJlR2VvbWV0cnksIGdvbGRNYXQsIFRPVEFMX0NFTExTKTtcbiAgICB0aGlzLmJvYXJkSW5zdGFuY2VkTWVzaC5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICB0aGlzLmJvYXJkSW5zdGFuY2VkTWVzaC5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICB0aGlzLmJvYXJkSW5zdGFuY2VkTWVzaC5mcnVzdHVtQ3VsbGVkID0gZmFsc2U7XG4gICAgY29uc3QgbWFwbGVUaW50cyA9IFsweGZmZmZmZiwgMHhmZGY3ZWEsIDB4ZmFmMmUwLCAweGZlZjllZSwgMHhmN2VlZGJdO1xuICAgIGNvbnN0IHRtcFRpbnQgPSBuZXcgVEhSRUUuQ29sb3IoKTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IFRPVEFMX0NFTExTOyBpKyspIHtcbiAgICAgIHRoaXMuYm9hcmRJbnN0YW5jZWRNZXNoLnNldE1hdHJpeEF0KGksIHRoaXMuemVyb01hdHJpeCk7XG4gICAgICB0bXBUaW50LnNldEhleChtYXBsZVRpbnRzWyhpICogNyArIChpID4+IDMpICogMykgJSBtYXBsZVRpbnRzLmxlbmd0aF0pO1xuICAgICAgdGhpcy5ib2FyZEluc3RhbmNlZE1lc2guc2V0Q29sb3JBdChpLCB0bXBUaW50KTtcbiAgICB9XG4gICAgdGhpcy5ib2FyZEluc3RhbmNlZE1lc2guaW5zdGFuY2VNYXRyaXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuICAgIGlmICh0aGlzLmJvYXJkSW5zdGFuY2VkTWVzaC5pbnN0YW5jZUNvbG9yKSB7XG4gICAgICB0aGlzLmJvYXJkSW5zdGFuY2VkTWVzaC5pbnN0YW5jZUNvbG9yLm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgICB9XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5ib2FyZEluc3RhbmNlZE1lc2gpO1xuXG4gICAgLy8gNWMuIFByZS1hbGxvY2F0ZSAzIHBvb2xlZCB0cmF5IGdyb3VwcyB4IDkgcmV1c2FibGUgY3ViZSBtZXNoZXMgKHplcm8gcnVudGltZSBtZXNoL2dyb3VwIGFsbG9jYXRpb25zKVxuICAgIGZvciAobGV0IHNsb3QgPSAwOyBzbG90IDwgMzsgc2xvdCsrKSB7XG4gICAgICBjb25zdCBncm91cCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgZ3JvdXAudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgY29uc3QgY3ViZXM6IFRIUkVFLk1lc2hbXSA9IFtdO1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBNQVhfQ0VMTFNfUEVSX1BJRUNFOyBpKyspIHtcbiAgICAgICAgY29uc3QgY3ViZSA9IG5ldyBUSFJFRS5NZXNoKHRoaXMuY3ViZUdlb21ldHJ5LCBnb2xkTWF0KTtcbiAgICAgICAgY3ViZS52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIGN1YmUuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgIGN1YmUucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICAgIGdyb3VwLmFkZChjdWJlKTtcbiAgICAgICAgY3ViZXMucHVzaChjdWJlKTtcbiAgICAgIH1cbiAgICAgIHRoaXMudHJheUdyb3VwLmFkZChncm91cCk7XG4gICAgICB0aGlzLnRyYXlTbG90R3JvdXBzLnB1c2goZ3JvdXApO1xuICAgICAgdGhpcy50cmF5U2xvdEN1YmVzLnB1c2goY3ViZXMpO1xuICAgIH1cblxuICAgIC8vIDYuIFBsYWNlbWVudCBnaG9zdCBwcmV2aWV3IHBvb2wgKHVwIHRvIDkgY2VsbHMgZm9yIDN4MyBzcXVhcmUpXG4gICAgdGhpcy5naG9zdE1hdGVyaWFsID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiBuZXcgVEhSRUUuQ29sb3IoMHhmZmRmYTApLFxuICAgICAgZW1pc3NpdmU6IG5ldyBUSFJFRS5Db2xvcigweGU2YTUzYSksXG4gICAgICBlbWlzc2l2ZUludGVuc2l0eTogMC40OCxcbiAgICAgIHJvdWdobmVzczogMC40MixcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgb3BhY2l0eTogMC40NixcbiAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgIH0pO1xuICAgIHRoaXMuZ2hvc3RCbGFzdE1hdGVyaWFsID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiBuZXcgVEhSRUUuQ29sb3IoMHhmZmYxYzQpLFxuICAgICAgZW1pc3NpdmU6IG5ldyBUSFJFRS5Db2xvcigweGZmYmU0MiksXG4gICAgICBlbWlzc2l2ZUludGVuc2l0eTogMC45MixcbiAgICAgIHJvdWdobmVzczogMC4zLFxuICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICBvcGFjaXR5OiAwLjY1LFxuICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgfSk7XG4gICAgdGhpcy5kaXNwb3NhYmxlTWF0ZXJpYWxzLnB1c2godGhpcy5naG9zdE1hdGVyaWFsLCB0aGlzLmdob3N0Qmxhc3RNYXRlcmlhbCk7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCA5OyBpKyspIHtcbiAgICAgIGNvbnN0IG0gPSBuZXcgVEhSRUUuTWVzaCh0aGlzLmN1YmVHZW9tZXRyeSwgdGhpcy5naG9zdE1hdGVyaWFsKTtcbiAgICAgIG0udmlzaWJsZSA9IGZhbHNlO1xuICAgICAgbS5zY2FsZS5zZXQoMC45NiwgMC40MiwgMC45Nik7XG4gICAgICB0aGlzLmdob3N0R3JvdXAuYWRkKG0pO1xuICAgICAgdGhpcy5naG9zdE1lc2hlcy5wdXNoKG0pO1xuICAgIH1cblxuICAgIC8vIExpbmUtY29tcGxldGlvbiBwcmV2aWV3IGhpZ2hsaWdodCBwbGFuZXMgKHVwIHRvIDYgbGluZXMgYXQgb25jZSlcbiAgICBjb25zdCBobEdlbyA9IG5ldyBUSFJFRS5QbGFuZUdlb21ldHJ5KDEsIDEpO1xuICAgIGhsR2VvLnJvdGF0ZVgoLU1hdGguUEkgLyAyKTtcbiAgICBjb25zdCBobE1hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHhmZmQzNmUsXG4gICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgIG9wYWNpdHk6IDAuMjgsXG4gICAgICBibGVuZGluZzogVEhSRUUuQWRkaXRpdmVCbGVuZGluZyxcbiAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgIH0pO1xuICAgIHRoaXMuZGlzcG9zYWJsZUdlb21ldHJpZXMucHVzaChobEdlbyk7XG4gICAgdGhpcy5kaXNwb3NhYmxlTWF0ZXJpYWxzLnB1c2goaGxNYXQpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgNjsgaSsrKSB7XG4gICAgICBjb25zdCBtID0gbmV3IFRIUkVFLk1lc2goaGxHZW8sIGhsTWF0KTtcbiAgICAgIG0udmlzaWJsZSA9IGZhbHNlO1xuICAgICAgdGhpcy5saW5lSGlnaGxpZ2h0R3JvdXAuYWRkKG0pO1xuICAgICAgdGhpcy5saW5lSGlnaGxpZ2h0TWVzaGVzLnB1c2gobSk7XG4gICAgfVxuXG4gICAgLy8gNy4gR3JvdW5kZWQgc29mdCBjb250YWN0IHNoYWRvdyB1bmRlciBsaWZ0ZWQgZHJhZ2dlZCBibG9jayAoaGlkZGVuIHdoZW4gaWRsZSlcbiAgICB0aGlzLmRyYWdTaGFkb3dNYXQgPSBuZXcgVEhSRUUuU2hhZGVyTWF0ZXJpYWwoe1xuICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgIHBvbHlnb25PZmZzZXQ6IHRydWUsXG4gICAgICBwb2x5Z29uT2Zmc2V0RmFjdG9yOiAtMSxcbiAgICAgIHVuaWZvcm1zOiB7IHVPcGFjaXR5OiB7IHZhbHVlOiAwLjQyIH0gfSxcbiAgICAgIHZlcnRleFNoYWRlcjogYFxuICAgICAgICB2YXJ5aW5nIHZlYzIgdlV2O1xuICAgICAgICB2b2lkIG1haW4oKSB7XG4gICAgICAgICAgdlV2ID0gdXY7XG4gICAgICAgICAgZ2xfUG9zaXRpb24gPSBwcm9qZWN0aW9uTWF0cml4ICogbW9kZWxWaWV3TWF0cml4ICogdmVjNChwb3NpdGlvbiwgMS4wKTtcbiAgICAgICAgfVxuICAgICAgYCxcbiAgICAgIGZyYWdtZW50U2hhZGVyOiBgXG4gICAgICAgIHVuaWZvcm0gZmxvYXQgdU9wYWNpdHk7XG4gICAgICAgIHZhcnlpbmcgdmVjMiB2VXY7XG4gICAgICAgIHZvaWQgbWFpbigpIHtcbiAgICAgICAgICBmbG9hdCBkID0gbGVuZ3RoKHZVdiAtIDAuNSkgKiAyLjA7XG4gICAgICAgICAgZmxvYXQgYWxwaGEgPSAoMS4wIC0gc21vb3Roc3RlcCgwLjA4LCAxLjAsIGQpKSAqIHVPcGFjaXR5O1xuICAgICAgICAgIGdsX0ZyYWdDb2xvciA9IHZlYzQoMC4wNSwgMC4wMiwgMC4wMSwgYWxwaGEpO1xuICAgICAgICB9XG4gICAgICBgLFxuICAgIH0pO1xuICAgIGNvbnN0IGRyYWdTaGFkb3dHZW8gPSBuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSgzLjgsIDMuOCk7XG4gICAgZHJhZ1NoYWRvd0dlby5yb3RhdGVYKC1NYXRoLlBJIC8gMik7XG4gICAgdGhpcy5kaXNwb3NhYmxlR2VvbWV0cmllcy5wdXNoKGRyYWdTaGFkb3dHZW8pO1xuICAgIHRoaXMuZGlzcG9zYWJsZU1hdGVyaWFscy5wdXNoKHRoaXMuZHJhZ1NoYWRvd01hdCk7XG4gICAgdGhpcy5kcmFnU2hhZG93TWVzaCA9IG5ldyBUSFJFRS5NZXNoKGRyYWdTaGFkb3dHZW8sIHRoaXMuZHJhZ1NoYWRvd01hdCk7XG4gICAgdGhpcy5kcmFnU2hhZG93TWVzaC5wb3NpdGlvbi5zZXQoMCwgQk9BUkRfRkxPT1JfWSArIDAuMDIsIDApO1xuICAgIHRoaXMuZHJhZ1NoYWRvd01lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgIHRoaXMuc2NlbmUuYWRkKHRoaXMuZHJhZ1NoYWRvd01lc2gpO1xuXG4gICAgLy8gOC4gVkZYIHN5c3RlbSAoaW5kaXZpZHVhbCAxeDEgc3RyYWlnaHQtZG93biBibG9jayBkcm9wLCBzdWJ0bGUgcGxhY2VtZW50IGR1c3QsIGxpbmUgaGlnaGxpZ2h0IHN0cmlwcylcbiAgICB0aGlzLnZmeCA9IG5ldyBCbGFzdFZmeFN5c3RlbSh0aGlzLmN1YmVHZW9tZXRyeSwgZ29sZE1hdCk7XG4gICAgdGhpcy52Znguc2V0TG93UXVhbGl0eSh0aGlzLnF1YWxpdHlUaWVyID09PSAnbG93Jyk7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy52ZnguZ3JvdXApO1xuXG4gICAgLy8gOS4gUG9wdWxhdGUgYSBkZWNvcmF0aXZlIHdlbGNvbWluZyBib2FyZCBhcnJhbmdlbWVudCBmb3IgdGhlIGxpdmUgVGl0bGUgc2NyZWVuXG4gICAgdGhpcy5zZWVkVGl0bGVEZW1vQmxvY2tzKCk7XG5cbiAgICAvLyAxMC4gV2ViR0wyIGFzeW5jIHNoYWRlciB3YXJtLXVwIChwcmltaW5nIGdvbGQgKyBmcm96ZW4gbWF0ZXJpYWxzICsgZ2hvc3QgKyBpbnN0YW5jZWQgVkZYKVxuICAgIGNvbnN0IHdhcm11cFN0YWdpbmc6IFRIUkVFLk9iamVjdDNEW10gPSBbXTtcbiAgICBmb3IgKGNvbnN0IGNvbG9ySWQgb2YgV09PRF9DT0xPUl9JRFMpIHtcbiAgICAgIGNvbnN0IG0gPSBuZXcgVEhSRUUuTWVzaCh0aGlzLmN1YmVHZW9tZXRyeSwgdGhpcy5ibG9ja01hdGVyaWFscy5nZXQoY29sb3JJZCkhKTtcbiAgICAgIG0uY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICBtLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgbS5wb3NpdGlvbi5zZXQoMCwgLTEwLCAwKTtcbiAgICAgIHdhcm11cFN0YWdpbmcucHVzaChtKTtcbiAgICB9XG4gICAgY29uc3QgZnJvemVuUHJpbWVyID0gbmV3IFRIUkVFLk1lc2godGhpcy5jdWJlR2VvbWV0cnksIHRoaXMuZnJvemVuQmxvY2tNYXRlcmlhbCk7XG4gICAgZnJvemVuUHJpbWVyLmNhc3RTaGFkb3cgPSBmYWxzZTtcbiAgICBmcm96ZW5QcmltZXIucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgZnJvemVuUHJpbWVyLnBvc2l0aW9uLnNldCgwLCAtMTAsIDApO1xuICAgIHdhcm11cFN0YWdpbmcucHVzaChmcm96ZW5QcmltZXIpO1xuICAgIGNvbnN0IGdob3N0Qmxhc3RQcmltZXIgPSBuZXcgVEhSRUUuTWVzaCh0aGlzLmN1YmVHZW9tZXRyeSwgdGhpcy5naG9zdEJsYXN0TWF0ZXJpYWwpO1xuICAgIGdob3N0Qmxhc3RQcmltZXIucG9zaXRpb24uc2V0KDAsIC0xMCwgMCk7XG4gICAgd2FybXVwU3RhZ2luZy5wdXNoKGdob3N0Qmxhc3RQcmltZXIpO1xuXG4gICAgdGhpcy5yZW5kZXJlci5zaGFkb3dNYXAubmVlZHNVcGRhdGUgPSB0cnVlO1xuICAgIGF3YWl0IHdhcm11cFNoYWRlcnMoe1xuICAgICAgcmVuZGVyZXI6IHRoaXMucmVuZGVyZXIsXG4gICAgICBzY2VuZTogdGhpcy5zY2VuZSxcbiAgICAgIGNhbWVyYTogdGhpcy5jYW1lcmEsXG4gICAgICBkZWZlcnJlZE9iamVjdHM6IHdhcm11cFN0YWdpbmcsXG4gICAgICB0ZXh0dXJlczogdGhpcy5sb2FkZWRUZXh0dXJlcyxcbiAgICB9KTtcbiAgICB0aGlzLnNoYWRvd3NEaXJ0eSA9IHRydWU7XG4gICAgdGhpcy5uZWVkc1JlbmRlciA9IHRydWU7XG4gIH1cblxuICBwcml2YXRlIGNyZWF0ZUlubmVyQ2VsbFNoYWRvd01hdGVyaWFsKCk6IFRIUkVFLlNoYWRlck1hdGVyaWFsIHtcbiAgICByZXR1cm4gbmV3IFRIUkVFLlNoYWRlck1hdGVyaWFsKHtcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICB2ZXJ0ZXhTaGFkZXI6IGBcbiAgICAgICAgdmFyeWluZyB2ZWMyIHZVdjtcbiAgICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICAgIHZVdiA9IHV2O1xuICAgICAgICAgIGdsX1Bvc2l0aW9uID0gcHJvamVjdGlvbk1hdHJpeCAqIG1vZGVsVmlld01hdHJpeCAqIHZlYzQocG9zaXRpb24sIDEuMCk7XG4gICAgICAgIH1cbiAgICAgIGAsXG4gICAgICBmcmFnbWVudFNoYWRlcjogYFxuICAgICAgICB2YXJ5aW5nIHZlYzIgdlV2O1xuICAgICAgICB2b2lkIG1haW4oKSB7XG4gICAgICAgICAgdmVjMiBlZGdlID0gbWluKHZVdiwgMS4wIC0gdlV2KTtcbiAgICAgICAgICBmbG9hdCBkID0gbWluKGVkZ2UueCwgZWRnZS55KTtcbiAgICAgICAgICBmbG9hdCBpbm5lckFPID0gMS4wIC0gc21vb3Roc3RlcCgwLjAsIDAuMjIsIGQpO1xuICAgICAgICAgIGZsb2F0IGRpclNoYWRlID0gc21vb3Roc3RlcCgwLjUsIDEuMCwgdlV2LnkpICogMC4xNCArIHNtb290aHN0ZXAoMC41LCAxLjAsIHZVdi54KSAqIDAuMTA7XG4gICAgICAgICAgZmxvYXQgYWxwaGEgPSBjbGFtcChpbm5lckFPICogMC40MiArIGRpclNoYWRlLCAwLjAsIDAuNTIpO1xuICAgICAgICAgIGdsX0ZyYWdDb2xvciA9IHZlYzQoMC4wNiwgMC4wMywgMC4wMSwgYWxwaGEpO1xuICAgICAgICB9XG4gICAgICBgLFxuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSBzZWVkVGl0bGVEZW1vQmxvY2tzKCk6IHZvaWQge1xuICAgIGNvbnN0IGRlbW9Db29yZHM6IEFycmF5PFtudW1iZXIsIG51bWJlcl0+ID0gW1xuICAgICAgWzIsIDJdLCBbMiwgM10sIFszLCAyXSxcbiAgICAgIFsyLCA0XSwgWzIsIDVdLCBbMywgNV0sIFs0LCA1XSxcbiAgICAgIFs0LCAyXSwgWzQsIDNdLCBbNSwgMl0sIFs1LCAzXSxcbiAgICAgIFs1LCA0XSwgWzUsIDVdLCBbNSwgNl0sXG4gICAgICBbMywgM10sIFszLCA0XSxcbiAgICAgIFsxLCAzXSwgWzEsIDRdLFxuICAgIF07XG4gICAgZm9yIChjb25zdCBbciwgY10gb2YgZGVtb0Nvb3Jkcykge1xuICAgICAgdGhpcy5hZGRCb2FyZEN1YmUociwgYywgJ2dvbGQnLCBmYWxzZSk7XG4gICAgfVxuICB9XG5cbiAgY2VsbFRvV29ybGRJbnRvKHI6IG51bWJlciwgYzogbnVtYmVyLCBvdXQ6IFRIUkVFLlZlY3RvcjMpOiBUSFJFRS5WZWN0b3IzIHtcbiAgICBjb25zdCB4ID0gKGMgLSAzLjUpICogQ0VMTF9TSVpFO1xuICAgIGNvbnN0IHogPSBCT0FSRF9DRU5URVJfWiArIChyIC0gMy41KSAqIENFTExfU0laRTtcbiAgICByZXR1cm4gb3V0LnNldCh4LCBCT0FSRF9GTE9PUl9ZLCB6KTtcbiAgfVxuXG4gIGNlbGxUb1dvcmxkKHI6IG51bWJlciwgYzogbnVtYmVyKTogVEhSRUUuVmVjdG9yMyB7XG4gICAgcmV0dXJuIHRoaXMuY2VsbFRvV29ybGRJbnRvKHIsIGMsIG5ldyBUSFJFRS5WZWN0b3IzKCkpO1xuICB9XG5cbiAgLyoqXG4gICAqIFplcm8tYWxsb2NhdGlvbiBjb250aW51b3VzIGZsb2F0aW5nLXBvaW50IGdyaWQgb3JpZ2luIChmbG9hdFIsIGZsb2F0QykgZm9yIGEgcGllY2UgY2VudGVyZWQgYXQgKHd4LCB3eikuXG4gICAqL1xuICB3b3JsZFRvR3JpZEZsb2F0SW50byhcbiAgICB3eDogbnVtYmVyLFxuICAgIHd6OiBudW1iZXIsXG4gICAgc2hhcGU6IFBvbHlvbWlub1NoYXBlLFxuICAgIG91dDogeyBmbG9hdFI6IG51bWJlcjsgZmxvYXRDOiBudW1iZXIgfSxcbiAgKTogdm9pZCB7XG4gICAgY29uc3QgaGFsZlcgPSAoKHNoYXBlLmNvbHMgLSAxKSAqIENFTExfU0laRSkgLyAyO1xuICAgIGNvbnN0IGhhbGZIID0gKChzaGFwZS5yb3dzIC0gMSkgKiBDRUxMX1NJWkUpIC8gMjtcbiAgICBjb25zdCB0b3BMZWZ0WCA9IHd4IC0gaGFsZlc7XG4gICAgY29uc3QgdG9wTGVmdFogPSB3eiAtIGhhbGZIO1xuICAgIG91dC5mbG9hdEMgPSB0b3BMZWZ0WCAvIENFTExfU0laRSArIDMuNTtcbiAgICBvdXQuZmxvYXRSID0gKHRvcExlZnRaIC0gQk9BUkRfQ0VOVEVSX1opIC8gQ0VMTF9TSVpFICsgMy41O1xuICB9XG5cbiAgLyoqXG4gICAqIENvbXB1dGVzIGNvbnRpbnVvdXMgZmxvYXRpbmctcG9pbnQgZ3JpZCBvcmlnaW4gKGZsb2F0UiwgZmxvYXRDKSBmb3IgYSBwaWVjZSBjZW50ZXJlZCBhdCAod3gsIHd6KS5cbiAgICovXG4gIHdvcmxkVG9HcmlkRmxvYXQod3g6IG51bWJlciwgd3o6IG51bWJlciwgc2hhcGU6IFBvbHlvbWlub1NoYXBlKTogeyBmbG9hdFI6IG51bWJlcjsgZmxvYXRDOiBudW1iZXIgfSB7XG4gICAgY29uc3Qgb3V0ID0geyBmbG9hdFI6IDAsIGZsb2F0QzogMCB9O1xuICAgIHRoaXMud29ybGRUb0dyaWRGbG9hdEludG8od3gsIHd6LCBzaGFwZSwgb3V0KTtcbiAgICByZXR1cm4gb3V0O1xuICB9XG5cbiAgLyoqXG4gICAqIENvbXB1dGVzIGV4YWN0IGJvYXJkIGdyaWQgb3JpZ2luIChyb3csIGNvbCkgZm9yIGEgcGllY2UgY2VudGVyZWQgYXQgd29ybGQgKHd4LCB3eikuXG4gICAqL1xuICB3b3JsZFRvR3JpZE9yaWdpbih3eDogbnVtYmVyLCB3ejogbnVtYmVyLCBzaGFwZTogUG9seW9taW5vU2hhcGUpOiBDZWxsQ29vcmQge1xuICAgIGNvbnN0IHsgZmxvYXRSLCBmbG9hdEMgfSA9IHRoaXMud29ybGRUb0dyaWRGbG9hdCh3eCwgd3osIHNoYXBlKTtcbiAgICByZXR1cm4geyByOiBNYXRoLnJvdW5kKGZsb2F0UiksIGM6IE1hdGgucm91bmQoZmxvYXRDKSB9O1xuICB9XG5cbiAgLyoqXG4gICAqIENvbXB1dGVzIHRoZSB3b3JsZC1zcGFjZSBjZW50ZXIgb2YgYHNoYXBlYCB3aGVuIHBsYWNlZCBhdCBncmlkIG9yaWdpbiAob3JpZ2luUiwgb3JpZ2luQykuXG4gICAqL1xuICBwcml2YXRlIGdyaWRPcmlnaW5DZW50ZXJJbnRvKFxuICAgIG9yaWdpblI6IG51bWJlcixcbiAgICBvcmlnaW5DOiBudW1iZXIsXG4gICAgc2hhcGU6IFBvbHlvbWlub1NoYXBlLFxuICAgIG91dDogVEhSRUUuVmVjdG9yMyxcbiAgKTogVEhSRUUuVmVjdG9yMyB7XG4gICAgY29uc3QgY2VudGVyQyA9IG9yaWdpbkMgKyAoc2hhcGUuY29scyAtIDEpICogMC41O1xuICAgIGNvbnN0IGNlbnRlclIgPSBvcmlnaW5SICsgKHNoYXBlLnJvd3MgLSAxKSAqIDAuNTtcbiAgICByZXR1cm4gb3V0LnNldChcbiAgICAgIChjZW50ZXJDIC0gMy41KSAqIENFTExfU0laRSxcbiAgICAgIERSQUdfTElGVF9ZLFxuICAgICAgQk9BUkRfQ0VOVEVSX1ogKyAoY2VudGVyUiAtIDMuNSkgKiBDRUxMX1NJWkUsXG4gICAgKTtcbiAgfVxuXG4gIHJlZnJlc2hDYW52YXNSZWN0KCk6IHZvaWQge1xuICAgIHRoaXMuY2FudmFzUmVjdCA9IHRoaXMuY2FudmFzLmdldEJvdW5kaW5nQ2xpZW50UmVjdCgpO1xuICB9XG5cbiAgLyoqXG4gICAqIFplcm8tYWxsb2NhdGlvbiBzY3JlZW4tdG8tYm9hcmQtcGxhbmUgcmF5IGludGVyc2VjdGlvbiB1c2luZyBjYWNoZWQgY2FudmFzUmVjdC5cbiAgICogTm90ZTogcmV0dXJucyBhIHNoYXJlZCBWZWN0b3IzIGluc3RhbmNlOyBjb3B5IGlmIHJldGFpbmluZyBhY3Jvc3MgY2FsbHMuXG4gICAqL1xuICBzY3JlZW5Ub0JvYXJkUGxhbmUoY2xpZW50WDogbnVtYmVyLCBjbGllbnRZOiBudW1iZXIsIHRvdWNoTGlmdFB4ID0gMCk6IFRIUkVFLlZlY3RvcjMgfCBudWxsIHtcbiAgICBjb25zdCByZWN0ID0gdGhpcy5jYW52YXNSZWN0O1xuICAgIGlmIChyZWN0LndpZHRoIDw9IDAgfHwgcmVjdC5oZWlnaHQgPD0gMCkgcmV0dXJuIG51bGw7XG4gICAgY29uc3QgeCA9IGNsaWVudFggLSByZWN0LmxlZnQ7XG4gICAgY29uc3QgeSA9IGNsaWVudFkgLSByZWN0LnRvcCAtIHRvdWNoTGlmdFB4O1xuICAgIHRoaXMucG9pbnRlck5kYy5zZXQoKHggLyByZWN0LndpZHRoKSAqIDIgLSAxLCAtKHkgLyByZWN0LmhlaWdodCkgKiAyICsgMSk7XG4gICAgdGhpcy5yYXljYXN0ZXIuc2V0RnJvbUNhbWVyYSh0aGlzLnBvaW50ZXJOZGMsIHRoaXMuY2FtZXJhKTtcbiAgICByZXR1cm4gdGhpcy5yYXljYXN0ZXIucmF5LmludGVyc2VjdFBsYW5lKHRoaXMuZHJhZ1BsYW5lLCB0aGlzLmRyYWdIaXRWZWMpO1xuICB9XG5cbiAgLyoqXG4gICAqIEZpbmRzIHdoaWNoIHRyYXkgc2xvdCAoMCwgMSwgMikgd2FzIHRvdWNoZWQvY2xpY2tlZCwgd2l0aCBnZW5lcm91cyBmaW5nZXItZnJpZW5kbHkgaGl0IGJvdW5kcy5cbiAgICovXG4gIHBpY2tUcmF5U2xvdChjbGllbnRYOiBudW1iZXIsIGNsaWVudFk6IG51bWJlcik6IG51bWJlciB8IG51bGwge1xuICAgIHRoaXMucmVmcmVzaENhbnZhc1JlY3QoKTtcbiAgICBjb25zdCBoaXQgPSB0aGlzLnNjcmVlblRvQm9hcmRQbGFuZShjbGllbnRYLCBjbGllbnRZLCAwKTtcbiAgICBpZiAoIWhpdCkgcmV0dXJuIG51bGw7XG5cbiAgICAvLyBNdXN0IGJlIGluIHRoZSBsb3dlciB0cmF5IHpvbmVcbiAgICBpZiAoaGl0LnogPCAzLjEgfHwgaGl0LnogPiA4LjIpIHJldHVybiBudWxsO1xuXG4gICAgbGV0IGJlc3RTbG90OiBudW1iZXIgfCBudWxsID0gbnVsbDtcbiAgICBsZXQgYmVzdERpc3QgPSAyLjA1OyAvLyBnZW5lcm91cyB0aHVtYiB0YXAgcmFkaXVzXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCAzOyBpKyspIHtcbiAgICAgIGNvbnN0IHR2ID0gdGhpcy50cmF5VmlzdWFsc1tpXTtcbiAgICAgIGlmICghdHYgfHwgdHYucGllY2UucGxhY2VkKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IGR4ID0gaGl0LnggLSB0di5yZXN0UG9zLng7XG4gICAgICBjb25zdCBkeiA9IGhpdC56IC0gdHYucmVzdFBvcy56O1xuICAgICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QoZHgsIGR6KTtcbiAgICAgIGlmIChkaXN0IDwgYmVzdERpc3QpIHtcbiAgICAgICAgYmVzdERpc3QgPSBkaXN0O1xuICAgICAgICBiZXN0U2xvdCA9IGk7XG4gICAgICB9XG4gICAgfVxuICAgIHJldHVybiBiZXN0U2xvdDtcbiAgfVxuXG4gIHByaXZhdGUgd3JpdGVCb2FyZENlbGxNYXRyaXgoaWR4OiBudW1iZXIsIHlQb3M6IG51bWJlciwgeHpTY2FsZTogbnVtYmVyLCB5U2NhbGU6IG51bWJlcik6IHZvaWQge1xuICAgIGNvbnN0IHIgPSAoaWR4IC8gR1JJRF9TSVpFKSB8IDA7XG4gICAgY29uc3QgYyA9IGlkeCAtIHIgKiBHUklEX1NJWkU7XG4gICAgdGhpcy5jZWxsVG9Xb3JsZEludG8ociwgYywgdGhpcy50bXBWZWMzKTtcbiAgICB0aGlzLmJvYXJkRHVtbXkucG9zaXRpb24uc2V0KHRoaXMudG1wVmVjMy54LCB5UG9zLCB0aGlzLnRtcFZlYzMueik7XG4gICAgLy8gVmFyeSB3b29kIGdyYWluIG9yaWVudGF0aW9uIHN1YnRseSBhY3Jvc3MgYWRqYWNlbnQgdGlsZXMgd2hpbGUga2VlcGluZyAzRCBiZXZlbCBsaWdodGluZyBsb2NrZWQgdG8ga2V5IGxpZ2h0XG4gICAgdGhpcy5ib2FyZER1bW15LnJvdGF0aW9uLnNldCgwLCAoKCgociAqIDcgKyBjICogMTMpICUgNCkgKyA0KSAlIDQpICogKE1hdGguUEkgLyAyKSwgMCk7XG4gICAgdGhpcy5ib2FyZER1bW15LnNjYWxlLnNldCh4elNjYWxlLCB5U2NhbGUsIHh6U2NhbGUpO1xuICAgIHRoaXMuYm9hcmREdW1teS51cGRhdGVNYXRyaXgoKTtcbiAgICB0aGlzLmJvYXJkSW5zdGFuY2VkTWVzaC5zZXRNYXRyaXhBdChpZHgsIHRoaXMuYm9hcmREdW1teS5tYXRyaXgpO1xuICB9XG5cbiAgY2xlYXJCb2FyZFZpc3VhbHMoKTogdm9pZCB7XG4gICAgdGhpcy5jZWxsT2NjdXBpZWQuZmlsbCgwKTtcbiAgICB0aGlzLmNlbGxCb3VuY2VULmZpbGwoMSk7XG4gICAgdGhpcy5ib3VuY2luZ0luZGljZXMubGVuZ3RoID0gMDtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IFRPVEFMX0NFTExTOyBpKyspIHtcbiAgICAgIHRoaXMuYm9hcmRJbnN0YW5jZWRNZXNoLnNldE1hdHJpeEF0KGksIHRoaXMuemVyb01hdHJpeCk7XG4gICAgfVxuICAgIHRoaXMuYm9hcmRJbnN0YW5jZWRNZXNoLmluc3RhbmNlTWF0cml4Lm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgICB0aGlzLnNoYWRvd3NEaXJ0eSA9IHRydWU7XG4gICAgdGhpcy5uZWVkc1JlbmRlciA9IHRydWU7XG4gIH1cblxuICBzeW5jQm9hcmRGcm9tR3JpZChncmlkOiBCb2FyZEdyaWQpOiB2b2lkIHtcbiAgICB0aGlzLmNsZWFyQm9hcmRWaXN1YWxzKCk7XG4gICAgZm9yIChsZXQgciA9IDA7IHIgPCBHUklEX1NJWkU7IHIrKykge1xuICAgICAgZm9yIChsZXQgYyA9IDA7IGMgPCBHUklEX1NJWkU7IGMrKykge1xuICAgICAgICBjb25zdCBjZWxsID0gZ3JpZFtyXVtjXTtcbiAgICAgICAgaWYgKGNlbGwpIHtcbiAgICAgICAgICB0aGlzLmFkZEJvYXJkQ3ViZShyLCBjLCBjZWxsLmNvbG9ySWQsIGZhbHNlKTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIGFkZEJvYXJkQ3ViZShyOiBudW1iZXIsIGM6IG51bWJlciwgX2NvbG9ySWQ6IFdvb2RDb2xvcklkLCBhbmltYXRlQm91bmNlID0gdHJ1ZSk6IHZvaWQge1xuICAgIGNvbnN0IGlkeCA9IHIgKiBHUklEX1NJWkUgKyBjO1xuICAgIHRoaXMuY2VsbE9jY3VwaWVkW2lkeF0gPSAxO1xuICAgIGlmIChhbmltYXRlQm91bmNlKSB7XG4gICAgICB0aGlzLmNlbGxCb3VuY2VUW2lkeF0gPSAwO1xuICAgICAgaWYgKCF0aGlzLmJvdW5jaW5nSW5kaWNlcy5pbmNsdWRlcyhpZHgpKSB7XG4gICAgICAgIHRoaXMuYm91bmNpbmdJbmRpY2VzLnB1c2goaWR4KTtcbiAgICAgIH1cbiAgICAgIHRoaXMud3JpdGVCb2FyZENlbGxNYXRyaXgoaWR4LCBCT0FSRF9GTE9PUl9ZICsgMC4yNCwgMS4wLCAxLjA2KTtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5jZWxsQm91bmNlVFtpZHhdID0gMTtcbiAgICAgIHRoaXMud3JpdGVCb2FyZENlbGxNYXRyaXgoaWR4LCBCT0FSRF9GTE9PUl9ZLCAxLCAxKTtcbiAgICB9XG4gICAgdGhpcy5ib2FyZEluc3RhbmNlZE1lc2guaW5zdGFuY2VNYXRyaXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuICAgIHRoaXMuc2hhZG93c0RpcnR5ID0gdHJ1ZTtcbiAgICB0aGlzLm5lZWRzUmVuZGVyID0gdHJ1ZTtcbiAgfVxuXG4gIHJlbW92ZUJvYXJkQ2VsbHMoY2VsbHM6IENlbGxDb29yZFtdKTogdm9pZCB7XG4gICAgaWYgKGNlbGxzLmxlbmd0aCA9PT0gMCkgcmV0dXJuO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgY2VsbHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IGlkeCA9IGNlbGxzW2ldLnIgKiBHUklEX1NJWkUgKyBjZWxsc1tpXS5jO1xuICAgICAgdGhpcy5jZWxsT2NjdXBpZWRbaWR4XSA9IDA7XG4gICAgICB0aGlzLmNlbGxCb3VuY2VUW2lkeF0gPSAxO1xuICAgICAgdGhpcy5ib2FyZEluc3RhbmNlZE1lc2guc2V0TWF0cml4QXQoaWR4LCB0aGlzLnplcm9NYXRyaXgpO1xuICAgIH1cbiAgICB0aGlzLmJvYXJkSW5zdGFuY2VkTWVzaC5pbnN0YW5jZU1hdHJpeC5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gICAgdGhpcy5zaGFkb3dzRGlydHkgPSB0cnVlO1xuICAgIHRoaXMubmVlZHNSZW5kZXIgPSB0cnVlO1xuICB9XG5cbiAgc2V0VHJheVBpZWNlcyhwaWVjZXM6IFRyYXlQaWVjZVtdKTogdm9pZCB7XG4gICAgLy8gSGlkZSBhbGwgcG9vbGVkIHNsb3QgZ3JvdXBzIGZpcnN0ICh6ZXJvIG9iamVjdCBhbGxvY2F0aW9ucyBvciBHQyBjaHVybilcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDM7IGkrKykge1xuICAgICAgY29uc3QgZ3JwID0gdGhpcy50cmF5U2xvdEdyb3Vwc1tpXTtcbiAgICAgIGlmIChncnApIGdycC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLnRyYXlWaXN1YWxzW2ldID0gbnVsbDtcbiAgICB9XG4gICAgdGhpcy5hY3RpdmVEcmFnU2xvdCA9IG51bGw7XG5cbiAgICBmb3IgKGxldCBwSWR4ID0gMDsgcElkeCA8IHBpZWNlcy5sZW5ndGg7IHBJZHgrKykge1xuICAgICAgY29uc3QgcGllY2UgPSBwaWVjZXNbcElkeF07XG4gICAgICBpZiAocGllY2UucGxhY2VkKSBjb250aW51ZTtcblxuICAgICAgY29uc3Qgc2xvdCA9IHBpZWNlLnNsb3RJbmRleDtcbiAgICAgIGNvbnN0IGdyb3VwID0gdGhpcy50cmF5U2xvdEdyb3Vwc1tzbG90XTtcbiAgICAgIGNvbnN0IGN1YmVzID0gdGhpcy50cmF5U2xvdEN1YmVzW3Nsb3RdO1xuICAgICAgaWYgKCFncm91cCB8fCAhY3ViZXMpIGNvbnRpbnVlO1xuXG4gICAgICBjb25zdCBtYXQgPSBwaWVjZS5mcm96ZW5cbiAgICAgICAgPyB0aGlzLmZyb3plbkJsb2NrTWF0ZXJpYWxcbiAgICAgICAgOiB0aGlzLmJsb2NrTWF0ZXJpYWxzLmdldChwaWVjZS5jb2xvcklkKSE7XG5cbiAgICAgIGNvbnN0IG9mZnNldFggPSAoKHBpZWNlLnNoYXBlLmNvbHMgLSAxKSAqIENFTExfU0laRSkgLyAyO1xuICAgICAgY29uc3Qgb2Zmc2V0WiA9ICgocGllY2Uuc2hhcGUucm93cyAtIDEpICogQ0VMTF9TSVpFKSAvIDI7XG4gICAgICBjb25zdCBjZWxscyA9IHBpZWNlLnNoYXBlLmNlbGxzO1xuXG4gICAgICBmb3IgKGxldCBpID0gMDsgaSA8IE1BWF9DRUxMU19QRVJfUElFQ0U7IGkrKykge1xuICAgICAgICBjb25zdCBjdWJlID0gY3ViZXNbaV07XG4gICAgICAgIGlmIChpIDwgY2VsbHMubGVuZ3RoKSB7XG4gICAgICAgICAgY29uc3QgY2VsbCA9IGNlbGxzW2ldO1xuICAgICAgICAgIGN1YmUubWF0ZXJpYWwgPSBtYXQ7XG4gICAgICAgICAgY3ViZS5wb3NpdGlvbi5zZXQoY2VsbC5jICogQ0VMTF9TSVpFIC0gb2Zmc2V0WCwgMCwgY2VsbC5yICogQ0VMTF9TSVpFIC0gb2Zmc2V0Wik7XG4gICAgICAgICAgY3ViZS5yb3RhdGlvbi55ID1cbiAgICAgICAgICAgICgoKChzbG90ICogMyArIGNlbGwuciAqIDUgKyBjZWxsLmMgKiAxMSkgJSA0KSArIDQpICUgNCkgKiAoTWF0aC5QSSAvIDIpO1xuICAgICAgICAgIGN1YmUuY2FzdFNoYWRvdyA9ICFwaWVjZS5mcm96ZW47XG4gICAgICAgICAgY3ViZS5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgICBjdWJlLnZpc2libGUgPSB0cnVlO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIGN1YmUudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICB9XG4gICAgICB9XG5cbiAgICAgIC8vIFNjYWxlIGRvd24gbGFyZ2UgNC01IHdpZGUgcGllY2VzIHNsaWdodGx5IGluIHRoZSB0cmF5IHNvIHRoZXkgbmV2ZXIgY29sbGlkZSB3aXRoIG5laWdoYm9yc1xuICAgICAgY29uc3QgbWF4U3BhbiA9IE1hdGgubWF4KHBpZWNlLnNoYXBlLnJvd3MsIHBpZWNlLnNoYXBlLmNvbHMpO1xuICAgICAgY29uc3QgYmFzZVJlc3RTY2FsZSA9IG1heFNwYW4gPj0gNSA/IDAuNDYgOiBtYXhTcGFuID09PSA0ID8gMC41MSA6IFRSQVlfUkVTVF9TQ0FMRTtcbiAgICAgIGNvbnN0IHJlc3RTY2FsZSA9IHBpZWNlLmZyb3plbiA/IGJhc2VSZXN0U2NhbGUgKiAwLjkgOiBiYXNlUmVzdFNjYWxlO1xuICAgICAgY29uc3QgcmVzdFkgPSBwaWVjZS5mcm96ZW4gPyAtMC4wMiA6IDAuMDI7XG5cbiAgICAgIGdyb3VwLnBvc2l0aW9uLnNldChUUkFZX1NMT1RfWFtzbG90XSwgcmVzdFksIFRSQVlfQ0VOVEVSX1opO1xuICAgICAgZ3JvdXAuc2NhbGUuc2V0U2NhbGFyKDAuMDEpO1xuICAgICAgZ3JvdXAudmlzaWJsZSA9IHRydWU7XG5cbiAgICAgIGxldCB0diA9IHRoaXMudHJheVZpc3VhbFBvb2xbc2xvdF07XG4gICAgICBpZiAoIXR2KSB7XG4gICAgICAgIHR2ID0ge1xuICAgICAgICAgIHNsb3RJbmRleDogc2xvdCxcbiAgICAgICAgICBncm91cCxcbiAgICAgICAgICBjdWJlcyxcbiAgICAgICAgICBwaWVjZSxcbiAgICAgICAgICByZXN0UG9zOiBuZXcgVEhSRUUuVmVjdG9yMyhUUkFZX1NMT1RfWFtzbG90XSwgcmVzdFksIFRSQVlfQ0VOVEVSX1opLFxuICAgICAgICAgIHRhcmdldFBvczogbmV3IFRIUkVFLlZlY3RvcjMoVFJBWV9TTE9UX1hbc2xvdF0sIHJlc3RZLCBUUkFZX0NFTlRFUl9aKSxcbiAgICAgICAgICBjdXJyZW50UG9zOiBuZXcgVEhSRUUuVmVjdG9yMyhUUkFZX1NMT1RfWFtzbG90XSwgcmVzdFksIFRSQVlfQ0VOVEVSX1opLFxuICAgICAgICAgIGJhc2VSZXN0U2NhbGUsXG4gICAgICAgICAgdGFyZ2V0U2NhbGU6IHJlc3RTY2FsZSxcbiAgICAgICAgICBjdXJyZW50U2NhbGU6IDAuMDEsXG4gICAgICAgICAgc3Bhd25BbmltVDogMCxcbiAgICAgICAgICBudWRnZVQ6IDAsXG4gICAgICAgICAgZnJvemVuQXBwbGllZDogcGllY2UuZnJvemVuLFxuICAgICAgICAgIHNldHRsZWQ6IGZhbHNlLFxuICAgICAgICB9O1xuICAgICAgICB0aGlzLnRyYXlWaXN1YWxQb29sW3Nsb3RdID0gdHY7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICB0di5waWVjZSA9IHBpZWNlO1xuICAgICAgICB0di5yZXN0UG9zLnNldChUUkFZX1NMT1RfWFtzbG90XSwgcmVzdFksIFRSQVlfQ0VOVEVSX1opO1xuICAgICAgICB0di50YXJnZXRQb3Muc2V0KFRSQVlfU0xPVF9YW3Nsb3RdLCByZXN0WSwgVFJBWV9DRU5URVJfWik7XG4gICAgICAgIHR2LmN1cnJlbnRQb3Muc2V0KFRSQVlfU0xPVF9YW3Nsb3RdLCByZXN0WSwgVFJBWV9DRU5URVJfWik7XG4gICAgICAgIHR2LmJhc2VSZXN0U2NhbGUgPSBiYXNlUmVzdFNjYWxlO1xuICAgICAgICB0di50YXJnZXRTY2FsZSA9IHJlc3RTY2FsZTtcbiAgICAgICAgdHYuY3VycmVudFNjYWxlID0gMC4wMTtcbiAgICAgICAgdHYuc3Bhd25BbmltVCA9IDA7XG4gICAgICAgIHR2Lm51ZGdlVCA9IDA7XG4gICAgICAgIHR2LmZyb3plbkFwcGxpZWQgPSBwaWVjZS5mcm96ZW47XG4gICAgICAgIHR2LnNldHRsZWQgPSBmYWxzZTtcbiAgICAgIH1cblxuICAgICAgdGhpcy50cmF5VmlzdWFsc1tzbG90XSA9IHR2O1xuICAgIH1cbiAgICB0aGlzLnNoYWRvd3NEaXJ0eSA9IHRydWU7XG4gICAgdGhpcy5uZWVkc1JlbmRlciA9IHRydWU7XG4gIH1cblxuICAvKipcbiAgICogU3luY2hyb25pemVzIHRoZSB2aXN1YWwgZnJvemVuL3VuZnJvemVuIHN0YXRlIG9mIGFsbCByZW1haW5pbmcgdHJheSBibG9ja3NcbiAgICogKGRpbW1lZCBmcm9zdGVkIG1hdGVyaWFsIHdoZW4gbG9ja2VkLCB3YXJtIGdvbGRlbiB3b29kICsgdW5sb2NrIHBvcCB3aGVuIHVuZnJvemVuKS5cbiAgICovXG4gIHN5bmNUcmF5RnJvemVuVmlzdWFscyhwaWVjZXM6IFRyYXlQaWVjZVtdLCBuZXdseVVuZnJvemVuOiBudW1iZXJbXSA9IFtdKTogdm9pZCB7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCAzOyBpKyspIHtcbiAgICAgIGNvbnN0IHR2ID0gdGhpcy50cmF5VmlzdWFsc1tpXTtcbiAgICAgIGNvbnN0IHBpZWNlID0gcGllY2VzW2ldO1xuICAgICAgaWYgKCF0diB8fCAhcGllY2UgfHwgcGllY2UucGxhY2VkKSBjb250aW51ZTtcblxuICAgICAgdHYucGllY2UgPSBwaWVjZTtcbiAgICAgIGlmICh0di5mcm96ZW5BcHBsaWVkICE9PSBwaWVjZS5mcm96ZW4pIHtcbiAgICAgICAgdHYuZnJvemVuQXBwbGllZCA9IHBpZWNlLmZyb3plbjtcbiAgICAgICAgY29uc3QgbWF0ID0gcGllY2UuZnJvemVuXG4gICAgICAgICAgPyB0aGlzLmZyb3plbkJsb2NrTWF0ZXJpYWxcbiAgICAgICAgICA6IHRoaXMuYmxvY2tNYXRlcmlhbHMuZ2V0KHBpZWNlLmNvbG9ySWQpITtcbiAgICAgICAgY29uc3QgY3ViZXMgPSB0di5jdWJlcztcbiAgICAgICAgZm9yIChsZXQgYyA9IDA7IGMgPCBjdWJlcy5sZW5ndGg7IGMrKykge1xuICAgICAgICAgIGNvbnN0IGN1YmUgPSBjdWJlc1tjXTtcbiAgICAgICAgICBpZiAoY3ViZS52aXNpYmxlKSB7XG4gICAgICAgICAgICBjdWJlLm1hdGVyaWFsID0gbWF0O1xuICAgICAgICAgICAgY3ViZS5jYXN0U2hhZG93ID0gIXBpZWNlLmZyb3plbjtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgdHYucmVzdFBvcy55ID0gcGllY2UuZnJvemVuID8gLTAuMDIgOiAwLjAyO1xuICAgICAgICBpZiAodGhpcy5hY3RpdmVEcmFnU2xvdCAhPT0gaSkge1xuICAgICAgICAgIHR2LnRhcmdldFBvcy5jb3B5KHR2LnJlc3RQb3MpO1xuICAgICAgICAgIHR2LnRhcmdldFNjYWxlID0gcGllY2UuZnJvemVuID8gdHYuYmFzZVJlc3RTY2FsZSAqIDAuOSA6IHR2LmJhc2VSZXN0U2NhbGU7XG4gICAgICAgICAgaWYgKG5ld2x5VW5mcm96ZW4ubGVuZ3RoID4gMCAmJiBuZXdseVVuZnJvemVuLmluY2x1ZGVzKGkpKSB7XG4gICAgICAgICAgICAvLyBDcmlzcCB1bmxvY2sgYm91bmNlIHNvIHRoZSBwbGF5ZXIgaW1tZWRpYXRlbHkgbm90aWNlcyB0aGUgYmxvY2sgdW5mcm96ZVxuICAgICAgICAgICAgdHYuY3VycmVudFNjYWxlID0gdHYuYmFzZVJlc3RTY2FsZSAqIDEuMTY7XG4gICAgICAgICAgfVxuICAgICAgICAgIHR2LnNldHRsZWQgPSBmYWxzZTtcbiAgICAgICAgfVxuICAgICAgICB0aGlzLnNoYWRvd3NEaXJ0eSA9IHRydWU7XG4gICAgICAgIHRoaXMubmVlZHNSZW5kZXIgPSB0cnVlO1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIC8qKlxuICAgKiBCcmllZiBob3Jpem9udGFsIGxvY2tlZCB3aWdnbGUgd2hlbiB0aGUgcGxheWVyIGF0dGVtcHRzIHRvIGRyYWcgYSBmcm96ZW4gdHJheSBibG9jay5cbiAgICovXG4gIG51ZGdlRnJvemVuVHJheVBpZWNlKHNsb3RJbmRleDogbnVtYmVyKTogdm9pZCB7XG4gICAgY29uc3QgdHYgPSB0aGlzLnRyYXlWaXN1YWxzW3Nsb3RJbmRleF07XG4gICAgaWYgKCF0diB8fCB0di5waWVjZS5wbGFjZWQpIHJldHVybjtcbiAgICB0di5udWRnZVQgPSAxLjA7XG4gICAgdHYuc2V0dGxlZCA9IGZhbHNlO1xuICAgIHRoaXMubmVlZHNSZW5kZXIgPSB0cnVlO1xuICB9XG5cbiAgaGlkZVRyYXlQaWVjZShzbG90SW5kZXg6IG51bWJlcik6IHZvaWQge1xuICAgIGNvbnN0IHR2ID0gdGhpcy50cmF5VmlzdWFsc1tzbG90SW5kZXhdO1xuICAgIGlmICh0dikge1xuICAgICAgdHYuZ3JvdXAudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgdGhpcy50cmF5VmlzdWFsc1tzbG90SW5kZXhdID0gbnVsbDtcbiAgICB9XG4gICAgaWYgKHRoaXMuYWN0aXZlRHJhZ1Nsb3QgPT09IHNsb3RJbmRleCkge1xuICAgICAgdGhpcy5hY3RpdmVEcmFnU2xvdCA9IG51bGw7XG4gICAgfVxuICAgIHRoaXMuaGlkZUdob3N0KCk7XG4gICAgdGhpcy5kcmFnU2hhZG93TWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5zaGFkb3dzRGlydHkgPSB0cnVlO1xuICAgIHRoaXMubmVlZHNSZW5kZXIgPSB0cnVlO1xuICB9XG5cbiAgdXBkYXRlRHJhZ1Zpc3VhbChcbiAgICBzbG90SW5kZXg6IG51bWJlcixcbiAgICB3b3JsZFBvczogVEhSRUUuVmVjdG9yMyxcbiAgICB2YWxpZE9yaWdpbjogQ2VsbENvb3JkIHwgbnVsbCxcbiAgICBwcmV2aWV3TGluZXM6IHsgcm93czogbnVtYmVyW107IGNvbHM6IG51bWJlcltdIH0gfCBudWxsLFxuICApOiB2b2lkIHtcbiAgICBjb25zdCB0diA9IHRoaXMudHJheVZpc3VhbHNbc2xvdEluZGV4XTtcbiAgICBpZiAoIXR2KSByZXR1cm47XG5cbiAgICB0aGlzLmFjdGl2ZURyYWdTbG90ID0gc2xvdEluZGV4O1xuICAgIHR2LnNldHRsZWQgPSBmYWxzZTtcbiAgICB0aGlzLm5lZWRzUmVuZGVyID0gdHJ1ZTtcblxuICAgIC8vIFNtb290aGx5IHRyYWNrIHBvaW50ZXIgd2l0aCBhIHN1YnRsZSAxNSUgbWFnbmV0aWMgc2V0dGxlIHRvd2FyZCB0aGUgc25hcHBlZCBjZWxsIGNlbnRlciB3aGVuIHZhbGlkXG4gICAgaWYgKHZhbGlkT3JpZ2luKSB7XG4gICAgICB0aGlzLmdyaWRPcmlnaW5DZW50ZXJJbnRvKHZhbGlkT3JpZ2luLnIsIHZhbGlkT3JpZ2luLmMsIHR2LnBpZWNlLnNoYXBlLCB0aGlzLnRtcFNuYXBWZWMpO1xuICAgICAgdHYudGFyZ2V0UG9zLnNldChcbiAgICAgICAgd29ybGRQb3MueCArICh0aGlzLnRtcFNuYXBWZWMueCAtIHdvcmxkUG9zLngpICogMC4xNSxcbiAgICAgICAgRFJBR19MSUZUX1ksXG4gICAgICAgIHdvcmxkUG9zLnogKyAodGhpcy50bXBTbmFwVmVjLnogLSB3b3JsZFBvcy56KSAqIDAuMTUsXG4gICAgICApO1xuICAgIH0gZWxzZSB7XG4gICAgICB0di50YXJnZXRQb3Muc2V0KHdvcmxkUG9zLngsIERSQUdfTElGVF9ZLCB3b3JsZFBvcy56KTtcbiAgICB9XG4gICAgdHYudGFyZ2V0U2NhbGUgPSBEUkFHX1NDQUxFO1xuXG4gICAgLy8gU2l6ZSAmIHNob3cgc29mdCBjb250YWN0IHNoYWRvdyAocG9zaXRpb24gdHJhY2tzIHR2LmN1cnJlbnRQb3MgaW4gdXBkYXRlKCkgc28gaXQgbmV2ZXIgZGV0YWNoZXMpXG4gICAgY29uc3Qgc3BhbiA9IE1hdGgubWF4KHR2LnBpZWNlLnNoYXBlLnJvd3MsIHR2LnBpZWNlLnNoYXBlLmNvbHMpO1xuICAgIGNvbnN0IHNoYWRvd1NjYWxlID0gMC41NSArIHNwYW4gKiAwLjI4O1xuICAgIHRoaXMuZHJhZ1NoYWRvd01lc2guc2NhbGUuc2V0KHNoYWRvd1NjYWxlLCAxLCBzaGFkb3dTY2FsZSk7XG4gICAgdGhpcy5kcmFnU2hhZG93TWVzaC52aXNpYmxlID0gdHJ1ZTtcblxuICAgIGlmICh2YWxpZE9yaWdpbikge1xuICAgICAgY29uc3Qgd2lsbEJsYXN0ID1cbiAgICAgICAgcHJldmlld0xpbmVzICE9PSBudWxsICYmIChwcmV2aWV3TGluZXMucm93cy5sZW5ndGggPiAwIHx8IHByZXZpZXdMaW5lcy5jb2xzLmxlbmd0aCA+IDApO1xuXG4gICAgICAvLyBEaXJ0eS1jaGVjazogb25seSB1cGRhdGUgZ2hvc3QgJiBsaW5lIGhpZ2hsaWdodCBtZXNoZXMgd2hlbiBzbmFwcGVkIGNlbGwgb3IgYmxhc3Qgc3RhdGUgY2hhbmdlZFxuICAgICAgaWYgKFxuICAgICAgICAhdGhpcy5naG9zdFZpc2libGUgfHxcbiAgICAgICAgdmFsaWRPcmlnaW4uciAhPT0gdGhpcy5sYXN0R2hvc3RSIHx8XG4gICAgICAgIHZhbGlkT3JpZ2luLmMgIT09IHRoaXMubGFzdEdob3N0QyB8fFxuICAgICAgICB3aWxsQmxhc3QgIT09IHRoaXMubGFzdEdob3N0Qmxhc3RcbiAgICAgICkge1xuICAgICAgICB0aGlzLmdob3N0VmlzaWJsZSA9IHRydWU7XG4gICAgICAgIHRoaXMubGFzdEdob3N0UiA9IHZhbGlkT3JpZ2luLnI7XG4gICAgICAgIHRoaXMubGFzdEdob3N0QyA9IHZhbGlkT3JpZ2luLmM7XG4gICAgICAgIHRoaXMubGFzdEdob3N0Qmxhc3QgPSB3aWxsQmxhc3Q7XG5cbiAgICAgICAgY29uc3QgZ2hvc3RNYXQgPSB3aWxsQmxhc3QgPyB0aGlzLmdob3N0Qmxhc3RNYXRlcmlhbCA6IHRoaXMuZ2hvc3RNYXRlcmlhbDtcbiAgICAgICAgY29uc3QgY2VsbHMgPSB0di5waWVjZS5zaGFwZS5jZWxscztcblxuICAgICAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMuZ2hvc3RNZXNoZXMubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgICBjb25zdCBnbSA9IHRoaXMuZ2hvc3RNZXNoZXNbaV07XG4gICAgICAgICAgaWYgKGkgPCBjZWxscy5sZW5ndGgpIHtcbiAgICAgICAgICAgIHRoaXMuY2VsbFRvV29ybGRJbnRvKHZhbGlkT3JpZ2luLnIgKyBjZWxsc1tpXS5yLCB2YWxpZE9yaWdpbi5jICsgY2VsbHNbaV0uYywgdGhpcy50bXBWZWMzKTtcbiAgICAgICAgICAgIGdtLnBvc2l0aW9uLnNldCh0aGlzLnRtcFZlYzMueCwgQk9BUkRfRkxPT1JfWSArIDAuMDIsIHRoaXMudG1wVmVjMy56KTtcbiAgICAgICAgICAgIGdtLm1hdGVyaWFsID0gZ2hvc3RNYXQ7XG4gICAgICAgICAgICBnbS52aXNpYmxlID0gdHJ1ZTtcbiAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgZ20udmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuXG4gICAgICAgIC8vIEhpZ2hsaWdodCBmdWxsIHJvd3MvY29sdW1ucyB0aGF0IHdvdWxkIGJsYXN0IG9uIGRyb3BcbiAgICAgICAgbGV0IGhsSWR4ID0gMDtcbiAgICAgICAgaWYgKHByZXZpZXdMaW5lcykge1xuICAgICAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgcHJldmlld0xpbmVzLnJvd3MubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgICAgIGlmIChobElkeCA+PSB0aGlzLmxpbmVIaWdobGlnaHRNZXNoZXMubGVuZ3RoKSBicmVhaztcbiAgICAgICAgICAgIGNvbnN0IG0gPSB0aGlzLmxpbmVIaWdobGlnaHRNZXNoZXNbaGxJZHgrK107XG4gICAgICAgICAgICB0aGlzLmNlbGxUb1dvcmxkSW50byhwcmV2aWV3TGluZXMucm93c1tpXSwgMy41LCB0aGlzLnRtcFZlYzMpO1xuICAgICAgICAgICAgbS5wb3NpdGlvbi5zZXQoMCwgQk9BUkRfRkxPT1JfWSArIDAuNTQsIHRoaXMudG1wVmVjMy56KTtcbiAgICAgICAgICAgIG0uc2NhbGUuc2V0KDguMDUsIDEsIDAuOTYpO1xuICAgICAgICAgICAgbS52aXNpYmxlID0gdHJ1ZTtcbiAgICAgICAgICB9XG4gICAgICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBwcmV2aWV3TGluZXMuY29scy5sZW5ndGg7IGkrKykge1xuICAgICAgICAgICAgaWYgKGhsSWR4ID49IHRoaXMubGluZUhpZ2hsaWdodE1lc2hlcy5sZW5ndGgpIGJyZWFrO1xuICAgICAgICAgICAgY29uc3QgbSA9IHRoaXMubGluZUhpZ2hsaWdodE1lc2hlc1tobElkeCsrXTtcbiAgICAgICAgICAgIHRoaXMuY2VsbFRvV29ybGRJbnRvKDMuNSwgcHJldmlld0xpbmVzLmNvbHNbaV0sIHRoaXMudG1wVmVjMyk7XG4gICAgICAgICAgICBtLnBvc2l0aW9uLnNldCh0aGlzLnRtcFZlYzMueCwgQk9BUkRfRkxPT1JfWSArIDAuNTQsIHRoaXMudG1wVmVjMy56KTtcbiAgICAgICAgICAgIG0uc2NhbGUuc2V0KDAuOTYsIDEsIDguMDUpO1xuICAgICAgICAgICAgbS52aXNpYmxlID0gdHJ1ZTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgZm9yIChsZXQgaSA9IGhsSWR4OyBpIDwgdGhpcy5saW5lSGlnaGxpZ2h0TWVzaGVzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgICAgdGhpcy5saW5lSGlnaGxpZ2h0TWVzaGVzW2ldLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH0gZWxzZSBpZiAodGhpcy5naG9zdFZpc2libGUpIHtcbiAgICAgIHRoaXMuaGlkZUdob3N0KCk7XG4gICAgfVxuICB9XG5cbiAgcmV0dXJuVHJheVBpZWNlKHNsb3RJbmRleDogbnVtYmVyKTogdm9pZCB7XG4gICAgY29uc3QgdHYgPSB0aGlzLnRyYXlWaXN1YWxzW3Nsb3RJbmRleF07XG4gICAgaWYgKHR2KSB7XG4gICAgICB0di50YXJnZXRQb3MuY29weSh0di5yZXN0UG9zKTtcbiAgICAgIHR2LnRhcmdldFNjYWxlID0gdHYucGllY2UuZnJvemVuID8gdHYuYmFzZVJlc3RTY2FsZSAqIDAuOSA6IHR2LmJhc2VSZXN0U2NhbGU7XG4gICAgICB0di5zZXR0bGVkID0gZmFsc2U7XG4gICAgfVxuICAgIGlmICh0aGlzLmFjdGl2ZURyYWdTbG90ID09PSBzbG90SW5kZXgpIHtcbiAgICAgIHRoaXMuYWN0aXZlRHJhZ1Nsb3QgPSBudWxsO1xuICAgIH1cbiAgICB0aGlzLmhpZGVHaG9zdCgpO1xuICAgIHRoaXMuZHJhZ1NoYWRvd01lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgIHRoaXMubmVlZHNSZW5kZXIgPSB0cnVlO1xuICB9XG5cbiAgaGlkZUdob3N0KCk6IHZvaWQge1xuICAgIHRoaXMuZ2hvc3RWaXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5sYXN0R2hvc3RSID0gLTk5OTtcbiAgICB0aGlzLmxhc3RHaG9zdEMgPSAtOTk5O1xuICAgIHRoaXMubGFzdEdob3N0Qmxhc3QgPSBmYWxzZTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMuZ2hvc3RNZXNoZXMubGVuZ3RoOyBpKyspIHtcbiAgICAgIHRoaXMuZ2hvc3RNZXNoZXNbaV0udmlzaWJsZSA9IGZhbHNlO1xuICAgIH1cbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMubGluZUhpZ2hsaWdodE1lc2hlcy5sZW5ndGg7IGkrKykge1xuICAgICAgdGhpcy5saW5lSGlnaGxpZ2h0TWVzaGVzW2ldLnZpc2libGUgPSBmYWxzZTtcbiAgICB9XG4gICAgdGhpcy5uZWVkc1JlbmRlciA9IHRydWU7XG4gIH1cblxuICB0cmlnZ2VyQ2FtZXJhU2hha2UoaW50ZW5zaXR5OiBudW1iZXIpOiB2b2lkIHtcbiAgICB0aGlzLnNoYWtlSW50ZW5zaXR5ID0gTWF0aC5tYXgodGhpcy5zaGFrZUludGVuc2l0eSwgaW50ZW5zaXR5KTtcbiAgICB0aGlzLm5lZWRzUmVuZGVyID0gdHJ1ZTtcbiAgfVxuXG4gIC8qKlxuICAgKiBGaXhlZCwgc3RyYWlnaHQtb24gdG9wLWRvd24gY2FtZXJhIGZyYW1pbmcgc28gdGhlIHRvcCBIVUQsIDh4OCBjYXJ2ZWQgYm9hcmQsXG4gICAqIGFuZCBib3R0b20gMy1zbG90IHRyYXkgYWx3YXlzIGFwcGVhciBjb21wbGV0ZWx5IHNxdWFyZSBhbmQgdW5yb3RhdGVkLlxuICAgKi9cbiAgcmVzaXplKCk6IHZvaWQge1xuICAgIGlmICh0aGlzLmRpc3Bvc2VkKSByZXR1cm47XG4gICAgY29uc3QgdnYgPSB3aW5kb3cudmlzdWFsVmlld3BvcnQ7XG4gICAgY29uc3Qgd2lkdGggPSBNYXRoLm1heCgxLCBNYXRoLnJvdW5kKHZ2ID8gdnYud2lkdGggOiB3aW5kb3cuaW5uZXJXaWR0aCkpO1xuICAgIGNvbnN0IGhlaWdodCA9IE1hdGgubWF4KDEsIE1hdGgucm91bmQodnYgPyB2di5oZWlnaHQgOiB3aW5kb3cuaW5uZXJIZWlnaHQpKTtcbiAgICBjb25zdCB0YXJnZXREcHIgPSBNYXRoLm1pbih3aW5kb3cuZGV2aWNlUGl4ZWxSYXRpbyB8fCAxLCB0aGlzLmdldERwckNhcCgpKTtcblxuICAgIGlmIChcbiAgICAgIHdpZHRoID09PSB0aGlzLmxhc3RWaWV3cG9ydFcgJiZcbiAgICAgIGhlaWdodCA9PT0gdGhpcy5sYXN0Vmlld3BvcnRIICYmXG4gICAgICB0YXJnZXREcHIgPT09IHRoaXMubGFzdEFwcGxpZWREcHJcbiAgICApIHtcbiAgICAgIHRoaXMucmVmcmVzaENhbnZhc1JlY3QoKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICB0aGlzLmxhc3RWaWV3cG9ydFcgPSB3aWR0aDtcbiAgICB0aGlzLmxhc3RWaWV3cG9ydEggPSBoZWlnaHQ7XG4gICAgdGhpcy5sYXN0QXBwbGllZERwciA9IHRhcmdldERwcjtcbiAgICB0aGlzLnJlbmRlcmVyLnNldFBpeGVsUmF0aW8odGFyZ2V0RHByKTtcblxuICAgIGNvbnN0IGFzcGVjdCA9IE1hdGgubWF4KDAuMzUsIHdpZHRoIC8gaGVpZ2h0KTtcblxuICAgIHRoaXMucmVuZGVyZXIuc2V0U2l6ZSh3aWR0aCwgaGVpZ2h0LCBmYWxzZSk7XG4gICAgdGhpcy5jYW1lcmEuYXNwZWN0ID0gYXNwZWN0O1xuXG4gICAgLy8gUmVxdWlyZWQgd29ybGQgYm91bmRpbmcgYm94IHRvIGZyYW1lOlxuICAgIC8vIFdpZHRoOiBib2FyZCBpcyA5LjIgd2lkZSAoKzAuOSBtYXJnaW4gZWFjaCBzaWRlIC0+IH4xMC44KVxuICAgIC8vIERlcHRoOiBib2FyZCB0b3AgKC02LjIpIHRvIHRyYXkgYm90dG9tICgrNy40KSAtPiB+MTMuNiArIHRvcCBIVUQgc3BhY2UgKH4yLjQpIC0+IH4xNi4yXG4gICAgY29uc3QgZGVzaXJlZFdpZHRoID0gMTAuNjtcbiAgICBjb25zdCBkZXNpcmVkSGVpZ2h0ID0gMTYuMjtcblxuICAgIGNvbnN0IGZvdlJhZCA9IFRIUkVFLk1hdGhVdGlscy5kZWdUb1JhZCh0aGlzLmNhbWVyYS5mb3YpO1xuICAgIGNvbnN0IGRpc3RGb3JIZWlnaHQgPSBkZXNpcmVkSGVpZ2h0IC8gKDIgKiBNYXRoLnRhbihmb3ZSYWQgLyAyKSk7XG4gICAgY29uc3QgZGlzdEZvcldpZHRoID0gZGVzaXJlZFdpZHRoIC8gKDIgKiBNYXRoLnRhbihmb3ZSYWQgLyAyKSAqIGFzcGVjdCk7XG4gICAgY29uc3QgZGlzdCA9IE1hdGgubWF4KGRpc3RGb3JIZWlnaHQsIGRpc3RGb3JXaWR0aCk7XG5cbiAgICAvLyBTdHJpY3RseSBzdHJhaWdodC1vbiB0b3AtZG93biB2aWV3ICgwXHUwMEIwIHRpbHQsIG5vIGNhbWVyYSByb3RhdGlvbi9vcmJpdClcbiAgICB0aGlzLmNhbWVyYVRhcmdldC5zZXQoMCwgMC4xLCAwLjI1KTtcbiAgICB0aGlzLmNhbWVyYUJhc2VQb3Muc2V0KDAsIGRpc3QsIHRoaXMuY2FtZXJhVGFyZ2V0LnopO1xuXG4gICAgdGhpcy5jYW1lcmEudXAuc2V0KDAsIDAsIC0xKTtcbiAgICB0aGlzLmNhbWVyYS5wb3NpdGlvbi5jb3B5KHRoaXMuY2FtZXJhQmFzZVBvcyk7XG4gICAgdGhpcy5jYW1lcmEubG9va0F0KHRoaXMuY2FtZXJhVGFyZ2V0KTtcbiAgICB0aGlzLmNhbWVyYS51cGRhdGVQcm9qZWN0aW9uTWF0cml4KCk7XG4gICAgdGhpcy5yZWZyZXNoQ2FudmFzUmVjdCgpO1xuICAgIHRoaXMubmVlZHNSZW5kZXIgPSB0cnVlO1xuICB9XG5cbiAgaGFzQWN0aXZlQW5pbWF0aW9uKCk6IGJvb2xlYW4ge1xuICAgIGlmICh0aGlzLmJvdW5jaW5nSW5kaWNlcy5sZW5ndGggPiAwKSByZXR1cm4gdHJ1ZTtcbiAgICBpZiAodGhpcy5hY3RpdmVEcmFnU2xvdCAhPT0gbnVsbCkgcmV0dXJuIHRydWU7XG4gICAgaWYgKHRoaXMuc2hha2VJbnRlbnNpdHkgPiAwLjAwMSkgcmV0dXJuIHRydWU7XG4gICAgaWYgKHRoaXMudmZ4ICYmIHRoaXMudmZ4Lmhhc0FjdGl2ZUVmZmVjdHMoKSkgcmV0dXJuIHRydWU7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCAzOyBpKyspIHtcbiAgICAgIGNvbnN0IHR2ID0gdGhpcy50cmF5VmlzdWFsc1tpXTtcbiAgICAgIGlmICh0diAmJiAhdHYuc2V0dGxlZCkgcmV0dXJuIHRydWU7XG4gICAgfVxuICAgIHJldHVybiBmYWxzZTtcbiAgfVxuXG4gIHVwZGF0ZShkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuZGlzcG9zZWQpIHJldHVybjtcblxuICAgIC8vIDEuIEFuaW1hdGUgb25seSBjdXJyZW50bHktYm91bmNpbmcgcGxhY2VkIGN1YmVzICh6ZXJvIGl0ZXJhdGlvbiB3aGVuIGlkbGUpXG4gICAgaWYgKHRoaXMuYm91bmNpbmdJbmRpY2VzLmxlbmd0aCA+IDApIHtcbiAgICAgIGxldCB3cml0ZUlkeCA9IDA7XG4gICAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMuYm91bmNpbmdJbmRpY2VzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgIGNvbnN0IGlkeCA9IHRoaXMuYm91bmNpbmdJbmRpY2VzW2ldO1xuICAgICAgICBpZiAoIXRoaXMuY2VsbE9jY3VwaWVkW2lkeF0pIGNvbnRpbnVlO1xuXG4gICAgICAgIGNvbnN0IG5leHRUID0gTWF0aC5taW4oMSwgdGhpcy5jZWxsQm91bmNlVFtpZHhdICsgZHQgKiA1LjIpO1xuICAgICAgICB0aGlzLmNlbGxCb3VuY2VUW2lkeF0gPSBuZXh0VDtcblxuICAgICAgICBpZiAobmV4dFQgPj0gMSkge1xuICAgICAgICAgIHRoaXMud3JpdGVCb2FyZENlbGxNYXRyaXgoaWR4LCBCT0FSRF9GTE9PUl9ZLCAxLCAxKTtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICBjb25zdCBkcm9wWSA9IG5leHRUIDwgMC4yOCA/ICgxIC0gbmV4dFQgLyAwLjI4KSAqIDAuMjQgOiAwO1xuICAgICAgICAgIGNvbnN0IHNxdWFzaCA9XG4gICAgICAgICAgICBuZXh0VCA+PSAwLjI4XG4gICAgICAgICAgICAgID8gMSAtXG4gICAgICAgICAgICAgICAgTWF0aC5zaW4oKChuZXh0VCAtIDAuMjgpIC8gMC43MikgKiBNYXRoLlBJICogMS41KSAqXG4gICAgICAgICAgICAgICAgICBNYXRoLmV4cCgtKG5leHRUIC0gMC4yOCkgKiA0LjUpICpcbiAgICAgICAgICAgICAgICAgIDAuMTZcbiAgICAgICAgICAgICAgOiAxICsgKDEgLSBuZXh0VCAvIDAuMjgpICogMC4wNjtcbiAgICAgICAgICBjb25zdCB4elN0cmV0Y2ggPSAxICsgKDEgLSBzcXVhc2gpICogMC4zNTtcbiAgICAgICAgICB0aGlzLndyaXRlQm9hcmRDZWxsTWF0cml4KGlkeCwgQk9BUkRfRkxPT1JfWSArIGRyb3BZLCB4elN0cmV0Y2gsIHNxdWFzaCk7XG4gICAgICAgICAgdGhpcy5ib3VuY2luZ0luZGljZXNbd3JpdGVJZHgrK10gPSBpZHg7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIHRoaXMuYm91bmNpbmdJbmRpY2VzLmxlbmd0aCA9IHdyaXRlSWR4O1xuICAgICAgdGhpcy5ib2FyZEluc3RhbmNlZE1lc2guaW5zdGFuY2VNYXRyaXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuICAgICAgdGhpcy5zaGFkb3dzRGlydHkgPSB0cnVlO1xuICAgICAgdGhpcy5uZWVkc1JlbmRlciA9IHRydWU7XG4gICAgfVxuXG4gICAgLy8gMi4gU2lsa3ktc21vb3RoIGludGVycG9sYXRpb24gZm9yIHRyYXkgJiBkcmFnZ2VkIHBpZWNlcyAoY3Jpc3AgJiByZXNwb25zaXZlKVxuICAgIGNvbnN0IGRyYWdQb3NMZXJwID0gMSAtIE1hdGguZXhwKC0zOCAqIGR0KTtcbiAgICBjb25zdCByZXN0UG9zTGVycCA9IDEgLSBNYXRoLmV4cCgtMjIgKiBkdCk7XG4gICAgY29uc3Qgc2NhbGVMZXJwID0gMSAtIE1hdGguZXhwKC0yNiAqIGR0KTtcblxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMzsgaSsrKSB7XG4gICAgICBjb25zdCB0diA9IHRoaXMudHJheVZpc3VhbHNbaV07XG4gICAgICBpZiAoIXR2IHx8IHR2LnNldHRsZWQpIGNvbnRpbnVlO1xuXG4gICAgICBpZiAodHYuc3Bhd25BbmltVCA8IDEpIHtcbiAgICAgICAgdHYuc3Bhd25BbmltVCA9IE1hdGgubWluKDEsIHR2LnNwYXduQW5pbVQgKyBkdCAqIDQuOCk7XG4gICAgICB9XG5cbiAgICAgIGxldCBudWRnZU9mZnNldFggPSAwO1xuICAgICAgaWYgKHR2Lm51ZGdlVCA+IDApIHtcbiAgICAgICAgdHYubnVkZ2VUID0gTWF0aC5tYXgoMCwgdHYubnVkZ2VUIC0gZHQgKiA0LjIpO1xuICAgICAgICBudWRnZU9mZnNldFggPSBNYXRoLnNpbih0di5udWRnZVQgKiBNYXRoLlBJICogNSkgKiB0di5udWRnZVQgKiAwLjE0O1xuICAgICAgfVxuXG4gICAgICBjb25zdCBpc0RyYWdnZWQgPSB0aGlzLmFjdGl2ZURyYWdTbG90ID09PSBpO1xuICAgICAgY29uc3QgcG9zTGVycCA9IGlzRHJhZ2dlZCA/IGRyYWdQb3NMZXJwIDogcmVzdFBvc0xlcnA7XG5cbiAgICAgIHR2LmN1cnJlbnRQb3MubGVycCh0di50YXJnZXRQb3MsIHBvc0xlcnApO1xuICAgICAgdHYuY3VycmVudFNjYWxlICs9ICh0di50YXJnZXRTY2FsZSAtIHR2LmN1cnJlbnRTY2FsZSkgKiBzY2FsZUxlcnA7XG5cbiAgICAgIGNvbnN0IHBvc0Rpc3RTcSA9IHR2LmN1cnJlbnRQb3MuZGlzdGFuY2VUb1NxdWFyZWQodHYudGFyZ2V0UG9zKTtcbiAgICAgIGNvbnN0IHNjYWxlRGlmZiA9IE1hdGguYWJzKHR2LnRhcmdldFNjYWxlIC0gdHYuY3VycmVudFNjYWxlKTtcbiAgICAgIGlmICghaXNEcmFnZ2VkICYmIHR2LnNwYXduQW5pbVQgPj0gMSAmJiB0di5udWRnZVQgPD0gMCAmJiBwb3NEaXN0U3EgPCAxZS01ICYmIHNjYWxlRGlmZiA8IDFlLTQpIHtcbiAgICAgICAgdHYuY3VycmVudFBvcy5jb3B5KHR2LnRhcmdldFBvcyk7XG4gICAgICAgIHR2LmN1cnJlbnRTY2FsZSA9IHR2LnRhcmdldFNjYWxlO1xuICAgICAgICB0di5zZXR0bGVkID0gdHJ1ZTtcbiAgICAgIH1cblxuICAgICAgdHYuZ3JvdXAucG9zaXRpb24uc2V0KHR2LmN1cnJlbnRQb3MueCArIG51ZGdlT2Zmc2V0WCwgdHYuY3VycmVudFBvcy55LCB0di5jdXJyZW50UG9zLnopO1xuICAgICAgdHYuZ3JvdXAuc2NhbGUuc2V0U2NhbGFyKHR2LmN1cnJlbnRTY2FsZSk7XG4gICAgICB0aGlzLnNoYWRvd3NEaXJ0eSA9IHRydWU7XG4gICAgICB0aGlzLm5lZWRzUmVuZGVyID0gdHJ1ZTtcblxuICAgICAgaWYgKGlzRHJhZ2dlZCAmJiB0aGlzLmRyYWdTaGFkb3dNZXNoLnZpc2libGUpIHtcbiAgICAgICAgdGhpcy5kcmFnU2hhZG93TWVzaC5wb3NpdGlvbi5zZXQoXG4gICAgICAgICAgdHYuY3VycmVudFBvcy54ICsgMC4yMixcbiAgICAgICAgICBCT0FSRF9GTE9PUl9ZICsgMC4wMixcbiAgICAgICAgICB0di5jdXJyZW50UG9zLnogKyAwLjI0LFxuICAgICAgICApO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIDMuIERhbXBlZCBjYW1lcmEgbWljcm8tc2hha2Ugb24gd29vZCBzaGF0dGVyICYgdGh1ZFxuICAgIGlmICh0aGlzLnNoYWtlSW50ZW5zaXR5ID4gMC4wMDEpIHtcbiAgICAgIHRoaXMuc2hha2VUaW1lICs9IGR0ICogNDI7XG4gICAgICBjb25zdCBzeCA9IE1hdGguc2luKHRoaXMuc2hha2VUaW1lICogMS4xKSAqIHRoaXMuc2hha2VJbnRlbnNpdHk7XG4gICAgICBjb25zdCBzeiA9IE1hdGguY29zKHRoaXMuc2hha2VUaW1lICogMS41KSAqIHRoaXMuc2hha2VJbnRlbnNpdHk7XG4gICAgICB0aGlzLmNhbWVyYS5wb3NpdGlvbi5zZXQoXG4gICAgICAgIHRoaXMuY2FtZXJhQmFzZVBvcy54ICsgc3gsXG4gICAgICAgIHRoaXMuY2FtZXJhQmFzZVBvcy55LFxuICAgICAgICB0aGlzLmNhbWVyYUJhc2VQb3MueiArIHN6LFxuICAgICAgKTtcbiAgICAgIHRoaXMuc2hha2VJbnRlbnNpdHkgKj0gTWF0aC5leHAoLTEyICogZHQpO1xuICAgICAgaWYgKHRoaXMuc2hha2VJbnRlbnNpdHkgPCAwLjAwMikge1xuICAgICAgICB0aGlzLnNoYWtlSW50ZW5zaXR5ID0gMDtcbiAgICAgICAgdGhpcy5jYW1lcmEucG9zaXRpb24uY29weSh0aGlzLmNhbWVyYUJhc2VQb3MpO1xuICAgICAgfVxuICAgICAgdGhpcy5uZWVkc1JlbmRlciA9IHRydWU7XG4gICAgfVxuXG4gICAgLy8gNC4gVXBkYXRlIGJsYXN0IHBhcnRpY2xlcyAoZWFybHktZXhpdHMgaW1tZWRpYXRlbHkgd2hlbiBpZGxlKVxuICAgIGlmICh0aGlzLnZmeCAmJiB0aGlzLnZmeC5oYXNBY3RpdmVFZmZlY3RzKCkpIHtcbiAgICAgIHRoaXMudmZ4LnVwZGF0ZShkdCk7XG4gICAgICB0aGlzLm5lZWRzUmVuZGVyID0gdHJ1ZTtcbiAgICB9XG4gIH1cblxuICAvKipcbiAgICogRGVtYW5kLWRyaXZlbiByZW5kZXI6IHNraXBzIHJlZHVuZGFudCBXZWJHTCBmcmFtZXMgd2hlbiB0aGUgYm9hcmQsIHRyYXksIGNhbWVyYSwgYW5kIFZGWCBhcmUgY29tcGxldGVseSBpZGxlLFxuICAgKiBkcmFtYXRpY2FsbHkgcmVkdWNpbmcgbW9iaWxlIEdQVSBwb3dlciBjb25zdW1wdGlvbiBhbmQgdGhlcm1hbCB0aHJvdHRsaW5nIHdoaWxlIHRoaW5raW5nIGJldHdlZW4gbW92ZXMuXG4gICAqIFJldHVybnMgdHJ1ZSBpZiBhIGZyYW1lIHdhcyByZW5kZXJlZCwgZmFsc2UgaWYgc2tpcHBlZC5cbiAgICovXG4gIHJlbmRlcihmb3JjZSA9IGZhbHNlKTogYm9vbGVhbiB7XG4gICAgaWYgKHRoaXMuZGlzcG9zZWQpIHJldHVybiBmYWxzZTtcbiAgICBpZiAoIWZvcmNlICYmICF0aGlzLm5lZWRzUmVuZGVyICYmICF0aGlzLnNoYWRvd3NEaXJ0eSAmJiAhdGhpcy5oYXNBY3RpdmVBbmltYXRpb24oKSkge1xuICAgICAgcmV0dXJuIGZhbHNlO1xuICAgIH1cbiAgICBpZiAodGhpcy5zaGFkb3dzRGlydHkpIHtcbiAgICAgIHRoaXMucmVuZGVyZXIuc2hhZG93TWFwLm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgICAgIHRoaXMuc2hhZG93c0RpcnR5ID0gZmFsc2U7XG4gICAgfVxuICAgIHRoaXMubmVlZHNSZW5kZXIgPSBmYWxzZTtcbiAgICB0aGlzLnJlbmRlcmVyLnJlbmRlcih0aGlzLnNjZW5lLCB0aGlzLmNhbWVyYSk7XG4gICAgcmV0dXJuIHRydWU7XG4gIH1cblxuICBkaXNwb3NlKCk6IHZvaWQge1xuICAgIGlmICh0aGlzLmRpc3Bvc2VkKSByZXR1cm47XG4gICAgdGhpcy5kaXNwb3NlZCA9IHRydWU7XG5cbiAgICBpZiAodGhpcy52ZngpIHtcbiAgICAgIHRoaXMudmZ4LmRpc3Bvc2UoKTtcbiAgICB9XG4gICAgaWYgKHRoaXMuZW52UmVuZGVyVGFyZ2V0KSB7XG4gICAgICB0aGlzLmVudlJlbmRlclRhcmdldC5kaXNwb3NlKCk7XG4gICAgICB0aGlzLmVudlJlbmRlclRhcmdldCA9IG51bGw7XG4gICAgfVxuICAgIHRoaXMuc2NlbmUuZW52aXJvbm1lbnQgPSBudWxsO1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLmxvYWRlZFRleHR1cmVzLmxlbmd0aDsgaSsrKSB7XG4gICAgICB0aGlzLmxvYWRlZFRleHR1cmVzW2ldLmRpc3Bvc2UoKTtcbiAgICB9XG4gICAgdGhpcy5sb2FkZWRUZXh0dXJlcy5sZW5ndGggPSAwO1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLmRpc3Bvc2FibGVHZW9tZXRyaWVzLmxlbmd0aDsgaSsrKSB7XG4gICAgICB0aGlzLmRpc3Bvc2FibGVHZW9tZXRyaWVzW2ldLmRpc3Bvc2UoKTtcbiAgICB9XG4gICAgdGhpcy5kaXNwb3NhYmxlR2VvbWV0cmllcy5sZW5ndGggPSAwO1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLmRpc3Bvc2FibGVNYXRlcmlhbHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIHRoaXMuZGlzcG9zYWJsZU1hdGVyaWFsc1tpXS5kaXNwb3NlKCk7XG4gICAgfVxuICAgIHRoaXMuZGlzcG9zYWJsZU1hdGVyaWFscy5sZW5ndGggPSAwO1xuXG4gICAgaWYgKHRoaXMuYm9hcmRJbnN0YW5jZWRNZXNoKSB7XG4gICAgICB0aGlzLmJvYXJkSW5zdGFuY2VkTWVzaC5kaXNwb3NlKCk7XG4gICAgfVxuICAgIGlmICh0aGlzLmNlbGxEZWNhbHMpIHtcbiAgICAgIHRoaXMuY2VsbERlY2Fscy5kaXNwb3NlKCk7XG4gICAgICB0aGlzLmNlbGxEZWNhbHMgPSBudWxsO1xuICAgIH1cbiAgICBpZiAodGhpcy5rZXlMaWdodD8uc2hhZG93Py5tYXApIHtcbiAgICAgIHRoaXMua2V5TGlnaHQuc2hhZG93Lm1hcC5kaXNwb3NlKCk7XG4gICAgICB0aGlzLmtleUxpZ2h0LnNoYWRvdy5tYXAgPSBudWxsO1xuICAgIH1cblxuICAgIHRoaXMuYmxvY2tNYXRlcmlhbHMuY2xlYXIoKTtcbiAgICB0aGlzLnRyYXlTbG90R3JvdXBzLmxlbmd0aCA9IDA7XG4gICAgdGhpcy50cmF5U2xvdEN1YmVzLmxlbmd0aCA9IDA7XG4gICAgdGhpcy50cmF5VmlzdWFsUG9vbC5maWxsKG51bGwpO1xuICAgIHRoaXMudHJheVZpc3VhbHMuZmlsbChudWxsKTtcbiAgICB0aGlzLmdob3N0TWVzaGVzLmxlbmd0aCA9IDA7XG4gICAgdGhpcy5saW5lSGlnaGxpZ2h0TWVzaGVzLmxlbmd0aCA9IDA7XG4gICAgdGhpcy5ib3VuY2luZ0luZGljZXMubGVuZ3RoID0gMDtcblxuICAgIHRoaXMuc2NlbmUuY2xlYXIoKTtcbiAgICB0aGlzLnJlbmRlcmVyLmRpc3Bvc2UoKTtcbiAgfVxufVxuIiwgImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcblxuZXhwb3J0IGludGVyZmFjZSBXYXJtdXBPcHRpb25zIHtcbiAgcmVuZGVyZXI6IFRIUkVFLldlYkdMUmVuZGVyZXI7XG4gIHNjZW5lOiBUSFJFRS5TY2VuZTtcbiAgY2FtZXJhOiBUSFJFRS5DYW1lcmE7XG4gIGRlZmVycmVkT2JqZWN0cz86IFRIUkVFLk9iamVjdDNEW107XG4gIHRleHR1cmVzPzogVEhSRUUuVGV4dHVyZVtdO1xufVxuXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gd2FybXVwU2hhZGVycyh7XG4gIHJlbmRlcmVyLFxuICBzY2VuZSxcbiAgY2FtZXJhLFxuICBkZWZlcnJlZE9iamVjdHMgPSBbXSxcbiAgdGV4dHVyZXMgPSBbXSxcbn06IFdhcm11cE9wdGlvbnMpOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3Qgc2F2ZWRTdGF0ZTogQXJyYXk8e1xuICAgIG9iajogVEhSRUUuT2JqZWN0M0Q7XG4gICAgdmlzaWJsZTogYm9vbGVhbjtcbiAgICBmcnVzdHVtQ3VsbGVkOiBib29sZWFuO1xuICB9PiA9IFtdO1xuXG4gIGNvbnN0IGxpdmVWaXNpYmxlTGlnaHRzID0gbmV3IFNldDxUSFJFRS5MaWdodD4oKTtcbiAgc2NlbmUudHJhdmVyc2VWaXNpYmxlKChvYmopID0+IHtcbiAgICBpZiAob2JqIGluc3RhbmNlb2YgVEhSRUUuTGlnaHQpIGxpdmVWaXNpYmxlTGlnaHRzLmFkZChvYmopO1xuICB9KTtcblxuICBjb25zdCBzdGFnaW5nR3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgc3RhZ2luZ0dyb3VwLm5hbWUgPSAnX1NoYWRlcldhcm11cFN0YWdpbmcnO1xuICBmb3IgKGNvbnN0IG9iaiBvZiBkZWZlcnJlZE9iamVjdHMpIHtcbiAgICBpZiAoIW9iai5wYXJlbnQpIHN0YWdpbmdHcm91cC5hZGQob2JqKTtcbiAgfVxuICBpZiAoc3RhZ2luZ0dyb3VwLmNoaWxkcmVuLmxlbmd0aCA+IDApIHNjZW5lLmFkZChzdGFnaW5nR3JvdXApO1xuXG4gIHRyeSB7XG4gICAgc2NlbmUudHJhdmVyc2UoKG9iaikgPT4ge1xuICAgICAgaWYgKG9iaiBpbnN0YW5jZW9mIFRIUkVFLkxpZ2h0KSB7XG4gICAgICAgIGlmIChvYmoudmlzaWJsZSAmJiAhbGl2ZVZpc2libGVMaWdodHMuaGFzKG9iaikpIHtcbiAgICAgICAgICBzYXZlZFN0YXRlLnB1c2goe1xuICAgICAgICAgICAgb2JqLFxuICAgICAgICAgICAgdmlzaWJsZTogb2JqLnZpc2libGUsXG4gICAgICAgICAgICBmcnVzdHVtQ3VsbGVkOiBvYmouZnJ1c3R1bUN1bGxlZCxcbiAgICAgICAgICB9KTtcbiAgICAgICAgICBvYmoudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGlmIChvYmogaW5zdGFuY2VvZiBUSFJFRS5DYW1lcmEpIHJldHVybjtcbiAgICAgIGlmICghb2JqLnZpc2libGUgfHwgb2JqLmZydXN0dW1DdWxsZWQpIHtcbiAgICAgICAgc2F2ZWRTdGF0ZS5wdXNoKHtcbiAgICAgICAgICBvYmosXG4gICAgICAgICAgdmlzaWJsZTogb2JqLnZpc2libGUsXG4gICAgICAgICAgZnJ1c3R1bUN1bGxlZDogb2JqLmZydXN0dW1DdWxsZWQsXG4gICAgICAgIH0pO1xuICAgICAgICBvYmoudmlzaWJsZSA9IHRydWU7XG4gICAgICAgIG9iai5mcnVzdHVtQ3VsbGVkID0gZmFsc2U7XG4gICAgICB9XG4gICAgfSk7XG5cbiAgICBmb3IgKGNvbnN0IHRleCBvZiB0ZXh0dXJlcykgcmVuZGVyZXIuaW5pdFRleHR1cmUodGV4KTtcblxuICAgIGF3YWl0IHJlbmRlcmVyLmNvbXBpbGVBc3luYyhzY2VuZSwgY2FtZXJhKTtcbiAgICByZW5kZXJlci5yZW5kZXIoc2NlbmUsIGNhbWVyYSk7XG5cbiAgICBhd2FpdCBuZXcgUHJvbWlzZTx2b2lkPigocmVzb2x2ZSkgPT4gcmVxdWVzdEFuaW1hdGlvbkZyYW1lKCgpID0+IHJlc29sdmUoKSkpO1xuICB9IGZpbmFsbHkge1xuICAgIGZvciAoY29uc3QgZW50cnkgb2Ygc2F2ZWRTdGF0ZSkge1xuICAgICAgZW50cnkub2JqLnZpc2libGUgPSBlbnRyeS52aXNpYmxlO1xuICAgICAgZW50cnkub2JqLmZydXN0dW1DdWxsZWQgPSBlbnRyeS5mcnVzdHVtQ3VsbGVkO1xuICAgIH1cbiAgICBpZiAoc3RhZ2luZ0dyb3VwLnBhcmVudCkge1xuICAgICAgZm9yIChjb25zdCBjaGlsZCBvZiBbLi4uc3RhZ2luZ0dyb3VwLmNoaWxkcmVuXSkgc3RhZ2luZ0dyb3VwLnJlbW92ZShjaGlsZCk7XG4gICAgICBzY2VuZS5yZW1vdmUoc3RhZ2luZ0dyb3VwKTtcbiAgICB9XG4gIH1cbn1cbiIsICJpbXBvcnQgKiBhcyBUSFJFRSBmcm9tICd0aHJlZSc7XG5pbXBvcnQgdHlwZSB7IENlbGxDb29yZCwgV29vZENvbG9ySWQgfSBmcm9tICcuL3R5cGVzJztcblxuaW50ZXJmYWNlIEZhbGxpbmdCbG9ja1BhcnRpY2xlIHtcbiAgYWN0aXZlOiBib29sZWFuO1xuICBwb3M6IFRIUkVFLlZlY3RvcjM7XG4gIHZlbDogVEhSRUUuVmVjdG9yMztcbiAgcm90OiBUSFJFRS5FdWxlcjtcbiAgYW5nVmVsOiBUSFJFRS5WZWN0b3IzO1xuICBncmF2aXR5WjogbnVtYmVyO1xuICBzY2FsZTogbnVtYmVyO1xuICBhZ2U6IG51bWJlcjtcbiAgbGlmZTogbnVtYmVyO1xuICBkZWxheTogbnVtYmVyO1xufVxuXG5pbnRlcmZhY2UgRHVzdFBhcnRpY2xlIHtcbiAgYWN0aXZlOiBib29sZWFuO1xuICBwb3M6IFRIUkVFLlZlY3RvcjM7XG4gIHZlbDogVEhSRUUuVmVjdG9yMztcbiAgYmFzZVNjYWxlOiBudW1iZXI7XG4gIGFnZTogbnVtYmVyO1xuICBsaWZlOiBudW1iZXI7XG59XG5cbmludGVyZmFjZSBGbGFzaFN0cmlwIHtcbiAgbWVzaDogVEhSRUUuTWVzaDtcbiAgbWF0OiBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbDtcbiAgYWdlOiBudW1iZXI7XG4gIGxpZmU6IG51bWJlcjtcbiAgYWN0aXZlOiBib29sZWFuO1xufVxuXG5jb25zdCBNQVhfRkFMTElOR19CTE9DS1MgPSA2NDtcbmNvbnN0IE1BWF9EVVNUID0gODA7XG5jb25zdCBNQVhfRkxBU0hfU1RSSVBTID0gODtcblxuZXhwb3J0IGNsYXNzIEJsYXN0VmZ4U3lzdGVtIHtcbiAgcHVibGljIHJlYWRvbmx5IGdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG5cbiAgcHJpdmF0ZSBmYWxsaW5nQmxvY2tNZXNoOiBUSFJFRS5JbnN0YW5jZWRNZXNoO1xuICBwcml2YXRlIGZhbGxpbmdCbG9ja3M6IEZhbGxpbmdCbG9ja1BhcnRpY2xlW10gPSBbXTtcbiAgcHJpdmF0ZSBmYWxsaW5nQmxvY2tDdXJzb3IgPSAwO1xuXG4gIHByaXZhdGUgZHVzdE1lc2g6IFRIUkVFLkluc3RhbmNlZE1lc2g7XG4gIHByaXZhdGUgZHVzdFRleDogVEhSRUUuQ2FudmFzVGV4dHVyZTtcbiAgcHJpdmF0ZSBkdXN0R2VvOiBUSFJFRS5QbGFuZUdlb21ldHJ5O1xuICBwcml2YXRlIGR1c3RNYXQ6IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsO1xuICBwcml2YXRlIHN0cmlwR2VvOiBUSFJFRS5QbGFuZUdlb21ldHJ5O1xuICBwcml2YXRlIGR1c3Q6IER1c3RQYXJ0aWNsZVtdID0gW107XG4gIHByaXZhdGUgZHVzdEN1cnNvciA9IDA7XG5cbiAgcHJpdmF0ZSBmbGFzaFN0cmlwczogRmxhc2hTdHJpcFtdID0gW107XG5cbiAgcHJpdmF0ZSBhY3RpdmVGYWxsaW5nQ291bnQgPSAwO1xuICBwcml2YXRlIGFjdGl2ZUR1c3RDb3VudCA9IDA7XG4gIHByaXZhdGUgYWN0aXZlU3RyaXBDb3VudCA9IDA7XG5cbiAgcHJpdmF0ZSBkdW1teSA9IG5ldyBUSFJFRS5PYmplY3QzRCgpO1xuICBwcml2YXRlIHplcm9NYXRyaXggPSBuZXcgVEhSRUUuTWF0cml4NCgpLm1ha2VTY2FsZSgwLCAwLCAwKTtcbiAgcHJpdmF0ZSB0bXBDb2xvciA9IG5ldyBUSFJFRS5Db2xvcigpO1xuICBwcml2YXRlIHRtcFZlYzMgPSBuZXcgVEhSRUUuVmVjdG9yMygpO1xuICBwcml2YXRlIGR1c3RQZXJDZWxsID0gMjtcblxuICBjb25zdHJ1Y3RvcihcbiAgICBjdWJlR2VvbWV0cnk6IFRIUkVFLkJ1ZmZlckdlb21ldHJ5LFxuICAgIGdvbGRCbG9ja01hdGVyaWFsOiBUSFJFRS5NYXRlcmlhbCxcbiAgKSB7XG4gICAgdGhpcy5ncm91cC5uYW1lID0gJ0xpbmVEcm9wVmZ4R3JvdXAnO1xuICAgIGNvbnN0IHplcm9NYXRyaXggPSB0aGlzLnplcm9NYXRyaXg7XG5cbiAgICAvLyAxLiBQb29sZWQgc29saWQgd29vZGVuIDF4MSBibG9ja3MgdGhhdCBzZXBhcmF0ZSBhbmQgZHJvcCBpbmRpdmlkdWFsbHkgc3RyYWlnaHQgZG93biBvbiBsaW5lIGNsZWFyXG4gICAgdGhpcy5mYWxsaW5nQmxvY2tNZXNoID0gbmV3IFRIUkVFLkluc3RhbmNlZE1lc2goXG4gICAgICBjdWJlR2VvbWV0cnksXG4gICAgICBnb2xkQmxvY2tNYXRlcmlhbCxcbiAgICAgIE1BWF9GQUxMSU5HX0JMT0NLUyxcbiAgICApO1xuICAgIHRoaXMuZmFsbGluZ0Jsb2NrTWVzaC5jYXN0U2hhZG93ID0gZmFsc2U7XG4gICAgdGhpcy5mYWxsaW5nQmxvY2tNZXNoLnJlY2VpdmVTaGFkb3cgPSBmYWxzZTtcbiAgICB0aGlzLmZhbGxpbmdCbG9ja01lc2guZnJ1c3R1bUN1bGxlZCA9IGZhbHNlO1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBNQVhfRkFMTElOR19CTE9DS1M7IGkrKykge1xuICAgICAgdGhpcy5mYWxsaW5nQmxvY2tNZXNoLnNldE1hdHJpeEF0KGksIHplcm9NYXRyaXgpO1xuICAgICAgdGhpcy5mYWxsaW5nQmxvY2tzLnB1c2goe1xuICAgICAgICBhY3RpdmU6IGZhbHNlLFxuICAgICAgICBwb3M6IG5ldyBUSFJFRS5WZWN0b3IzKCksXG4gICAgICAgIHZlbDogbmV3IFRIUkVFLlZlY3RvcjMoKSxcbiAgICAgICAgcm90OiBuZXcgVEhSRUUuRXVsZXIoKSxcbiAgICAgICAgYW5nVmVsOiBuZXcgVEhSRUUuVmVjdG9yMygpLFxuICAgICAgICBncmF2aXR5WjogMzguMCxcbiAgICAgICAgc2NhbGU6IDAuOTIsXG4gICAgICAgIGFnZTogMCxcbiAgICAgICAgbGlmZTogMS40LFxuICAgICAgICBkZWxheTogMCxcbiAgICAgIH0pO1xuICAgIH1cbiAgICB0aGlzLmZhbGxpbmdCbG9ja01lc2guaW5zdGFuY2VNYXRyaXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHRoaXMuZmFsbGluZ0Jsb2NrTWVzaCk7XG5cbiAgICAvLyAyLiBQb29sZWQgc3VidGxlIGxhbmRpbmcgZHVzdCBwdWZmcyBmb3IgYmxvY2sgcGxhY2VtZW50IHRodWRzXG4gICAgY29uc3QgZHVzdENhbnZhcyA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2NhbnZhcycpO1xuICAgIGR1c3RDYW52YXMud2lkdGggPSA2NDtcbiAgICBkdXN0Q2FudmFzLmhlaWdodCA9IDY0O1xuICAgIGNvbnN0IGRjdHggPSBkdXN0Q2FudmFzLmdldENvbnRleHQoJzJkJyk7XG4gICAgaWYgKGRjdHgpIHtcbiAgICAgIGNvbnN0IGdyYWQgPSBkY3R4LmNyZWF0ZVJhZGlhbEdyYWRpZW50KDMyLCAzMiwgMiwgMzIsIDMyLCAzMCk7XG4gICAgICBncmFkLmFkZENvbG9yU3RvcCgwLjAsICdyZ2JhKDI1NSwgMjQ0LCAyMDAsIDAuNzIpJyk7XG4gICAgICBncmFkLmFkZENvbG9yU3RvcCgwLjQ1LCAncmdiYSgyNTUsIDIxMiwgMTE4LCAwLjMwKScpO1xuICAgICAgZ3JhZC5hZGRDb2xvclN0b3AoMS4wLCAncmdiYSgyMzUsIDE4MCwgODAsIDAuMCknKTtcbiAgICAgIGRjdHguZmlsbFN0eWxlID0gZ3JhZDtcbiAgICAgIGRjdHguZmlsbFJlY3QoMCwgMCwgNjQsIDY0KTtcbiAgICB9XG4gICAgdGhpcy5kdXN0VGV4ID0gbmV3IFRIUkVFLkNhbnZhc1RleHR1cmUoZHVzdENhbnZhcyk7XG4gICAgdGhpcy5kdXN0VGV4LmNvbG9yU3BhY2UgPSBUSFJFRS5TUkdCQ29sb3JTcGFjZTtcblxuICAgIHRoaXMuZHVzdEdlbyA9IG5ldyBUSFJFRS5QbGFuZUdlb21ldHJ5KDAuNCwgMC40KTtcbiAgICB0aGlzLmR1c3RHZW8ucm90YXRlWCgtTWF0aC5QSSAvIDIpO1xuICAgIHRoaXMuZHVzdE1hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICBtYXA6IHRoaXMuZHVzdFRleCxcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgb3BhY2l0eTogMC43LFxuICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgfSk7XG4gICAgdGhpcy5kdXN0TWVzaCA9IG5ldyBUSFJFRS5JbnN0YW5jZWRNZXNoKHRoaXMuZHVzdEdlbywgdGhpcy5kdXN0TWF0LCBNQVhfRFVTVCk7XG4gICAgdGhpcy5kdXN0TWVzaC5mcnVzdHVtQ3VsbGVkID0gZmFsc2U7XG4gICAgdGhpcy50bXBDb2xvci5zZXRIZXgoMHhmMmQxOGMpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgTUFYX0RVU1Q7IGkrKykge1xuICAgICAgdGhpcy5kdXN0TWVzaC5zZXRNYXRyaXhBdChpLCB6ZXJvTWF0cml4KTtcbiAgICAgIHRoaXMuZHVzdE1lc2guc2V0Q29sb3JBdChpLCB0aGlzLnRtcENvbG9yKTtcbiAgICAgIHRoaXMuZHVzdC5wdXNoKHtcbiAgICAgICAgYWN0aXZlOiBmYWxzZSxcbiAgICAgICAgcG9zOiBuZXcgVEhSRUUuVmVjdG9yMygpLFxuICAgICAgICB2ZWw6IG5ldyBUSFJFRS5WZWN0b3IzKCksXG4gICAgICAgIGJhc2VTY2FsZTogMSxcbiAgICAgICAgYWdlOiAwLFxuICAgICAgICBsaWZlOiAwLjQ1LFxuICAgICAgfSk7XG4gICAgfVxuICAgIHRoaXMuZHVzdE1lc2guaW5zdGFuY2VNYXRyaXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuICAgIGlmICh0aGlzLmR1c3RNZXNoLmluc3RhbmNlQ29sb3IpIHtcbiAgICAgIHRoaXMuZHVzdE1lc2guaW5zdGFuY2VDb2xvci5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gICAgfVxuICAgIHRoaXMuZ3JvdXAuYWRkKHRoaXMuZHVzdE1lc2gpO1xuXG4gICAgLy8gMy4gU3VidGxlIHdhcm0gaGlnaGxpZ2h0IHN0cmlwcyBhbG9uZyBjbGVhcmVkIHJvd3MvY29sdW1uc1xuICAgIHRoaXMuc3RyaXBHZW8gPSBuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSgxLCAxKTtcbiAgICB0aGlzLnN0cmlwR2VvLnJvdGF0ZVgoLU1hdGguUEkgLyAyKTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IE1BWF9GTEFTSF9TVFJJUFM7IGkrKykge1xuICAgICAgY29uc3QgbWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgICAgY29sb3I6IDB4ZmZlYjljLFxuICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgb3BhY2l0eTogMCxcbiAgICAgICAgYmxlbmRpbmc6IFRIUkVFLkFkZGl0aXZlQmxlbmRpbmcsXG4gICAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgfSk7XG4gICAgICBjb25zdCBtZXNoID0gbmV3IFRIUkVFLk1lc2godGhpcy5zdHJpcEdlbywgbWF0KTtcbiAgICAgIG1lc2gucG9zaXRpb24uc2V0KDAsIDAuNDIsIDApO1xuICAgICAgbWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLmdyb3VwLmFkZChtZXNoKTtcbiAgICAgIHRoaXMuZmxhc2hTdHJpcHMucHVzaCh7IG1lc2gsIG1hdCwgYWdlOiAwLCBsaWZlOiAwLjI0LCBhY3RpdmU6IGZhbHNlIH0pO1xuICAgIH1cbiAgfVxuXG4gIHNldExvd1F1YWxpdHkobG93OiBib29sZWFuKTogdm9pZCB7XG4gICAgdGhpcy5kdXN0UGVyQ2VsbCA9IGxvdyA/IDEgOiAyO1xuICB9XG5cbiAgaGFzQWN0aXZlRWZmZWN0cygpOiBib29sZWFuIHtcbiAgICByZXR1cm4gKFxuICAgICAgdGhpcy5hY3RpdmVGYWxsaW5nQ291bnQgPiAwIHx8XG4gICAgICB0aGlzLmFjdGl2ZUR1c3RDb3VudCA+IDAgfHxcbiAgICAgIHRoaXMuYWN0aXZlU3RyaXBDb3VudCA+IDBcbiAgICApO1xuICB9XG5cbiAgLyoqXG4gICAqIEltbWVkaWF0ZWx5IGNsZWFycyBhbGwgYWN0aXZlIGZhbGxpbmcgY3ViZXMsIGR1c3QgcHVmZnMsIGFuZCBoaWdobGlnaHQgc3RyaXBzXG4gICAqIHNvIHJlc3RhcnRpbmcgYSBydW4gbmV2ZXIgY2FycmllcyBvdmVyIGFuaW1hdGlvbnMgZnJvbSB0aGUgcHJldmlvdXMgZ2FtZS5cbiAgICovXG4gIHJlc2V0KCk6IHZvaWQge1xuICAgIGlmICh0aGlzLmFjdGl2ZUZhbGxpbmdDb3VudCA+IDApIHtcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgTUFYX0ZBTExJTkdfQkxPQ0tTOyBpKyspIHtcbiAgICAgICAgaWYgKHRoaXMuZmFsbGluZ0Jsb2Nrc1tpXS5hY3RpdmUpIHtcbiAgICAgICAgICB0aGlzLmZhbGxpbmdCbG9ja3NbaV0uYWN0aXZlID0gZmFsc2U7XG4gICAgICAgICAgdGhpcy5mYWxsaW5nQmxvY2tNZXNoLnNldE1hdHJpeEF0KGksIHRoaXMuemVyb01hdHJpeCk7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIHRoaXMuYWN0aXZlRmFsbGluZ0NvdW50ID0gMDtcbiAgICAgIHRoaXMuZmFsbGluZ0Jsb2NrTWVzaC5pbnN0YW5jZU1hdHJpeC5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gICAgfVxuXG4gICAgaWYgKHRoaXMuYWN0aXZlRHVzdENvdW50ID4gMCkge1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBNQVhfRFVTVDsgaSsrKSB7XG4gICAgICAgIGlmICh0aGlzLmR1c3RbaV0uYWN0aXZlKSB7XG4gICAgICAgICAgdGhpcy5kdXN0W2ldLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICAgIHRoaXMuZHVzdE1lc2guc2V0TWF0cml4QXQoaSwgdGhpcy56ZXJvTWF0cml4KTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgICAgdGhpcy5hY3RpdmVEdXN0Q291bnQgPSAwO1xuICAgICAgdGhpcy5kdXN0TWVzaC5pbnN0YW5jZU1hdHJpeC5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gICAgfVxuXG4gICAgaWYgKHRoaXMuYWN0aXZlU3RyaXBDb3VudCA+IDApIHtcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdGhpcy5mbGFzaFN0cmlwcy5sZW5ndGg7IGkrKykge1xuICAgICAgICBjb25zdCBzdHJpcCA9IHRoaXMuZmxhc2hTdHJpcHNbaV07XG4gICAgICAgIHN0cmlwLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICBzdHJpcC5tYXQub3BhY2l0eSA9IDA7XG4gICAgICAgIHN0cmlwLm1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgfVxuICAgICAgdGhpcy5hY3RpdmVTdHJpcENvdW50ID0gMDtcbiAgICB9XG4gIH1cblxuICBkaXNwb3NlKCk6IHZvaWQge1xuICAgIHRoaXMucmVzZXQoKTtcbiAgICB0aGlzLmR1c3RUZXguZGlzcG9zZSgpO1xuICAgIHRoaXMuZHVzdEdlby5kaXNwb3NlKCk7XG4gICAgdGhpcy5kdXN0TWF0LmRpc3Bvc2UoKTtcbiAgICB0aGlzLnN0cmlwR2VvLmRpc3Bvc2UoKTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMuZmxhc2hTdHJpcHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIHRoaXMuZmxhc2hTdHJpcHNbaV0ubWF0LmRpc3Bvc2UoKTtcbiAgICB9XG4gICAgdGhpcy5mYWxsaW5nQmxvY2tNZXNoLmRpc3Bvc2UoKTtcbiAgICB0aGlzLmR1c3RNZXNoLmRpc3Bvc2UoKTtcbiAgICB0aGlzLmdyb3VwLmNsZWFyKCk7XG4gIH1cblxuICAvKipcbiAgICogU3VidGxlIHdvb2RlbiBkdXN0IHB1ZmYgd2hlbiBhIGJsb2NrIGxhbmRzIHdpdGggYSB0aHVkIG9uIHRoZSBib2FyZCAoemVyby1hbGxvY2F0aW9uKS5cbiAgICovXG4gIHNwYXduUGxhY2VtZW50RHVzdChcbiAgICBjZWxsczogQ2VsbENvb3JkW10sXG4gICAgY2VsbFRvV29ybGRJbnRvOiAocjogbnVtYmVyLCBjOiBudW1iZXIsIG91dDogVEhSRUUuVmVjdG9yMykgPT4gVEhSRUUuVmVjdG9yMyxcbiAgKTogdm9pZCB7XG4gICAgZm9yIChsZXQgY0lkeCA9IDA7IGNJZHggPCBjZWxscy5sZW5ndGg7IGNJZHgrKykge1xuICAgICAgY29uc3QgY2VsbCA9IGNlbGxzW2NJZHhdO1xuICAgICAgY29uc3QgcCA9IGNlbGxUb1dvcmxkSW50byhjZWxsLnIsIGNlbGwuYywgdGhpcy50bXBWZWMzKTtcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdGhpcy5kdXN0UGVyQ2VsbDsgaSsrKSB7XG4gICAgICAgIHRoaXMuZW1pdER1c3QoXG4gICAgICAgICAgcC54ICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMC42LFxuICAgICAgICAgIDAuMzYsXG4gICAgICAgICAgcC56ICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMC42LFxuICAgICAgICAgIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDEuMSxcbiAgICAgICAgICAwLjM1ICsgTWF0aC5yYW5kb20oKSAqIDAuNDUsXG4gICAgICAgICAgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMS4xLFxuICAgICAgICAgIDAuNDIgKyBNYXRoLnJhbmRvbSgpICogMC4yOCxcbiAgICAgICAgICAwLjMyICsgTWF0aC5yYW5kb20oKSAqIDAuMTYsXG4gICAgICAgICAgMHhmMmQxOGMsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgfVxuICAgIGlmICh0aGlzLmR1c3RNZXNoLmluc3RhbmNlQ29sb3IpIHtcbiAgICAgIHRoaXMuZHVzdE1lc2guaW5zdGFuY2VDb2xvci5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gICAgfVxuICB9XG5cbiAgLyoqXG4gICAqIEluZGl2aWR1YWwgYmxvY2sgZHJvcCBvbiBsaW5lIGNsZWFyOiBlYWNoIDF4MSB3b29kZW4gY3ViZSBkZXRhY2hlcyBmcm9tIGl0cyBuZWlnaGJvcnNcbiAgICogd2l0aCBhIGRpc3RpbmN0IHBlci1ibG9jayBzdGFnZ2VyLCBzbGlnaHQgZ2FwIHNjYWxlLCBhbmQgZ2VudGxlIHBoeXNpY3MgdHVtYmxlIHN0cmFpZ2h0IGRvd24gKCtaKS5cbiAgICovXG4gIHNwYXduTGluZURyb3AoXG4gICAgY2xlYXJlZENlbGxzOiBBcnJheTxDZWxsQ29vcmQgJiB7IGNvbG9ySWQ6IFdvb2RDb2xvcklkIH0+LFxuICAgIGNsZWFyZWRSb3dzOiBudW1iZXJbXSxcbiAgICBjbGVhcmVkQ29sczogbnVtYmVyW10sXG4gICAgY2VsbFRvV29ybGRJbnRvOiAocjogbnVtYmVyLCBjOiBudW1iZXIsIG91dDogVEhSRUUuVmVjdG9yMykgPT4gVEhSRUUuVmVjdG9yMyxcbiAgKTogdm9pZCB7XG4gICAgZm9yIChsZXQgY2VsbElkeCA9IDA7IGNlbGxJZHggPCBjbGVhcmVkQ2VsbHMubGVuZ3RoOyBjZWxsSWR4KyspIHtcbiAgICAgIGNvbnN0IGNlbGwgPSBjbGVhcmVkQ2VsbHNbY2VsbElkeF07XG4gICAgICBjb25zdCB3cCA9IGNlbGxUb1dvcmxkSW50byhjZWxsLnIsIGNlbGwuYywgdGhpcy50bXBWZWMzKTtcbiAgICAgIC8vIE1hdGNoIGJvYXJkIHdvb2QtZ3JhaW4gb3JpZW50YXRpb24gc28gdGhlIGRldGFjaGluZyBibG9jayBzdGFydHMgc2VhbWxlc3NseVxuICAgICAgY29uc3Qgcm90WSA9ICgoKChjZWxsLnIgKiA3ICsgY2VsbC5jICogMTMpICUgNCkgKyA0KSAlIDQpICogKE1hdGguUEkgLyAyKTtcbiAgICAgIC8vIEJyZWFrIG5laWdoYm9yIGFsaWdubWVudCBzbyBhZGphY2VudCBibG9ja3MgaW4gYm90aCByb3dzIGFuZCBjb2x1bW5zIHJlbGVhc2Ugc2VwYXJhdGVseVxuICAgICAgY29uc3Qgc2NhdHRlclNsb3QgPSAoY2VsbC5jICogMyArICg3IC0gY2VsbC5yKSAqIDIpICUgODtcbiAgICAgIGNvbnN0IHN0YWdnZXIgPSBzY2F0dGVyU2xvdCAqIDAuMDIgKyBNYXRoLnJhbmRvbSgpICogMC4wMjQ7XG4gICAgICB0aGlzLmVtaXRGYWxsaW5nQmxvY2sod3AueCwgd3AueSArIDAuMTYsIHdwLnosIHJvdFksIHN0YWdnZXIpO1xuICAgIH1cblxuICAgIC8vIEJyaWVmIHN1YnRsZSB3YXJtIGhpZ2hsaWdodCBhbG9uZyBlYWNoIGNsZWFyZWQgcm93IGFuZCBjb2x1bW5cbiAgICBsZXQgc3RyaXBJZHggPSAwO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgY2xlYXJlZFJvd3MubGVuZ3RoOyBpKyspIHtcbiAgICAgIGlmIChzdHJpcElkeCA+PSB0aGlzLmZsYXNoU3RyaXBzLmxlbmd0aCkgYnJlYWs7XG4gICAgICBjb25zdCB3cCA9IGNlbGxUb1dvcmxkSW50byhjbGVhcmVkUm93c1tpXSwgMy41LCB0aGlzLnRtcFZlYzMpO1xuICAgICAgY29uc3Qgc3RyaXAgPSB0aGlzLmZsYXNoU3RyaXBzW3N0cmlwSWR4KytdO1xuICAgICAgc3RyaXAubWVzaC5wb3NpdGlvbi5zZXQoMCwgMC40Miwgd3Aueik7XG4gICAgICBzdHJpcC5tZXNoLnNjYWxlLnNldCg4LjA1LCAxLCAwLjk4KTtcbiAgICAgIHN0cmlwLmFnZSA9IDA7XG4gICAgICBzdHJpcC5saWZlID0gMC4yNDtcbiAgICAgIGlmICghc3RyaXAuYWN0aXZlKSB7XG4gICAgICAgIHN0cmlwLmFjdGl2ZSA9IHRydWU7XG4gICAgICAgIHRoaXMuYWN0aXZlU3RyaXBDb3VudCsrO1xuICAgICAgfVxuICAgICAgc3RyaXAubWVzaC52aXNpYmxlID0gdHJ1ZTtcbiAgICAgIHN0cmlwLm1hdC5vcGFjaXR5ID0gMC41MjtcbiAgICB9XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjbGVhcmVkQ29scy5sZW5ndGg7IGkrKykge1xuICAgICAgaWYgKHN0cmlwSWR4ID49IHRoaXMuZmxhc2hTdHJpcHMubGVuZ3RoKSBicmVhaztcbiAgICAgIGNvbnN0IHdwID0gY2VsbFRvV29ybGRJbnRvKDMuNSwgY2xlYXJlZENvbHNbaV0sIHRoaXMudG1wVmVjMyk7XG4gICAgICBjb25zdCBzdHJpcCA9IHRoaXMuZmxhc2hTdHJpcHNbc3RyaXBJZHgrK107XG4gICAgICBzdHJpcC5tZXNoLnBvc2l0aW9uLnNldCh3cC54LCAwLjQzLCB3cC56KTtcbiAgICAgIHN0cmlwLm1lc2guc2NhbGUuc2V0KDAuOTgsIDEsIDguMDUpO1xuICAgICAgc3RyaXAuYWdlID0gMDtcbiAgICAgIHN0cmlwLmxpZmUgPSAwLjI0O1xuICAgICAgaWYgKCFzdHJpcC5hY3RpdmUpIHtcbiAgICAgICAgc3RyaXAuYWN0aXZlID0gdHJ1ZTtcbiAgICAgICAgdGhpcy5hY3RpdmVTdHJpcENvdW50Kys7XG4gICAgICB9XG4gICAgICBzdHJpcC5tZXNoLnZpc2libGUgPSB0cnVlO1xuICAgICAgc3RyaXAubWF0Lm9wYWNpdHkgPSAwLjUyO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgZW1pdEZhbGxpbmdCbG9jayh4OiBudW1iZXIsIHk6IG51bWJlciwgejogbnVtYmVyLCByb3RZOiBudW1iZXIsIGRlbGF5OiBudW1iZXIpOiB2b2lkIHtcbiAgICBjb25zdCBpZHggPSB0aGlzLmZhbGxpbmdCbG9ja0N1cnNvcjtcbiAgICB0aGlzLmZhbGxpbmdCbG9ja0N1cnNvciA9ICh0aGlzLmZhbGxpbmdCbG9ja0N1cnNvciArIDEpICUgTUFYX0ZBTExJTkdfQkxPQ0tTO1xuICAgIGNvbnN0IGIgPSB0aGlzLmZhbGxpbmdCbG9ja3NbaWR4XTtcbiAgICBpZiAoIWIuYWN0aXZlKSB7XG4gICAgICBiLmFjdGl2ZSA9IHRydWU7XG4gICAgICB0aGlzLmFjdGl2ZUZhbGxpbmdDb3VudCsrO1xuICAgIH1cbiAgICBiLnBvcy5zZXQoeCwgeSwgeik7XG4gICAgLy8gSW5kaXZpZHVhbCBzdHJhaWdodC1kb3dud2FyZCBkcm9wICgrWikgd2l0aCB0aW55IHNlcGFyYXRpb24gZHJpZnQgYW5kIHN1YnRsZSBsaWZ0IG9mZiB0aGUgYm9hcmRcbiAgICBiLnZlbC5zZXQoXG4gICAgICAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAwLjk1LFxuICAgICAgMS4zNSArIE1hdGgucmFuZG9tKCkgKiAxLjI1LFxuICAgICAgMi42ICsgTWF0aC5yYW5kb20oKSAqIDIuOCxcbiAgICApO1xuICAgIGIucm90LnNldCgwLCByb3RZLCAwKTtcbiAgICAvLyBHZW50bGUgcGVyLWN1YmUgM0QgdHVtYmxlIGFzIGVhY2ggYmxvY2sgZHJvcHMgaW5kaXZpZHVhbGx5XG4gICAgYi5hbmdWZWwuc2V0KFxuICAgICAgMi4yICsgTWF0aC5yYW5kb20oKSAqIDIuOCxcbiAgICAgIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDIuNCxcbiAgICAgIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDIuNixcbiAgICApO1xuICAgIGIuZ3Jhdml0eVogPSAzNC4wICsgTWF0aC5yYW5kb20oKSAqIDEwLjA7XG4gICAgYi5zY2FsZSA9IDAuOTtcbiAgICBiLmFnZSA9IDA7XG4gICAgYi5kZWxheSA9IGRlbGF5O1xuICAgIGIubGlmZSA9IDEuNDtcbiAgfVxuXG4gIHByaXZhdGUgZW1pdER1c3QoXG4gICAgeDogbnVtYmVyLFxuICAgIHk6IG51bWJlcixcbiAgICB6OiBudW1iZXIsXG4gICAgdng6IG51bWJlcixcbiAgICB2eTogbnVtYmVyLFxuICAgIHZ6OiBudW1iZXIsXG4gICAgYmFzZVNjYWxlOiBudW1iZXIsXG4gICAgbGlmZTogbnVtYmVyLFxuICAgIGhleENvbG9yOiBudW1iZXIsXG4gICk6IHZvaWQge1xuICAgIGNvbnN0IGlkeCA9IHRoaXMuZHVzdEN1cnNvcjtcbiAgICB0aGlzLmR1c3RDdXJzb3IgPSAodGhpcy5kdXN0Q3Vyc29yICsgMSkgJSBNQVhfRFVTVDtcbiAgICBjb25zdCBwID0gdGhpcy5kdXN0W2lkeF07XG4gICAgaWYgKCFwLmFjdGl2ZSkge1xuICAgICAgcC5hY3RpdmUgPSB0cnVlO1xuICAgICAgdGhpcy5hY3RpdmVEdXN0Q291bnQrKztcbiAgICB9XG4gICAgcC5wb3Muc2V0KHgsIHksIHopO1xuICAgIHAudmVsLnNldCh2eCwgdnksIHZ6KTtcbiAgICBwLmJhc2VTY2FsZSA9IGJhc2VTY2FsZTtcbiAgICBwLmFnZSA9IDA7XG4gICAgcC5saWZlID0gbGlmZTtcblxuICAgIHRoaXMudG1wQ29sb3Iuc2V0SGV4KGhleENvbG9yKTtcbiAgICB0aGlzLmR1c3RNZXNoLnNldENvbG9yQXQoaWR4LCB0aGlzLnRtcENvbG9yKTtcbiAgfVxuXG4gIHVwZGF0ZShkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgaWYgKCF0aGlzLmhhc0FjdGl2ZUVmZmVjdHMoKSkgcmV0dXJuO1xuXG4gICAgY29uc3QgbGlmdEdyYXZpdHlZID0gLTEwLjU7XG5cbiAgICAvLyAxLiBVcGRhdGUgaW5kaXZpZHVhbCB3b29kZW4gYmxvY2tzIHNlcGFyYXRpbmcgYW5kIGRyb3BwaW5nIHN0cmFpZ2h0IGRvd24gb2ZmIHRoZSBib2FyZFxuICAgIGlmICh0aGlzLmFjdGl2ZUZhbGxpbmdDb3VudCA+IDApIHtcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgTUFYX0ZBTExJTkdfQkxPQ0tTOyBpKyspIHtcbiAgICAgICAgY29uc3QgYiA9IHRoaXMuZmFsbGluZ0Jsb2Nrc1tpXTtcbiAgICAgICAgaWYgKCFiLmFjdGl2ZSkgY29udGludWU7XG5cbiAgICAgICAgaWYgKGIuZGVsYXkgPiAwKSB7XG4gICAgICAgICAgYi5kZWxheSA9IE1hdGgubWF4KDAsIGIuZGVsYXkgLSBkdCk7XG4gICAgICAgICAgLy8gU2xpZ2h0IHNocmluayB3aGlsZSB3YWl0aW5nIHRvIHJlbGVhc2Ugc28gaW5kaXZpZHVhbCAxeDEgYmxvY2sgc2VhbXMgc2VwYXJhdGUgaW1tZWRpYXRlbHlcbiAgICAgICAgICB0aGlzLmR1bW15LnBvc2l0aW9uLmNvcHkoYi5wb3MpO1xuICAgICAgICAgIHRoaXMuZHVtbXkucm90YXRpb24uY29weShiLnJvdCk7XG4gICAgICAgICAgdGhpcy5kdW1teS5zY2FsZS5zZXRTY2FsYXIoMC45Myk7XG4gICAgICAgICAgdGhpcy5kdW1teS51cGRhdGVNYXRyaXgoKTtcbiAgICAgICAgICB0aGlzLmZhbGxpbmdCbG9ja01lc2guc2V0TWF0cml4QXQoaSwgdGhpcy5kdW1teS5tYXRyaXgpO1xuICAgICAgICAgIGNvbnRpbnVlO1xuICAgICAgICB9XG5cbiAgICAgICAgYi5hZ2UgKz0gZHQ7XG4gICAgICAgIGlmIChiLmFnZSA+PSBiLmxpZmUgfHwgYi5wb3MueiA+IDE0LjUpIHtcbiAgICAgICAgICBiLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICAgIHRoaXMuYWN0aXZlRmFsbGluZ0NvdW50LS07XG4gICAgICAgICAgdGhpcy5kdW1teS5wb3NpdGlvbi5zZXQoMCwgLTEwLCAwKTtcbiAgICAgICAgICB0aGlzLmR1bW15LnNjYWxlLnNldCgwLCAwLCAwKTtcbiAgICAgICAgICB0aGlzLmR1bW15LnVwZGF0ZU1hdHJpeCgpO1xuICAgICAgICAgIHRoaXMuZmFsbGluZ0Jsb2NrTWVzaC5zZXRNYXRyaXhBdChpLCB0aGlzLmR1bW15Lm1hdHJpeCk7XG4gICAgICAgICAgY29udGludWU7XG4gICAgICAgIH1cblxuICAgICAgICAvLyBBY2NlbGVyYXRlIHN0cmFpZ2h0IGRvd253YXJkICgrWikgd2l0aCBwZXItYmxvY2sgZ3Jhdml0eSAmIGdlbnRsZSAzRCB0dW1ibGVcbiAgICAgICAgYi52ZWwueiArPSBiLmdyYXZpdHlaICogZHQ7XG4gICAgICAgIGIudmVsLnkgKz0gbGlmdEdyYXZpdHlZICogZHQ7XG4gICAgICAgIGIucG9zLmFkZFNjYWxlZFZlY3RvcihiLnZlbCwgZHQpO1xuICAgICAgICBpZiAoYi5wb3MueSA8IDAuMikge1xuICAgICAgICAgIGIucG9zLnkgPSAwLjI7XG4gICAgICAgICAgYi52ZWwueSA9IDA7XG4gICAgICAgIH1cblxuICAgICAgICBiLnJvdC54ICs9IGIuYW5nVmVsLnggKiBkdDtcbiAgICAgICAgYi5yb3QueSArPSBiLmFuZ1ZlbC55ICogZHQ7XG4gICAgICAgIGIucm90LnogKz0gYi5hbmdWZWwueiAqIGR0O1xuXG4gICAgICAgIHRoaXMuZHVtbXkucG9zaXRpb24uY29weShiLnBvcyk7XG4gICAgICAgIHRoaXMuZHVtbXkucm90YXRpb24uY29weShiLnJvdCk7XG4gICAgICAgIHRoaXMuZHVtbXkuc2NhbGUuc2V0U2NhbGFyKGIuc2NhbGUpO1xuICAgICAgICB0aGlzLmR1bW15LnVwZGF0ZU1hdHJpeCgpO1xuICAgICAgICB0aGlzLmZhbGxpbmdCbG9ja01lc2guc2V0TWF0cml4QXQoaSwgdGhpcy5kdW1teS5tYXRyaXgpO1xuICAgICAgfVxuICAgICAgdGhpcy5mYWxsaW5nQmxvY2tNZXNoLmluc3RhbmNlTWF0cml4Lm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgICB9XG5cbiAgICAvLyAyLiBVcGRhdGUgc3VidGxlIHBsYWNlbWVudCBkdXN0IHB1ZmZzXG4gICAgaWYgKHRoaXMuYWN0aXZlRHVzdENvdW50ID4gMCkge1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBNQVhfRFVTVDsgaSsrKSB7XG4gICAgICAgIGNvbnN0IHAgPSB0aGlzLmR1c3RbaV07XG4gICAgICAgIGlmICghcC5hY3RpdmUpIGNvbnRpbnVlO1xuICAgICAgICBwLmFnZSArPSBkdDtcbiAgICAgICAgaWYgKHAuYWdlID49IHAubGlmZSkge1xuICAgICAgICAgIHAuYWN0aXZlID0gZmFsc2U7XG4gICAgICAgICAgdGhpcy5hY3RpdmVEdXN0Q291bnQtLTtcbiAgICAgICAgICB0aGlzLmR1bW15LnBvc2l0aW9uLnNldCgwLCAtMTAsIDApO1xuICAgICAgICAgIHRoaXMuZHVtbXkuc2NhbGUuc2V0KDAsIDAsIDApO1xuICAgICAgICAgIHRoaXMuZHVtbXkudXBkYXRlTWF0cml4KCk7XG4gICAgICAgICAgdGhpcy5kdXN0TWVzaC5zZXRNYXRyaXhBdChpLCB0aGlzLmR1bW15Lm1hdHJpeCk7XG4gICAgICAgICAgY29udGludWU7XG4gICAgICAgIH1cblxuICAgICAgICBwLnZlbC5tdWx0aXBseVNjYWxhcihNYXRoLm1heCgwLCAxIC0gMi44ICogZHQpKTtcbiAgICAgICAgcC5wb3MuYWRkU2NhbGVkVmVjdG9yKHAudmVsLCBkdCk7XG5cbiAgICAgICAgY29uc3QgdCA9IHAuYWdlIC8gcC5saWZlO1xuICAgICAgICBjb25zdCBzID0gcC5iYXNlU2NhbGUgKiBNYXRoLnNpbihNYXRoLm1pbigxLCB0KSAqIE1hdGguUEkpO1xuICAgICAgICB0aGlzLmR1bW15LnBvc2l0aW9uLmNvcHkocC5wb3MpO1xuICAgICAgICB0aGlzLmR1bW15LnJvdGF0aW9uLnNldCgwLCAwLCAwKTtcbiAgICAgICAgdGhpcy5kdW1teS5zY2FsZS5zZXRTY2FsYXIoTWF0aC5tYXgoMC4wMDEsIHMpKTtcbiAgICAgICAgdGhpcy5kdW1teS51cGRhdGVNYXRyaXgoKTtcbiAgICAgICAgdGhpcy5kdXN0TWVzaC5zZXRNYXRyaXhBdChpLCB0aGlzLmR1bW15Lm1hdHJpeCk7XG4gICAgICB9XG4gICAgICB0aGlzLmR1c3RNZXNoLmluc3RhbmNlTWF0cml4Lm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgICB9XG5cbiAgICAvLyAzLiBVcGRhdGUgYnJpZWYgaGlnaGxpZ2h0IHN0cmlwc1xuICAgIGlmICh0aGlzLmFjdGl2ZVN0cmlwQ291bnQgPiAwKSB7XG4gICAgICBmb3IgKGNvbnN0IHN0cmlwIG9mIHRoaXMuZmxhc2hTdHJpcHMpIHtcbiAgICAgICAgaWYgKCFzdHJpcC5hY3RpdmUpIGNvbnRpbnVlO1xuICAgICAgICBzdHJpcC5hZ2UgKz0gZHQ7XG4gICAgICAgIGlmIChzdHJpcC5hZ2UgPj0gc3RyaXAubGlmZSkge1xuICAgICAgICAgIHN0cmlwLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICAgIHRoaXMuYWN0aXZlU3RyaXBDb3VudC0tO1xuICAgICAgICAgIHN0cmlwLm1hdC5vcGFjaXR5ID0gMDtcbiAgICAgICAgICBzdHJpcC5tZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICBjb25zdCB0ID0gc3RyaXAuYWdlIC8gc3RyaXAubGlmZTtcbiAgICAgICAgICBzdHJpcC5tYXQub3BhY2l0eSA9ICgxIC0gdCkgKiAoMSAtIHQpICogMC41MjtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cbiAgfVxufVxuIl0sCiAgIm1hcHBpbmdzIjogIjtBQUFBLFlBQVlBLFlBQVc7OztBQzREdkIsSUFBTSwwQkFBMEI7QUFHaEMsSUFBTSxtQkFBbUIsb0JBQUksUUFBMkI7QUFFeEQsU0FBUyxnQkFBOEM7QUFDckQsU0FBUSxXQUErQztBQUN6RDtBQUVBLFNBQVMsZ0JBQ1AsU0FDQSxJQUNZO0FBQ1osTUFBSSxpQkFBaUIsSUFBSSxPQUFPLEdBQUc7QUFDakMsV0FBTyxRQUFRLE9BQU8sSUFBSSxNQUFNLHdCQUF3QixDQUFDO0FBQUEsRUFDM0Q7QUFDQSxTQUFPLElBQUksUUFBVyxDQUFDLFNBQVMsV0FBVztBQUN6QyxRQUFJLFVBQVU7QUFDZCxVQUFNLFFBQVEsV0FBVyxNQUFNO0FBQzdCLFVBQUksUUFBUztBQUNiLGdCQUFVO0FBQ1YsdUJBQWlCLElBQUksT0FBTztBQUM1QixjQUFRO0FBQUEsUUFDTjtBQUFBLE1BQ0Y7QUFDQSxhQUFPLElBQUksTUFBTSx3QkFBd0IsQ0FBQztBQUFBLElBQzVDLEdBQUcsdUJBQXVCO0FBRTFCLFlBQVEsUUFBUSxFQUNiLEtBQUssRUFBRSxFQUNQO0FBQUEsTUFDQyxDQUFDLFVBQVU7QUFDVCxxQkFBYSxLQUFLO0FBQ2xCLFlBQUksQ0FBQyxTQUFTO0FBQ1osb0JBQVU7QUFDVixrQkFBUSxLQUFLO0FBQUEsUUFDZjtBQUFBLE1BQ0Y7QUFBQSxNQUNBLENBQUMsUUFBUTtBQUNQLHFCQUFhLEtBQUs7QUFDbEIsWUFBSSxDQUFDLFNBQVM7QUFDWixvQkFBVTtBQUNWLGlCQUFPLEdBQUc7QUFBQSxRQUNaO0FBQUEsTUFDRjtBQUFBLElBQ0Y7QUFBQSxFQUNKLENBQUM7QUFDSDtBQUVBLFNBQVMsaUJBQW9CLEtBQWEsY0FBb0I7QUFDNUQsTUFBSTtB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QUFBQSxFQUN4RCxVQUFVLFVBQVUsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDO0FBQUE7QUFBQSxFQUc3RCxVQUFVLFVBQVUsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDO0FBQUEsRUFDN0QsVUFBVSxVQUFVLEdBQUcsTUFBTSxDQUFDLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQztBQUFBLEVBQzdELFVBQVUsT0FBTyxHQUFHLEtBQU0sQ0FBQyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUMxRCxVQUFVLFFBQVEsR0FBRyxLQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDO0FBQUEsRUFDM0QsVUFBVSxTQUFTLEdBQUcsS0FBTSxDQUFDLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQztBQUFBLEVBQzVELFVBQVUsU0FBUyxHQUFHLEtBQU0sQ0FBQyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUM1RCxVQUFVLE9BQU8sR0FBRyxLQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDO0FBQUEsRUFDMUQsVUFBVSxRQUFRLEdBQUcsS0FBTSxDQUFDLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQztBQUFBLEVBQzNELFVBQVUsU0FBUyxHQUFHLEtBQU0sQ0FBQyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUM1RCxVQUFVLFNBQVMsR0FBRyxLQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDO0FBQUEsRUFDNUQsVUFBVSxPQUFPLEdBQUcsTUFBTSxDQUFDLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQztBQUFBLEVBQzFELFVBQVUsUUFBUSxHQUFHLE1BQU0sQ0FBQyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUMzRCxVQUFVLFNBQVMsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDO0FBQUEsRUFDNUQsVUFBVSxTQUFTLEdBQUcsTUFBTSxDQUFDLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQztBQUFBLEVBQzVELFVBQVUsT0FBTyxHQUFHLE1BQU0sQ0FBQyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUMxRCxVQUFVLE9BQU8sR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDO0FBQUEsRUFDMUQsVUFBVSxPQUFPLEdBQUcsTUFBTSxDQUFDLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQztBQUFBLEVBQzFELFVBQVUsT0FBTyxHQUFHLE1BQU0sQ0FBQyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUMxRCxVQUFVLFlBQVksR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQztBQUFBLEVBQy9FLFVBQVUsWUFBWSxHQUFHLE1BQU0sQ0FBQyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDO0FBQUE7QUFBQSxFQUcvRSxVQUFVLFVBQVUsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUNyRSxVQUFVLFVBQVUsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUNyRSxVQUFVLFdBQVcsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUN0RSxVQUFVLFdBQVcsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUN0RSxVQUFVLFdBQVcsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUN0RSxVQUFVLFdBQVcsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUN0RSxVQUFVLFVBQVUsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUNyRSxVQUFVLE9BQU8sR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUNsRSxVQUFVLFNBQVMsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUNwRSxVQUFVLFNBQVMsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUNwRSxVQUFVLFdBQVcsR0FBRyxNQUFNLENBQUMsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7QUFBQSxFQUN0RSxVQUFVLFVBQVUsR0FBRyxHQUFLO0FBQUEsSUFDMUIsQ0FBQyxHQUFHLENBQUM7QUFBQSxJQUFHLENBQUMsR0FBRyxDQUFDO0FBQUEsSUFBRyxDQUFDLEdBQUcsQ0FBQztBQUFBLElBQ3JCLENBQUMsR0FBRyxDQUFDO0FBQUEsSUFBRyxDQUFDLEdBQUcsQ0FBQztBQUFBLElBQUcsQ0FBQyxHQUFHLENBQUM7QUFBQSxJQUNyQixDQUFDLEdBQUcsQ0FBQztBQUFBLElBQUcsQ0FBQyxHQUFHLENBQUM7QUFBQSxJQUFHLENBQUMsR0FBRyxDQUFDO0FBQUEsRUFDdkIsQ0FBQztBQUNIO0FBRU8sSUFBTSxTQUFTLFdBQVcsT0FBTyxDQUFDLE1BQU0sRUFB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
