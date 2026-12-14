import type { BuiltinBgmId } from '../types';
import { normalizeLegacyBgmId } from '../data/presets';

const SAMPLE_RATE = 44100;

const bgmCache = new Map<string, AudioBuffer>();

function createNoiseBuffer(ctx: BaseAudioContext, seconds: number, seedStart = 1337): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  let seed = seedStart >>> 0;
  const nextRand = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      data[i] = nextRand();
    }
  }
  return buffer;
}

/**
 * Wraps the tail of an extra-length render cleanly into the opening frames so every loop
 * transitions smoothly with zero clicks or abrupt reverb cuts.
 */
function makeSeamlessLoop(buffer: AudioBuffer, loopDurationSec: number): AudioBuffer {
  const loopSamples = Math.min(buffer.length, Math.floor(loopDurationSec * buffer.sampleRate));
  const tailSamples = Math.min(buffer.length - loopSamples, Math.floor(0.35 * buffer.sampleRate));
  const out = new AudioBuffer({
    length: loopSamples,
    numberOfChannels: buffer.numberOfChannels,
    sampleRate: buffer.sampleRate,
  });

  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const src = buffer.getChannelData(ch);
    const dst = out.getChannelData(ch);
    for (let i = 0; i < loopSamples; i++) {
      dst[i] = src[i];
    }
    // Fold decaying reverb/release tail into the start of the loop
    for (let i = 0; i < tailSamples; i++) {
      const fadeOut = Math.cos((i / tailSamples) * (Math.PI / 2));
      dst[i] += src[loopSamples + i] * fadeOut;
    }
    // Micro boundary de-click (6ms)
    const edgeSamples = Math.min(Math.floor(buffer.sampleRate * 0.006), Math.floor(loopSamples / 8));
    for (let i = 0; i < edgeSamples; i++) {
      const w = i / edgeSamples;
      dst[i] *= w;
      dst[loopSamples - 1 - i] *= w;
    }
  }
  return out;
}

/**
 * Voice-Safe Stereo Master Bus:
 * - Highpass 38Hz: removes sub rumble so phone speakers stay punchy.
 * - Mid-Scoop Peaking EQ @ 1650Hz (-4.8 dB, Q 0.85): carves out 800Hz–3kHz vocal clarity pocket
 *   so Khmer voiceovers remain crystal clear even before Auto-Ducking triggers.
 * - Lowpass 6800Hz: softens harsh synth upper harmonics.
 * - Gentle DynamicsCompressor: keeps groove tight and level-consistent across all 10 tracks.
 */
function createVoiceSafeMasterBus(
  ctx: OfflineAudioContext,
  masterGainValue = 0.86,
  lowpassHz = 6800
): AudioNode {
  const input = ctx.createGain();
  input.gain.value = 1.0;

  const hpf = ctx.createBiquadFilter();
  hpf.type = 'highpass';
  hpf.frequency.value = 38;
  hpf.Q.value = 0.7;

  const midScoop = ctx.createBiquadFilter();
  midScoop.type = 'peaking';
  midScoop.frequency.value = 1650;
  midScoop.Q.value = 0.85;
  midScoop.gain.value = -4.8;

  const lpf = ctx.createBiquadFilter();
  lpf.type = 'lowpass';
  lpf.frequency.value = lowpassHz;
  lpf.Q.value = 0.65;

  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -14;
  comp.knee.value = 12;
  comp.ratio.value = 3.2;
  comp.attack.value = 0.008;
  comp.release.value = 0.14;

  const outGain = ctx.createGain();
  outGain.gain.value = masterGainValue;

  input.connect(hpf);
  hpf.connect(midScoop);
  midScoop.connect(lpf);
  lpf.connect(comp);
  comp.connect(outGain);
  outGain.connect(ctx.destination);

  return input;
}

function connectWithPan(
  ctx: OfflineAudioContext,
  source: AudioNode,
  dest: AudioNode,
  panValue: number
): void {
  if (typeof ctx.createStereoPanner === 'function') {
    const panner = ctx.createStereoPanner();
    panner.pan.value = Math.max(-0.9, Math.min(0.9, panValue));
    source.connect(panner);
    panner.connect(dest);
  } else {
    source.connect(dest);
  }
}

function triggerKick(
  ctx: OfflineAudioContext,
  dest: AudioNode,
  t: number,
  gain = 0.38,
  startHz = 138,
  endHz = 44,
  decaySec = 0.16
): void {
  const osc = ctx.createOscillator();
  const env = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(startHz, t);
  osc.frequency.exponentialRampToValueAtTime(endHz, t + 0.055);
  osc.frequency.exponentialRampToValueAtTime(Math.max(32, endHz * 0.85), t + decaySec);

  env.gain.setValueAtTime(0.0001, t);
  env.gain.linearRampToValueAtTime(gain, t + 0.004);
  env.gain.exponentialRampToValueAtTime(0.0008, t + decaySec);

  osc.connect(env);
  env.connect(dest);
  osc.start(t);
  osc.stop(t + decaySec + 0.02);
}

function triggerSnareClap(
  ctx: OfflineAudioContext,
  dest: AudioNode,
  noiseBuf: AudioBuffer,
  t: number,
  options: { gain?: number; isClap?: boolean; isRim?: boolean; pan?: number } = {}
): void {
  const { gain = 0.18, isClap = false, isRim = false, pan = 0 } = options;

  if (isRim) {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(480, t);
    osc.frequency.exponentialRampToValueAtTime(210, t + 0.035);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(gain, t + 0.002);
    env.gain.exponentialRampToValueAtTime(0.0008, t + 0.055);
    osc.connect(env);
    connectWithPan(ctx, env, dest, pan);
    osc.start(t);
    osc.stop(t + 0.065);
    return;
  }

  const hits = isClap ? [0, 0.011, 0.023] : [0];
  hits.forEach((offset, idx) => {
    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = isClap ? 1950 : 2400;
    filter.Q.value = isClap ? 1.4 : 0.9;

    const env = ctx.createGain();
    const peak = isClap ? gain * (idx === hits.length - 1 ? 0.95 : 0.65) : gain;
    const dur = isClap ? 0.11 : 0.13;
    env.gain.setValueAtTime(0.0001, t + offset);
    env.gain.linearRampToValueAtTime(peak, t + offset + 0.003);
    env.gain.exponentialRampToValueAtTime(0.0008, t + offset + dur);

    src.connect(filter);
    filter.connect(env);
    connectWithPan(ctx, env, dest, pan);
    src.start(t + offset);
    src.stop(t + offset + dur + 0.02);
  });

  if (!isClap) {
    const body = ctx.createOscillator();
    const bodyEnv = ctx.createGain();
    body.type = 'triangle';
    body.frequency.setValueAtTime(210, t);
    body.frequency.exponentialRampToValueAtTime(125, t + 0.07);
    bodyEnv.gain.setValueAtTime(0.0001, t);
    bodyEnv.gain.linearRampToValueAtTime(gain * 0.55, t + 0.003);
    bodyEnv.gain.exponentialRampToValueAtTime(0.0008, t + 0.085);
    body.connect(bodyEnv);
    connectWithPan(ctx, bodyEnv, dest, pan);
    body.start(t);
    body.stop(t + 0.1);
  }
}

