/* Screen Recorder Pro — service worker: starts sessions, badge, shortcuts, cleanup. */
'use strict';
importScripts('common.js');

const CAPTURABLE_URL = /^(https?|file):/i;

chrome.runtime.onInstalled.addListener(async () => {
  const { settings } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, ...(settings || {}) }, overlay: null });
  await chrome.storage.session.set({ rec: { status: 'idle' } });
  updateBadge({ status: 'idle' });
  injectIntoOpenTabs();
});

chrome.runtime.onStartup.addListener(async () => {
  await chrome.storage.local.set({ overlay: null });
  await chrome.storage.session.set({ rec: { status: 'idle' } });
  updateBadge({ status: 'idle' });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.rec) updateBadge(changes.rec.newValue || { status: 'idle' });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== 'srx-start') return false;
  startRecording(msg.settings, msg.tab)
    .then(() => sendResponse({ ok: true }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});

// The recorder tab was closed: make sure nothing stays "recording".
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const { rec } = await chrome.storage.session.get('rec');
  if (rec && rec.recorderTabId === tabId && rec.status !== 'idle') {
    await chrome.storage.session.set({ rec: { status: 'idle' } });
    await chrome.storage.local.set({ overlay: null });
  }
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  const rec = await getActiveRec();
  if (command === 'start-stop') {
    if (rec) return sendControl('stop', rec);
    try {
      const settings = await loadSettings();
      if (!tab) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      await startRecording(settings, tab);
    } catch (err) {
      flashError(err?.message || String(err));
    }
  } else if (command === 'stop-now' && rec) {
    sendControl('stop', rec);
  } else if (command === 'pause-resume' && rec) {
    sendControl('toggle-pause', rec);
  }
});

async function startRecording(rawSettings, activeTab) {
  const settings = { ...DEFAULT_SETTINGS, ...(rawSettings || {}) };
  if (await getActiveRec()) throw new Error('يوجد تسجيل قيد التشغيل بالفعل — أنهِه أولاً.');

  if (settings.source === 'tab') {
    if (!activeTab || activeTab.id == null) throw new Error('لم يتم العثور على التبويب الحالي.');
    if (!CAPTURABLE_URL.test(activeTab.url || '')) {
      throw new Error('لا يمكن تسجيل صفحات كروم الداخلية (مثل التبويب الجديد أو الإعدادات). افتح موقعاً عادياً أو اختر «الشاشة كاملة».');
    }
  }

  const createProps = { url: chrome.runtime.getURL('recorder.html'), active: false, pinned: true };
  if (activeTab && activeTab.windowId != null) createProps.windowId = activeTab.windowId;
  const recorderTab = await chrome.tabs.create(createProps);
  chrome.tabs.update(recorderTab.id, { autoDiscardable: false }).catch(() => {});

  let streamId = null;
  if (settings.source === 'tab') {
    try {
      streamId = await getTabStreamId(activeTab.id, recorderTab.id);
    } catch (err) {
      chrome.tabs.remove(recorderTab.id).catch(() => {});
      throw new Error('تعذّر تسجيل هذا التبويب: ' + err.message);
    }
  }

  await chrome.storage.session.set({
    job: {
      recorderTabId: recorderTab.id,
      settings,
      streamId,
      targetTabId: activeTab?.id ?? null,
      returnTabId: activeTab?.id ?? null,
      createdAt: Date.now(),
    },
    rec: { status: 'preparing', recorderTabId: recorderTab.id },
  });
  // Recorder tab comes to front so the source picker / mic permission prompt is visible.
  await chrome.tabs.update(recorderTab.id, { active: true });
}

function getTabStreamId(targetTabId, consumerTabId) {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId, consumerTabId }, (id) => {
      const err = chrome.runtime.lastError;
      if (err || !id) reject(new Error(err?.message || 'no stream id'));
      else resolve(id);
    });
  });
}

async function getActiveRec() {
  const { rec } = await chrome.storage.session.get('rec');
  if (!rec || !rec.status || rec.status === 'idle' || rec.recorderTabId == null) return null;
  try {
    await chrome.tabs.get(rec.recorderTabId);
    return rec;
  } catch {
    await chrome.storage.session.set({ rec: { status: 'idle' } });
    return null;
  }
}

function sendControl(action, rec) {
  chrome.runtime.sendMessage({ type: 'srx-control', action, recorderTabId: rec.recorderTabId }).catch(() => {});
}

function updateBadge(rec) {
  const status = rec?.status || 'idle';
  const map = {
    recording: ['REC', '#dc2626', 'جاري التسجيل — اضغط للتحكم'],
    paused: ['||', '#d97706', 'التسجيل متوقف مؤقتاً'],
    countdown: [String(rec?.countdown || ''), '#2563eb', 'يبدأ التسجيل…'],
    preparing: ['…', '#4b5563', 'جاري التحضير…'],
    saving: ['…', '#4b5563', 'جاري حفظ الفيديو…'],
  };
  const [text, color, title] = map[status] || ['', '#dc2626', 'مسجّل الشاشة'];
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
  if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ color: '#ffffff' });
  chrome.action.setTitle({ title });
}

function flashError(message) {
  chrome.action.setBadgeText({ text: '!' });
  chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
  chrome.action.setTitle({ title: message });
  setTimeout(() => updateBadge({ status: 'idle' }), 5000);
}

// Tabs opened before install don't have the content script yet.
async function injectIntoOpenTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    for (const t of tabs) {
      chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['content.js'] }).catch(() => {});
    }
  } catch { /* ignore */ }
}
