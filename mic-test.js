/* Screen Recorder Pro — mic tuning & test page.
   Uses the exact same processing chain as the recorder, so what you hear here is what gets recorded. */
'use strict';

const $ = (id) => document.getElementById(id);

const PRESETS = {
  natural: { micBass: 0, micTreble: 0 },
  warm: { micBass: 6, micTreble: -2 },
  radio: { micBass: 8, micTreble: 3 },
  clear: { micBass: -2, micTreble: 4 },
};
const TEST_SECONDS = 5;

let settings = { ...DEFAULT_SETTINGS };
let ctx = null;
let stream = null;
let chain = null;
let monitor = null;
let token = 0;
let raf = 0;
let testing = false;
let pendingRestart = false;
let urls = { after: '', before: '' };
const player = new Audio();
const meter = { peakHold: -60, peakAt: 0, clipUntil: 0, hintAt: 0 };

init();

async function init() {
  settings = await loadSettings();
  bind();
  render();
  await restart();
  await fillDevices();
  try {
    const { rec } = await chrome.storage.session.get('rec');
    if (rec && rec.status && rec.status !== 'idle') $('recNote').hidden = false;
  } catch { /* ignore */ }
}

function save() {
  chrome.storage.local.set({ settings });
}

// ---------- Bindings ----------
function bind() {
  $('device').addEventListener('change', () => {
    settings.micDeviceId = $('device').value;
    save();
    restart();
  });

  for (const [id, key] of [['gain', 'micGain'], ['bass', 'micBass'], ['treble', 'micTreble']]) {
    $(id).addEventListener('input', () => {
      settings[key] = Number($(id).value);
      save();
      renderValues();
      applyMicLive(chain, settings, ctx);
    });
  }

  $('presets').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-preset]');
    if (!btn) return;
    Object.assign(settings, PRESETS[btn.dataset.preset]);
    save();
    render();
    applyMicLive(chain, settings, ctx);
  });

  $('nr').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-value]');
    if (!btn || btn.dataset.value === settings.noiseReduction) return;
    settings.noiseReduction = btn.dataset.value;
    save();
    render();
    restart();
  });
  $('enhance').addEventListener('change', () => { settings.voiceEnhance = $('enhance').checked; save(); restart(); });
  $('autoGain').addEventListener('change', () => { settings.micAutoGain = $('autoGain').checked; save(); restart(); });
  $('monitor').addEventListener('change', () => { if (monitor) monitor.gain.value = $('monitor').checked ? 1 : 0; });

  $('resetBtn').addEventListener('click', () => {
    Object.assign(settings, { micGain: 100, micBass: 0, micTreble: 0 });
    save();
    render();
    applyMicLive(chain, settings, ctx);
  });

  $('testBtn').addEventListener('click', runTest);
  $('playAfter').addEventListener('click', () => play('after'));
  $('playBefore').addEventListener('click', () => play('before'));
  for (const ev of ['play', 'pause', 'ended']) player.addEventListener(ev, renderPlayButtons);

  // Autoplay policy: any click wakes the audio engine up.
  document.addEventListener('pointerdown', () => { if (ctx && ctx.state === 'suspended') ctx.resume(); });
  window.addEventListener('pagehide', teardown);
}

// ---------- Rendering ----------
function render() {
  $('gain').value = settings.micGain;
  $('bass').value = settings.micBass;
  $('treble').value = settings.micTreble;
  $('enhance').checked = !!settings.voiceEnhance;
  $('autoGain').checked = settings.micAutoGain !== false;
  $('nr').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.value === settings.noiseReduction));
  renderValues();
}

function renderValues() {
  $('vGain').textContent = `${settings.micGain}%`;
  $('vBass').textContent = formatDb(settings.micBass);
  $('vTreble').textContent = formatDb(settings.micTreble);
  document.querySelectorAll('#presets button').forEach((b) => {
    const p = PRESETS[b.dataset.preset];
    b.classList.toggle('active', p.micBass === Number(settings.micBass) && p.micTreble === Number(settings.micTreble));
  });
}

async function fillDevices() {
  const sel = $('device');
  try {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
      (d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications'
    );
    sel.length = 1;
    devices.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `ميكروفون ${i + 1}`;
      sel.appendChild(o);
    });
  } catch { /* ignore */ }
  sel.value = [...sel.options].some((o) => o.value === settings.micDeviceId) ? settings.micDeviceId : 'default';
}

// ---------- Audio pipeline ----------
async function restart() {
  if (testing) { pendingRestart = true; return; }
  const my = ++token;
  teardown();
  $('status').textContent = 'جاري تشغيل الميكروفون…';
  try {
    const { stream: s, fellBack } = await getMicStream(settings);
    if (my !== token) { s.getTracks().forEach((t) => t.stop()); return; }
    stream = s;
    const c = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    ctx = c;
    const ch = await buildMicChain(c, s.getAudioTracks()[0], settings);
    if (my !== token) return;
    chain = ch;
    monitor = c.createGain();
    monitor.gain.value = $('monitor').checked ? 1 : 0;
    chain.output.connect(monitor);
    monitor.connect(c.destination);
    if (c.state !== 'running') c.resume().catch(() => {});
    $('status').textContent = fellBack ? 'الميكروفون المختار غير متاح — يعمل الميكروفون الافتراضي.' : '';
    $('err').hidden = true;
    startMeter();
  } catch (err) {
    if (my !== token) return;
    $('status').textContent = '';
    $('err').textContent = err.name === 'NotAllowedError'
      ? 'تم رفض إذن الميكروفون. اضغط أيقونة الميكروفون في شريط العنوان، اختر «السماح»، ثم أعد تحميل الصفحة.'
      : `تعذّر تشغيل الميكروفون: ${err.message || err.name}`;
    $('err').hidden = false;
  }
}