function triggerHiHat(
  ctx: OfflineAudioContext,
  dest: AudioNode,
  noiseBuf: AudioBuffer,
  t: number,
  gain = 0.075,
  open = false,
  pan = 0.18
): void {
  const src = ctx.createBufferSource();
  src.buffer = noiseBuf;

  const hpf = ctx.createBiquadFilter();
  hpf.type = 'highpass';
  hpf.frequency.value = open ? 6200 : 7600;

  const lpf = ctx.createBiquadFilter();
  lpf.type = 'lowpass';
  lpf.frequency.value = 11500;

  const dur = open ? 0.19 : 0.042;
  const env = ctx.createGain();
  env.gain.setValueAtTime(0.0001, t);
  env.gain.linearRampToValueAtTime(gain, t + 0.002);
  env.gain.exponentialRampToValueAtTime(0.0008, t + dur);

  src.connect(hpf);
  hpf.connect(lpf);
  lpf.connect(env);
  connectWithPan(ctx, env, dest, pan);
  src.start(t);
  src.stop(t + dur + 0.02);
}

function triggerBassNote(
  ctx: OfflineAudioContext,
  dest: AudioNode,
  t: number,
  freq: number,
  dur: number,
  options: { gain?: number; wave?: OscillatorType; cutoff?: number } = {}
): void {
  const { gain = 0.24, wave = 'triangle', cutoff = 420 } = options;
  const osc = ctx.createOscillator();
  const sub = ctx.createOscillator();
  const lpf = ctx.createBiquadFilter();
  const env = ctx.createGain();

  osc.type = wave;
  osc.frequency.setValueAtTime(freq, t);
  sub.type = 'sine';
  sub.frequency.setValueAtTime(freq * 0.5, t);

  lpf.type = 'lowpass';
  lpf.frequency.setValueAtTime(cutoff * 1.45, t);
  lpf.frequency.exponentialRampToValueAtTime(cutoff, t + Math.min(0.12, dur * 0.6));

  const subGain = ctx.createGain();
  subGain.gain.value = 0.45;

  env.gain.setValueAtTime(0.0001, t);
  env.gain.linearRampToValueAtTime(gain, t + 0.012);
  env.gain.setValueAtTime(gain * 0.85, t + Math.max(0.02, dur * 0.65));
  env.gain.exponentialRampToValueAtTime(0.0008, t + dur);

  osc.connect(lpf);
  sub.connect(subGain);
  subGain.connect(lpf);
  lpf.connect(env);
  env.connect(dest);

  osc.start(t);
  sub.start(t);
  osc.stop(t + dur + 0.03);
  sub.stop(t + dur + 0.03);
}

function triggerPluck(
  ctx: OfflineAudioContext,
  dest: AudioNode,
  t: number,
  freq: number,
  dur: number,
  options: {
    gain?: number;
    pan?: number;
    wave?: OscillatorType;
    brightness?: number;
    harmonicGain?: number;
  } = {}
): void {
  const {
    gain = 0.14,
    pan = 0,
    wave = 'triangle',
    brightness = 2800,
    harmonicGain = 0.3,
  } = options;

  const osc1 = ctx.createOscillator();
  const osc2 = ctx.createOscillator();
  const hGain = ctx.createGain();
  const lpf = ctx.createBiquadFilter();
  const env = ctx.createGain();

  osc1.type = wave;
  osc1.frequency.setValueAtTime(freq, t);

  osc2.type = 'sine';
  osc2.frequency.setValueAtTime(freq * 2, t);
  hGain.gain.value = harmonicGain;

  lpf.type = 'lowpass';
  lpf.frequency.setValueAtTime(brightness, t);
  lpf.frequency.exponentialRampToValueAtTime(Math.max(480, brightness * 0.28), t + Math.min(0.22, dur));

  env.gain.setValueAtTime(0.0001, t);
  env.gain.linearRampToValueAtTime(gain, t + 0.007);
  env.gain.exponentialRampToValueAtTime(0.0008, t + dur);

  osc1.connect(lpf);
  osc2.connect(hGain);
  hGain.connect(lpf);
  lpf.connect(env);
  connectWithPan(ctx, env, dest, pan);

  osc1.start(t);
  osc2.start(t);
  osc1.stop(t + dur + 0.03);
  osc2.stop(t + dur + 0.03);
}

function triggerStereoChord(
  ctx: OfflineAudioContext,
  dest: AudioNode,
  t: number,
  freqs: number[],
  dur: number,
  options: {
    gain?: number;
    wave?: OscillatorType;
    cutoff?: number;
    attackSec?: number;
    spread?: number;
  } = {}
): void {
  const {
    gain = 0.065,
    wave = 'triangle',
    cutoff = 1600,
    attackSec = 0.05,
    spread = 0.45,
  } = options;

  freqs.forEach((freq, idx) => {
    const osc = ctx.createOscillator();
    const lpf = ctx.createBiquadFilter();
    const env = ctx.createGain();

    osc.type = wave;
    osc.frequency.setValueAtTime(freq, t);
    osc.detune.value = (idx % 2 === 0 ? -1 : 1) * 4;

    lpf.type = 'lowpass';
    lpf.frequency.setValueAtTime(cutoff * 1.15, t);
    lpf.frequency.exponentialRampToValueAtTime(cutoff * 0.72, t + dur);

    const perVoiceGain = gain / Math.sqrt(Math.max(1, freqs.length));
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(perVoiceGain, t + Math.min(attackSec, dur * 0.35));
    env.gain.setValueAtTime(perVoiceGain * 0.78, t + Math.max(attackSec + 0.02, dur * 0.72));
    env.gain.exponentialRampToValueAtTime(0.0008, t + dur);

    const pan = freqs.length <= 1 ? 0 : ((idx / (freqs.length - 1)) * 2 - 1) * spread;
    osc.connect(lpf);
    lpf.connect(env);
    connectWithPan(ctx, env, dest, pan);

    osc.start(t);
    osc.stop(t + dur + 0.04);
  });
}

