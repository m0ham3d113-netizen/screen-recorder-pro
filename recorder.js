/* Screen Recorder Pro — recorder page: capture → audio processing → encoding → saving. */
'use strict';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class UserError extends Error {
  constructor(message, code = 'user') {
    super(message);
    this.code = code;
  }
}

const NR_LABELS = { off: 'بدون تصفية', standard: 'تصفية ضوضاء عادية', strong: 'تصفية ضوضاء قوية' };

const S = {
  tab: null,
  job: null,
  settings: null,
  displayStream: null,
  micStream: null,
  audioCtx: null,
  audioDest: null,
  analyser: null,
  micChain: null,
  hasSystemAudio: false,
  hasMic: false,
  recorder: null,
  format: null,
  mimeType: '',
  videoBps: 0,
  audioBps: 0,
  width: 0,
  height: 0,
  chunks: [],
  bytes: 0,
  status: 'preparing', // preparing | countdown | recording | paused | saving | done | error | cancelled | closing
  activeMs: 0,
  segStart: 0,
  cancelRequested: false,
  timer: 0,
  meterRaf: 0,
  resultBlob: null,
  resultUrl: '',
  fileName: '',
  downloadId: null,
  downloaded: false,
  rec: {},
};

bindUI();
main();

// =====================================================================
// Flow
// =====================================================================
async function main() {
  show('prepare');
  try {
    S.tab = await chrome.tabs.getCurrent();
    setStep('بانتظار بيانات الجلسة…');
    const job = await waitForJob();
    await chrome.storage.session.remove('job');
    S.job = job;
    S.settings = { ...DEFAULT_SETTINGS, ...job.settings };

    setStep(S.settings.source === 'tab' ? 'جاري ربط التبويب…' : 'اختر ما تريد تسجيله من النافذة المنبثقة…');
    await acquireDisplay();
    checkCancel();

    if (S.settings.mic) {
      setStep('جاري تشغيل الميكروفون… (اسمح بالوصول إذا طُلب منك)');
      await acquireMic();
      checkCancel();
    }

    setStep('تجهيز معالجة الصوت…');
    await buildAudioGraph();
    checkCancel();

    setupRecorder();
    renderLive();
    await setOverlay(true);
    await returnToSource();

    if (S.settings.countdown) await runCountdown(3);
    checkCancel();
    startRecording();
  } catch (err) {
    handleFatal(err);
  }
}

function waitForJob() {
  const matches = (j) => j && j.recorderTabId === S.tab.id;
  return new Promise((resolve, reject) => {
    const listener = (changes, area) => {
      if (area === 'session' && matches(changes.job?.newValue)) done(changes.job.newValue);
    };
    const timeout = setTimeout(() => {
      chrome.storage.onChanged.removeListener(listener);
      reject(new UserError('لا توجد جلسة تسجيل لهذه الصفحة. ابدأ التسجيل من أيقونة الإضافة.'));
    }, 8000);
    const done = (job) => {
      clearTimeout(timeout);
      chrome.storage.onChanged.removeListener(listener);
      resolve(job);
    };
    chrome.storage.onChanged.addListener(listener);
    chrome.storage.session.get('job').then(({ job }) => { if (matches(job)) done(job); }, reject);
  });
}

function checkCancel() {
  if (S.cancelRequested) throw new UserError('تم الإلغاء', 'cancelled');
}

// =====================================================================
// Capture
// =====================================================================
async function acquireDisplay() {
  const s = S.settings;
  const res = RESOLUTIONS[s.resolution] || RESOLUTIONS['1080'];
  const size = { maxWidth: res.w, maxHeight: res.h, maxFrameRate: s.fps };

  if (s.source === 'tab') {
    if (!S.job.streamId) throw new UserError('تعذّر الحصول على صلاحية تسجيل التبويب.');
    const id = S.job.streamId;
    S.displayStream = await navigator.mediaDevices.getUserMedia({
      audio: s.systemAudio ? { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: id } } : false,
      video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: id, ...size } },
    });
  } else {
    const sources = {
      screen: ['screen', 'audio'],
      window: ['window'],
      pick: ['tab', 'audio'],
    }[s.source] || ['screen', 'window', 'tab', 'audio'];
    const { streamId, canRequestAudioTrack } = await chooseDesktopMedia(sources);
    const wantAudio = s.systemAudio && canRequestAudioTrack;
    S.displayStream = await navigator.mediaDevices.getUserMedia({
      audio: wantAudio ? { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: streamId } } : false,
      video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: streamId, ...size } },
    });
    if (s.systemAudio && !wantAudio && s.source !== 'window') {
      warn('لم يتم تفعيل «مشاركة صوت النظام» — سيُسجَّل الفيديو بدون صوت الجهاز.');
    }
  }

  const vt = S.displayStream.getVideoTracks()[0];
  if (!vt) throw new UserError('لم يتم الحصول على صورة من المصدر.');
  try { vt.contentHint = s.fps >= 50 ? 'motion' : 'detail'; } catch { /* optional */ }
  vt.addEventListener('ended', onSourceEnded);
  const st = vt.getSettings();
  S.width = st.width || res.w;
  S.height = st.height || res.h;
  S.hasSystemAudio = S.displayStream.getAudioTracks().length > 0;
}

