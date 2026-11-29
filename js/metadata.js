// File-level metadata / provenance analysis. Runs fully in the browser.
// Reads only the metadata regions of a file (MP4/MOV boxes, JPEG APP segments,
// PNG text chunks, WebP chunks) so large videos stay fast.

const MB = 1024 * 1024;

async function readSlice(file, start, end) {
  return new Uint8Array(await file.slice(start, end).arrayBuffer());
}

function u32(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }
function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
function fourcc(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

// Extract printable ASCII / UTF-8-ish strings (like the `strings` tool).
export function printableStrings(bytes, minLen = 4) {
  const out = [];
  let cur = [];
  const flush = () => {
    if (cur.length >= minLen) {
      try { out.push(new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(cur))); } catch { /* ignore */ }
    }
    cur = [];
  };
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if ((c >= 0x20 && c < 0x7f) || c >= 0xc2) cur.push(c); else flush();
  }
  flush();
  return out;
}

export function detectKind(file) {
  const t = (file.type || '').toLowerCase();
  const n = (file.name || '').toLowerCase();
  if (t.startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv|avi|3gp|ts)$/.test(n)) return 'video';
  if (t.startsWith('image/') || /\.(jpe?g|png|webp|gif|heic|heif|avif|bmp|tiff?)$/.test(n)) return 'image';
  return 'unknown';
}

/* ------------------------------ MP4 / MOV ------------------------------ */

const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'udta', 'edts', 'dinf', 'ilst', 'stbl']);

async function parseMp4(file, info) {
  const chunks = []; // metadata text regions
  let offset = 0;
  const size = file.size;
  let guard = 0;
  info.container.brand = null;
  while (offset + 8 <= size && guard++ < 10000) {
    const h = await readSlice(file, offset, Math.min(offset + 16, size));
    let boxSize = u32(h, 0);
    const type = fourcc(h, 4);
    let header = 8;
    if (boxSize === 1) { // 64-bit size
      const hi = u32(h, 8), lo = u32(h, 12);
      boxSize = hi * 4294967296 + lo; header = 16;
    } else if (boxSize === 0) boxSize = size - offset;
    if (boxSize < 8 || !/^[\x20-\x7e©]{4}$/.test(type)) break;
    if (type === 'ftyp') {
      const b = await readSlice(file, offset, offset + Math.min(boxSize, 256));
      info.container.brand = fourcc(b, 8);
      const brands = [];
      for (let i = 16; i + 4 <= b.length; i += 4) brands.push(fourcc(b, i));
      info.container.compatibleBrands = brands.join(',');
    } else if (type === 'moov' && boxSize < 200 * MB) {
      info.container.moovOffset = offset;
      const b = await readSlice(file, offset, offset + boxSize);
      parseMoov(b, header, b.length, info, chunks);
    } else if ((type === 'uuid' || type === 'meta' || type === 'udta' || type === 'free' || type === 'skip' || type === 'jumb' || type === 'c2pa') && boxSize < 20 * MB) {
      const b = await readSlice(file, offset, offset + boxSize);
      chunks.push(b);
      if (type === 'uuid') {
        const uuid = Array.from(b.slice(header, header + 16)).map(x => x.toString(16).padStart(2, '0')).join('');
        if (uuid === 'd8fec3d61b0e483c92975828877ec481') info.c2pa = true;
      }
    } else if (type === 'mdat') {
      info.container.mdatOffset = offset;
    }
    offset += boxSize;
  }
  info.container.moovAtStart = info.container.mdatOffset === undefined || (info.container.moovOffset ?? 0) < info.container.mdatOffset;
  return chunks;
}