// ============================================================================
// 10 Stereo Multi-Layered Royalty-Free BGM Tracks
// ============================================================================

/** 1. TikTok Unboxing Bắt Tai (118 BPM) — Tropical Pop Marimba + Snappy Claps */
async function synthesizeTiktokUnboxingPop(): Promise<AudioBuffer> {
  const bpm = 118;
  const beat = 60 / bpm;
  const bars = 4;
  const loopDur = bars * 4 * beat;
  const ctx = new OfflineAudioContext(2, Math.ceil((loopDur + 0.5) * SAMPLE_RATE), SAMPLE_RATE);
  const master = createVoiceSafeMasterBus(ctx, 0.88, 6900);
  const noise = createNoiseBuffer(ctx, 0.4, 101);

  // Progression: Fmaj7 -> G6 -> Am7 -> Cmaj7
  const chords = [
    [174.61, 220.0, 261.63, 329.63],
    [196.0, 246.94, 293.66, 329.63],
    [220.0, 261.63, 329.63, 392.0],
    [261.63, 329.63, 392.0, 493.88],
  ];
  const bassRoots = [87.31, 98.0, 110.0, 130.81];
  // Catchy instant hook within first 1.5s
  const hookPatterns = [
    [523.25, 659.25, 783.99, 659.25, 880.0, 783.99, 659.25, 523.25],
    [587.33, 783.99, 880.0, 783.99, 659.25, 587.33, 659.25, 783.99],
    [523.25, 659.25, 783.99, 880.0, 783.99, 659.25, 523.25, 659.25],
    [523.25, 659.25, 783.99, 1046.5, 880.0, 783.99, 659.25, 587.33],
  ];

  for (let bar = 0; bar < bars; bar++) {
    const barT = bar * 4 * beat;
    // Bouncy upbeat chords
    triggerStereoChord(ctx, master, barT, chords[bar], beat * 1.4, {
      gain: 0.11,
      wave: 'triangle',
      cutoff: 1850,
      attackSec: 0.02,
      spread: 0.55,
    });
    triggerStereoChord(ctx, master, barT + beat * 2.5, chords[bar], beat * 1.3, {
      gain: 0.095,
      wave: 'triangle',
      cutoff: 1750,
      attackSec: 0.02,
      spread: 0.55,
    });

    // Groovy bassline
    const root = bassRoots[bar];
    triggerBassNote(ctx, master, barT, root, beat * 0.9, { gain: 0.25, wave: 'triangle', cutoff: 460 });
    triggerBassNote(ctx, master, barT + beat * 1.5, root * 1.5, beat * 0.45, { gain: 0.19, cutoff: 520 });
    triggerBassNote(ctx, master, barT + beat * 2.0, root, beat * 0.85, { gain: 0.24, cutoff: 460 });
    triggerBassNote(ctx, master, barT + beat * 3.5, root * 1.25, beat * 0.45, { gain: 0.18, cutoff: 500 });

    // Four-on-the-floor soft kick + snappy claps on 2 & 4 + stereo offbeat hats
    for (let b = 0; b < 4; b++) {
      const bt = barT + b * beat;
      triggerKick(ctx, master, bt, 0.36, 136, 46, 0.15);
      if (b === 1 || b === 3) {
        triggerSnareClap(ctx, master, noise, bt, { gain: 0.16, isClap: true, pan: b === 1 ? -0.1 : 0.1 });
      }
      triggerHiHat(ctx, master, noise, bt + beat * 0.5, 0.07, false, b % 2 === 0 ? 0.35 : -0.35);
      triggerHiHat(ctx, master, noise, bt + beat * 0.75, 0.04, false, b % 2 === 0 ? -0.25 : 0.25);
    }

    // Marimba / Tropical pluck hook
    const hook = hookPatterns[bar];
    const stepOffsets = [0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5];
    hook.forEach((freq, i) => {
      if (i === 3 && bar % 2 === 1) return;
      triggerPluck(ctx, master, barT + stepOffsets[i] * beat, freq, beat * 0.55, {
        gain: i % 2 === 0 ? 0.13 : 0.095,
        pan: i % 2 === 0 ? -0.32 : 0.32,
        wave: 'triangle',
        brightness: 2600,
        harmonicGain: 0.25,
      });
    });
  }

  return makeSeamlessLoop(await ctx.startRendering(), loopDur);
}

