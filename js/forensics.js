// Local pixel-level forensic measurements. These are weak, heuristic signals —
// they are shown to the user and passed to the AI model as extra context,
// never used alone to decide a verdict.

function toGray(img) {
  const { data, width, height } = img;
  const g = new Float32Array(width * height);
  for (let i = 0, j = 0; i < data.length; i += 4, j++) g[j] = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
  return { g, w: width, h: height };
}

/** Immerkær fast noise variance estimation (sigma in gray levels). */
export function noiseSigma(img) {
  const { g, w, h } = toGray(img);
  if (w < 3 || h < 3) return 0;
  let sum = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const v = g[i - w - 1] - 2 * g[i - w] + g[i - w + 1]
        - 2 * g[i - 1] + 4 * g[i] - 2 * g[i + 1]
        + g[i + w - 1] - 2 * g[i + w] + g[i + w + 1];
      sum += Math.abs(v);
    }
  }
  return Math.sqrt(Math.PI / 2) * sum / (6 * (w - 2) * (h - 2));
}

/** Laplacian variance = sharpness. */
export function sharpness(img) {
  const { g, w, h } = toGray(img);
  let s = 0, s2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    const l = g[i - 1] + g[i + 1] + g[i - w] + g[i + w] - 4 * g[i];
    s += l; s2 += l * l; n++;
  }
  const m = s / n;
  return s2 / n - m * m;
}