function chooseDesktopMedia(sources) {
  return new Promise((resolve, reject) => {
    chrome.desktopCapture.chooseDesktopMedia(sources, S.tab, (streamId, options) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!streamId) return reject(new UserError('تم إلغاء اختيار مصدر التسجيل.', 'cancelled'));
      resolve({ streamId, canRequestAudioTrack: !!(options && options.canRequestAudioTrack) });
    });
  });
}

async function acquireMic() {
  try {
    const { stream, fellBack } = await getMicStream(S.settings);
    S.micStream = stream;
    if (fellBack) warn('الميكروفون المختار غير متاح — تم استخدام الميكروفون الافتراضي.');
  } catch (err) {
    warn(err.name === 'NotAllowedError'
      ? 'لم يتم السماح باستخدام الميكروفون — سيستمر التسجيل بدونه.'
      : 'تعذّر تشغيل الميكروفون — سيستمر التسجيل بدونه.');
    return;
  }
  S.hasMic = S.micStream.getAudioTracks().length > 0;
}

// =====================================================================
// Audio processing
//   system audio ───────────────────────────────┐
//   mic → buildMicChain() (audio-chain.js) ─────┴→ mix → recorder
// =====================================================================
async function buildAudioGraph() {
  const s = S.settings;
  const sysTrack = S.displayStream.getAudioTracks()[0] || null;
  const micTrack = S.micStream ? S.micStream.getAudioTracks()[0] : null;
  if (!sysTrack && !micTrack) return;

  const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  S.audioCtx = ctx;
  await ensureAudioRunning(ctx);
  const dest = ctx.createMediaStreamDestination();
  dest.channelCount = 2;
  S.audioDest = dest;

  if (sysTrack) {
    const src = ctx.createMediaStreamSource(new MediaStream([sysTrack]));
    src.connect(dest);
    // Chrome mutes a captured tab for the user — play it back so you still hear it.
    if (s.source === 'tab') src.connect(ctx.destination);
  }

  if (micTrack) {
    S.micChain = await buildMicChain(ctx, micTrack, s);
    S.micChain.output.connect(dest);
    S.analyser = S.micChain.analyser;
  }
}

async function ensureAudioRunning(ctx) {
  if (ctx.state === 'running') return;
  try { await Promise.race([ctx.resume(), sleep(1200)]); } catch { /* ignore */ }
  if (ctx.state === 'running') return;
  // Autoplay policy: needs one click on this page.
  await focusSelf();
  setStep('اضغط «متابعة» لتفعيل الصوت');
  const btn = $('gestureBtn');
  btn.hidden = false;
  await new Promise((resolve) => btn.addEventListener('click', resolve, { once: true }));
  btn.hidden = true;
  await ctx.resume();
}