function parseMoov(b, start, end, info, chunks) {
  // Walk children recursively.
  let o = start;
  let currentTrack = null;
  const walk = (s, e, path) => {
    let p = s;
    let guard = 0;
    while (p + 8 <= e && guard++ < 5000) {
      let sz = u32(b, p);
      const type = fourcc(b, p + 4);
      let hdr = 8;
      if (sz === 1) { sz = u32(b, p + 8) * 4294967296 + u32(b, p + 12); hdr = 16; }
      if (sz === 0) sz = e - p;
      if (sz < 8 || p + sz > e) break;
      const bs = p + hdr, be = p + sz;
      if (type === 'trak') {
        currentTrack = { handler: null };
        info.tracks.push(currentTrack);
        walk(bs, be, path + '/trak');
      } else if (type === 'mvhd') {
        const v = b[bs];
        if (v === 1) {
          const ct = u32(b, bs + 4) * 4294967296 + u32(b, bs + 8);
          const ts = u32(b, bs + 20);
          const dur = u32(b, bs + 24) * 4294967296 + u32(b, bs + 28);
          info.container.creationTime = ct; info.container.timescale = ts; info.container.duration = ts ? dur / ts : null;
        } else {
          info.container.creationTime = u32(b, bs + 4);
          const ts = u32(b, bs + 12);
          info.container.timescale = ts;
          info.container.duration = ts ? u32(b, bs + 16) / ts : null;
        }
      } else if (type === 'tkhd' && currentTrack) {
        const v = b[bs];
        const wOff = v === 1 ? bs + 88 : bs + 76;
        if (wOff + 8 <= be) {
          currentTrack.width = u32(b, wOff) / 65536;
          currentTrack.height = u32(b, wOff + 4) / 65536;
        }
      } else if (type === 'mdhd' && currentTrack) {
        const v = b[bs];
        currentTrack.timescale = v === 1 ? u32(b, bs + 20) : u32(b, bs + 12);
        currentTrack.durationUnits = v === 1 ? u32(b, bs + 24) * 4294967296 + u32(b, bs + 28) : u32(b, bs + 16);
      } else if (type === 'hdlr') {
        const h = fourcc(b, bs + 8);
        if (currentTrack && path.includes('/trak') && !path.includes('udta') && !currentTrack.handler) currentTrack.handler = h;
        const name = printableStrings(b.subarray(bs + 24, be), 2).join(' ');
        if (name && currentTrack && !currentTrack.handlerName) currentTrack.handlerName = name;
      } else if (type === 'stsd' && currentTrack) {
        if (bs + 16 <= be) currentTrack.codec = fourcc(b, bs + 12);
      } else if (type === 'stts' && currentTrack) {
        const n = u32(b, bs + 4);
        if (n > 0 && bs + 16 <= be) {
          // Weighted average sample delta.
          let totalCount = 0, totalDelta = 0;
          for (let i = 0; i < Math.min(n, 2000); i++) {
            const c = u32(b, bs + 8 + i * 8), d = u32(b, bs + 12 + i * 8);
            totalCount += c; totalDelta += c * d;
          }
          currentTrack.sampleCount = totalCount;
          currentTrack.avgDelta = totalCount ? totalDelta / totalCount : 0;
          currentTrack.sttsEntries = n;
        }
      } else if (type === 'meta') {
        // QuickTime 'meta' is not a FullBox, ISO 'meta' is. Detect by checking for hdlr at +4.
        const isFull = fourcc(b, bs + 4) !== 'hdlr' && fourcc(b, bs + 8) === 'hdlr';
        chunks.push(b.subarray(bs, be));
        walk(isFull ? bs + 4 : bs, be, path + '/meta');
      } else if (type === 'udta' || type === 'ilst' || type === 'keys') {
        chunks.push(b.subarray(bs, be));
        if (type !== 'keys') walk(bs, be, path + '/' + type);
      } else if (type === 'uuid') {
        chunks.push(b.subarray(bs, be));
      } else if (type.startsWith('©') || type.charCodeAt(0) === 0xa9) {
        chunks.push(b.subarray(bs, be));
      } else if (CONTAINER_BOXES.has(type)) {
        walk(bs, be, path + '/' + type);
      }
      p += sz;
    }
  };
  walk(o, end, '/moov');
}

/* ------------------------------ JPEG / EXIF ------------------------------ */

