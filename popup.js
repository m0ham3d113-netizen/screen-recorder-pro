/* Screen Recorder Pro — popup: settings + live controls. */
'use strict';

const $ = (id) => document.getElementById(id);

const SOURCE_HINTS = {
  tab: 'يسجّل هذا التبويب فقط مع صوته — حتى لو انتقلت لتبويب آخر أثناء التسجيل.',
  screen: 'يسجّل سطح المكتب بالكامل. لتسجيل صوت الجهاز فعّل «مشاركة صوت النظام» في نافذة الاختيار.',
  window: 'اختر نافذة أي برنامج. صوت النظام غير متاح مع النوافذ — استخدم الميكروفون أو «الشاشة كاملة».',
  pick: 'اختر أي تبويب مفتوح من القائمة، مع صوته.',
};

const STATUS_LABELS = {
  preparing: 'جاري التحضير…',
  recording: 'جاري التسجيل',
  paused: 'متوقف مؤقتاً',
  saving: 'جاري حفظ الفيديو…',
};

let settings = { ...DEFAULT_SETTINGS };
let rec = { status: 'idle' };
let tickTimer = 0;

document.addEventListener('DOMContentLoaded', init);

async function init() {
  settings = await loadSettings();
  buildFormatSelect();
  await buildMicSelect();
  bindControls();
  renderSettings();
  renderShortcuts();

  const stored = await chrome.storage.session.get('rec');
  rec = stored.rec || { status: 'idle' };
  await validateRec();
  renderMode();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes.rec) {
      rec = changes.rec.newValue || { status: 'idle' };
      renderMode();
    }
  });
}

async function validateRec() {
  if (!rec.status || rec.status === 'idle') return;
  try {
    await chrome.tabs.get(rec.recorderTabId);
  } catch {
    rec = { status: 'idle' };
    await chrome.storage.session.set({ rec });
  }
}

function save() {
  chrome.storage.local.set({ settings });
  renderSettings();
}

// ---------- Builders ----------
function buildFormatSelect() {
  const sel = $('format');
  sel.textContent = '';
  const list = supportedFormats();
  for (const f of list) {
    const o = document.createElement('option');
    o.value = f.id;
    o.textContent = f.label;
    sel.appendChild(o);
  }
  if (!list.length) {
    const o = document.createElement('option');
    o.textContent = 'لا توجد صيغة مدعومة';
    sel.appendChild(o);
    sel.disabled = true;
    $('start').disabled = true;
    return;
  }
  if (!list.some((f) => f.id === settings.format)) {
    settings.format = list[0].id;
    chrome.storage.local.set({ settings });
  }
}

async function buildMicSelect() {
  const sel = $('micDevice');
  sel.textContent = '';
  const def = document.createElement('option');
  def.value = 'default';
  def.textContent = 'الميكروفون الافتراضي';
  sel.appendChild(def);
  try {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
      (d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications'
    );
    devices.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `ميكروفون ${i + 1}`;
      sel.appendChild(o);
    });
  } catch { /* labels/devices unavailable until permission is granted */ }
  if (![...sel.options].some((o) => o.value === settings.micDeviceId)) settings.micDeviceId = 'default';
}

// ---------- Bindings ----------
function bindControls() {
  document.querySelectorAll('[data-setting]').forEach((el) => {
    const key = el.dataset.setting;
    if (el.classList.contains('seg') || el.classList.contains('tiles')) {
      el.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-value]');
        if (!btn) return;
        settings[key] = key === 'fps' ? Number(btn.dataset.value) : btn.dataset.value;
        save();
      });
    } else if (el.type === 'checkbox') {
      el.addEventListener('change', () => { settings[key] = el.checked; save(); });
    } else if (el.type === 'range') {
      el.addEventListener('input', () => { settings[key] = Number(el.value); save(); });
    } else if (el.tagName === 'SELECT') {
      el.addEventListener('change', () => { settings[key] = el.value; save(); });
    }
  });

  $('start').addEventListener('click', start);
  $('pauseBtn').addEventListener('click', () => control(rec.status === 'paused' ? 'resume' : 'pause'));
  $('stopBtn').addEventListener('click', () => control('stop'));
  const openMicPage = () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('mic-test.html') });
    window.close();
  };
  $('micTestBtn').addEventListener('click', openMicPage);
  $('liveMicBtn').addEventListener('click', openMicPage);
  $('editShortcuts').addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
    window.close();
  });
  $('openRecorder').addEventListener('click', async () => {
    if (rec.recorderTabId == null) return;
    try {
      const t = await chrome.tabs.update(rec.recorderTabId, { active: true });
      await chrome.windows.update(t.windowId, { focused: true });
    } catch { /* tab gone */ }
    window.close();
  });
}