// =====================================================================
// Encoder
// =====================================================================
function setupRecorder() {
  const s = S.settings;
  const hasAudio = !!S.audioDest;
  let fmt = getFormat(s.format) || FORMATS[0];
  let mime = resolveMimeType(fmt, hasAudio);
  if (!mime) {
    for (const f of FORMATS) {
      mime = resolveMimeType(f, hasAudio);
      if (mime) {
        warn(`الصيغة المختارة غير مدعومة على هذا الجهاز — تم استخدام ${f.label}.`);
        fmt = f;
        break;
      }
    }
  }
  if (!mime) throw new UserError('المتصفح لا يدعم أي صيغة تسجيل فيديو.');

  S.format = fmt;
  S.mimeType = mime;
  S.videoBps = computeVideoBitrate(S.width, S.height, s.fps, fmt.codec, s.sizePreset);
  S.audioBps = AUDIO_BITRATE[s.sizePreset] || 128000;

  const vt = S.displayStream.getVideoTracks()[0];
  const tracks = [vt, ...(hasAudio ? S.audioDest.stream.getAudioTracks() : [])];
  const options = {
    mimeType: mime,
    videoBitsPerSecond: S.videoBps,
    videoKeyFrameIntervalDuration: 3000, // a keyframe every 3 s keeps seeking fast
  };
  if (hasAudio) options.audioBitsPerSecond = S.audioBps;

  S.recorder = new MediaRecorder(new MediaStream(tracks), options);
  S.recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0 && S.status !== 'cancelled') {
      S.chunks.push(e.data);
      S.bytes += e.data.size;
    }
  };
  S.recorder.onerror = (e) => {
    console.error('MediaRecorder error', e.error || e);
    warn('حدث خطأ في الترميز — سيتم حفظ ما تم تسجيله.');
    stopAndSave();
  };
}

function startRecording() {
  S.chunks = [];
  S.bytes = 0;
  S.recorder.start(1000);
  S.activeMs = 0;
  S.segStart = performance.now();
  S.status = 'recording';
  publish({ status: 'recording', countdown: null, activeMs: 0, segStartEpoch: Date.now(), info: infoLine() });
  updateLiveControls();
  clearInterval(S.timer);
  S.timer = setInterval(tick, 250);
  tick();
  startMeter();
}

function pause() {
  if (S.status !== 'recording') return;
  S.recorder.pause();
  S.activeMs += performance.now() - S.segStart;
  S.status = 'paused';
  publish({ status: 'paused', activeMs: S.activeMs });
  updateLiveControls();
  tick();
}

function resume() {
  if (S.status !== 'paused') return;
  S.recorder.resume();
  S.segStart = performance.now();
  S.status = 'recording';
  publish({ status: 'recording', activeMs: S.activeMs, segStartEpoch: Date.now() });
  updateLiveControls();
}

function elapsedMs() {
  return S.activeMs + (S.status === 'recording' ? performance.now() - S.segStart : 0);
}

async function stopAndSave() {
  if (S.status !== 'recording' && S.status !== 'paused') return;
  if (S.status === 'recording') S.activeMs += performance.now() - S.segStart;
  S.status = 'saving';
  clearInterval(S.timer);
  stopMeter();
  publish({ status: 'saving', activeMs: S.activeMs });
  setOverlay(false);
  show('saving');

  const rec = S.recorder;
  if (rec && rec.state !== 'inactive') {
    await new Promise((resolve) => {
      rec.addEventListener('stop', resolve, { once: true });
      try { rec.stop(); } catch { resolve(); }
    });
  }
  releaseMedia();

  try {
    if (!S.chunks.length) throw new UserError('لم يتم تسجيل أي بيانات. حاول مرة أخرى.');
    const type = S.mimeType.split(';')[0];
    let blob = new Blob(S.chunks, { type });
    S.chunks = [];
    if (S.format.ext === 'webm') {
      try { blob = await WebmDuration.fix(blob, S.activeMs); } catch (err) { console.warn('Duration fix failed', err); }
    }
    S.resultBlob = blob;
    S.resultUrl = URL.createObjectURL(blob);
    S.fileName = buildFileName(S.format.ext);
    S.status = 'done';
    await chrome.storage.session.set({ rec: { status: 'idle' } });
    document.title = '✓ تم التسجيل — مسجّل الشاشة';
    renderDone();
    show('done');
    chrome.tabs.update(S.tab.id, { pinned: false }).catch(() => {});
    focusSelf();
    if (S.settings.autoDownload) await download(S.settings.saveAs);
  } catch (err) {
    handleFatal(err);
  }
}

async function discard(ask) {
  if (ask && !confirm('سيتم حذف التسجيل الحالي نهائياً. هل أنت متأكد؟')) return;
  S.status = 'cancelled';
  clearInterval(S.timer);
  try { if (S.recorder && S.recorder.state !== 'inactive') S.recorder.stop(); } catch { /* ignore */ }
  S.chunks = [];
  releaseMedia();
  await setOverlay(false);
  await chrome.storage.session.set({ rec: { status: 'idle' } });
  await returnToSource();
  closeSelf();
}

