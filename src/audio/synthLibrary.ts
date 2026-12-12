import type { BuiltinBgmId, BuiltinSfxId } from '../types';

const SYNTH_SAMPLE_RATE = 44100;

const bgmCache = new Map<string, AudioBuffer>();
const sfxCache = new Map<string, AudioBuffer>();

/**
 * Deterministic pseudo-random generator so built-in synthesized ambience
 * sounds warm, consistent, and never depends on external audio URLs.
 */
function createSeededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function createNoiseBuffer(
  ctx: BaseAudioContext,
  durationSec: number,
  color: 'white' | 'pink' | 'brown',
  seed = 1337
): AudioBuffer {
  const length = Math.floor(durationSec * ctx.sampleRate);
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  const rand = createSeededRandom(seed);

  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    let lastOut = 0;

    for (let i = 0; i < length; i++) {
      const white = rand() * 2 - 1;
      if (color === 'white') {
        data[i] = white * 0.5;
      } else if (color === 'pink') {
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.08;
        b6 = white * 0.115926;
      } else {
        lastOut = (lastOut + 0.02 * white) / 1.02;
        data[i] = lastOut * 2.2;
      }
    }
  }
  return buffer;
}

/**
 * Applies a short crossfade wrap at loop boundaries so BGM loops cleanly without clicks.
 */
function makeSeamlessLoop(buffer: AudioBuffer, fadeSec = 0.35): AudioBuffer {
  const fadeSamples = Math.min(Math.floor(fadeSec * buffer.sampleRate), Math.floor(buffer.length / 4));
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < fadeSamples; i++) {
      const ratio = i / fadeSamples;
      const tailIdx = data.length - fadeSamples + i;
      const head = data[i];
      const tail = data[tailIdx];
      data[i] = head * ratio + tail * (1 - ratio);
      data[tailIdx] = tail * (1 - ratio) + head * ratio;
    }
  }
  return buffer;
}

/**
 * 1. Warm Khmer-inspired pentatonic Rhodes & soft pad (16s seamless loop)
 */
async function synthesizeKhmerLofiBgm(): Promise<AudioBuffer> {
  const duration = 16;
  const ctx = new OfflineAudioContext(2, duration * SYNTH_SAMPLE_RATE, SYNTH_SAMPLE_RATE);

  // Master warm lowpass filter
  const masterFilter = ctx.createBiquadFilter();
  masterFilter.type = 'lowpass';
  masterFilter.frequency.value = 1850;
  masterFilter.Q.value = 0.6;

  const masterGain = ctx.createGain();
  masterGain.gain.value = 0.42;
  masterFilter.connect(masterGain);
  masterGain.connect(ctx.destination);

  // Warm pentatonic chords (Cadd9 -> Am7 -> Fmaj7 -> G6)
  const chords = [
    { start: 0, dur: 4, notes: [261.63, 329.63, 392.0, 587.33], bass: 130.81 },
    { start: 4, dur: 4, notes: [220.0, 261.63, 329.63, 392.0], bass: 110.0 },
    { start: 8, dur: 4, notes: [174.61, 220.0, 261.63, 329.63], bass: 87.31 },
    { start: 12, dur: 4, notes: [196.0, 246.94, 293.66, 392.0], bass: 98.0 },
  ];

  // Gentle Khmer pentatonic melody plucks (C5, D5, E5, G5, A5)
  const melody = [
    { t: 0.5, f: 523.25 },
    { t: 1.5, f: 587.33 },
    { t: 2.5, f: 659.25 },
    { t: 3.25, f: 587.33 },
    { t: 4.75, f: 523.25 },
    { t: 6.0, f: 440.0 },
    { t: 7.25, f: 523.25 },
    { t: 8.5, f: 659.25 },
    { t: 9.75, f: 783.99 },
    { t: 11.0, f: 659.25 },
    { t: 12.5, f: 587.33 },
    { t: 13.75, f: 523.25 },
    { t: 14.75, f: 440.0 },
  ];

  for (const chord of chords) {
    // Soft bass foundation
    const bassOsc = ctx.createOscillator();
    bassOsc.type = 'sine';
    bassOsc.frequency.value = chord.bass;
    const bassGain = ctx.createGain();
    bassGain.gain.setValueAtTime(0.0001, chord.start);
    bassGain.gain.linearRampToValueAtTime(0.24, chord.start + 0.35);
    bassGain.gain.setValueAtTime(0.2, chord.start + chord.dur - 0.5);
    bassGain.gain.linearRampToValueAtTime(0.0001, chord.start + chord.dur);
    bassOsc.connect(bassGain).connect(masterFilter);
    bassOsc.start(chord.start);
    bassOsc.stop(chord.start + chord.dur + 0.05);

    // Warm electric piano voices
    chord.notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      osc.type = idx % 2 === 0 ? 'triangle' : 'sine';
      osc.frequency.value = freq;
      osc.detune.value = (idx - 1.5) * 4;

      const pan = ctx.createStereoPanner();
      pan.pan.value = (idx - 1.5) * 0.22;

      const env = ctx.createGain();
      const onset = chord.start + idx * 0.04;
      env.gain.setValueAtTime(0.0001, onset);
      env.gain.linearRampToValueAtTime(0.11, onset + 0.08);
      env.gain.exponentialRampToValueAtTime(0.055, onset + 1.2);
      env.gain.linearRampToValueAtTime(0.0001, chord.start + chord.dur);

      osc.connect(env).connect(pan).connect(masterFilter);
      osc.start(onset);
      osc.stop(chord.start + chord.dur + 0.05);
    });
  }

  for (const note of melody) {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = note.f;

    const harmonic = ctx.createOscillator();
    harmonic.type = 'triangle';
    harmonic.frequency.value = note.f * 2;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, note.t);
    env.gain.linearRampToValueAtTime(0.095, note.t + 0.03);
    env.gain.exponentialRampToValueAtTime(0.0001, note.t + 1.35);

    const hGain = ctx.createGain();
    hGain.gain.value = 0.2;

    const pan = ctx.createStereoPanner();
    pan.pan.value = Math.sin(note.t) * 0.35;

    osc.connect(env);
    harmonic.connect(hGain).connect(env);
    env.connect(pan).connect(masterFilter);

    osc.start(note.t);
    harmonic.start(note.t);
    osc.stop(note.t + 1.4);
    harmonic.stop(note.t + 1.4);
  }

  const rendered = await ctx.startRendering();
  return makeSeamlessLoop(rendered, 0.45);
}