/** 2. Chốt Đơn Flash Sale Sôi Động (124 BPM) — High-Energy Dance-Pop Sales Beat */
async function synthesizeFlashSaleEnergy(): Promise<AudioBuffer> {
  const bpm = 124;
  const beat = 60 / bpm;
  const bars = 4;
  const loopDur = bars * 4 * beat;
  const ctx = new OfflineAudioContext(2, Math.ceil((loopDur + 0.5) * SAMPLE_RATE), SAMPLE_RATE);
  const master = createVoiceSafeMasterBus(ctx, 0.88, 7000);
  const noise = createNoiseBuffer(ctx, 0.4, 202);

  // Energetic Am -> F -> C -> G progression
  const chords = [
    [220.0, 261.63, 329.63],
    [174.61, 220.0, 261.63],
    [261.63, 329.63, 392.0],
    [196.0, 246.94, 293.66],
  ];
  const bassNotes = [110.0, 87.31, 130.81, 98.0];
  const stabBeats = [0, 0.75, 1.5, 2.25, 3.0, 3.5];

  for (let bar = 0; bar < bars; bar++) {
    const barT = bar * 4 * beat;
    const root = bassNotes[bar];

    // Driving 8th-note pumping synth bass
    for (let s = 0; s < 8; s++) {
      const noteFreq = s === 7 ? root * 1.5 : root;
      triggerBassNote(ctx, master, barT + s * (beat * 0.5), noteFreq, beat * 0.42, {
        gain: s % 2 === 0 ? 0.22 : 0.27, // offbeat pump energy
        wave: 'sawtooth',
        cutoff: 540,
      });
    }

    // Punchy dance kick + crisp claps + driving 16th hats
    for (let b = 0; b < 4; b++) {
      const bt = barT + b * beat;
      triggerKick(ctx, master, bt, 0.42, 150, 44, 0.14);
      if (b === 1 || b === 3) {
        triggerSnareClap(ctx, master, noise, bt, { gain: 0.19, isClap: true, pan: 0 });
      }
      for (let sub = 0; sub < 4; sub++) {
        if (sub === 0) continue;
        const open = sub === 2 && b === 3;
        triggerHiHat(
          ctx,
          master,
          noise,
          bt + sub * (beat * 0.25),
          sub === 2 ? 0.085 : 0.042,
          open,
          sub % 2 === 0 ? 0.36 : -0.36
        );
      }
    }

    // Bright syncopated sales stabs
    stabBeats.forEach((sb, idx) => {
      triggerStereoChord(ctx, master, barT + sb * beat, chords[bar], beat * 0.38, {
        gain: 0.125,
        wave: 'sawtooth',
        cutoff: 1950,
        attackSec: 0.01,
        spread: 0.62,
      });
      // Top sparkle pluck on key accents
      if (idx % 2 === 0) {
        triggerPluck(ctx, master, barT + sb * beat, chords[bar][2] * 2, beat * 0.35, {
          gain: 0.1,
          pan: idx % 4 === 0 ? -0.45 : 0.45,
          wave: 'triangle',
          brightness: 3100,
        });
      }
    });
  }

  return makeSeamlessLoop(await ctx.startRendering(), loopDur);
}

/** 3. Trend Biến Hình & Hook 3 Giây (120 BPM) — Viral Bounce Trap-Pop Hook */
async function synthesizeViralFastHook(): Promise<AudioBuffer> {
  const bpm = 120;
  const beat = 60 / bpm; // 0.5s
  const bars = 4;
  const loopDur = bars * 4 * beat; // 8.0s
  const ctx = new OfflineAudioContext(2, Math.ceil((loopDur + 0.5) * SAMPLE_RATE), SAMPLE_RATE);
  const master = createVoiceSafeMasterBus(ctx, 0.88, 6900);
  const noise = createNoiseBuffer(ctx, 0.4, 303);

  // Trendy minor bounce: Em -> C -> G -> D
  const roots = [82.41, 65.41, 98.0, 73.42];
  const arps = [
    [329.63, 493.88, 659.25, 587.33, 493.88, 659.25, 783.99, 659.25],
    [261.63, 392.0, 523.25, 493.88, 392.0, 523.25, 659.25, 523.25],
    [392.0, 493.88, 587.33, 783.99, 659.25, 587.33, 493.88, 587.33],
    [293.66, 440.0, 587.33, 739.99, 659.25, 587.33, 440.0, 493.88],
  ];

  for (let bar = 0; bar < bars; bar++) {
    const barT = bar * 4 * beat;
    const root = roots[bar];

    // Syncopated viral bounce kick pattern
    [0, 0.75, 1.5, 2.5, 3.25].forEach((kb) => {
      triggerKick(ctx, master, barT + kb * beat, 0.4, 152, 42, 0.17);
    });
    // Crisp clap + snare on 2 and 4
    triggerSnareClap(ctx, master, noise, barT + beat * 1, { gain: 0.19, isClap: true, pan: -0.08 });
    triggerSnareClap(ctx, master, noise, barT + beat * 3, { gain: 0.2, isClap: false, pan: 0.08 });

    // Trap-pop hi-hat groove with fast 32nd-note sparkle roll at end of bar 2 & 4
    for (let e = 0; e < 8; e++) {
      triggerHiHat(ctx, master, noise, barT + e * (beat * 0.5), e % 2 === 1 ? 0.075 : 0.048, false, e % 2 === 0 ? -0.3 : 0.3);
    }
    if (bar === 1 || bar === 3) {
      for (let r = 0; r < 4; r++) {
        triggerHiHat(ctx, master, noise, barT + 3.5 * beat + r * (beat * 0.125), 0.06, false, -0.35 + r * 0.22);
      }
    }

    // 808-style warm sub bass following kicks
    triggerBassNote(ctx, master, barT, root, beat * 1.4, { gain: 0.29, wave: 'sine', cutoff: 340 });
    triggerBassNote(ctx, master, barT + beat * 1.5, root * 1.5, beat * 0.9, { gain: 0.24, wave: 'triangle', cutoff: 420 });
    triggerBassNote(ctx, master, barT + beat * 2.5, root, beat * 1.35, { gain: 0.28, wave: 'sine', cutoff: 340 });

    // Instant catchy pluck hook
    arps[bar].forEach((freq, i) => {
      triggerPluck(ctx, master, barT + i * (beat * 0.5), freq, beat * 0.48, {
        gain: i % 2 === 0 ? 0.135 : 0.095,
        pan: ((i % 4) - 1.5) * 0.3,
        wave: 'triangle',
        brightness: 2900,
        harmonicGain: 0.35,
      });
    });
  }

  return makeSeamlessLoop(await ctx.startRendering(), loopDur);
}

