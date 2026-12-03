// Media loading and frame extraction (browser only, no uploads).

function once(el, ev, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => { cleanup(); reject(new Error('timeout:' + ev)); }, timeoutMs);
    const ok = () => { cleanup(); resolve(); };
    const bad = () => { cleanup(); reject(el.error || new Error('media error')); };
    function cleanup() { clearTimeout(to); el.removeEventListener(ev, ok); el.removeEventListener('error', bad); }
    el.addEventListener(ev, ok, { once: true });
    el.addEventListener('error', bad, { once: true });
  });
}

function canvasFrom(src, w, h, maxDim) {
  const scale = Math.min(1, maxDim / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
  const c = document.createElement('canvas');
  c.width = cw; c.height = ch;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, cw, ch);
  return c;
}

function smallData(canvas, maxDim) {
  const c = canvasFrom(canvas, canvas.width, canvas.height, maxDim);
  return c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height);
}

export function fmtTime(sec) {
  if (!isFinite(sec)) return '--';
  const m = Math.floor(sec / 60), s = sec - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, '0')}`;
}

/** Load a video element for the file and make sure it can be decoded. */
export async function loadVideo(file) {
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto'; v.crossOrigin = 'anonymous';
  v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
  v.src = url;
  await once(v, 'loadedmetadata', 20000);
  if (!isFinite(v.duration)) {
    // WebM without duration: seek far to force the browser to compute it.
    v.currentTime = 1e9;
    await once(v, 'seeked', 10000).catch(() => {});
    v.currentTime = 0;
    await once(v, 'seeked', 10000).catch(() => {});
  }
  if (v.readyState < 2) await once(v, 'loadeddata', 20000).catch(() => {});
  // iOS Safari needs a play() before frames can be painted to canvas.
  try { await v.play(); v.pause(); } catch { /* autoplay may be blocked; fine */ }
  return { video: v, url, duration: v.duration, width: v.videoWidth, height: v.videoHeight };
}

async function seek(v, t) {
  if (Math.abs(v.currentTime - t) < 0.001) return;
  const p = once(v, 'seeked', 12000);
  v.currentTime = t;
  await p;
  // Give the decoder a frame to paint (helps Safari/Firefox).
  if ('requestVideoFrameCallback' in v) {
    await Promise.race([new Promise(r => v.requestVideoFrameCallback(() => r())), new Promise(r => setTimeout(r, 120))]);
  } else {
    await new Promise(r => setTimeout(r, 60));
  }
}

/**
 * Extract `count` evenly-spaced frames.
 * Returns [{ index, time, dataUrl, thumb, w, h, small(ImageData) }]
 * plus a few "micro pairs" (two frames ~1/15 s apart) used for flicker analysis.
 */
export async function extractVideoFrames(file, { count = 12, maxDim = 1024, onProgress } = {}) {
  const meta = await loadVideo(file);
  const { video: v, duration } = meta;
  if (!v.videoWidth) throw new Error('DECODE_FAILED');
  const frames = [];
  const n = Math.max(1, count);
  const times = [];
  for (let i = 0; i < n; i++) times.push(Math.min(duration - 0.05, Math.max(0, duration * (i + 0.5) / n)));
  for (let i = 0; i < times.length; i++) {
    await seek(v, times[i]);
    const c = canvasFrom(v, v.videoWidth, v.videoHeight, maxDim);
    frames.push({
      index: i + 1,
      time: v.currentTime,
      dataUrl: c.toDataURL('image/jpeg', 0.86),
      thumb: canvasFrom(c, c.width, c.height, 480).toDataURL('image/jpeg', 0.72),
      w: c.width, h: c.height,
      small: smallData(c, 384),
    });
    onProgress && onProgress((i + 1) / (times.length + 3));
  }
  // Micro pairs for temporal flicker (adjacent-ish frames).
  const pairs = [];
  const pairAt = [0.3, 0.55, 0.8].map(x => x * duration).filter(t => t + 0.1 < duration);
  for (const t0 of pairAt) {
    await seek(v, t0);
    const ca = canvasFrom(v, v.videoWidth, v.videoHeight, Math.min(maxDim, 768));
    const a = smallData(ca, 256);
    const aUrl = ca.toDataURL('image/jpeg', 0.85);
    await seek(v, t0 + 1 / 15);
    const cb = canvasFrom(v, v.videoWidth, v.videoHeight, Math.min(maxDim, 768));
    const b = smallData(cb, 256);
    const bUrl = cb.toDataURL('image/jpeg', 0.85);
    pairs.push({ t: t0, a, b, aUrl, bUrl });
    onProgress && onProgress((times.length + pairs.length) / (times.length + 3));
  }
  // Detect all-black frames (decoder failure on some browsers).
  const allDark = frames.every(f => meanLuma(f.small) < 3);
  URL.revokeObjectURL(meta.url);
  if (allDark) throw new Error('DECODE_FAILED');
  return { frames, pairs, duration, width: v.videoWidth, height: v.videoHeight };
}

/** Grab frames at the given times (used for close-ups around a moment the user points to). */
export async function extractFramesAt(file, times, { maxDim = 1280 } = {}) {
  const meta = await loadVideo(file);
  const v = meta.video;
  const out = [];
  for (const t of times) {
    const tt = Math.max(0, Math.min(meta.duration - 0.05, t));
    await seek(v, tt);
    const c = canvasFrom(v, v.videoWidth, v.videoHeight, maxDim);
    out.push({ time: v.currentTime, dataUrl: c.toDataURL('image/jpeg', 0.9), thumb: canvasFrom(c, c.width, c.height, 480).toDataURL('image/jpeg', 0.72) });
  }
  URL.revokeObjectURL(meta.url);
  return out;
}

function meanLuma(img) {
  const d = img.data; let s = 0, n = 0;
  for (let i = 0; i < d.length; i += 16) { s += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114; n++; }
  return s / n;
}

export async function loadImage(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    // Fallback via <img> (Safari HEIC etc.)
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.src = url;
    await img.decode().catch(() => { throw new Error('DECODE_FAILED'); });
    bmp = img;
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  return bmp;
}

/** Prepare an image for analysis: full-ish frame, plus a center crop at native resolution for fine detail. */
export async function extractImageFrames(file, { maxDim = 1568 } = {}) {
  const bmp = await loadImage(file);
  const w = bmp.width || bmp.naturalWidth, h = bmp.height || bmp.naturalHeight;
  const full = canvasFrom(bmp, w, h, maxDim);
  const frames = [{
    index: 1, time: null, label: 'full',
    dataUrl: full.toDataURL('image/jpeg', 0.9),
    thumb: canvasFrom(full, full.width, full.height, 720).toDataURL('image/jpeg', 0.75),
    w: full.width, h: full.height, small: smallData(full, 512),
  }];
  // If the image is large, add a native-resolution crop of the center so fine artifacts are visible.
  if (Math.max(w, h) > maxDim * 1.3) {
    const cw = Math.min(w, 1024), ch = Math.min(h, 1024);
    const c = document.createElement('canvas'); c.width = cw; c.height = ch;
    c.getContext('2d').drawImage(bmp, (w - cw) / 2, (h - ch) / 2, cw, ch, 0, 0, cw, ch);
    frames.push({
      index: 2, time: null, label: 'crop',
      dataUrl: c.toDataURL('image/jpeg', 0.92),
      thumb: canvasFrom(c, cw, ch, 640).toDataURL('image/jpeg', 0.75),
      w: cw, h: ch, small: smallData(c, 512),
      crop: { x: (w - cw) / 2 / w, y: (h - ch) / 2 / h, w: cw / w, h: ch / h },
    });
  }
  // Canvas at moderate size for forensic maps.
  const work = canvasFrom(bmp, w, h, 1200);
  return { frames, width: w, height: h, workCanvas: work };
}

/** Resize arbitrary images (text-mode screenshots) to data URLs. */
export async function imagesToDataUrls(files, maxDim = 1568) {
  const out = [];
  for (const f of files) {
    try {
      const bmp = await loadImage(f);
      const c = canvasFrom(bmp, bmp.width || bmp.naturalWidth, bmp.height || bmp.naturalHeight, maxDim);
      out.push({ index: out.length + 1, dataUrl: c.toDataURL('image/jpeg', 0.9), thumb: canvasFrom(c, c.width, c.height, 240).toDataURL('image/jpeg', 0.7), w: c.width, h: c.height, name: f.name });
    } catch { /* skip undecodable */ }
  }
  return out;
}

export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