async function parseJpeg(file, info) {
  const chunks = [];
  const b = await readSlice(file, 0, Math.min(file.size, 16 * MB));
  let p = 2;
  let guard = 0;
  while (p + 4 < b.length && guard++ < 500) {
    if (b[p] !== 0xff) { p++; continue; }
    const marker = b[p + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { p += 2; continue; }
    if (marker === 0xda || marker === 0xd9) break; // start of scan
    const len = u16(b, p + 2);
    const seg = b.subarray(p + 4, p + 2 + len);
    if (marker >= 0xe0 && marker <= 0xef) {
      chunks.push(seg);
      if (marker === 0xe1 && fourcc(seg, 0) === 'Exif') parseExif(seg.subarray(6), info);
      if (marker === 0xeb) { info.jumbf = true; }
    } else if (marker === 0xfe) {
      chunks.push(seg);
    } else if (marker === 0xdb) {
      // Quantization table -> rough JPEG quality estimate from luminance table.
      if (info.jpegQuality == null && seg.length >= 65) {
        const pq = seg[0] >> 4;
        if (pq === 0) {
          let sum = 0; for (let i = 1; i <= 64; i++) sum += seg[i];
          const avg = sum / 64;
          // Standard luminance table avg ≈ 57.6 at q50.
          const s = avg / 57.625 * 100;
          info.jpegQuality = Math.round(s <= 100 ? (200 - s) / 2 : 5000 / s);
          info.jpegQuality = Math.max(1, Math.min(100, info.jpegQuality));
        }
      }
    } else if (marker === 0xc0 || marker === 0xc2) {
      info.imageSize = { height: u16(seg, 1), width: u16(seg, 3) };
      info.jpegProgressive = marker === 0xc2;
    }
    p += 2 + len;
  }
  return chunks;
}

function parseExif(t, info) {
  if (t.length < 8) return;
  const le = t[0] === 0x49;
  const r16 = (o) => le ? (t[o] | (t[o + 1] << 8)) : u16(t, o);
  const r32 = (o) => le ? ((t[o] | (t[o + 1] << 8) | (t[o + 2] << 16)) + (t[o + 3] << 24 >>> 0)) : u32(t, o);
  const readStr = (off, count) => {
    let s = '';
    for (let i = 0; i < count && off + i < t.length; i++) { const c = t[off + i]; if (c === 0) break; s += String.fromCharCode(c); }
    return s.trim();
  };
  const exif = info.exif = info.exif || {};
  const NAMES = { 0x010f: 'Make', 0x0110: 'Model', 0x0131: 'Software', 0x0132: 'DateTime', 0x013b: 'Artist', 0x9003: 'DateTimeOriginal', 0xa434: 'LensModel', 0xa433: 'LensMake', 0x8298: 'Copyright', 0x010e: 'ImageDescription', 0x9286: 'UserComment' };
  const readIfd = (ifdOff, depth) => {
    if (depth > 3 || ifdOff + 2 > t.length) return;
    const n = r16(ifdOff);
    for (let i = 0; i < n && i < 400; i++) {
      const e = ifdOff + 2 + i * 12;
      if (e + 12 > t.length) break;
      const tag = r16(e), type = r16(e + 2), count = r32(e + 4);
      const valOff = count > 4 || type !== 2 ? r32(e + 8) : e + 8;
      if (tag === 0x8769) readIfd(r32(e + 8), depth + 1);
      else if (tag === 0x8825) { exif.GPS = true; }
      else if (NAMES[tag] && type === 2) exif[NAMES[tag]] = readStr(count <= 4 ? e + 8 : valOff, Math.min(count, 256));
      else if (NAMES[tag] && tag === 0x9286) exif[NAMES[tag]] = readStr(valOff + 8, Math.min(count - 8, 256));
      else if (tag === 0x829a) exif.ExposureTime = true;
      else if (tag === 0x920a) exif.FocalLength = true;
      else if (tag === 0x8827) exif.ISO = true;
    }
  };
  readIfd(r32(4), 0);
}

/* ------------------------------ PNG ------------------------------ */

async function inflate(bytes) {
  try {
    const ds = new DecompressionStream('deflate');
    const s = new Blob([bytes]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(s).arrayBuffer());
  } catch { return new Uint8Array(); }
}

async function parsePng(file, info) {
  const chunks = [];
  const b = await readSlice(file, 0, Math.min(file.size, 32 * MB));
  let p = 8;
  let guard = 0;
  while (p + 12 <= b.length && guard++ < 5000) {
    const len = u32(b, p);
    const type = fourcc(b, p + 4);
    const data = b.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') info.imageSize = { width: u32(data, 0), height: u32(data, 4) };
    else if (type === 'tEXt' || type === 'iTXt') {
      chunks.push(data);
      const keyEnd = data.indexOf(0);
      const key = new TextDecoder().decode(data.subarray(0, keyEnd));
      (info.pngText = info.pngText || []).push(key);
    } else if (type === 'zTXt') {
      const keyEnd = data.indexOf(0);
      const key = new TextDecoder().decode(data.subarray(0, keyEnd));
      (info.pngText = info.pngText || []).push(key);
      chunks.push(data.subarray(0, keyEnd));
      chunks.push(await inflate(data.subarray(keyEnd + 2)));
    } else if (type === 'eXIf') {
      parseExif(data, info); chunks.push(data);
    } else if (type === 'caBX') {
      info.c2pa = true; chunks.push(data);
    } else if (type === 'IEND') break;
    p += 12 + len;
  }
  return chunks;
}

/* ------------------------------ WebP / RIFF ------------------------------ */

async function parseRiff(file, info) {
  const chunks = [];
  const b = await readSlice(file, 0, Math.min(file.size, 32 * MB));
  let p = 12;
  let guard = 0;
  const le32 = (o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24 >>> 0);
  while (p + 8 <= b.length && guard++ < 1000) {
    const type = fourcc(b, p);
    const len = le32(p + 4);
    const data = b.subarray(p + 8, p + 8 + len);
    if (type === 'EXIF') { const d = fourcc(data, 0) === 'Exif' ? data.subarray(6) : data; parseExif(d, info); chunks.push(data); }
    else if (type === 'XMP ' || type === 'C2PA' || type === 'ICCP') { chunks.push(data); if (type === 'C2PA') info.c2pa = true; }
    else if (type === 'VP8X' && len >= 10) info.imageSize = { width: 1 + (data[4] | (data[5] << 8) | (data[6] << 16)), height: 1 + (data[7] | (data[8] << 8) | (data[9] << 16)) };
    p += 8 + len + (len & 1);
  }
  return chunks;
}

/* ------------------------------ Marker rules ------------------------------ */

// Strong, explicit AI provenance declarations.
const STRONG_AI = [
  { re: /compositeWithTrainedAlgorithmicMedia/i, label: 'IPTC: compositeWithTrainedAlgorithmicMedia (AI-edited)' },
  { re: /trainedAlgorithmicMedia/i, label: 'IPTC DigitalSourceType: trainedAlgorithmicMedia (AI-generated)' },
  { re: /\bc2pa\.ai_generat|\bai_generated\b|"ai_generative_training"/i, label: 'C2PA AI assertion' },
  { re: /Made with AI|AI[- ]generated content|Generated by AI|AIGC/i, label: 'AI-generated label in metadata' },
];

// Known generator / tool names. Only matched inside extracted metadata strings.
const GENERATORS = [
  ['OpenAI', /\bOpenAI\b/], ['Sora', /\bSora\b/], ['DALL·E', /\bDALL[·\-]?E\b/i], ['ChatGPT', /\bChatGPT\b/], ['GPT-image', /\bgpt-image/i],
  ['Midjourney', /\bMidjourney\b/i], ['Stable Diffusion', /Stable[ _-]?Diffusion|\bSDXL\b|stability\.ai/i],
  ['ComfyUI', /\bComfyUI\b/i], ['Automatic1111', /\bNegative prompt:|\bSteps: \d+, Sampler:/], ['InvokeAI', /\bInvokeAI\b/i],
  ['NovelAI', /\bNovelAI\b/i], ['Adobe Firefly', /\bFirefly\b/i], ['Google Imagen', /\bImagen\b/], ['Google Veo', /\bVeo ?\d?\b(?!r)/],
  ['Google SynthID', /SynthID/i], ['Gemini', /\bGemini\b/], ['Runway', /\bRunway(ML)?\b/], ['Pika', /\bPika( Labs)?\b/],
  ['Kling', /\bKling\b|可灵|可靈/i], ['Hailuo / MiniMax', /\bHailuo\b|\bMiniMax\b|海螺/i], ['Luma Dream Machine', /\bLuma ?(AI|Labs)?\b|Dream Machine/i],
  ['Hunyuan', /\bHunyuan\b|混元/], ['Wan', /\bWan ?2\.\d\b|\bWanVideo\b/i], ['Seedance / Jimeng', /\bSeedance\b|\bJimeng\b|即梦|即夢|\bDreamina\b/i],
  ['Grok / Aurora', /\bGrok\b|\bAurora\b/], ['Flux', /\bFLUX\.?1\b|black-forest-labs/i], ['Ideogram', /\bIdeogram\b/i], ['Leonardo', /\bLeonardo\.?Ai\b/i],
  ['HeyGen', /\bHeyGen\b/i], ['Synthesia', /\bSynthesia\b/i], ['D-ID', /\bD-ID\b/], ['ElevenLabs', /\bElevenLabs\b/i], ['Vidu', /\bVidu\b/],
  ['PixVerse', /\bPixVerse\b/i], ['Krea', /\bKrea\b/], ['Meta AI', /\bImagine with Meta\b|\bMeta AI\b/i], ['Microsoft Designer / Bing', /Bing Image Creator|Microsoft Designer/i],
];

const CAMERA_HINTS = [
  ['Apple iPhone', /\biPhone[ \w]{0,16}/], ['Apple', /com\.apple\.quicktime\.(make|model)/], ['Samsung', /\bSAMSUNG\b|\bSM-[A-Z]\d{3,4}/],
  ['Google Pixel', /\bPixel \d+\w*/], ['Huawei', /\bHUAWEI\b/i], ['Xiaomi', /\bXiaomi\b|\bRedmi\b/i], ['OPPO', /\bOPPO\b/], ['vivo', /\bvivo\b/],
  ['Sony', /\bSONY\b|\bILCE-/], ['Canon', /\bCanon\b/], ['Nikon', /\bNIKON\b/i], ['Fujifilm', /\bFUJIFILM\b/i], ['Panasonic', /\bPanasonic\b/],
  ['GoPro', /\bGoPro\b/i], ['DJI', /\bDJI\b/], ['Insta360', /\bInsta360\b/i], ['Android', /com\.android\.(version|capture)/],
];

const EDITORS = [
  ['FFmpeg (Lavf)', /\bLavf\d+(\.\d+)*/], ['HandBrake', /\bHandBrake\b/i], ['CapCut / 剪映', /\bCapCut\b|剪映/i], ['Adobe Premiere', /Premiere/i],
  ['Adobe Photoshop', /Photoshop/i], ['Lightroom', /Lightroom/i], ['After Effects', /After Effects/i], ['Final Cut', /Final Cut/i], ['DaVinci Resolve', /DaVinci/i],
  ['InShot', /\bInShot\b/i], ['iMovie', /\biMovie\b/i], ['GIMP', /\bGIMP\b/], ['Canva', /\bCanva\b/i], ['Meitu / 美图', /\bMeitu\b|美图|美圖/i], ['Snapseed', /Snapseed/i],
];

const GEN_RES = new Set(['1280x720', '720x1280', '1920x1080', '1080x1920', '832x480', '480x832', '1024x576', '576x1024', '1024x1024', '1024x1536', '1536x1024', '1024x1792', '1792x1024', '1344x768', '768x1344', '1216x832', '832x1216', '1152x896', '896x1152', '512x512', '768x768', '2048x2048', '960x960', '1360x768', '768x1360', '1248x832', '832x1248']);

/**
 * Analyze a file's metadata. Returns { kind, facts, findings, score, strings, ... }.
 * findings: [{ level: 'ai'|'real'|'warn'|'info', key, params }]
 */
export async function analyzeMetadata(file, t) {
  const kind = detectKind(file);
  const info = { kind, container: {}, tracks: [], exif: null, c2pa: false };
  let chunks = [];
  const head = await readSlice(file, 0, Math.min(file.size, 64));
  const sig = Array.from(head.slice(0, 12)).map(x => x.toString(16).padStart(2, '0')).join('');
  let format = 'unknown';
  try {
    if (fourcc(head, 4) === 'ftyp') {
      format = 'mp4';
      chunks = await parseMp4(file, info);
    } else if (sig.startsWith('ffd8')) {
      format = 'jpeg'; chunks = await parseJpeg(file, info);
    } else if (sig.startsWith('89504e47')) {
      format = 'png'; chunks = await parsePng(file, info);
    } else if (fourcc(head, 0) === 'RIFF' && fourcc(head, 8) === 'WEBP') {
      format = 'webp'; chunks = await parseRiff(file, info);
    } else if (sig.startsWith('1a45dfa3')) {
      format = 'webm/mkv'; chunks = [await readSlice(file, 0, Math.min(file.size, 1 * MB))];
    } else if (fourcc(head, 0) === 'GIF8') {
      format = 'gif'; chunks = [await readSlice(file, 0, Math.min(file.size, 256 * 1024))];
    } else {
      chunks = [await readSlice(file, 0, Math.min(file.size, 1 * MB))];
    }
  } catch (e) {
    console.warn('metadata parse error', e);
  }
  info.format = format;

  // Collect strings from metadata regions.
  const strings = [];
  for (const c of chunks) for (const s of printableStrings(c, 3)) strings.push(s);
  const text = strings.join('\n');
  if (/c2pa|jumbf|contentauth/i.test(text)) info.c2pa = true;

  const findings = [];
  let score = 0; // positive = AI-leaning, negative = authentic-leaning

  // 1) Explicit AI declarations.
  const strong = STRONG_AI.filter(r => r.re.test(text)).map(r => r.label);
  const gens = [];
  for (const [name, re] of GENERATORS) { const m = text.match(re); if (m) gens.push(name); }
  if (strong.length) {
    score += 60;
    findings.push({ level: 'ai', title: t('f_strongAi'), detail: strong.join('；') });
  }
  if (gens.length) {
    score += strong.length ? 15 : 35;
    findings.push({ level: 'ai', title: t('f_generator'), detail: gens.join(', ') });
  }

  // 2) C2PA
  if (info.c2pa) {
    const cg = (text.match(/claim_generator[^\n]{0,120}/i) || [])[0];
    findings.push({ level: 'info', title: t('f_c2pa'), detail: (cg ? cg.replace(/[^\x20-\x7e一-鿿]/g, ' ').slice(0, 140) + ' — ' : '') + t('f_c2paHint') });
  }

  // 3) Camera / device
  const cams = [];
  for (const [name, re] of CAMERA_HINTS) { const m = text.match(re); if (m) cams.push(name === 'Apple iPhone' ? m[0].trim() : name); }
  if (info.exif && (info.exif.Make || info.exif.Model)) {
    const mk = info.exif.Make || '', md = info.exif.Model || '';
    const dev = md.toLowerCase().startsWith(mk.toLowerCase()) ? md : [mk, md].filter(Boolean).join(' ');
    for (let i = cams.length - 1; i >= 0; i--) if (dev.toLowerCase().includes(cams[i].toLowerCase())) cams.splice(i, 1);
    cams.unshift(dev);
  }
  const uniqCams = [...new Set(cams)].filter((c, i, a) => !(c === 'Apple' && a.some(x => /iPhone/.test(x))));
  if (uniqCams.length && !strong.length && !gens.length) {
    score -= 15;
    findings.push({ level: 'real', title: t('f_camera'), detail: uniqCams.slice(0, 3).join(', ') + ' — ' + t('f_cameraCaveat') });
  }
  if (info.exif) {
    const camDetails = ['ExposureTime', 'FocalLength', 'ISO', 'LensModel'].filter(k => info.exif[k]);
    if (camDetails.length >= 2) { score -= 10; findings.push({ level: 'real', title: t('f_exposure'), detail: camDetails.join(', ') }); }
    if (info.exif.GPS) { score -= 5; findings.push({ level: 'real', title: t('f_gps'), detail: t('f_gpsDetail') }); }
    if (info.exif.Software) findings.push({ level: 'info', title: t('f_software'), detail: info.exif.Software });
  }
  if (/©xyz|com\.apple\.quicktime\.location/.test(text)) { score -= 5; findings.push({ level: 'real', title: t('f_gps'), detail: t('f_gpsDetail') }); }

  // 4) Editing / re-encoding software
  const eds = [];
  for (const [name, re] of EDITORS) { const m = text.match(re); if (m) eds.push(name === 'FFmpeg (Lavf)' ? m[0] : name); }
  if (eds.length) findings.push({ code: 'editor', level: 'warn', title: t('f_editor'), detail: [...new Set(eds)].join(', ') + ' — ' + t('f_editorHint') });

  // 5) PNG text keys typical for diffusion tools
  if (info.pngText && info.pngText.some(k => /^(parameters|prompt|workflow|Dream|sd-metadata|invokeai_metadata|generation_data)$/i.test(k))) {
    score += 40;
    findings.push({ level: 'ai', title: t('f_pngParams'), detail: info.pngText.join(', ') });
  }

  // 6) Container facts / weak signals
  const facts = {};
  facts.format = format;
  const vTrack = info.tracks.find(tk => tk.handler === 'vide');
  const aTrack = info.tracks.find(tk => tk.handler === 'soun');
  if (format === 'mp4') {
    if (info.container.brand) facts.brand = info.container.brand;
    if (vTrack) {
      if (vTrack.width) facts.resolution = `${Math.round(vTrack.width)}x${Math.round(vTrack.height)}`;
      if (vTrack.codec) facts.codec = vTrack.codec;
      if (vTrack.timescale && vTrack.avgDelta) facts.fps = Math.round((vTrack.timescale / vTrack.avgDelta) * 100) / 100;
      facts.vfr = vTrack.sttsEntries > 2;
    }
    facts.audio = !!aTrack;
    if (aTrack && aTrack.codec) facts.audioCodec = aTrack.codec;
    if (info.container.duration) facts.duration = Math.round(info.container.duration * 100) / 100;
    const ct = info.container.creationTime;
    if (ct) {
      const d = new Date((ct - 2082844800) * 1000);
      if (d.getFullYear() > 1971 && d.getFullYear() < 2100) facts.created = d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    }
    if (!ct) findings.push({ code: 'noCreation', level: 'info', title: t('f_noCreation'), detail: t('f_noCreationDetail') });
    if (!aTrack && vTrack) { score += 4; findings.push({ level: 'warn', title: t('f_noAudio'), detail: t('f_noAudioDetail') }); }
    if (facts.vfr && uniqCams.length) { score -= 3; }
    if (facts.fps && [16, 24, 25].includes(Math.round(facts.fps)) && !uniqCams.length) {
      findings.push({ level: 'info', title: t('f_fps'), detail: t('f_fpsDetail', { fps: facts.fps }) });
    }
    const dur = facts.duration;
    if (dur && dur <= 21 && [4, 5, 6, 8, 10, 12, 15, 16, 20].some(x => Math.abs(dur - x) < 0.12) && !uniqCams.length) {
      score += 5;
      findings.push({ level: 'warn', title: t('f_duration'), detail: t('f_durationDetail', { d: dur }) });
    }
  }
  const res = facts.resolution || (info.imageSize ? `${info.imageSize.width}x${info.imageSize.height}` : null);
  if (res) facts.resolution = res;
  if (res && GEN_RES.has(res) && !uniqCams.length) {
    score += 5;
    findings.push({ code: 'genRes', level: 'warn', title: t('f_genRes'), detail: t('f_genResDetail', { r: res }) });
  }
  if (kind === 'image') {
    if (info.jpegQuality) facts.jpegQuality = info.jpegQuality;
    const noMeta = !info.exif && !strong.length && !gens.length && !info.c2pa;
    if (noMeta) findings.push({ level: 'info', title: t('f_noExif'), detail: t('f_noExifDetail') });
    if (info.imageSize && info.imageSize.width % 64 === 0 && info.imageSize.height % 64 === 0 && !info.exif && !GEN_RES.has(res)) {
      score += 3;
      findings.push({ level: 'info', title: t('f_mult64'), detail: res });
    }
  }
  if (!findings.length) findings.push({ level: 'info', title: t('f_nothing'), detail: t('f_nothingDetail') });

  return {
    kind, format, facts, findings, score,
    strongAi: strong.length > 0, generators: gens, cameras: uniqCams, editors: eds, c2pa: info.c2pa,
    exif: info.exif, metadataStrings: strings.filter(s => s.length >= 4 && /[A-Za-z一-鿿]{3}/.test(s)).slice(0, 80),
  };
}
