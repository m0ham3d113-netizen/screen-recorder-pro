/* Screen Recorder Pro — writes the missing Duration into WebM files from MediaRecorder,
   so players can show the length and seek. Only the first 1 MB is read and rewritten;
   the rest of the file is referenced, not copied. */
'use strict';

const WebmDuration = (() => {
  const ID = {
    EBML: 0x1a45dfa3,
    Segment: 0x18538067,
    Info: 0x1549a966,
    TimecodeScale: 0x2ad7b1,
    Duration: 0x4489,
    Cluster: 0x1f43b675,
  };

  function readVint(buf, pos, keepMarker) {
    if (pos >= buf.length) return null;
    const first = buf[pos];
    let len = 1;
    let mask = 0x80;
    while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
    if (len > 8 || pos + len > buf.length) return null;
    let value = keepMarker ? first : first & (mask - 1);
    let allOnes = (first & (mask - 1)) === mask - 1;
    for (let i = 1; i < len; i++) {
      const b = buf[pos + i];
      value = value * 256 + b;
      if (b !== 0xff) allOnes = false;
    }
    return { value, len, unknown: !keepMarker && allOnes };
  }

  function readElement(buf, pos) {
    const id = readVint(buf, pos, true);
    if (!id) return null;
    const size = readVint(buf, pos + id.len, false);
    if (!size) return null;
    const dataStart = pos + id.len + size.len;
    return {
      id: id.value,
      idLen: id.len,
      sizeLen: size.len,
      size: size.unknown ? -1 : size.value,
      start: pos,
      dataStart,
      end: size.unknown ? -1 : dataStart + size.value,
    };
  }

  function readUint(buf, start, len) {
    let v = 0;
    for (let i = 0; i < len; i++) v = v * 256 + buf[start + i];
    return v;
  }

  function encodeSize8(value) {
    const out = new Uint8Array(8);
    out[0] = 0x01;
    let v = value;
    for (let i = 7; i >= 1; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
    return out;
  }

  function concat(parts) {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }

  function patchHeader(buf, durationMs) {
    const ebml = readElement(buf, 0);
    if (!ebml || ebml.id !== ID.EBML || ebml.end < 0) return null;
    const seg = readElement(buf, ebml.end);
    if (!seg || seg.id !== ID.Segment) return null;
    let pos = seg.dataStart;
    while (pos < buf.length) {
      const el = readElement(buf, pos);
      if (!el || el.id === ID.Cluster || el.end < 0 || el.end > buf.length) return null;
      if (el.id === ID.Info) return patchInfo(buf, seg, el, durationMs);
      pos = el.end;
    }
    return null;
  }

  function patchInfo(buf, seg, info, durationMs) {
    let scale = 1e6;
    let durEl = null;
    let p = info.dataStart;
    while (p < info.end) {
      const el = readElement(buf, p);
      if (!el || el.end < 0 || el.end > info.end) return null;
      if (el.id === ID.TimecodeScale) scale = readUint(buf, el.dataStart, el.size) || 1e6;
      else if (el.id === ID.Duration) durEl = el;
      p = el.end;
    }
    const duration = (durationMs * 1e6) / scale; // in TimecodeScale units

    if (durEl) {
      const out = buf.slice();
      const view = new DataView(out.buffer);
      if (durEl.size === 8) view.setFloat64(durEl.dataStart, duration);
      else if (durEl.size === 4) view.setFloat32(durEl.dataStart, duration);
      else return null;
      return out;
    }

    // Append a Duration element (float64) to Info.
    const durBytes = new Uint8Array(11);
    durBytes[0] = 0x44;
    durBytes[1] = 0x89;
    durBytes[2] = 0x88;
    new DataView(durBytes.buffer).setFloat64(3, duration);
    const newInfoSize = info.size + durBytes.length;
    const out = concat([
      buf.subarray(0, info.start),
      buf.subarray(info.start, info.start + info.idLen),
      encodeSize8(newInfoSize),
      buf.subarray(info.dataStart, info.end),
      durBytes,
      buf.subarray(info.end),
    ]);

    // Segment of known size must grow by the same amount (MediaRecorder writes "unknown").
    if (seg.size >= 0) {
      const delta = info.idLen + 8 + newInfoSize - (info.end - info.start);
      let v = seg.size + delta;
      if (v > Math.pow(2, 7 * seg.sizeLen) - 2) return null;
      const sp = seg.start + seg.idLen;
      for (let i = seg.sizeLen - 1; i >= 0; i--) { out[sp + i] = v % 256; v = Math.floor(v / 256); }
      out[sp] |= 0x80 >> (seg.sizeLen - 1);
    }
    return out;
  }

  async function fix(blob, durationMs) {
    if (!blob || !(durationMs > 0)) return blob;
    const headLen = Math.min(blob.size, 1 << 20);
    const head = new Uint8Array(await blob.slice(0, headLen).arrayBuffer());
    const patched = patchHeader(head, durationMs);
    if (!patched) return blob;
    return new Blob([patched, blob.slice(headLen)], { type: blob.type });
  }

  return { fix, _patchHeader: patchHeader };
})();