/** 4. Mỹ Phẩm & Skincare Chill Aesthetic (92 BPM) — Dreamy Maj7 Lo-fi */
async function synthesizeSkincareAestheticLofi(): Promise<AudioBuffer> {
  const bpm = 92;
  const beat = 60 / bpm;
  const bars = 4;
  const loopDur = bars * 4 * beat;
  const ctx = new OfflineAudioContext(2, Math.ceil((loopDur + 0.5) * SAMPLE_RATE), SAMPLE_RATE);
  const master = createVoiceSafeMasterBus(ctx, 0.84, 5400);
  const noise = createNoiseBuffer(ctx, 0.4, 404);

  // Smooth aesthetic progression: Fmaj7 -> Em7 -> Dm9 -> Cmaj7
  const chords = [
    [174.61, 220.0, 261.63, 329.63],
    [164.81, 196.0, 246.94, 293.66],
    [146.83, 174.61, 220.0, 261.63, 329.63],
    [130.81, 196.0, 246.94, 329.63],
  ];
  const bassRoots = [87.31, 82.41, 73.42, 65.41];
  const sparkles = [
    [659.25, 783.99, 659.25],
    [587.33, 739.99, 587.33],
    [523.25, 659.25, 587.33],
    [493.88, 659.25, 523.25],
  ];

  for (let bar = 0; bar < bars; bar++) {
    const barT = bar * 4 * beat;
    // Lush Rhodes electric piano chord
    triggerStereoChord(ctx, master, barT, chords[bar], beat * 3.85, {
      gain: 0.145,
      wave: 'sine',
      cutoff: 1350,
      attackSec: 0.045,
      spread: 0.55,
    });
    // Gentle syncopated Rhodes echo on beat 2.5
    triggerStereoChord(ctx, master, barT + beat * 2.5, chords[bar].slice(1), beat * 1.4, {
      gain: 0.075,
      wave: 'triangle',
      cutoff: 1150,
      attackSec: 0.03,
      spread: 0.65,
    });

    // Warm round sub-bass
    triggerBassNote(ctx, master, barT, bassRoots[bar], beat * 2.3, {
      gain: 0.22,
      wave: 'sine',
      cutoff: 280,
    });
    triggerBassNote(ctx, master, barT + beat * 2.5, bassRoots[bar] * 1.5, beat * 1.35, {
      gain: 0.16,
      wave: 'sine',
      cutoff: 280,
    });

    // Laid-back lo-fi drum pocket
    triggerKick(ctx, master, barT, 0.3, 115, 45, 0.18);
    triggerKick(ctx, master, barT + beat * 2.5, 0.25, 110, 45, 0.16);
    triggerSnareClap(ctx, master, noise, barT + beat * 1.0, { gain: 0.11, isRim: true, pan: -0.15 });
    triggerSnareClap(ctx, master, noise, barT + beat * 3.0, { gain: 0.12, isRim: true, pan: 0.15 });

    // Swung gentle shaker/hats
    for (let b = 0; b < 4; b++) {
      triggerHiHat(ctx, master, noise, barT + b * beat + beat * 0.56, 0.042, false, b % 2 === 0 ? 0.38 : -0.38);
    }

    // Delicate aesthetic bell sparkle
    sparkles[bar].forEach((freq, i) => {
      triggerPluck(ctx, master, barT + (0.5 + i * 1.25) * beat, freq, beat * 1.1, {
        gain: 0.072,
        pan: i % 2 === 0 ? -0.48 : 0.48,
        wave: 'sine',
        brightness: 2100,
        harmonicGain: 0.2,
      });
    });
  }

  return makeSeamlessLoop(await ctx.startRendering(), loopDur);
}

/** 5. Review Công Nghệ & Thiết Bị Hiện Đại (112 BPM) — Clean Minimalist Tech Pulse */
async function synthesizeTechGadgetClean(): Promise<AudioBuffer> {
  const bpm = 112;
  const beat = 60 / bpm;
  const bars = 4;
  const loopDur = bars * 4 * beat;
  const ctx = new OfflineAudioContext(2, Math.ceil((loopDur + 0.5) * SAMPLE_RATE), SAMPLE_RATE);
  const master = createVoiceSafeMasterBus(ctx, 0.85, 6500);
  const noise = createNoiseBuffer(ctx, 0.4, 505);

  // Modern minimalist tech: Cm9 -> Abmaj7 -> Ebmaj7 -> Bbadd9
  const chords = [
    [130.81, 155.56, 196.0, 293.66],
    [103.83, 155.56, 196.0, 246.94],
    [155.56, 196.0, 233.08, 293.66],
    [116.54, 174.61, 233.08, 261.63],
  ];
  const bassRoots = [65.41, 51.91, 77.78, 58.27];
  const techArps = [
    [261.63, 311.13, 392.0, 523.25],
    [207.65, 311.13, 392.0, 466.16],
    [311.13, 392.0, 466.16, 587.33],
    [233.08, 293.66, 349.23, 466.16],
  ];

  for (let bar = 0; bar < bars; bar++) {
    const barT = bar * 4 * beat;

    // Clean modern muted pad
    triggerStereoChord(ctx, master, barT, chords[bar], beat * 3.8, {
      gain: 0.11,
      wave: 'triangle',
      cutoff: 1400,
      attackSec: 0.08,
      spread: 0.6,
    });

    // Precision stereo 8th-note muted tech arpeggio
    const arp = techArps[bar];
    for (let s = 0; s < 8; s++) {
      const freq = arp[s % arp.length];
      triggerPluck(ctx, master, barT + s * (beat * 0.5), freq, beat * 0.36, {
        gain: s % 2 === 0 ? 0.105 : 0.075,
        pan: s % 2 === 0 ? -0.4 : 0.4,
        wave: 'triangle',
        brightness: 2300,
        harmonicGain: 0.18,
      });
    }

    // Crisp dry electronic groove
    [0, 1.5, 2.0].forEach((kb) => {
      triggerKick(ctx, master, barT + kb * beat, 0.33, 130, 45, 0.12);
    });
    triggerSnareClap(ctx, master, noise, barT + beat * 1.0, { gain: 0.13, isRim: true, pan: 0.12 });
    triggerSnareClap(ctx, master, noise, barT + beat * 3.0, { gain: 0.14, isRim: true, pan: -0.12 });
    for (let h = 0; h < 8; h++) {
      triggerHiHat(ctx, master, noise, barT + h * (beat * 0.5), h % 2 === 1 ? 0.055 : 0.03, false, h % 2 === 0 ? -0.25 : 0.25);
    }

    // Clean sub pulse
    triggerBassNote(ctx, master, barT, bassRoots[bar] * 2, beat * 1.8, { gain: 0.21, wave: 'sine', cutoff: 320 });
    triggerBassNote(ctx, master, barT + beat * 2.0, bassRoots[bar] * 2, beat * 1.8, { gain: 0.2, wave: 'sine', cutoff: 320 });
  }

  return makeSeamlessLoop(await ctx.startRendering(), loopDur);
}