function meanAbsDiff(a, b) {
  const A = toGray(a), B = toGray(b);
  const n = Math.min(A.g.length, B.g.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += Math.abs(A.g[i] - B.g[i]);
  return s / n;
}

function boxBlur(g, w, h, r) {
  const out = new Float32Array(g.length);
  const tmp = new Float32Array(g.length);
  for (let y = 0; y < h; y++) {
    let acc = 0, cnt = 0;
    for (let x = -r; x < w; x++) {
      if (x + r < w) { acc += g[y * w + x + r]; cnt++; }
      if (x - r - 1 >= 0) { acc -= g[y * w + x - r - 1]; cnt--; }
      if (x >= 0) tmp[y * w + x] = acc / cnt;
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0, cnt = 0;
    for (let y = -r; y < h; y++) {
      if (y + r < h) { acc += tmp[(y + r) * w + x]; cnt++; }
      if (y - r - 1 >= 0) { acc -= tmp[(y - r - 1) * w + x]; cnt--; }
      if (y >= 0) out[y * w + x] = acc / cnt;
    }
  }
  return out;
}

/** Ratio of high-frequency to low-frequency change between two near-adjacent frames. */
function hfChangeRatio(a, b) {
  const A = toGray(a), B = toGray(b);
  const w = A.w, h = A.h;
  const d = new Float32Array(w * h);
  for (let i = 0; i < d.length; i++) d[i] = A.g[i] - B.g[i];
  const low = boxBlur(d, w, h, 3);
  let hf = 0, lf = 0;
  for (let i = 0; i < d.length; i++) { hf += Math.abs(d[i] - low[i]); lf += Math.abs(low[i]); }
  return hf / (lf + 1e-6);
}

/**
 * Analyze a set of video frames.
 * Returns { metrics, findings, score }.
 */
export function analyzeVideoFrames(frames, pairs, t) {
  const sig = frames.map(f => noiseSigma(f.small));
  const sharp = frames.map(f => sharpness(f.small));
  const diffs = [];
  for (let i = 1; i < frames.length; i++) diffs.push(meanAbsDiff(frames[i - 1].small, frames[i].small));
  const micro = pairs.map(p => ({ t: p.t, diff: meanAbsDiff(p.a, p.b), hf: hfChangeRatio(p.a, p.b) }));
  const avg = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
  const sd = (a) => { const m = avg(a); return Math.sqrt(avg(a.map(x => (x - m) ** 2))); };

  const metrics = {
    noiseMean: +avg(sig).toFixed(2),
    noiseCv: +(sd(sig) / (avg(sig) || 1)).toFixed(2),
    sharpnessMean: +avg(sharp).toFixed(1),
    sceneCuts: diffs.filter(d => d > 38).length,
    interFrameDiff: +avg(diffs).toFixed(1),
    microDiff: +avg(micro.map(m => m.diff)).toFixed(2),
    microHfRatio: +avg(micro.map(m => m.hf)).toFixed(2),
  };

  const findings = [];
  let score = 0;
  if (metrics.noiseMean < 0.9) {
    score += 6;
    findings.push({ level: 'warn', title: t('p_clean'), detail: t('p_cleanDetail', { v: metrics.noiseMean }) });
  } else if (metrics.noiseMean > 2.5) {
    score -= 3;
    findings.push({ level: 'real', title: t('p_noisy'), detail: t('p_noisyDetail', { v: metrics.noiseMean }) });
  } else {
    findings.push({ level: 'info', title: t('p_noise'), detail: t('p_noiseDetail', { v: metrics.noiseMean }) });
  }
  if (metrics.sceneCuts > 0) findings.push({ level: 'info', title: t('p_cuts'), detail: t('p_cutsDetail', { n: metrics.sceneCuts }) });
  if (micro.length) {
    if (metrics.microDiff > 0.4 && metrics.microHfRatio > 1.6) {
      score += 4;
      findings.push({ level: 'warn', title: t('p_flicker'), detail: t('p_flickerDetail', { r: metrics.microHfRatio }) });
    } else {
      findings.push({ level: 'info', title: t('p_temporal'), detail: t('p_temporalDetail', { d: metrics.microDiff, r: metrics.microHfRatio }) });
    }
  }
  return { metrics, findings, score };
}

/* ------------------------------ Image forensics ------------------------------ */

function canvasToImage(canvas, type, q) {
  return new Promise((resolve) => canvas.toBlob(async (blob) => {
    const bmp = await createImageBitmap(blob);
    resolve(bmp);
  }, type, q));
}

/** Error Level Analysis map + noise residual map. */
export async function imageMaps(canvas) {
  const w = canvas.width, h = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const orig = ctx.getImageData(0, 0, w, h);

  // ELA
  const re = await canvasToImage(canvas, 'image/jpeg', 0.9);
  const c2 = document.createElement('canvas'); c2.width = w; c2.height = h;
  const x2 = c2.getContext('2d', { willReadFrequently: true });
  x2.drawImage(re, 0, 0);
  const rec = x2.getImageData(0, 0, w, h);
  const ela = x2.createImageData(w, h);
  const blockSize = 16;
  const bw = Math.ceil(w / blockSize), bh = Math.ceil(h / blockSize);
  const blocks = new Float32Array(bw * bh);
  let maxv = 1;
  const diffs = new Float32Array(w * h);
  for (let i = 0, j = 0; i < orig.data.length; i += 4, j++) {
    const d = (Math.abs(orig.data[i] - rec.data[i]) + Math.abs(orig.data[i + 1] - rec.data[i + 1]) + Math.abs(orig.data[i + 2] - rec.data[i + 2])) / 3;
    diffs[j] = d; if (d > maxv) maxv = d;
    const x = j % w, y = (j / w) | 0;
    blocks[((y / blockSize) | 0) * bw + ((x / blockSize) | 0)] += d;
  }
  const scale = Math.min(25, 255 / maxv);
  for (let j = 0; j < diffs.length; j++) {
    const v = Math.min(255, diffs[j] * scale);
    const i = j * 4;
    // heat colormap
    ela.data[i] = Math.min(255, v * 2);
    ela.data[i + 1] = Math.max(0, Math.min(255, (v - 85) * 2));
    ela.data[i + 2] = Math.max(0, Math.min(255, (v - 170) * 3));
    ela.data[i + 3] = 255;
  }
  x2.putImageData(ela, 0, 0);
  const elaUrl = c2.toDataURL('image/jpeg', 0.85);
  const sorted = Array.from(blocks).sort((a, b) => a - b);
  const median = sorted[(sorted.length / 2) | 0] || 1e-6;
  const p98 = sorted[Math.floor(sorted.length * 0.98)] || 0;

  // Noise residual (high-pass) map
  const { g } = toGray(orig);
  const low = boxBlur(g, w, h, 2);
  const nz = x2.createImageData(w, h);
  for (let j = 0; j < g.length; j++) {
    const v = Math.min(255, Math.abs(g[j] - low[j]) * 8);
    const i = j * 4; nz.data[i] = nz.data[i + 1] = nz.data[i + 2] = v; nz.data[i + 3] = 255;
  }
  x2.putImageData(nz, 0, 0);
  const noiseUrl = c2.toDataURL('image/jpeg', 0.85);

  return { elaUrl, noiseUrl, elaContrast: +(p98 / (median + 1e-6)).toFixed(2) };
}

export async function analyzeImage(frame, workCanvas, metaInfo, t) {
  const findings = [];
  let score = 0;
  const sigma = noiseSigma(frame.small);
  const sh = sharpness(frame.small);
  const maps = await imageMaps(workCanvas);
  const metrics = { noise: +sigma.toFixed(2), sharpness: +sh.toFixed(1), elaContrast: maps.elaContrast };
  if (sigma < 0.8) {
    score += 5;
    findings.push({ level: 'warn', title: t('p_clean'), detail: t('p_cleanDetail', { v: metrics.noise }) });
  } else if (sigma > 3) {
    score -= 3;
    findings.push({ level: 'real', title: t('p_noisy'), detail: t('p_noisyDetail', { v: metrics.noise }) });
  } else {
    findings.push({ level: 'info', title: t('p_noise'), detail: t('p_noiseDetail', { v: metrics.noise }) });
  }
  if (metaInfo.format === 'jpeg') {
    if (maps.elaContrast > 6) findings.push({ level: 'warn', title: t('p_ela'), detail: t('p_elaHigh', { v: maps.elaContrast }) });
    else findings.push({ level: 'info', title: t('p_ela'), detail: t('p_elaNormal', { v: maps.elaContrast }) });
  }
  return { metrics, findings, score, maps };
}