function teardown() {
  cancelAnimationFrame(raf);
  if (stream) stream.getTracks().forEach((t) => t.stop());
  if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {});
  stream = null;
  ctx = null;
  chain = null;
  monitor = null;
}

// ---------- Meter ----------
function startMeter() {
  const an = chain.analyser;
  const buf = new Float32Array(an.fftSize);
  const pct = (db) => Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
  const loop = () => {
    if (!chain || chain.analyser !== an) return;
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    let peak = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = buf[i];
      sum += v * v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    const rmsDb = 20 * Math.log10(Math.sqrt(sum / buf.length) || 1e-8);
    const peakDb = 20 * Math.log10(peak || 1e-8);
    const now = performance.now();
    if (peakDb > meter.peakHold || now - meter.peakAt > 1500) { meter.peakHold = peakDb; meter.peakAt = now; }
    if (peakDb > -1) meter.clipUntil = now + 1500;

    $('mFill').style.width = `${pct(rmsDb)}%`;
    $('mFill').classList.toggle('hot', now < meter.clipUntil);
    $('mPeak').style.right = `calc(${pct(meter.peakHold)}% - 3px)`;

    if (now - meter.hintAt > 250) {
      meter.hintAt = now;
      const hint = $('levelHint');
      let text = 'تكلّم لرؤية المستوى';
      let cls = '';
      if (ctx && ctx.state === 'suspended') text = 'اضغط في أي مكان لتفعيل الصوت';
      else if (now < meter.clipUntil) { text = 'تشويش! خفّض مستوى الصوت'; cls = 'bad'; }
      else if (meter.peakHold > -6) { text = 'عالٍ قليلاً'; cls = 'bad'; }
      else if (meter.peakHold > -24) { text = 'مستوى ممتاز ✓'; cls = 'good'; }
      else if (meter.peakHold > -45) text = 'منخفض — ارفع المستوى أو اقترب من المايك';
      hint.textContent = text;
      hint.className = `level-hint ${cls}`;
    }
    raf = requestAnimationFrame(loop);
  };
  loop();
}

// ---------- Test recording (processed + raw, side by side) ----------
async function runTest() {
  if (testing || !chain || !ctx) return;
  testing = true;
  player.pause();
  $('testBtn').disabled = true;
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {});

  const dest = ctx.createMediaStreamDestination();
  chain.output.connect(dest);
  const rawTrack = stream.getAudioTracks()[0].clone();
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((m) => MediaRecorder.isTypeSupported(m)) || '';

  const record = (st) => {
    const r = new MediaRecorder(st, mime ? { mimeType: mime, audioBitsPerSecond: 160000 } : {});
    const chunks = [];
    r.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const done = new Promise((resolve) => { r.onstop = () => resolve(new Blob(chunks, { type: r.mimeType })); });
    r.start();
    return { r, done };
  };
  const after = record(dest.stream);
  const before = record(new MediaStream([rawTrack]));

  const t0 = performance.now();
  await new Promise((resolve) => {
    const step = () => {
      const p = Math.min(1, (performance.now() - t0) / (TEST_SECONDS * 1000));
      $('testProg').style.width = `${p * 100}%`;
      $('testBtn').textContent = `● جاري التسجيل… ${Math.max(1, Math.ceil(TEST_SECONDS * (1 - p)))}`;
      if (p < 1) requestAnimationFrame(step);
      else resolve();
    };
    step();
  });
  after.r.stop();
  before.r.stop();
  const [afterBlob, beforeBlob] = await Promise.all([after.done, before.done]);
  try { chain.output.disconnect(dest); } catch { /* chain rebuilt */ }
  rawTrack.stop();

  for (const k of Object.keys(urls)) if (urls[k]) URL.revokeObjectURL(urls[k]);
  urls = { after: URL.createObjectURL(afterBlob), before: URL.createObjectURL(beforeBlob) };

  testing = false;
  $('testBtn').disabled = false;
  $('testBtn').textContent = '● سجّل تجربة جديدة';
  $('testProg').style.width = '0';
  play('after');
  if (pendingRestart) { pendingRestart = false; restart(); }
}

function play(which) {
  if (!urls[which]) return;
  if (!player.paused && player.dataset.which === which) {
    player.pause();
    return;
  }
  player.src = urls[which];
  player.dataset.which = which;
  player.play().catch(() => {});
  renderPlayButtons();
}

function renderPlayButtons() {
  const playing = !player.paused && !player.ended;
  for (const [id, which, label] of [['playAfter', 'after', '▶ بعد المعالجة'], ['playBefore', 'before', '▶ قبل المعالجة']]) {
    const b = $(id);
    b.disabled = !urls[which];
    b.textContent = playing && player.dataset.which === which ? '■ إيقاف' : label;
    b.classList.toggle('btn-primary', playing && player.dataset.which === which);
  }
}