/**
 * 2. Soft Tropical Rain (12s seamless loop)
 */
async function synthesizeGentleRainBgm(): Promise<AudioBuffer> {
  const duration = 12;
  const ctx = new OfflineAudioContext(2, duration * SYNTH_SAMPLE_RATE, SYNTH_SAMPLE_RATE);

  const pinkSource = ctx.createBufferSource();
  pinkSource.buffer = createNoiseBuffer(ctx, duration, 'pink', 2026);

  const lowShelf = ctx.createBiquadFilter();
  lowShelf.type = 'lowpass';
  lowShelf.frequency.value = 2600;

  const highPass = ctx.createBiquadFilter();
  highPass.type = 'highpass';
  highPass.frequency.value = 220;

  const rainGain = ctx.createGain();
  rainGain.gain.value = 0.42;

  pinkSource.connect(highPass).connect(lowShelf).connect(rainGain).connect(ctx.destination);
  pinkSource.start(0);

  // Subtle distant soft raindrop plinks
  const rand = createSeededRandom(9911);
  for (let i = 0; i < 42; i++) {
    const t = rand() * (duration - 0.4);
    const freq = 950 + rand() * 1400;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, t);
    osc.frequency.exponentialRampToValueAtTime(freq * 0.65, t + 0.055);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(0.015 + rand() * 0.015, t + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.06);

    const pan = ctx.createStereoPanner();
    pan.pan.value = rand() * 1.4 - 0.7;

    osc.connect(env).connect(pan).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.07);
  }

  const rendered = await ctx.startRendering();
  return makeSeamlessLoop(rendered, 0.5);
}

/**
 * 3. Countryside Wind & Peaceful Ambience (14s seamless loop)
 */