/** 6. Review Đồ Ăn & Vlog Vui Nhộn (115 BPM) — Upbeat Funk-Pop Vlog Groove */
async function synthesizeFoodLifestyleFunk(): Promise<AudioBuffer> {
  const bpm = 115;
  const beat = 60 / bpm;
  const bars = 4;
  const loopDur = bars * 4 * beat;
  const ctx = new OfflineAudioContext(2, Math.ceil((loopDur + 0.5) * SAMPLE_RATE), SAMPLE_RATE);
  const master = createVoiceSafeMasterBus(ctx, 0.87, 6800);
  const noise = createNoiseBuffer(ctx, 0.4, 606);

  // Sunny funk progression: C6 -> A7 -> Dm7 -> G9
  const chords = [
    [261.63, 329.63, 392.0, 440.0],
    [220.0, 277.18, 329.63, 392.0],
    [293.66, 349.23, 440.0, 523.25],
    [196.0, 246.94, 293.66, 349.23],
  ];
  const bassWalk = [
    [130.81, 164.81, 196.0, 220.0],
    [110.0, 138.59, 164.81, 146.83],
    [146.83, 174.61, 220.0, 196.0],
    [98.0, 123.47, 146.83, 110.0],
  ];

  for (let bar = 0; bar < bars; bar++) {
    const barT = bar * 4 * beat;

    // Funky bassline with playful bounce
    bassWalk[bar].forEach((freq, b) => {
      triggerBassNote(ctx, master, barT + b * beat, freq, beat * 0.72, {
        gain: 0.24,
        wave: 'triangle',
        cutoff: 580,
      });
    });

    // Crisp staccato funk guitar/clav chords on offbeats
    [0.5, 1.5, 2.25, 3.5].forEach((cb, i) => {
      triggerStereoChord(ctx, master, barT + cb * beat, chords[bar], beat * 0.3, {
        gain: 0.115,
        wave: 'sawtooth',
        cutoff: 2050,
        attackSec: 0.008,
        spread: 0.52,
      });
      // Playful marimba accent
      triggerPluck(ctx, master, barT + cb * beat, chords[bar][i % chords[bar].length] * 2, beat * 0.42, {
        gain: 0.095,
        pan: i % 2 === 0 ? -0.38 : 0.38,
        wave: 'triangle',
        brightness: 2650,
      });
    });

    // Snappy funk drums
    triggerKick(ctx, master, barT, 0.36, 140, 48, 0.14);
    triggerKick(ctx, master, barT + beat * 1.75, 0.28, 136, 48, 0.12);
    triggerKick(ctx, master, barT + beat * 2.5, 0.34, 138, 48, 0.14);
    triggerSnareClap(ctx, master, noise, barT + beat * 1.0, { gain: 0.16, isClap: false, pan: -0.06 });
    triggerSnareClap(ctx, master, noise, barT + beat * 3.0, { gain: 0.17, isClap: true, pan: 0.06 });

    for (let h = 0; h < 8; h++) {
      triggerHiHat(ctx, master, noise, barT + h * (beat * 0.5), h % 2 === 1 ? 0.072 : 0.045, h === 7, h % 2 === 0 ? 0.32 : -0.32);
    }
  }

  return makeSeamlessLoop(await ctx.startRendering(), loopDur);
}

/** 7. Thời Trang & Hàng Cao Cấp Sang Trọng (106 BPM) — Chic Deep House Fashion Lounge */
async function synthesizeLuxuryFashionLounge(): Promise<AudioBuffer> {
  const bpm = 106;
  const beat = 60 / bpm;
  const bars = 4;
  const loopDur = bars * 4 * beat;
  const ctx = new OfflineAudioContext(2, Math.ceil((loopDur + 0.5) * SAMPLE_RATE), SAMPLE_RATE);
  const master = createVoiceSafeMasterBus(ctx, 0.85, 6100);
  const noise = createNoiseBuffer(ctx, 0.4, 707);

  // Chic minor-9th lounge chords: Dm9 -> Bbmaj7 -> Gm9 -> A7sus4
  const chords = [
    [146.83, 174.61, 220.0, 261.63, 329.63],
    [116.54, 174.61, 220.0, 293.66],
    [196.0, 233.08, 293.66, 349.23, 440.0],
    [110.0, 164.81, 196.0, 293.66],
  ];
  const bassRoots = [73.42, 58.27, 98.0, 55.0];

  for (let bar = 0; bar < bars; bar++) {
    const barT = bar * 4 * beat;

    // Velvety deep-house chord stabs + warm swell
    triggerStereoChord(ctx, master, barT, chords[bar], beat * 2.2, {
      gain: 0.135,
      wave: 'triangle',
      cutoff: 1300,
      attackSec: 0.06,
      spread: 0.65,
    });
    triggerStereoChord(ctx, master, barT + beat * 2.75, chords[bar], beat * 1.1, {
      gain: 0.105,
      wave: 'sine',
      cutoff: 1450,
      attackSec: 0.03,
      spread: 0.65,
    });

    // Deep warm bass groove
    triggerBassNote(ctx, master, barT, bassRoots[bar] * 2, beat * 1.4, { gain: 0.25, wave: 'sine', cutoff: 340 });
    triggerBassNote(ctx, master, barT + beat * 1.5, bassRoots[bar] * 2, beat * 0.9, { gain: 0.21, wave: 'triangle', cutoff: 380 });
    triggerBassNote(ctx, master, barT + beat * 2.5, bassRoots[bar] * 2, beat * 1.3, { gain: 0.24, wave: 'sine', cutoff: 340 });

    // Runway four-on-the-floor deep kick + silky offbeat hats
    for (let b = 0; b < 4; b++) {
      const bt = barT + b * beat;
      triggerKick(ctx, master, bt, 0.36, 124, 42, 0.17);
      if (b === 1 || b === 3) {
        triggerSnareClap(ctx, master, noise, bt, { gain: 0.13, isClap: true, pan: b === 1 ? -0.12 : 0.12 });
      }
      triggerHiHat(ctx, master, noise, bt + beat * 0.5, 0.065, b === 3, b % 2 === 0 ? 0.42 : -0.42);
    }

    // Glassy luxury accent pluck
    triggerPluck(ctx, master, barT + beat * 0.75, chords[bar][chords[bar].length - 1] * 2, beat * 0.9, {
      gain: 0.078,
      pan: bar % 2 === 0 ? -0.52 : 0.52,
      wave: 'sine',
      brightness: 2400,
      harmonicGain: 0.22,
    });
  }

  return makeSeamlessLoop(await ctx.startRendering(), loopDur);
}