function onControl(action) {
  switch (S.status) {
    case 'preparing':
    case 'countdown':
      if (action === 'stop' || action === 'cancel') S.cancelRequested = true;
      break;
    case 'recording':
    case 'paused':
      if (action === 'pause') pause();
      else if (action === 'resume') resume();
      else if (action === 'toggle-pause') (S.status === 'paused' ? resume() : pause());
      else if (action === 'stop') stopAndSave();
      else if (action === 'cancel') discard(false);
      break;
    default:
      break;
  }
}

function onSourceEnded() {
  if (S.status === 'recording' || S.status === 'paused') {
    warn('توقف مصدر التسجيل (أُغلق التبويب أو أُوقفت المشاركة).');
    stopAndSave();
  } else if (S.status === 'preparing' || S.status === 'countdown') {
    S.cancelRequested = true;
  }
}

function releaseMedia() {
  for (const stream of [S.displayStream, S.micStream, S.audioDest && S.audioDest.stream]) {
    if (stream) stream.getTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } });
  }
  if (S.audioCtx && S.audioCtx.state !== 'closed') S.audioCtx.close().catch(() => {});
  $('preview').srcObject = null;
  stopMeter();
  clearInterval(S.timer);
}

// =====================================================================
// Countdown, overlay, tabs
// =====================================================================
function returnTabId() {
  return S.settings.source === 'tab' ? S.job.targetTabId : S.job.returnTabId;
}