async function synthesizeCountrysideWindBgm(): Promise<AudioBuffer> {
  const duration = 14;
  const ctx = new OfflineAudioContext(2, duration * SYNTH_SAMPLE_RATE, SYNTH_SAMPLE_RATE);

  const brownSource = ctx.createBufferSource();
  brownSource.buffer = createNoiseBuffer(ctx, duration, 'brown', 4401);

  const windFilter = ctx.createBiquadFilter();
  windFilter.type = 'bandpass';
  windFilter.frequency.value = 420;
  windFilter.Q.value = 1.4;

  // Slow breeze LFO sweeping filter cutoff
  const lfo = ctx.createOscillator();
  lfo.type = 'sine';
  lfo.frequency.value = 2 / duration;
  const lfoGain = ctx.createGain();
  lfoGain.gain.value = 210;
  lfo.connect(lfoGain).connect(windFilter.frequency);
  lfo.start(0);
  lfo.stop(duration);

  const windGain = ctx.createGain();
  windGain.gain.value = 0.28;
  brownSource.connect(windFilter).connect(windGain).connect(ctx.destination);
  brownSource.start(0);

  // Soft warm drone pad + occasional gentle bamboo chime
  const droneNotes = [196.0, 293.66, 392.0];
  droneNotes.forEach((f, i) => {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = f;
    const g = ctx.createGain();
    g.gain.value = i === 0 ? 0.04 : 0.025;
    osc.connect(g).connect(ctx.destination);
    osc.start(0);
    osc.stop(duration);
  });

  const chimes = [
    { t: 1.4, f: 659.25, pan: -0.4 },
    { t: 5.2, f: 783.99, pan: 0.35 },
    { t: 9.1, f: 587.33, pan: -0.2 },
    { t: 11.8, f: 880.0, pan: 0.45 },
  ];
  for (const c of chimes) {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = c.f;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, c.t);
    env.gain.linearRampToValueAtTime(0.045, c.t + 0.04);
    env.gain.exponentialRampToValueAtTime(0.0001, c.t + 2.2);
    const pan = ctx.createStereoPanner();
    pan.pan.value = c.pan;
    osc.connect(env).connect(pan).connect(ctx.destination);
    osc.start(c.t);
    osc.stop(c.t + 2.25);
  }

  const rendered = await ctx.startRendering();
  return makeSeamlessLoop(rendered, 0.55);
}

/**
 * 4. Bright Upbeat Acoustic Marimba Groove (12s seamless loop)
 */
async function synthesizeUpbeatMarketBgm(): Promise<AudioBuffer> {
  const duration = 12;
  const ctx = new OfflineAudioContext(2, duration * SYNTH_SAMPLE_RATE, SYNTH_SAMPLE_RATE);

  const masterGain = ctx.createGain();
  masterGain.gain.value = 0.36;
  masterGain.connect(ctx.destination);

  const scale = [392.0, 440.0, 493.88, 587.33, 659.25, 783.99];
  const pattern = [0, 2, 3, 5, 3, 2, 1, 3, 0, 2, 4, 5, 4, 3, 2, 1];
  const stepSec = 0.375; // 160 eighth notes -> relaxed 80/160 groove

  const totalSteps = Math.floor(duration / stepSec);
  for (let i = 0; i < totalSteps; i++) {
    const t = i * stepSec;
    const freq = scale[pattern[i % pattern.length]];

    // Warm marimba pluck
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = freq;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(0.14, t + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);

    const pan = ctx.createStereoPanner();
    pan.pan.value = ((i % 4) - 1.5) * 0.2;

    osc.connect(env).connect(pan).connect(masterGain);
    osc.start(t);
    osc.stop(t + 0.34);

    // Gentle wooden bass pulse on beats
    if (i % 4 === 0) {
      const bass = ctx.createOscillator();
      bass.type = 'sine';
      bass.frequency.value = i % 8 === 0 ? 196.0 : 146.83;
      const bEnv = ctx.createGain();
      bEnv.gain.setValueAtTime(0.0001, t);
      bEnv.gain.linearRampToValueAtTime(0.18, t + 0.02);
      bEnv.gain.exponentialRampToValueAtTime(0.0001, t + 0.55);
      bass.connect(bEnv).connect(masterGain);
      bass.start(t);
      bass.stop(t + 0.58);
    }

    // Light shaker on off-beats
    if (i % 2 === 1) {
      const noise = ctx.createBufferSource();
      noise.buffer = createNoiseBuffer(ctx, 0.06, 'white', 700 + i);
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 5500;
      const sEnv = ctx.createGain();
      sEnv.gain.setValueAtTime(0.0001, t);
      sEnv.gain.linearRampToValueAtTime(0.045, t + 0.008);
      sEnv.gain.exponentialRampToValueAtTime(0.0001, t + 0.055);
      noise.connect(hp).connect(sEnv).connect(masterGain);
      noise.start(t);
    }
  }

  const rendered = await ctx.startRendering();
  return makeSeamlessLoop(rendered, 0.25);
}

/**
 * Built-in SFX Synthesizers
 */
