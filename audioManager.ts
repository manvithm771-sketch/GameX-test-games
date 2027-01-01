import { createAudio, type AudioManager } from '@pillowfort/web-kit/audio';

const PRAISE_VOICE_URLS: Record<string, string> = {
  well: 'assets/audio/vo_well.mp3',
  good: 'assets/audio/vo_good.mp3',
  great: 'assets/audio/vo_great.mp3',
  crazy: 'assets/audio/vo_crazy.mp3',
  genius: 'assets/audio/vo_genius.mp3',
};

const MALE_VOICE_HINTS = [
  'male',
  'david',
  'mark',
  'daniel',
  'alex',
  'aaron',
  'arthur',
  'george',
  'james',
  'oliver',
  'ryan',
  'guy',
  'andrew',
  'brian',
  'christopher',
  'eric',
  'fred',
  'thomas',
  'matthew',
  'liam',
  'noah',
];

export class SoundController {
  private audio: AudioManager;
  private loaded = false;
  private bgmStarted = false;

  // Preloaded raw MP3 bytes & decoded AudioBuffers for crisp non-overlapping male praise callouts
  private praiseRawBytes = new Map<string, ArrayBuffer>();
  private praiseBuffers = new Map<string, AudioBuffer>();
  private praiseDecodePromises = new Map<string, Promise<AudioBuffer | null>>();
  private praiseDecodeStarted = false;
  private voiceCompressor: DynamicsCompressorNode | null = null;
  private activePraiseSource: AudioBufferSourceNode | null = null;
  private activePraiseGain: GainNode | null = null;
  private praisePlayToken = 0;
  private preferredMaleVoice: SpeechSynthesisVoice | null = null;
  private usedSpeechFallback = false;
  private voicesChangedHandler: (() => void) | null = null;
  private disconnectTimers = new Set<number>();
  private disposed = false;

  constructor() {
    this.audio = createAudio({
      bgmVolume: 0.24,
      sfxVolume: 0.84,
      muted: false,
      defaultSfxMinGapMs: 25,
      // Playback latency hint gives the audio thread a comfortable buffer so BGM and voice never crackle during WebGL frames
      createContext: () => {
        const AudioCtx =
          globalThis.AudioContext ??
          (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) throw new Error('AudioContext unavailable');
        try {
          return new AudioCtx({ latencyHint: 'playback' });
        } catch {
          return new AudioCtx();
        }
      },
    });
    this.initSpeechVoices();
  }

  private ensureVoiceBus(ctx: AudioContext, sfxGain: GainNode): AudioNode {
    if (this.voiceCompressor && this.voiceCompressor.context === ctx) {
      return this.voiceCompressor;
    }
    // Gentle limiter/compressor prevents digital clipping when praise voice overlaps with wood drop/chime SFX
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -8;
    comp.knee.value = 10;
    comp.ratio.value = 4;
    comp.attack.value = 0.003;
    comp.release.value = 0.12;
    comp.connect(sfxGain);
    this.voiceCompressor = comp;
    return comp;
  }

  private initSpeechVoices(): void {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const pickVoice = (): void => {
      if (this.disposed) return;
      try {
        const voices = window.speechSynthesis.getVoices();
        if (!voices || voices.length === 0) return;
        const enVoices = voices.filter((v) => v.lang.toLowerCase().startsWith('en'));
        const pool = enVoices.length > 0 ? enVoices : voices;
        const male =
          pool.find((v) => {
            const name = v.name.toLowerCase();
            return MALE_VOICE_HINTS.some((hint) => name.includes(hint));
          }) ?? pool[0];
        this.preferredMaleVoice = male ?? null;
      } catch {
        // Ignore speechSynthesis errors on restricted WebViews
      }
    };
    this.voicesChangedHandler = pickVoice;
    pickVoice();
    window.speechSynthesis.addEventListener?.('voiceschanged', pickVoice);
  }