// ---------- Rendering ----------
function renderSettings() {
  document.querySelectorAll('[data-setting]').forEach((el) => {
    const val = settings[el.dataset.setting];
    if (el.classList.contains('seg') || el.classList.contains('tiles')) {
      el.querySelectorAll('button[data-value]').forEach((b) => b.classList.toggle('active', String(val) === b.dataset.value));
    } else if (el.type === 'checkbox') {
      el.checked = !!val;
    } else if (el.type === 'range' || el.tagName === 'SELECT') {
      el.value = String(val);
    }
  });

  $('sumGain').textContent = `${settings.micGain}%`;
  $('sumBass').textContent = formatDb(settings.micBass);
  $('sumTreble').textContent = formatDb(settings.micTreble);
  $('micOptions').hidden = !settings.mic;
  $('sourceHint').textContent = SOURCE_HINTS[settings.source] || '';
  const isWindow = settings.source === 'window';
  $('sysAudioRow').classList.toggle('dim', isWindow);
  $('sysAudioHint').textContent = isWindow ? 'غير متاح عند تسجيل نافذة برنامج' : 'صوت الفيديوهات والبرامج';
  const fmt = getFormat(settings.format);
  $('formatNote').textContent = fmt ? fmt.note : '';
  renderEstimate();
}

function renderEstimate() {
  const fmt = getFormat(settings.format) || FORMATS[0];
  const res = RESOLUTIONS[settings.resolution] || RESOLUTIONS['1080'];
  const screenW = Math.round(screen.width * devicePixelRatio);
  const screenH = Math.round(screen.height * devicePixelRatio);
  // Capture never upscales, so the estimate uses whichever is smaller.
  const w = Math.min(res.w, screenW);
  const h = Math.min(res.h, screenH);
  const vbps = computeVideoBitrate(w, h, settings.fps, fmt.codec, settings.sizePreset);
  const hasAudio = (settings.systemAudio && settings.source !== 'window') || settings.mic;
  const abps = hasAudio ? AUDIO_BITRATE[settings.sizePreset] : 0;
  const mb = estimateMBPerMinute(vbps, abps);
  $('estMB').textContent = mb < 10 ? mb.toFixed(1) : String(Math.round(mb));
  $('estRate').textContent = formatBitrate(vbps);
}

function renderMode() {
  const active = rec.status && rec.status !== 'idle';
  $('setup').hidden = active;
  $('setupFooter').hidden = active;
  $('live').hidden = !active;
  clearInterval(tickTimer);
  if (active) {
    updateLive();
    tickTimer = setInterval(updateLive, 250);
  }
}

function updateLive() {
  const s = rec.status;
  $('live').dataset.status = s;
  $('liveLabel').textContent = s === 'countdown' ? `يبدأ خلال ${rec.countdown || ''}` : STATUS_LABELS[s] || '';
  const elapsed = (rec.activeMs || 0) + (s === 'recording' && rec.segStartEpoch ? Date.now() - rec.segStartEpoch : 0);
  $('liveTimer').textContent = formatDuration(elapsed);
  $('liveInfo').textContent = rec.info || '';
  const running = s === 'recording' || s === 'paused';
  $('pauseBtn').textContent = s === 'paused' ? 'استئناف' : 'إيقاف مؤقت';
  $('pauseBtn').disabled = !running;
  $('stopBtn').textContent = running || s === 'saving' ? 'إنهاء وحفظ' : 'إلغاء';
  $('stopBtn').disabled = s === 'saving';
}

// Shows the shortcuts as currently set (the user may have changed them).
async function renderShortcuts() {
  let cmds = [];
  try { cmds = await chrome.commands.getAll(); } catch { /* ignore */ }
  const labels = { 'stop-now': 'إنهاء من أي مكان', 'start-stop': 'بدء/إنهاء', 'pause-resume': 'إيقاف مؤقت' };
  const box = $('shortcuts');
  box.textContent = '';
  const add = (keys, label) => {
    const item = document.createElement('span');
    const kbd = document.createElement('kbd');
    kbd.textContent = keys;
    item.append(kbd, ` ${label}`);
    box.appendChild(item);
  };
  for (const name of Object.keys(labels)) {
    const c = cmds.find((x) => x.name === name);
    if (c && c.shortcut) add(c.shortcut, labels[name]);
  }
  add('Ctrl+Alt', 'إنهاء (داخل المواقع)');
  const stop = cmds.find((c) => c.name === 'stop-now')?.shortcut;
  $('stopHint').textContent = stop
    ? `للإنهاء: ${stop} من أي مكان، أو Ctrl+Alt معاً داخل أي موقع`
    : 'للإنهاء: Ctrl+Alt معاً داخل أي موقع — ولإنهاء من أي مكان عيّن اختصاراً من «تغيير الاختصارات»';
}

// ---------- Actions ----------
function control(action) {
  chrome.runtime.sendMessage({ type: 'srx-control', action, recorderTabId: rec.recorderTabId }).catch(() => {});
}

async function start() {
  const btn = $('start');
  btn.disabled = true;
  $('error').hidden = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const res = await chrome.runtime.sendMessage({
      type: 'srx-start',
      settings,
      tab: tab ? { id: tab.id, url: tab.url || tab.pendingUrl || '', windowId: tab.windowId } : null,
    });
    if (res && !res.ok) throw new Error(res.error);
  } catch (err) {
    $('error').textContent = err?.message || String(err);
    $('error').hidden = false;
    btn.disabled = false;
  }
}
