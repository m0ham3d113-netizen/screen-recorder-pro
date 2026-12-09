/* Screen Recorder Pro — adaptive noise gate (AudioWorklet).
   Runs after the browser's own noise suppression: it learns the room's noise floor
   (minimum statistics over ~3 s) and smoothly turns the mic down between words. */
'use strict';

const dbToLin = (db) => Math.pow(10, db / 20);

class NoiseGateProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const strong = options?.processorOptions?.mode === 'strong';
    this.ratio = dbToLin(strong ? 10 : 6);          // open threshold above the noise floor
    this.minThr = dbToLin(strong ? -56 : -60);
    this.maxThr = dbToLin(strong ? -38 : -44);      // never gate normal speech
    this.closedGain = strong ? 0.05 : 0.15;         // -26 dB / -16 dB when closed
    this.atkCoef = 1 - Math.exp(-1 / (0.003 * sampleRate));
    this.relCoef = 1 - Math.exp(-1 / (0.15 * sampleRate));
    this.holdLen = Math.round(0.2 * sampleRate);
    this.envRelease = Math.exp(-128 / (0.08 * sampleRate));
    this.env = 0;
    this.gain = 1;
    this.hold = 0;
    this.open = true;

    // Minimum statistics: 12 sub-windows × 0.25 s
    this.subLen = Math.round(0.25 * sampleRate);
    this.floor = this.minThr / this.ratio;
    this.subMins = new Float32Array(12).fill(this.floor);
    this.subIdx = 0;
    this.subPos = 0;
    this.curMin = 1;
    this.gbuf = new Float32Array(128);
  }

  process(inputs, outputs) {
    const inp = inputs[0];
    const out = outputs[0];
    if (!inp || inp.length === 0 || !out) return true;
    const chs = inp.length;
    const n = inp[0].length;
    if (this.gbuf.length < n) this.gbuf = new Float32Array(n);

    let sum = 0;
    for (let c = 0; c < chs; c++) {
      const d = inp[c];
      for (let i = 0; i < n; i++) sum += d[i] * d[i];
    }
    const rms = Math.sqrt(sum / (n * chs));

    // Noise floor tracking
    if (rms < this.curMin) this.curMin = rms;
    this.subPos += n;
    if (this.subPos >= this.subLen) {
      this.subMins[this.subIdx] = this.curMin;
      this.subIdx = (this.subIdx + 1) % this.subMins.length;
      this.subPos = 0;
      this.curMin = 1;
      let m = 1;
      for (let i = 0; i < this.subMins.length; i++) if (this.subMins[i] < m) m = this.subMins[i];
      this.floor = this.floor * 0.7 + m * 0.3;
    }
    const thr = Math.min(this.maxThr, Math.max(this.minThr, this.floor * this.ratio));

    // Envelope with instant attack, smooth release, plus hysteresis and hold
    this.env = rms > this.env ? rms : this.env * this.envRelease + rms * (1 - this.envRelease);
    if (this.env > thr) {
      this.open = true;
      this.hold = this.holdLen;
    } else if (this.hold > 0) {
      this.hold -= n;
    } else if (this.env < thr * 0.7) {
      this.open = false;
    }

    const target = this.open ? 1 : this.closedGain;
    const coef = target > this.gain ? this.atkCoef : this.relCoef;
    let g = this.gain;
    for (let i = 0; i < n; i++) {
      g += (target - g) * coef;
      this.gbuf[i] = g;
    }
    this.gain = g;

    for (let c = 0; c < out.length; c++) {
      const o = out[c];
      const d = inp[Math.min(c, chs - 1)];
      for (let i = 0; i < n; i++) o[i] = d[i] * this.gbuf[i];
    }
    return true;
  }
}

registerProcessor('noise-gate', NoiseGateProcessor);