  async preload(): Promise<void> {
    if (this.loaded || this.disposed) return;
    const loadCore = this.audio
      .load({
        bgm: 'assets/audio/bgm_workshop.mp3',
        pickup: 'assets/audio/sfx_pickup.wav',
        place: 'assets/audio/sfx_place.wav',
        invalid: 'assets/audio/sfx_invalid.wav',
        woodDrop: 'assets/audio/sfx_wood_drop.wav',
        chime: 'assets/audio/sfx_chime.wav',
        click: 'assets/audio/sfx_click.wav',
        gameover: 'assets/audio/sfx_gameover.wav',
      })
      .catch(() => ({ loaded: [], failed: [] }));

    // Fetch praise voice MP3s in parallel without blocking boot if any fail
    const loadPraise = Promise.all(
      Object.entries(PRAISE_VOICE_URLS).map(async ([key, url]) => {
        try {
          const res = await fetch(url);
          if (res.ok && !this.disposed) {
            this.praiseRawBytes.set(key, await res.arrayBuffer());
          }
        } catch {
          // Fallback to speechSynthesis if asset fetch fails
        }
      }),
    );

    await Promise.all([loadCore, loadPraise]);
    if (!this.disposed) {
      this.loaded = true;
    }
  }

  private decodeSinglePraise(key: string, ctx: AudioContext): Promise<AudioBuffer | null> {
    const existing = this.praiseBuffers.get(key);
    if (existing) return Promise.resolve(existing);

    const inflight = this.praiseDecodePromises.get(key);
    if (inflight) return inflight;

    const bytes = this.praiseRawBytes.get(key);
    if (!bytes) return Promise.resolve(null);

    const p = ctx
      .decodeAudioData(bytes.slice(0))
      .then((buf) => {
        this.praiseBuffers.set(key, buf);
        this.praiseRawBytes.delete(key);
        this.praiseDecodePromises.delete(key);
        return buf;
      })
      .catch(() => {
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
  private decodePraiseBuffersOnce(): void {
    if (this.praiseDecodeStarted) return;
    const ctx = this.audio.context;
    if (!ctx) return;
    this.praiseDecodeStarted = true;

    for (const key of Array.from(this.praiseRawBytes.keys())) {
      void this.decodeSinglePraise(key, ctx);
    }
  }

  unlockAndStartBgm(): void {
    const ctx = this.audio.context;
    // Fast path: already unlocked, running, and BGM started — zero work on subsequent pointerdowns
    if (this.bgmStarted && ctx && ctx.state === 'running') {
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
      this.audio.playBgm('bgm', { loop: true, volume: 1.0, fadeMs: 600 });
    }
  }

  isMuted(): boolean {
    return this.audio.isMuted();
  }

  toggleMute(): boolean {
    void this.audio.unlock().then(() => {
      this.decodePraiseBuffersOnce();
    });
    const muted = this.audio.toggleMute();
    if (muted) {
      this.stopPraiseVoice();
    } else if (!this.bgmStarted && this.loaded) {
      this.bgmStarted = true;
      this.audio.playBgm('bgm', { loop: true, volume: 1.0, fadeMs: 400 });
    }
    return muted;
  }

  stopPraiseVoice(): void {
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
        prevGain.gain.linearRampToValueAtTime(0.0001, now + 0.015);
        prevSrc.stop(now + 0.018);
        const timerId = window.setTimeout(() => {
          this.disconnectTimers.delete(timerId);
          try {
            prevSrc.disconnect();
            prevGain.disconnect();
          } catch {
            // Already disconnected
          }
        }, 30);
        this.disconnectTimers.add(timerId);
      } catch {
        try {
          prevSrc.stop();
          prevSrc.disconnect();
          prevGain.disconnect();
        } catch {
          // Already stopped
        }
      }
    }
    // Only touch OS speechSynthesis if we actually used the fallback (avoids audio ducking/glitches)
    if (this.usedSpeechFallback && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      this.usedSpeechFallback = false;
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore
      }
    }
  }

