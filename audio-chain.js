/* Screen Recorder Pro — microphone processing shared by the recorder and the mic test page.
   mic → volume → high-pass → noise gate → (low-pass) → bass → treble → voice EQ → compressor → limiter → analyser */
'use strict';

function micAudioConstraints(s, withDevice = true) {
  const nr = s.noiseReduction !== 'off';
  const c = {
    channelCount: { ideal: 1 },
    sampleRate: { ideal: 48000 },
    echoCancellation: nr,
    noiseSuppression: nr,
    autoGainControl: s.micAutoGain !== false,
  };
  const supported = navigator.mediaDevices.getSupportedConstraints();
  if (supported.voiceIsolation && s.noiseReduction === 'strong') c.voiceIsolation = true;
  if (withDevice && s.micDeviceId && s.micDeviceId !== 'default') c.deviceId = { exact: s.micDeviceId };
  return c;
}

// Falls back to the default mic when the saved device is gone.
async function getMicStream(s) {
  try {
    return { stream: await navigator.mediaDevices.getUserMedia({ audio: micAudioConstraints(s) }), fellBack: false };
  } catch (err) {
    if (err.name === 'NotAllowedError' || !s.micDeviceId || s.micDeviceId === 'default') throw err;
    return { stream: await navigator.mediaDevices.getUserMedia({ audio: micAudioConstraints(s, false) }), fellBack: true };
  }
}

function biquad(ctx, type, frequency, Q, gain = 0) {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = frequency;
  f.Q.value = Q;
  f.gain.value = gain;
  return f;
}

function compressor(ctx, o) {
  const c = ctx.createDynamicsCompressor();
  c.threshold.value = o.threshold;
  c.knee.value = o.knee;
  c.ratio.value = o.ratio;
  c.attack.value = o.attack;
  c.release.value = o.release;
  return c;
}

async function buildMicChain(ctx, micTrack, s) {
  const nr = s.noiseReduction;
  const strong = nr === 'strong';
  const nodes = {};
  const chain = [];

  nodes.gain = ctx.createGain();
  nodes.gain.gain.value = (Number(s.micGain) || 100) / 100;
  chain.push(nodes.gain);

  chain.push(biquad(ctx, 'highpass', strong ? 90 : 70, 0.707)); // rumble / desk thumps

  if (nr !== 'off') {
    try {
      await ctx.audioWorklet.addModule(chrome.runtime.getURL('audio-processor.js'));
      chain.push(new AudioWorkletNode(ctx, 'noise-gate', { processorOptions: { mode: nr } }));
    } catch (err) {
      console.warn('Noise gate unavailable', err);
    }
  }
  if (strong) chain.push(biquad(ctx, 'lowpass', 13000, 0.707));

  nodes.bass = biquad(ctx, 'lowshelf', 180, 0.707, Number(s.micBass) || 0);
  nodes.treble = biquad(ctx, 'highshelf', 5000, 0.707, Number(s.micTreble) || 0);
  chain.push(nodes.bass, nodes.treble);

  if (s.voiceEnhance) {
    chain.push(biquad(ctx, 'peaking', 300, 1.0, -2));   // less boxiness
    chain.push(biquad(ctx, 'peaking', 3000, 0.9, 3));   // presence / intelligibility
    if (!strong) chain.push(biquad(ctx, 'highshelf', 9000, 0.707, 1.5)); // air
    chain.push(compressor(ctx, { threshold: -20, knee: 10, ratio: 3, attack: 0.004, release: 0.2 }));
  }
  chain.push(compressor(ctx, { threshold: -3, knee: 0, ratio: 20, attack: 0.001, release: 0.08 })); // limiter

  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  chain.push(analyser);

  const source = ctx.createMediaStreamSource(new MediaStream([micTrack]));
  source.connect(chain[0]);
  for (let i = 0; i < chain.length - 1; i++) chain[i].connect(chain[i + 1]);
  return { source, output: analyser, analyser, nodes };
}

// Volume / bass / treble can change while running (no rebuild, no clicks).
function applyMicLive(chain, s, ctx) {
  if (!chain || !ctx) return;
  const t = ctx.currentTime;
  chain.nodes.gain.gain.setTargetAtTime((Number(s.micGain) || 100) / 100, t, 0.03);
  chain.nodes.bass.gain.setTargetAtTime(Number(s.micBass) || 0, t, 0.03);
  chain.nodes.treble.gain.setTargetAtTime(Number(s.micTreble) || 0, t, 0.03);
}