async function returnToSource() {
  const id = S.job ? returnTabId() : null;
  if (id == null) return;
  try {
    const t = await chrome.tabs.update(id, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
  } catch { /* tab closed */ }
}

async function runCountdown(n) {
  S.status = 'countdown';
  const target = returnTabId();
  try {
    for (let i = n; i > 0; i--) {
      checkCancel();
      publish({ status: 'countdown', countdown: i });
      $('statusLabel').textContent = `يبدأ خلال ${i}`;
      if (target != null) chrome.tabs.sendMessage(target, { type: 'srx-countdown', value: i }).catch(() => {});
      await sleep(1000);
    }
  } finally {
    if (target != null) await chrome.tabs.sendMessage(target, { type: 'srx-countdown', value: 0 }).catch(() => {});
  }
  await sleep(200); // let the overlay disappear before the first frame is recorded
}

function setOverlay(on) {
  const s = S.settings || {};
  const overlay = on ? { blackCursor: !!s.blackCursor, clickHighlight: !!s.clickHighlight } : null;
  return chrome.storage.local.set({ overlay }).catch(() => {});
}

function publish(patch) {
  S.rec = { ...S.rec, ...patch, recorderTabId: S.tab ? S.tab.id : null };
  return chrome.storage.session.set({ rec: S.rec }).catch(() => {});
}

async function focusSelf() {
  try {
    const t = await chrome.tabs.update(S.tab.id, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
  } catch { /* ignore */ }
}

function closeSelf() {
  S.status = 'closing';
  if (S.resultUrl) setTimeout(() => URL.revokeObjectURL(S.resultUrl), 0);
  chrome.tabs.remove(S.tab.id).catch(() => window.close());
}

// =====================================================================
// Errors
// =====================================================================
async function handleFatal(err) {
  console.error(err);
  const cancelled = err && err.code === 'cancelled';
  S.status = cancelled ? 'cancelled' : 'error';
  try { if (S.recorder && S.recorder.state !== 'inactive') S.recorder.stop(); } catch { /* ignore */ }
  releaseMedia();
  await setOverlay(false);
  await chrome.storage.session.set({ rec: { status: 'idle' } }).catch(() => {});
  if (cancelled) {
    await returnToSource();
    closeSelf();
    return;
  }
  $('errorMsg').textContent = friendlyError(err);
  show('error');
  focusSelf();
}

function friendlyError(err) {
  if (err instanceof UserError) return err.message;
  switch (err && err.name) {
    case 'NotAllowedError':
      return 'تم رفض الإذن أو انتهت صلاحية طلب التسجيل. حاول مرة أخرى.';
    case 'NotReadableError':
    case 'AbortError':
      return 'تعذّر الوصول إلى مصدر التسجيل — قد يكون مستخدماً من برنامج آخر.';
    case 'NotFoundError':
      return 'لم يتم العثور على مصدر التسجيل.';
    case 'OverconstrainedError':
      return 'الإعدادات المطلوبة غير مدعومة على هذا الجهاز — جرّب دقة أقل.';
    default:
      return `حدث خطأ غير متوقع: ${(err && err.message) || err}`;
  }
}

// =====================================================================
// Saving
// =====================================================================
function buildFileName(ext) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `Recording_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.${ext}`;
}

async function download(saveAs) {
  if (!S.resultUrl) return;
  try {
    const id = await chrome.downloads.download({
      url: S.resultUrl,
      filename: `Screen Recordings/${S.fileName}`,
      saveAs: !!saveAs,
      conflictAction: 'uniquify',
    });
    if (id == null) return;
    S.downloadId = id;
    S.downloaded = true;
    $('showBtn').hidden = false;
    $('doneNote').textContent = 'تم الحفظ في مجلد التنزيلات ← Screen Recordings';
  } catch (err) {
    if (!/cancel/i.test((err && err.message) || '')) {
      $('doneNote').textContent = 'تعذّر التنزيل: ' + ((err && err.message) || err);
    }
  }
}

// =====================================================================
// UI
// =====================================================================
function bindUI() {
  $('pauseBtn').addEventListener('click', () => onControl('toggle-pause'));
  $('stopBtn').addEventListener('click', () => onControl('stop'));
  $('cancelBtn').addEventListener('click', () => {
    if (S.status === 'recording' || S.status === 'paused') discard(true);
    else onControl('cancel');
  });
  $('downloadBtn').addEventListener('click', () => download(false));
  $('saveAsBtn').addEventListener('click', () => download(true));
  $('showBtn').addEventListener('click', () => { if (S.downloadId != null) chrome.downloads.show(S.downloadId); });
  $('closeBtn').addEventListener('click', () => {
    if (!S.downloaded && !confirm('لم تقم بتنزيل الفيديو بعد. هل تريد الإغلاق وحذف التسجيل؟')) return;
    closeSelf();
  });
  $('errCloseBtn').addEventListener('click', closeSelf);

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'srx-control') return;
    if (msg.recorderTabId != null && S.tab && msg.recorderTabId !== S.tab.id) return;
    onControl(msg.action);
  });

  // Ctrl+Alt pressed together (and released with no other key) stops the recording.
  onCtrlAltTap(() => onControl('stop'));

  // Mic volume / bass / treble changed on the mic page → apply live to this recording.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings || !S.micChain || !S.audioCtx || S.audioCtx.state === 'closed') return;
    const ns = changes.settings.newValue || {};
    Object.assign(S.settings, { micGain: ns.micGain, micBass: ns.micBass, micTreble: ns.micTreble });
    applyMicLive(S.micChain, S.settings, S.audioCtx);
  });

  window.addEventListener('beforeunload', (e) => {
    const busy = ['countdown', 'recording', 'paused', 'saving'].includes(S.status);
    if (busy || (S.status === 'done' && !S.downloaded)) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  $('preview').addEventListener('resize', () => {
    const v = $('preview');
    if (v.videoWidth && v.videoHeight) {
      S.width = v.videoWidth;
      S.height = v.videoHeight;
      renderChips();
    }
  });
}

function show(view) {
  for (const v of ['prepare', 'live', 'saving', 'done', 'error']) $(`view-${v}`).hidden = v !== view;
}

function setStep(text) {
  $('prepStep').textContent = text;
}

function warn(message) {
  const li = document.createElement('li');
  li.textContent = message;
  $('warnings').appendChild(li);
}

function infoLine() {
  return `${S.width}×${S.height} · ${S.settings.fps}fps · ${S.format.label}`;
}

function onCtrlAltTap(callback) {
  // AltGr keyboard layouts report Ctrl+Alt as "AltGraph" with ctrlKey/altKey = false.
  let armed = false;
  let other = false;
  let t0 = 0;
  const isMod = (e) => e.key === 'Control' || e.key === 'Alt' || e.key === 'AltGraph' ||
    /^(Control|Alt)(Left|Right)$/.test(e.code || '');
  const bothHeld = (e) => (e.ctrlKey && e.altKey) || e.key === 'AltGraph' || e.getModifierState('AltGraph');
  const fresh = () => performance.now() - t0 < 1500;
  const fire = () => { armed = false; if (!other && fresh()) callback(); };
  window.addEventListener('keydown', (e) => {
    if (isMod(e)) {
      if (e.code === 'AltRight' && e.key === 'AltGraph') return; // the physical AltGr key
      if (!e.repeat && (!armed || !fresh()) && bothHeld(e)) { armed = true; other = false; t0 = performance.now(); }
    } else if (armed) {
      other = true; // Ctrl+Alt+<key> (e.g. AltGr typing) is not a stop
    }
  }, true);
  window.addEventListener('keyup', (e) => { if (armed && isMod(e)) fire(); }, true);
  // Focus can jump away the moment Ctrl+Alt is pressed (key-up never arrives): count that as the tap.
  window.addEventListener('blur', () => { if (armed) fire(); });
}

async function renderStopHint() {
  let stop = '';
  try { stop = (await chrome.commands.getAll()).find((c) => c.name === 'stop-now')?.shortcut || ''; } catch { /* ignore */ }
  $('liveHint').textContent =
    `يمكنك الانتقال لأي تبويب أو برنامج — التسجيل مستمر. للإنهاء: ${stop ? `${stop} من أي مكان، أو ` : ''}Ctrl+Alt معاً داخل أي موقع.`;
}

function renderLive() {
  renderStopHint();
  const vt = S.displayStream.getVideoTracks()[0];
  $('preview').srcObject = new MediaStream([vt]);
  renderChips();
  $('meterRow').hidden = !S.analyser;
  show('live');
  updateLiveControls();
}

function renderChips() {
  if (!S.format) return;
  const s = S.settings;
  const audio = [];
  if (S.hasSystemAudio) audio.push('صوت النظام');
  if (S.hasMic) audio.push('ميكروفون');
  const chips = [
    `${S.width}×${S.height}`,
    `${s.fps} fps`,
    S.format.label,
    `≤ ${formatBitrate(S.videoBps)}`,
    audio.length ? audio.join(' + ') : 'بدون صوت',
  ];
  if (S.hasMic) chips.push(NR_LABELS[s.noiseReduction] || '');
  if (S.hasMic && s.voiceEnhance) chips.push('تحسين الصوت');
  if (s.blackCursor) chips.push('مؤشر أسود');
  const box = $('chips');
  box.textContent = '';
  for (const text of chips.filter(Boolean)) {
    const el = document.createElement('span');
    el.className = 'chip';
    el.textContent = text;
    if (!/[؀-ۿ]/.test(text)) el.dir = 'ltr'; // keep "4.4 Mbps", "1920×1080" in order
    box.appendChild(el);
  }
}

function updateLiveControls() {
  const pill = $('statusPill');
  const st = S.status;
  pill.classList.toggle('paused', st === 'paused');
  pill.classList.toggle('waiting', st !== 'recording' && st !== 'paused');
  if (st === 'recording') $('statusLabel').textContent = 'جاري التسجيل';
  else if (st === 'paused') $('statusLabel').textContent = 'متوقف مؤقتاً';
  else if (st === 'preparing') $('statusLabel').textContent = 'جاهز';
  $('pauseBtn').textContent = st === 'paused' ? 'استئناف' : 'إيقاف مؤقت';
  $('pauseBtn').disabled = st !== 'recording' && st !== 'paused';
}

function tick() {
  const ms = elapsedMs();
  const t = formatDuration(ms);
  $('timer').textContent = t;
  $('liveSize').textContent = formatBytes(S.bytes);
  if (ms > 2000 && S.bytes > 0) $('liveBitrate').textContent = formatBitrate((S.bytes * 8) / (ms / 1000));
  document.title = `${S.status === 'paused' ? '❚❚' : '●'} ${t} — مسجّل الشاشة`;
}

function startMeter() {
  if (!S.analyser) return;
  const buf = new Float32Array(S.analyser.fftSize);
  const fill = $('meterFill');
  const loop = () => {
    S.analyser.getFloatTimeDomainData(buf);
    let peak = 0;
    for (let i = 0; i < buf.length; i++) {
      const a = Math.abs(buf[i]);
      if (a > peak) peak = a;
    }
    const db = 20 * Math.log10(peak || 1e-8);
    fill.style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
    fill.classList.toggle('hot', db > -3);
    S.meterRaf = requestAnimationFrame(loop);
  };
  loop();
}

function stopMeter() {
  cancelAnimationFrame(S.meterRaf);
  S.meterRaf = 0;
}

function renderDone() {
  $('result').src = S.resultUrl;
  $('dDuration').textContent = formatDuration(S.activeMs);
  $('dSize').textContent = formatBytes(S.resultBlob.size);
  $('dFormat').textContent = S.format.label;
  $('dRes').textContent = `${S.width}×${S.height}`;
  $('dFile').textContent = S.fileName;
}