  private startVoiceBuffer(
    ctx: AudioContext,
    sfxGain: GainNode,
    buf: AudioBuffer,
    token: number,
  ): void {
    if (token !== this.praisePlayToken || this.audio.isMuted()) return;
    if (ctx.state === 'suspended') {
      void ctx.resume();
    }
    const voiceBus = this.ensureVoiceBus(ctx, sfxGain);
    const src = ctx.createBufferSource();
    src.buffer = buf;

    const gain = ctx.createGain();
    // Slight 80ms offset lets the crisp hardwood burst clack land cleanly before the motivating voice enters,
    // so both the realistic wooden sound and the male voice shine clearly without masking.
    const startAt = ctx.currentTime + 0.08;
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.linearRampToValueAtTime(1.0, startAt + 0.01);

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
        // Ignore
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
  playPraiseVoice(word: string): void {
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

    // If raw bytes are ready but not yet decoded, decode on demand and play cleanly
    if (ctx && sfxGain && (this.praiseRawBytes.has(key) || this.praiseDecodePromises.has(key))) {
      void this.decodeSinglePraise(key, ctx).then((decoded) => {
        if (decoded) {
          this.startVoiceBuffer(ctx, sfxGain, decoded, token);
        }
      });
      return;
    }

    // Fallback to browser SpeechSynthesis API only if audio assets failed to load
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        this.usedSpeechFallback = true;
        const utter = new SpeechSynthesisUtterance(`${word}!`);
        if (this.preferredMaleVoice) {
          utter.voice = this.preferredMaleVoice;
        }
        utter.lang = 'en-US';
        utter.pitch = 0.96;
        utter.rate = 1.0;
        utter.volume = 0.95;
        window.speechSynthesis.speak(utter);
      } catch {
        // Ignore if unavailable
      }
    }
  }

  playPickup(): void {
    this.audio.playSfx('pickup', { volume: 0.62, rate: 1.0, jitter: 0.05 });
  }

  playPlace(): void {
    this.audio.playSfx('place', { volume: 0.78, rate: 1.0, jitter: 0.04 });
  }

  playInvalid(): void {
    this.audio.playSfx('invalid', { volume: 0.58, rate: 0.98, jitter: 0.04 });
  }

  private dropClackTimers: number[] = [];

  private clearDropClacks(): void {
    for (const id of this.dropClackTimers) {
      window.clearTimeout(id);
    }
    this.dropClackTimers.length = 0;
  }

  playLineDrop(linesCleared: number, combo: number, clearedBlockCount = 8): void {
    this.clearDropClacks();

    // Primary crisp hardwood block burst clack immediately on line clear
    const dropRate = 0.97 + Math.min(linesCleared, 4) * 0.03;
    this.audio.playSfx('woodDrop', { volume: 0.96, rate: dropRate, jitter: 0.035, minGapMs: 0 });

    // Staggered realistic wooden block clacks matching the separating tumbling hardwood cubes
    const clackCount = Math.min(5, Math.max(3, Math.round(clearedBlockCount / 2.2)));
    const pitchOffsets = [1.09, 0.92, 1.16, 0.88, 1.04];
    for (let i = 0; i < clackCount; i++) {
      const delayMs = 42 + i * 44;
      const vol = Math.max(0.36, 0.76 - i * 0.09);
      const rate = pitchOffsets[i % pitchOffsets.length];
      const sfxKey = i % 3 === 1 ? 'place' : 'woodDrop';
      const timerId = window.setTimeout(() => {
        if (!this.audio.isMuted()) {
          this.audio.playSfx(sfxKey, { volume: vol, rate, jitter: 0.045, minGapMs: 0 });
        }
      }, delayMs);
      this.dropClackTimers.push(timerId);
    }

    // Subtle wooden marimba chime layered softly underneath so hardwood clacks stay front and center
    const chimeRate = Math.min(1.4, 0.98 + (Math.max(1, combo) - 1) * 0.07 + (linesCleared - 1) * 0.04);
    this.audio.playSfx('chime', { volume: 0.22, rate: chimeRate, jitter: 0.02 });
  }

  playUnfreeze(): void {
    this.audio.playSfx('pickup', { volume: 0.46, rate: 1.24, jitter: 0.03 });
  }

  playClick(): void {
    this.audio.playSfx('click', { volume: 0.68, rate: 1.0, jitter: 0.04 });
  }

  playGameOver(): void {
    this.clearDropClacks();
    this.audio.playSfx('gameover', { volume: 0.76, rate: 1.0 });
  }

  suspend(): void {
    this.clearDropClacks();
    this.stopPraiseVoice();
    const ctx = this.audio.context;
    if (ctx && ctx.state === 'running') {
      void ctx.suspend();
    }
  }

  resume(): void {
    const ctx = this.audio.context;
    if (ctx && ctx.state === 'suspended' && !this.audio.isMuted()) {
      void ctx.resume();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearDropClacks();
    this.stopPraiseVoice();
    for (const id of this.disconnectTimers) {
      window.clearTimeout(id);
    }
    this.disconnectTimers.clear();
    if (this.voicesChangedHandler && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.removeEventListener?.('voiceschanged', this.voicesChangedHandler);
      } catch {
        // Ignore
      }
      this.voicesChangedHandler = null;
    }
    if (this.voiceCompressor) {
      try {
        this.voiceCompressor.disconnect();
      } catch {
        // Ignore
      }
      this.voiceCompressor = null;
    }
    this.praiseRawBytes.clear();
    this.praiseBuffers.clear();
    this.praiseDecodePromises.clear();
    this.audio.dispose();
  }
}