/** 8. Gia Dụng & Mẹ Bé Ấm Áp (104 BPM) — Cozy Acoustic Fingerstyle Groove */
async function synthesizeCozyHomeAcoustic(): Promise<AudioBuffer> {
  const bpm = 104;
  const beat = 60 / bpm;
  const bars = 4;
  const loopDur = bars * 4 * beat;
  const ctx = new OfflineAudioContext(2, Math.ceil((loopDur + 0.5) * SAMPLE_RATE), SAMPLE_RATE);
  const master = createVoiceSafeMasterBus(ctx, 0.85, 5800);
  const noise = createNoiseBuffer(ctx, 0.4, 808);

  // Cozy warm progression: C -> G -> Am -> F
  const arpeggios = [
    [261.63, 329.63, 392.0, 523.25, 392.0, 329.63, 392.0, 523.25],
    [196.0, 246.94, 293.66, 392.0, 293.66, 246.94, 293.66, 392.0],
    [220.0, 261.63, 329.63, 440.0, 329.63, 261.63, 329.63, 440.0],
    [174.61, 220.0, 261.63, 349.23, 261.63, 220.0, 261.63, 349.23],
  ];
  const pads = [
    [130.81, 196.0, 261.63],
    [98.0, 146.83, 246.94],
    [110.0, 164.81, 261.63],
    [87.31, 130.81, 220.0],
  ];
  const bassRoots = [130.81, 98.0, 110.0, 87.31];

  for (let bar = 0; bar < bars; bar++) {
    const barT = bar * 4 * beat;

    // Soft acoustic warm foundation pad
    triggerStereoChord(ctx, master, barT, pads[bar], beat * 3.85, {
      gain: 0.09,
      wave: 'sine',
      cutoff: 1100,
      attackSec: 0.08,
      spread: 0.45,
    });

    // Warm nylon guitar / kalimba fingerpicking
    arpeggios[bar].forEach((freq, i) => {
      triggerPluck(ctx, master, barT + i * (beat * 0.5), freq, beat * 0.85, {
        gain: i % 2 === 0 ? 0.135 : 0.1,
        pan: i % 2 === 0 ? -0.34 : 0.34,
        wave: 'triangle',
        brightness: 2150,
        harmonicGain: 0.18,
      });
    });

    // Gentle acoustic bass
    triggerBassNote(ctx, master, barT, bassRoots[bar], beat * 1.9, { gain: 0.2, wave: 'sine', cutoff: 300 });
    triggerBassNote(ctx, master, barT + beat * 2.0, bassRoots[bar] * 1.5, beat * 1.8, { gain: 0.16, wave: 'sine', cutoff: 300 });

    // Light brushed acoustic percussion
    triggerKick(ctx, master, barT, 0.24, 108, 48, 0.14);
    triggerKick(ctx, master, barT + beat * 2.0, 0.22, 106, 48, 0.14);
    triggerSnareClap(ctx, master, noise, barT + beat * 1.0, { gain: 0.095, isRim: true, pan: 0.22 });
    triggerSnareClap(ctx, master, noise, barT + beat * 3.0, { gain: 0.095, isRim: true, pan: -0.22 });
    for (let s = 0; s < 8; s++) {
      triggerHiHat(ctx, master, noise, barT + s * (beat * 0.5), s % 2 === 0 ? 0.036 : 0.024, false, s % 2 === 0 ? -0.3 : 0.3);
    }
  }

  return makeSeamlessLoop(await ctx.startRendering(), loopDur);
}

/** 9. Êm Dịu Tâm Sự & Kể Chuyện (82 BPM) — Warm Pentatonic Rhodes (Backward Compatible) */
async function synthesizeWarmRhodesStory(): Promise<AudioBuffer> {
  const bpm = 82;
  const beat = 60 / bpm;
  const bars = 4;
  const loopDur = bars * 4 * beat;
  const ctx = new OfflineAudioContext(2, Math.ceil((loopDur + 0.5) * SAMPLE_RATE), SAMPLE_RATE);
  const master = createVoiceSafeMasterBus(ctx, 0.84, 4800);
  const noise = createNoiseBuffer(ctx, 0.4, 909);

  // Pentatonic-flavored storytelling chords: Cmaj7 -> Am7 -> Fmaj7 -> G6
  const chords = [
    [130.81, 164.81, 196.0, 246.94],
    [110.0, 164.81, 196.0, 261.63],
    [174.61, 220.0, 261.63, 329.63],
    [146.83, 196.0, 246.94, 329.63],
  ];
  const pentatonicMelody = [
    [523.25, 659.25, 587.33],
    [440.0, 523.25, 659.25],
    [587.33, 523.25, 440.0],
    [392.0, 440.0, 523.25],
  ];
  const bassRoots = [65.41, 55.0, 87.31, 73.42];

  for (let bar = 0; bar < bars; bar++) {
    const barT = bar * 4 * beat;

    triggerStereoChord(ctx, master, barT, chords[bar], beat * 3.9, {
      gain: 0.15,
      wave: 'sine',
      cutoff: 1200,
      attackSec: 0.1,
      spread: 0.55,
    });

    triggerBassNote(ctx, master, barT, bassRoots[bar] * 2, beat * 3.6, {
      gain: 0.17,
      wave: 'sine',
      cutoff: 260,
    });

    // Soft heartbeat pulse
    triggerKick(ctx, master, barT, 0.2, 95, 46, 0.18);
    triggerSnareClap(ctx, master, noise, barT + beat * 2.0, { gain: 0.065, isRim: true, pan: 0.18 });

    // Gentle storytelling pentatonic chime notes
    pentatonicMelody[bar].forEach((freq, i) => {
      triggerPluck(ctx, master, barT + (0.5 + i * 1.25) * beat, freq, beat * 1.35, {
        gain: 0.075,
        pan: i % 2 === 0 ? -0.42 : 0.42,
        wave: 'sine',
        brightness: 1800,
        harmonicGain: 0.15,
      });
    });
  }

  return makeSeamlessLoop(await ctx.startRendering(), loopDur);
}