async function synthesizeSfxBuffer(id: BuiltinSfxId): Promise<AudioBuffer> {
  if (id === 'sfx_ting') {
    const dur = 0.75;
    const ctx = new OfflineAudioContext(2, Math.floor(dur * SYNTH_SAMPLE_RATE), SYNTH_SAMPLE_RATE);
    const freqs = [1046.5, 2093.0, 3135.96];
    freqs.forEach((f, idx) => {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = f;
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, 0);
      env.gain.linearRampToValueAtTime(idx === 0 ? 0.34 : 0.12 / idx, 0.008);
      env.gain.exponentialRampToValueAtTime(0.0001, dur - 0.05);
      osc.connect(env).connect(ctx.destination);
      osc.start(0);
      osc.stop(dur);
    });
    return ctx.startRendering();
  }

  if (id === 'sfx_doorbell') {
    const dur = 1.25;
    const ctx = new OfflineAudioContext(2, Math.floor(dur * SYNTH_SAMPLE_RATE), SYNTH_SAMPLE_RATE);
    const notes = [
      { t: 0.0, f: 659.25, len: 0.55 }, // E5 (Ding)
      { t: 0.36, f: 523.25, len: 0.85 }, // C5 (Dong)
    ];
    for (const n of notes) {
      [1, 2, 3].forEach((mult, idx) => {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = n.f * mult;
        const env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, n.t);
        env.gain.linearRampToValueAtTime(0.32 / (idx + 1), n.t + 0.012);
        env.gain.exponentialRampToValueAtTime(0.0001, n.t + n.len);
        osc.connect(env).connect(ctx.destination);
        osc.start(n.t);
        osc.stop(n.t + n.len + 0.02);
      });
    }
    return ctx.startRendering();
  }

  if (id === 'sfx_knock') {
    const dur = 0.88;
    const ctx = new OfflineAudioContext(2, Math.floor(dur * SYNTH_SAMPLE_RATE), SYNTH_SAMPLE_RATE);
    const hits = [0.02, 0.24, 0.46];
    hits.forEach((t, idx) => {
      // Woody resonant thud + crisp attack transient
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(215 - idx * 8, t);
      osc.frequency.exponentialRampToValueAtTime(95, t + 0.08);
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, t);
      env.gain.linearRampToValueAtTime(0.55, t + 0.004);
      env.gain.exponentialRampToValueAtTime(0.0001, t + 0.11);
      osc.connect(env).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.12);

      const noise = ctx.createBufferSource();
      noise.buffer = createNoiseBuffer(ctx, 0.08, 'white', 300 + idx);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 520;
      bp.Q.value = 2.8;
      const nEnv = ctx.createGain();
      nEnv.gain.setValueAtTime(0.45, t);
      nEnv.gain.exponentialRampToValueAtTime(0.0001, t + 0.055);
      noise.connect(bp).connect(nEnv).connect(ctx.destination);
      noise.start(t);
    });
    return ctx.startRendering();
  }

  if (id === 'sfx_chuckle') {
    const dur = 0.78;
    const ctx = new OfflineAudioContext(2, Math.floor(dur * SYNTH_SAMPLE_RATE), SYNTH_SAMPLE_RATE);
    const pops = [
      { t: 0.02, f1: 360, f2: 640 },
      { t: 0.16, f1: 420, f2: 740 },
      { t: 0.31, f1: 480, f2: 860 },
      { t: 0.47, f1: 520, f2: 960 },
    ];
    for (const p of pops) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(p.f1, p.t);
      osc.frequency.exponentialRampToValueAtTime(p.f2, p.t + 0.09);
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, p.t);
      env.gain.linearRampToValueAtTime(0.26, p.t + 0.015);
      env.gain.exponentialRampToValueAtTime(0.0001, p.t + 0.13);
      osc.connect(env).connect(ctx.destination);
      osc.start(p.t);
      osc.stop(p.t + 0.15);
    }
    return ctx.startRendering();
  }

  if (id === 'sfx_applause') {
    const dur = 1.85;
    const ctx = new OfflineAudioContext(2, Math.floor(dur * SYNTH_SAMPLE_RATE), SYNTH_SAMPLE_RATE);
    const rand = createSeededRandom(5512);
    for (let i = 0; i < 65; i++) {
      const t = rand() * 1.45;
      const noise = ctx.createBufferSource();
      noise.buffer = createNoiseBuffer(ctx, 0.08, 'white', 1000 + i);

      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1100 + rand() * 1200;
      bp.Q.value = 1.2;

      const env = ctx.createGain();
      const envelopeScale = Math.sin(Math.min(1, t / 1.45) * Math.PI);
      const amp = (0.08 + rand() * 0.12) * Math.max(0.2, envelopeScale);
      env.gain.setValueAtTime(0.0001, t);
      env.gain.linearRampToValueAtTime(amp, t + 0.005);
      env.gain.exponentialRampToValueAtTime(0.0001, t + 0.055 + rand() * 0.03);

      const pan = ctx.createStereoPanner();
      pan.pan.value = rand() * 1.6 - 0.8;

      noise.connect(bp).connect(env).connect(pan).connect(ctx.destination);
      noise.start(t);
    }
    return ctx.startRendering();
  }

  // sfx_whoosh
  const dur = 0.68;
  const ctx = new OfflineAudioContext(2, Math.floor(dur * SYNTH_SAMPLE_RATE), SYNTH_SAMPLE_RATE);
  const noise = ctx.createBufferSource();
  noise.buffer = createNoiseBuffer(ctx, dur, 'pink', 8821);

  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.Q.value = 1.8;
  bp.frequency.setValueAtTime(180, 0);
  bp.frequency.exponentialRampToValueAtTime(1800, dur * 0.45);
  bp.frequency.exponentialRampToValueAtTime(240, dur);

  const env = ctx.createGain();
  env.gain.setValueAtTime(0.0001, 0);
  env.gain.linearRampToValueAtTime(0.55, dur * 0.4);
  env.gain.exponentialRampToValueAtTime(0.0001, dur);

  const pan = ctx.createStereoPanner();
  pan.pan.setValueAtTime(-0.7, 0);
  pan.pan.linearRampToValueAtTime(0.7, dur);

  noise.connect(bp).connect(env).connect(pan).connect(ctx.destination);
  noise.start(0);
  return ctx.startRendering();
}

