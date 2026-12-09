/* Screen Recorder Pro — shared settings & helpers (popup, recorder page, service worker). */
'use strict';

const DEFAULT_SETTINGS = Object.freeze({
  source: 'tab',            // 'tab' | 'screen' | 'window' | 'pick'
  resolution: '1080',       // '720' | '1080' | '1440' | '2160' | 'native'
  fps: 30,                  // 24 | 30 | 60
  format: 'mp4-h264',
  sizePreset: 'balanced',   // 'small' | 'balanced' | 'high'
  systemAudio: true,
  mic: false,
  micDeviceId: 'default',
  micGain: 100,             // percent
  micBass: 0,               // dB, low-shelf @180 Hz
  micTreble: 0,             // dB, high-shelf @5 kHz
  micAutoGain: true,        // browser automatic level control
  noiseReduction: 'standard', // 'off' | 'standard' | 'strong'
  voiceEnhance: true,
  blackCursor: true,
  clickHighlight: true,
  countdown: true,
  autoDownload: true,
  saveAs: false,
});

// Max capture size per option (aspect ratio of the source is preserved, never upscaled).
const RESOLUTIONS = Object.freeze({
  '720': { w: 1280, h: 720, label: '720p' },
  '1080': { w: 1920, h: 1080, label: '1080p' },
  '1440': { w: 2560, h: 1440, label: '1440p' },
  '2160': { w: 3840, h: 2160, label: '4K' },
  native: { w: 7680, h: 4320, label: 'الأصلية' },
});

// Ordered by recommendation. Only the ones the browser can encode are shown.
const FORMATS = Object.freeze([
  {
    id: 'mp4-h264', label: 'MP4 · H.264', codec: 'h264', container: 'video/mp4', ext: 'mp4',
    note: 'الأكثر توافقاً — يعمل على كل المواقع والهواتف وواتساب ويوتيوب.',
    video: ['avc1.640033', 'avc1.64002A', 'avc1.640028', 'avc1.4D4028', 'avc1.42E01F', 'avc1'],
    audio: ['mp4a.40.2', 'opus'],
  },
  {
    id: 'webm-vp9', label: 'WebM · VP9', codec: 'vp9', container: 'video/webm', ext: 'webm',
    note: 'جودة عالية بحجم أصغر بنحو 30% — ممتاز ليوتيوب والويب.',
    video: ['vp9', 'vp09.00.41.08'],
    audio: ['opus'],
  },
  {
    id: 'mp4-hevc', label: 'MP4 · H.265 (HEVC)', codec: 'hevc', container: 'video/mp4', ext: 'mp4',
    note: 'حجم أصغر بنحو 35% مع توافق جيد — يعتمد على دعم كرت الشاشة.',
    video: ['hvc1.1.6.L153.B0', 'hvc1.1.6.L123.B0', 'hev1.1.6.L153.B0', 'hvc1'],
    audio: ['mp4a.40.2', 'opus'],
  },
  {
    id: 'mp4-av1', label: 'MP4 · AV1', codec: 'av1', container: 'video/mp4', ext: 'mp4',
    note: 'أصغر حجم بأعلى جودة — يحتاج معالجاً قوياً خصوصاً مع 4K/60fps.',
    video: ['av01.0.08M.08', 'av01.0.12M.08', 'av01'],
    audio: ['opus', 'mp4a.40.2'],
  },
  {
    id: 'webm-av1', label: 'WebM · AV1', codec: 'av1', container: 'video/webm', ext: 'webm',
    note: 'أصغر حجم بأعلى جودة — يحتاج معالجاً قوياً.',
    video: ['av1', 'av01.0.08M.08', 'av01'],
    audio: ['opus'],
  },
  {
    id: 'webm-vp8', label: 'WebM · VP8', codec: 'vp8', container: 'video/webm', ext: 'webm',
    note: 'الأخف على المعالج — مناسب للأجهزة الضعيفة.',
    video: ['vp8'],
    audio: ['opus'],
  },
]);

// Relative bits needed for the same visual quality (H.264 = 1).
const CODEC_EFFICIENCY = Object.freeze({ h264: 1, hevc: 0.65, vp9: 0.7, av1: 0.55, vp8: 1.15 });
// Bits per pixel per frame.
const PRESET_BPP = Object.freeze({ small: 0.04, balanced: 0.07, high: 0.12 });
const AUDIO_BITRATE = Object.freeze({ small: 96000, balanced: 128000, high: 192000 });

function getFormat(id) {
  return FORMATS.find((f) => f.id === id) || null;
}

function resolveMimeType(fmt, hasAudio) {
  if (!fmt || typeof MediaRecorder === 'undefined') return null;
  for (const v of fmt.video) {
    if (hasAudio) {
      for (const a of fmt.audio) {
        const mime = `${fmt.container};codecs=${v},${a}`;
        if (MediaRecorder.isTypeSupported(mime)) return mime;
      }
    } else {
      const mime = `${fmt.container};codecs=${v}`;
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    }
  }
  return null;
}

function supportedFormats() {
  return FORMATS.filter((f) => resolveMimeType(f, true) || resolveMimeType(f, false));
}

function computeVideoBitrate(width, height, fps, codec, preset) {
  // Higher frame rates need proportionally fewer extra bits (frames are more similar).
  const effFps = fps <= 30 ? fps : 30 + (fps - 30) * 0.6;
  const bps = width * height * effFps * (PRESET_BPP[preset] || PRESET_BPP.balanced) * (CODEC_EFFICIENCY[codec] || 1);
  return Math.round(Math.min(80e6, Math.max(800e3, bps)));
}

function estimateMBPerMinute(videoBps, audioBps) {
  return ((videoBps + audioBps) * 60) / 8 / 1e6;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

function formatBitrate(bps) {
  return bps >= 1e6 ? `${(bps / 1e6).toFixed(1)} Mbps` : `${Math.round(bps / 1e3)} kbps`;
}

function formatDb(value) {
  const n = Number(value) || 0;
  return `${n > 0 ? '+' : ''}${n} dB`;
}

async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}
