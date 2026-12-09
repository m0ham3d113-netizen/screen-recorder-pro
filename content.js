/* Screen Recorder Pro — page helper: black high-contrast cursor, click highlights, countdown overlay.
   Inactive (no DOM changes) unless a recording is running. */
(() => {
  'use strict';

  // A re-injected copy (after an extension update) takes over; the old copy goes quiet.
  const INSTANCE = {};
  window.__srxInstance = INSTANCE;
  const alive = () => window.__srxInstance === INSTANCE;
  const isTop = window.top === window;

  // ---------- Black cursors (32×32: Chrome hides bigger custom cursors near the page edge) ----------
  const svgCursor = (svg, x, y, fallback) =>
    `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${x} ${y}, ${fallback}`;

  const ARROW = svgCursor(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">' +
      '<path d="M5 3 L5 25.5 L10.6 20.2 L14.4 28.6 L18.4 26.8 L14.7 18.6 L22.4 18.6 Z" ' +
      'fill="#000" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/></svg>',
    5, 3, 'default');

  const fingers = (color, extra) =>
    `<g stroke="${color}" fill="${color}" stroke-linecap="round">` +
    `<line x1="12.5" y1="4" x2="12.5" y2="17" stroke-width="${5 + extra}"/>` +
    `<line x1="17.2" y1="11.5" x2="17.2" y2="18" stroke-width="${4.6 + extra}"/>` +
    `<line x1="21.6" y1="13" x2="21.6" y2="19" stroke-width="${4.4 + extra}"/>` +
    `<line x1="25.6" y1="15" x2="25.6" y2="20" stroke-width="${4 + extra}"/>` +
    `<line x1="6.5" y1="17" x2="11" y2="22" stroke-width="${4.6 + extra}"/>` +
    `<rect x="10" y="15" width="18" height="12.5" rx="5" stroke-width="${extra}"/></g>`;
  const HAND = svgCursor(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">' +
      fingers('#fff', 2.6) + fingers('#000', 0) +
      '<g stroke="#fff" stroke-width="0.9" stroke-linecap="round">' +
      '<line x1="14.9" y1="12.5" x2="14.9" y2="17.5"/><line x1="19.4" y1="14" x2="19.4" y2="18.5"/>' +
      '<line x1="23.6" y1="16" x2="23.6" y2="19.5"/></g></svg>',
    12, 1, 'pointer');

  const IBEAM = svgCursor(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">' +
      '<g fill="none" stroke-linecap="round"><path d="M12 5h8M16 5v22M12 27h8" stroke="#fff" stroke-width="5"/>' +
      '<path d="M12 5h8M16 5v22M12 27h8" stroke="#000" stroke-width="2.4"/></g></svg>',
    16, 16, 'text');

  const ATTR = 'data-srx-cur';
  const STYLE_ID = '__srx-cursor-style';
  const CSS =
    `[${ATTR}="arrow"]{cursor:${ARROW} !important}` +
    `[${ATTR}="hand"]{cursor:${HAND} !important}` +
    `[${ATTR}="text"]{cursor:${IBEAM} !important}`;
  const TEXT_INPUTS = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number']);

  let cursorOn = false;
  let clicksOn = false;
  let current = null;

  function isTextish(el) {
    if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') return TEXT_INPUTS.has((el.getAttribute('type') || '').toLowerCase());
    for (const n of el.childNodes) if (n.nodeType === 3 && n.nodeValue.trim()) return true;
    return false;
  }

  // Map the page's own cursor to a black equivalent; leave special cursors (resize, grab, …) alone.
  function classify(el) {
    let natural;
    try { natural = getComputedStyle(el).cursor; } catch { return null; }
    switch (natural) {
      case 'pointer': return 'hand';
      case 'text': case 'vertical-text': return 'text';
      case 'default': return 'arrow';
      case 'auto': return isTextish(el) ? 'text' : 'arrow';
      default: return null;
    }
  }

  function onOver(e) {
    if (!alive()) { window.removeEventListener('mouseover', onOver, true); return; }
    const el = e.target;
    if (!(el instanceof Element) || el === current) return;
    if (current) current.removeAttribute(ATTR);
    current = null;
    const kind = classify(el);
    if (kind) { el.setAttribute(ATTR, kind); current = el; }
  }

  function ensureStyle() {
    const root = document.documentElement;
    if (!root) return;
    let st = document.getElementById(STYLE_ID);
    if (!st) {
      st = document.createElement('style');
      st.id = STYLE_ID;
      (document.head || root).appendChild(st);
    }
    st.textContent = CSS;
  }

  function setCursor(on) {
    if (on) {
      if (cursorOn) return;
      cursorOn = true;
      ensureStyle();
      window.addEventListener('mouseover', onOver, true);
      const hovered = document.querySelectorAll(':hover');
      if (hovered.length) onOver({ target: hovered[hovered.length - 1] });
    } else {
      cursorOn = false;
      window.removeEventListener('mouseover', onOver, true);
      current = null;
      document.querySelectorAll(`[${ATTR}]`).forEach((el) => el.removeAttribute(ATTR));
      document.getElementById(STYLE_ID)?.remove();
    }
  }

  // ---------- Click highlight ----------
  function onDown(e) {
    if (!alive() || !clicksOn) return;
    const size = 46;
    const ring = document.createElement('div');
    ring.setAttribute('aria-hidden', 'true');
    ring.style.cssText =
      `all:initial;position:fixed;left:${e.clientX - size / 2}px;top:${e.clientY - size / 2}px;` +
      `width:${size}px;height:${size}px;border-radius:50%;box-sizing:border-box;` +
      `border:3px solid ${e.button === 2 ? '#2563eb' : '#111'};background:rgba(250,204,21,.45);` +
      'pointer-events:none;z-index:2147483647;transform:scale(.35);opacity:1;' +
      'transition:transform .45s cubic-bezier(.2,.7,.3,1),opacity .45s ease-out;';
    document.documentElement.appendChild(ring);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      ring.style.transform = 'scale(1.25)';
      ring.style.opacity = '0';
    }));
    setTimeout(() => ring.remove(), 650);
  }

  function setClicks(on) {
    if (on === clicksOn) return;
    clicksOn = on;
    if (on) window.addEventListener('pointerdown', onDown, true);
    else window.removeEventListener('pointerdown', onDown, true);
  }

  // ---------- Countdown overlay (top frame only) ----------
  let cdEl = null;
  function showCountdown(n) {
    if (!n) { cdEl?.remove(); cdEl = null; return; }
    if (!cdEl) {
      cdEl = document.createElement('div');
      cdEl.setAttribute('aria-hidden', 'true');
      cdEl.style.cssText =
        'all:initial;position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;' +
        'justify-content:center;background:rgba(0,0,0,.35);pointer-events:none;';
      const circle = document.createElement('div');
      circle.style.cssText =
        'all:initial;display:block;width:150px;height:150px;border-radius:50%;background:rgba(17,17,17,.9);' +
        'color:#fff;font:700 76px/142px "Segoe UI",system-ui,sans-serif;text-align:center;' +
        'border:4px solid #00a8ff;box-shadow:0 0 30px rgba(0,168,255,.55),0 10px 40px rgba(0,0,0,.45);';
      cdEl.appendChild(circle);
      document.documentElement.appendChild(cdEl);
    }
    cdEl.firstChild.textContent = String(n);
  }

  // ---------- Ctrl+Alt (pressed together, nothing else) → stop recording ----------
  // On Windows layouts that have AltGr, Ctrl+Alt arrives as key "AltGraph" with ctrlKey/altKey = false,
  // so the AltGraph modifier state counts as "Ctrl+Alt held" too. The real AltGr key (right Alt) is ignored.
  let recording = false;
  let armed = false;
  let otherKey = false;
  let armedAt = 0;
  const isMod = (e) => e.key === 'Control' || e.key === 'Alt' || e.key === 'AltGraph' ||
    /^(Control|Alt)(Left|Right)$/.test(e.code || '');
  const bothHeld = (e) => (e.ctrlKey && e.altKey) || e.key === 'AltGraph' ||
    (e.getModifierState && e.getModifierState('AltGraph'));
  const fresh = () => performance.now() - armedAt < 1500;
  function fire() {
    armed = false;
    if (recording && alive() && !otherKey && fresh()) {
      try { chrome.runtime.sendMessage({ type: 'srx-control', action: 'stop' }).catch(() => {}); } catch { /* invalidated */ }
    }
  }
  window.addEventListener('keydown', (e) => {
    if (!recording || !alive()) return;
    if (isMod(e)) {
      if (e.code === 'AltRight' && e.key === 'AltGraph') return; // the physical AltGr key
      if (!e.repeat && (!armed || !fresh()) && bothHeld(e)) { armed = true; otherKey = false; armedAt = performance.now(); }
    } else if (armed) {
      otherKey = true; // Ctrl+Alt+<key> (Ctrl+Alt+Del, AltGr typing, …) — not a stop
    }
  }, true);
  window.addEventListener('keyup', (e) => { if (armed && isMod(e)) fire(); }, true);
  // Some keyboards/browsers move focus away from the page the moment Ctrl+Alt is pressed,
  // so the key-up never reaches us: losing focus right after a clean Ctrl+Alt counts as the tap.
  window.addEventListener('blur', () => { if (armed) fire(); });

  // ---------- Wiring ----------
  function apply(overlay) {
    if (!alive()) return;
    recording = !!overlay; // overlay exists only while a recording is active
    setCursor(!!(overlay && overlay.blackCursor));
    setClicks(!!(overlay && overlay.clickHighlight));
  }

  try {
    chrome.storage.local.get('overlay').then((r) => apply(r.overlay), () => {});
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && 'overlay' in changes) apply(changes.overlay.newValue);
    });
    chrome.runtime.onMessage.addListener((msg) => {
      if (alive() && isTop && msg && msg.type === 'srx-countdown') showCountdown(msg.value);
    });
  } catch { /* extension context invalidated */ }
})();