/** 10. Giới Thiệu Thương Hiệu Chuyên Nghiệp (96 BPM) — Inspiring Cinematic Brand Trust */
async function synthesizeCinematicTrust(): Promise<AudioBuffer> {
  const bpm = 96;
  const beat = 60 / bpm; // 0.625s
  const bars = 4;
  const loopDur = bars * 4 * beat; // 10.0s
  const ctx = new OfflineAudioContext(2, Math.ceil((loopDur + 0.5) * SAMPLE_RATE), SAMPLE_RATE);
  const master = createVoiceSafeMasterBus(ctx, 0.86, 5600);
  const noise = createNoiseBuffer(ctx, 0.4, 1010);

  // Inspiring corporate progression: G -> D/F# -> Em7 -> Cadd9
  const pads = [
    [196.0, 246.94, 293.66, 392.0],
    [146.83, 220.0, 293.66, 369.99],
    [164.81, 246.94, 293.66, 392.0],
    [130.81, 196.0, 293.66, 329.63],
  ];
  const ostinato = [
    [392.0, 493.88, 587.33, 493.88],
    [369.99, 440.0, 587.33, 440.0],
    [392.0, 493.88, 659.25, 493.88],
    [329.63, 392.0, 587.33, 392.0],
  ];
  const bassRoots = [98.0, 73.42, 82.41, 65.41];

  for (let bar = 0; bar < bars; bar++) {
    const barT = bar * 4 * beat;

    // Wide cinematic string/pad bed
    triggerStereoChord(ctx, master, barT, pads[bar], beat * 3.95, {
      gain: 0.145,
      wave: 'triangle',
      cutoff: 1350,
      attackSec: 0.18,
      spread: 0.72,
    });

    // Confident steady muted piano/bell ostinato
    for (let step = 0; step < 8; step++) {
      const freq = ostinato[bar][step % 4];
      triggerPluck(ctx, master, barT + step * (beat * 0.5), freq, beat * 0.7, {
        gain: step % 2 === 0 ? 0.1 : 0.072,
        pan: step % 2 === 0 ? -0.35 : 0.35,
        wave: 'triangle',
        brightness: 2100,
        harmonicGain: 0.15,
      });
    }

    // Deep confident corporate bass pulse
    triggerBassNote(ctx, master, barT, bassRoots[bar], beat * 1.9, { gain: 0.23, wave: 'sine', cutoff: 310 });
    triggerBassNote(ctx, master, barT + beat * 2.0, bassRoots[bar], beat * 1.9, { gain: 0.21, wave: 'sine', cutoff: 310 });

    // Subtle cinematic pulse percussion
    triggerKick(ctx, master, barT, 0.28, 110, 42, 0.2);
    triggerKick(ctx, master, barT + beat * 2.5, 0.23, 104, 42, 0.18);
    triggerSnareClap(ctx, master, noise, barT + beat * 2.0, { gain: 0.085, isRim: true, pan: 0 });
    for (let h = 0; h < 4; h++) {
      triggerHiHat(ctx, master, noise, barT + h * beat + beat * 0.5, 0.038, false, h % 2 === 0 ? 0.3 : -0.3);
    }
  }

  return makeSeamlessLoop(await ctx.startRendering(), loopDur);
}

export async function getBuiltinBgmBuffer(rawId: BuiltinBgmId | string): Promise<AudioBuffer | null> {
  const normalized = normalizeLegacyBgmId(rawId);
  if (normalized === 'none') return null;
  const cached = bgmCache.get(normalized);
  if (cached) return cached;

  let buffer: AudioBuffer;
  switch (normalized as BuiltinBgmId) {
    case 'tiktok_unboxing_pop':
      buffer = await synthesizeTiktokUnboxingPop();
      break;
    case 'flash_sale_energy':
      buffer = await synthesizeFlashSaleEnergy();
      break;
    case 'viral_fast_hook':
      buffer = await synthesizeViralFastHook();
      break;
    case 'skincare_aesthetic_lofi':
      buffer = await synthesizeSkincareAestheticLofi();
      break;
    case 'tech_gadget_clean':
      buffer = await synthesizeTechGadgetClean();
      break;
    case 'food_lifestyle_funk':
      buffer = await synthesizeFoodLifestyleFunk();
      break;
    case 'luxury_fashion_lounge':
      buffer = await synthesizeLuxuryFashionLounge();
      break;
    case 'cozy_home_acoustic':
      buffer = await synthesizeCozyHomeAcoustic();
      break;
    case 'cinematic_trust':
      buffer = await synthesizeCinematicTrust();
      break;
    case 'warm_rhodes_story':
    default:
      buffer = await synthesizeWarmRhodesStory();
      break;
  }

  bgmCache.set(normalized, buffer);
  return buffer;
}

export interface PreviewPlayOptions {
  loop?: boolean;
  volume?: number;
  onEnded?: () => void;
}

/**
 * Lightweight singleton Web Audio player for instant auditioning of BGM tracks & voice previews.
 */
class StudioPreviewPlayer {
  private ctx: AudioContext | null = null;
  private activeSource: AudioBufferSourceNode | null = null;
  private activeGain: GainNode | null = null;
  private activeKey: string | null = null;

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx || this.ctx.state === 'closed') {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  playBuffer(key: string, buffer: AudioBuffer, options?: PreviewPlayOptions): void {
    this.stop();
    const ctx = this.ensureContext();
    if (!ctx) {
      options?.onEnded?.();
      return;
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = Boolean(options?.loop);

    const gain = ctx.createGain();
    const vol =
      typeof options?.volume === 'number' && Number.isFinite(options.volume)
        ? Math.max(0, Math.min(1.5, options.volume))
        : 0.8;
    gain.gain.setValueAtTime(vol, ctx.currentTime);

    source.connect(gain).connect(ctx.destination);
    this.activeSource = source;
    this.activeGain = gain;
    this.activeKey = key;

    source.onended = () => {
      if (this.activeSource === source) {
        this.activeSource = null;
        this.activeGain = null;
        this.activeKey = null;
        options?.onEnded?.();
      }
    };

    try {
      source.start(0);
    } catch {
      this.stop();
      options?.onEnded?.();
    }
  }

  getActiveKey(): string | null {
    return this.activeKey;
  }

  stop(): void {
    if (this.activeSource) {
      const src = this.activeSource;
      this.activeSource = null;
      src.onended = null;
      try {
        src.stop();
      } catch {
        // Ignore already-stopped source
      }
      try {
        src.disconnect();
      } catch {
        // Ignore
      }
    }
    if (this.activeGain) {
      try {
        this.activeGain.disconnect();
      } catch {
        // Ignore
      }
      this.activeGain = null;
    }
    this.activeKey = null;
  }

  dispose(): void {
    this.stop();
    if (this.ctx && this.ctx.state !== 'closed') {
      const ctx = this.ctx;
      this.ctx = null;
      void ctx.close().catch(() => {});
    }
  }
}

export const previewPlayer = new StudioPreviewPlayer();