export async function getBuiltinBgmBuffer(id: BuiltinBgmId): Promise<AudioBuffer | null> {
  if (id === 'none') return null;
  const cached = bgmCache.get(id);
  if (cached) return cached;

  let buffer: AudioBuffer;
  switch (id) {
    case 'bgm_khmer_lofi':
      buffer = await synthesizeKhmerLofiBgm();
      break;
    case 'bgm_gentle_rain':
      buffer = await synthesizeGentleRainBgm();
      break;
    case 'bgm_countryside_wind':
      buffer = await synthesizeCountrysideWindBgm();
      break;
    case 'bgm_upbeat_market':
      buffer = await synthesizeUpbeatMarketBgm();
      break;
    default:
      return null;
  }

  bgmCache.set(id, buffer);
  return buffer;
}

export async function getBuiltinSfxBuffer(id: BuiltinSfxId): Promise<AudioBuffer | null> {
  if (id === 'none') return null;
  const cached = sfxCache.get(id);
  if (cached) return cached;

  const buffer = await synthesizeSfxBuffer(id);
  sfxCache.set(id, buffer);
  return buffer;
}

/**
 * Lightweight preview player for auditioning built-in/custom BGM loops,
 * SFX clips, and single character voice previews.
 */
class AudioPreviewPlayer {
  private ctx: AudioContext | null = null;
  private activeSource: AudioBufferSourceNode | null = null;
  private activeGain: GainNode | null = null;
  private activeKey: string | null = null;

  private ensureContext(): AudioContext {
    if (!this.ctx || this.ctx.state === 'closed') {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  public stop(): void {
    if (this.activeSource) {
      try {
        this.activeSource.stop();
        this.activeSource.disconnect();
      } catch {
        // Already stopped
      }
      this.activeSource = null;
    }
    if (this.activeGain) {
      try {
        this.activeGain.disconnect();
      } catch {
        // Already disconnected
      }
      this.activeGain = null;
    }
    this.activeKey = null;
  }

  public dispose(): void {
    this.stop();
    if (this.ctx && this.ctx.state !== 'closed') {
      void this.ctx.close().catch(() => {
        // Ignore close errors
      });
    }
    this.ctx = null;
  }

  public getActiveKey(): string | null {
    return this.activeKey;
  }

  public playBuffer(
    key: string,
    buffer: AudioBuffer,
    options?: { loop?: boolean; volume?: number; onEnded?: () => void }
  ): void {
    this.stop();
    const ctx = this.ensureContext();
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = Boolean(options?.loop);

    const gain = ctx.createGain();
    gain.gain.value = options?.volume ?? 0.85;

    source.connect(gain).connect(ctx.destination);
    source.onended = () => {
      try {
        source.disconnect();
        gain.disconnect();
      } catch {
        // Ignore
      }
      if (this.activeSource === source) {
        this.activeSource = null;
        this.activeGain = null;
        this.activeKey = null;
        options?.onEnded?.();
      }
    };

    this.activeSource = source;
    this.activeGain = gain;
    this.activeKey = key;
    source.start(0);
  }
}

export const previewPlayer = new AudioPreviewPlayer();
