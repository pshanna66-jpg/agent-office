/** Office sounds, synthesised with Web Audio so the app needs no audio files. Off until the user turns it on. */

const KEY = 'officeSound';
let enabled = localStorage.getItem(KEY) === 'on';
let audio = null;

function context() {
  if (!enabled) return null;
  audio ??= new AudioContext();
  if (audio.state === 'suspended') audio.resume();
  return audio;
}

function tone({ freq, to = freq, type = 'sine', at = 0, length = 0.12, gain = 0.06 }) {
  const ctx = context();
  if (!ctx) return;
  const start = ctx.currentTime + at;
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);
  osc.frequency.exponentialRampToValueAtTime(to, start + length);
  amp.gain.setValueAtTime(0.0001, start);
  amp.gain.exponentialRampToValueAtTime(gain, start + 0.01);
  amp.gain.exponentialRampToValueAtTime(0.0001, start + length);
  osc.connect(amp).connect(ctx.destination);
  osc.start(start);
  osc.stop(start + length + 0.02);
}

function click({ at = 0, gain = 0.03, pitch = 1800 }) {
  const ctx = context();
  if (!ctx) return;
  const start = ctx.currentTime + at;
  const length = 0.025;
  const buffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * length), ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i += 1) data[i] = (Math.random() * 2 - 1) * (1 - i / data.length) ** 2;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const filter = ctx.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = pitch;
  const amp = ctx.createGain();
  amp.gain.value = gain;
  src.connect(filter).connect(amp).connect(ctx.destination);
  src.start(start);
}

const SOUNDS = {
  key: () => click({ pitch: 1500 + Math.random() * 900, gain: 0.02 }),
  step: () => click({ pitch: 320 + Math.random() * 80, gain: 0.035 }),
  done: () => { tone({ freq: 660, length: 0.14 }); tone({ freq: 990, at: 0.11, length: 0.22 }); },
  error: () => { tone({ freq: 220, to: 150, type: 'triangle', length: 0.3, gain: 0.07 }); },
  permit: () => { tone({ freq: 784, length: 0.16, gain: 0.08 }); tone({ freq: 587, at: 0.18, length: 0.26, gain: 0.08 }); },
  reveal: () => { tone({ freq: 300, to: 900, type: 'triangle', length: 0.18, gain: 0.07 }); tone({ freq: 1200, at: 0.18, length: 0.2 }); },
  emote: () => tone({ freq: 880, to: 1320, length: 0.12, gain: 0.04 }),
  hire: () => { tone({ freq: 523, length: 0.1 }); tone({ freq: 659, at: 0.1, length: 0.1 }); tone({ freq: 784, at: 0.2, length: 0.18 }); },
  meeting: () => { tone({ freq: 440, type: 'triangle', length: 0.12, gain: 0.07 }); tone({ freq: 440, type: 'triangle', at: 0.2, length: 0.12, gain: 0.07 }); },
};

export function play(name) {
  SOUNDS[name]?.();
}

export const isOn = () => enabled;

export function toggle() {
  enabled = !enabled;
  localStorage.setItem(KEY, enabled ? 'on' : 'off');
  if (enabled) play('done');
  return enabled;
}
