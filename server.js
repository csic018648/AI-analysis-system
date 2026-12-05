#!/usr/bin/env node
// TruthLens server: serves the web app AND an optional "link downloader" API
// that turns social-media links (TikTok, Instagram, Facebook, X, Threads,
// YouTube, Douyin, Bilibili …) into video files using yt-dlp.
// Zero npm dependencies. Requires `yt-dlp` (and `ffmpeg`) on PATH for the API.
//
//   node server.js [port]
//
// Environment variables (all optional):
//   PORT              port to listen on (default 8080)
//   FETCH_TOKEN       if set, API callers must send header  x-truthlens-token: <value>
//   ALLOWED_ORIGINS   comma-separated CORS origins for the API (default *)
//   RATE_LIMIT        max link downloads per IP per hour (default 30)
//   MAX_DURATION      max video length in seconds (default 1200)
//   YTDLP_PATH        yt-dlp executable (default "yt-dlp")
//   YTDLP_COOKIES     path to a cookies.txt (helps with Instagram/Facebook logins)
//   YTDLP_PROXY       proxy URL passed to yt-dlp
//   YTDLP_JS_RUNTIME  JS runtime for yt-dlp's YouTube support, e.g. "node"
//   ALLOW_PRIVATE     "1" to allow links to private/LAN addresses (testing only)
//   GEMINI_API_KEY    enables the BUILT-IN AI: app users get Gemini analysis without
//                     their own key (a free key from https://aistudio.google.com/apikey works)
//   GEMINI_MODEL      model for the built-in AI (default: newest available "flash" model)
//   AI_RATE_LIMIT     built-in AI analyses per IP per hour (default 20)
//   GEMINI_BASE       Gemini API base URL (testing only)
//   NVIDIA_API_KEY, OPENROUTER_API_KEY, ZAI_API_KEY, GROQ_API_KEY, COHERE_API_KEY
//                     optional free AI providers; the built-in AI fails over between all configured
//                     providers (<ID>_MODEL pins a model, <ID>_BASE_URL overrides the endpoint)
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const dns = require('dns').promises;
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = __dirname;
const VERSION = (require('./package.json').version || '') + (process.env.RENDER_GIT_COMMIT ? '+' + process.env.RENDER_GIT_COMMIT.slice(0, 7) : '');
const PORT = Number(process.argv[2] || process.env.PORT || 8080);
const TOKEN = process.env.FETCH_TOKEN || '';
const ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim()).filter(Boolean);
const RATE = Number(process.env.RATE_LIMIT || 30);
const MAX_DURATION = Number(process.env.MAX_DURATION || 1200);
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'truthlens-'));
const FILE_TTL = 15 * 60 * 1000;
const MAX_ACTIVE = 2;
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_BASE = (process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
const AI_RATE = Number(process.env.AI_RATE_LIMIT || 20);
let geminiModel = process.env.GEMINI_MODEL || '';
let geminiCandidates = []; // fallbacks when the preferred model is overloaded
let lowResUnsupported = false;
let geminiCatalog = []; // every model the key can use (shown in /api/health for diagnosis)

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.m4v': 'video/mp4',
  '.md': 'text/markdown; charset=utf-8',
};
const PUBLIC = new Set(['index.html', 'manifest.webmanifest', 'sw.js']);
const PUBLIC_DIRS = ['css/', 'js/', 'icons/'];

/* ------------------------------ yt-dlp helpers ------------------------------ */

let ytdlpVersion = null;
function checkYtdlp() {
  return new Promise((resolve) => {
    try {
      const p = spawn(YTDLP, ['--version']);
      let out = '';
      p.stdout.on('data', d => { out += d; });
      p.on('error', () => resolve(null));
      p.on('close', (code) => resolve(code === 0 ? out.trim() : null));
    } catch { resolve(null); }
  });
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: TMP });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; if (out.length > 1e6) out = out.slice(-1e6); });
    p.stderr.on('data', d => { err += d; if (err.length > 1e5) err = err.slice(-1e5); });
    const to = setTimeout(() => { p.kill('SIGKILL'); err += '\nTIMEOUT'; }, timeoutMs);
    p.on('error', (e) => { clearTimeout(to); resolve({ code: -1, out, err: String(e) }); });
    p.on('close', (code) => { clearTimeout(to); resolve({ code, out, err }); });
  });
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const l = ip.toLowerCase();
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80') || l.startsWith('::ffff:127.') || l.startsWith('::ffff:10.') || l.startsWith('::ffff:192.168.');
}

async function assertPublicUrl(u) {
  let url;
  try { url = new URL(u); } catch { throw httpError(400, 'INVALID_URL'); }
  if (!/^https?:$/.test(url.protocol)) throw httpError(400, 'INVALID_URL');
  if (ALLOW_PRIVATE) return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (/^(localhost|.*\.local|.*\.internal|metadata\.google\.internal)$/i.test(host)) throw httpError(400, 'PRIVATE_URL');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw httpError(400, 'DNS_FAILED');
  if (addrs.some(a => isPrivateIp(a.address))) throw httpError(400, 'PRIVATE_URL');
  return url;
}

function httpError(status, code, detail, info) { const e = new Error(code); e.status = status; e.code = code; e.detail = detail; e.info = info; return e; }

const files = new Map(); // id -> { path, mime, size, dir }
let active = 0;
const hits = new Map(); // ip -> [timestamps]

function rateOk(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 3600e3);
  if (arr.length >= RATE) { hits.set(ip, arr); return false; }
  arr.push(now); hits.set(ip, arr);
  return true;
}

function classifyYtdlpError(err) {
  const e = err || '';
  if (/TIMEOUT/.test(e)) return 'TIMEOUT';
  if (/Unsupported URL/i.test(e)) return 'UNSUPPORTED';
  if (/login|log in|sign in|cookies|authentication|rate-limit|confirm you.?re not a bot|private/i.test(e)) return 'LOGIN_REQUIRED';
  if (/does not pass filter|duration/i.test(e)) return 'TOO_LONG';
  if (/File is larger than max-filesize|max-filesize/i.test(e)) return 'TOO_LARGE';
  if (/No video formats|no video|There's no video/i.test(e)) return 'NO_VIDEO';
  if (/HTTP Error 404|not found|unavailable|removed|deleted/i.test(e)) return 'NOT_FOUND';
  if (/geo|not available in your country/i.test(e)) return 'GEO_BLOCKED';
  return 'DOWNLOAD_FAILED';
}

function pickInfo(j) {
  const s = (v, n = 400) => (v == null ? undefined : String(v).slice(0, n));
  return {
    title: s(j.title, 500), description: s(j.description, 3000), uploader: s(j.uploader || j.channel || j.creator),
    uploader_id: s(j.uploader_id), uploader_url: s(j.uploader_url || j.channel_url), channel_follower_count: j.channel_follower_count,
    upload_date: s(j.upload_date), timestamp: j.timestamp, duration: j.duration, view_count: j.view_count, like_count: j.like_count,
    comment_count: j.comment_count, repost_count: j.repost_count, platform: s(j.extractor_key || j.extractor), webpage_url: s(j.webpage_url || j.original_url),
    tags: Array.isArray(j.tags) ? j.tags.slice(0, 30).map(t => String(t).slice(0, 60)) : undefined,
    width: j.width, height: j.height, fps: j.fps, vcodec: s(j.vcodec), acodec: s(j.acodec),
    ...(/^generic$/i.test(j.extractor_key || j.extractor || '') ? { upload_date: undefined, timestamp: undefined } : {}),
  };
}

/* ------------------------------ Page-preview fallback ------------------------------ */
// When yt-dlp is blocked (e.g. Instagram asking for login), many platforms still
// publish a preview video and/or cover image plus the caption in Open Graph tags.

const UA_PREVIEW = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const UA_BROWSER = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

async function safeFetch(u, headers, timeoutMs = 20000) {
  let cur = u;
  for (let hop = 0; hop < 6; hop++) {
    await assertPublicUrl(cur);
    const res = await fetch(cur, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) { cur = new URL(loc, cur).href; continue; }
    return { res, url: cur };
  }
  throw httpError(422, 'DOWNLOAD_FAILED', 'too many redirects');
}

function decodeEntities(s) {
  return String(s || '').replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|#39);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'amp') return '&'; if (k === 'lt') return '<'; if (k === 'gt') return '>';
    if (k === 'quot') return '"'; if (k === 'apos' || k === '#39') return "'";
    const n = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : m;
  });
}

function metaTags(html) {
  const out = {};
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    const key = (tag.match(/\b(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i) || [])[1];
    const val = (tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i) || [])[1];
    if (key && val != null && !(key.toLowerCase() in out)) out[key.toLowerCase()] = decodeEntities(val);
  }
  return out;
}

async function saveRemote(u, file, maxBytes) {
  const { res } = await safeFetch(u, { 'user-agent': UA_BROWSER }, 60000);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > maxBytes) throw new Error('too large');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes || buf.length < 1000) throw new Error('bad size');
  fs.writeFileSync(file, buf);
  return res.headers.get('content-type') || '';
}

async function previewFallback(url, dir) {
  for (const ua of [UA_PREVIEW, UA_BROWSER]) {
    let html;
    try {
      const { res } = await safeFetch(url, { 'user-agent': ua, 'accept-language': 'zh-TW,zh;q=0.9,en;q=0.8', accept: 'text/html' });
      if (!res.ok) continue;
      html = (await res.text()).slice(0, 3e6);
    } catch { continue; }
    const m = metaTags(html);
    const video = m['og:video:secure_url'] || m['og:video:url'] || m['og:video'] || m['twitter:player:stream'];
    const image = m['og:image:secure_url'] || m['og:image'] || m['twitter:image'] || m['twitter:image:src'];
    const desc = m['og:description'] || m['twitter:description'] || m.description;
    const title = m['og:title'] || m['twitter:title'];
    if (!video && !image && !desc) continue;
    const info = {
      title: title && title.slice(0, 500), description: desc && desc.slice(0, 3000), platform: m['og:site_name'] || new URL(url).hostname,
      webpage_url: m['og:url'] || url, source: 'page-preview',
    };
    if (video && !/\.(html?|php)(\?|$)/i.test(video)) {
      try {
        const ct = await saveRemote(new URL(video, url).href, path.join(dir, 'media.mp4'), 250 * 1024 * 1024);
        if (/video|octet-stream|mp4/i.test(ct)) return { kind: 'video', file: path.join(dir, 'media.mp4'), info, coverOnly: false };
        fs.rmSync(path.join(dir, 'media.mp4'), { force: true });
      } catch { /* fall through to image */ }
    }
    if (image) {
      try {
        await saveRemote(new URL(image, url).href, path.join(dir, 'media.jpg'), 20 * 1024 * 1024);
        return { kind: 'image', file: path.join(dir, 'media.jpg'), info, coverOnly: true };
      } catch { /* ignore */ }
    }
    return { kind: 'none', info };
  }
  return null;
}

async function downloadLink(rawUrl) {
  const url = await assertPublicUrl(rawUrl);
  const id = crypto.randomBytes(9).toString('hex');
  const dir = path.join(TMP, id);
  fs.mkdirSync(dir);
  const common = ['--no-playlist', '--no-warnings', '--no-progress', '--no-mtime', '--restrict-filenames', '--socket-timeout', '20', '--retries', '2'];
  if (process.env.YTDLP_COOKIES) common.push('--cookies', process.env.YTDLP_COOKIES);
  if (process.env.YTDLP_PROXY) common.push('--proxy', process.env.YTDLP_PROXY);
  if (process.env.YTDLP_JS_RUNTIME) common.push('--js-runtimes', process.env.YTDLP_JS_RUNTIME); // e.g. "node" (needed for YouTube)
  const args = [...common,
    '-f', 'bv*[height<=720]+ba/b[height<=720]/bv*+ba/b',
    '-S', 'vcodec:h264,res:720,acodec:m4a,ext:mp4:m4a',
    '--merge-output-format', 'mp4',
    '--max-filesize', '250M',
    '--match-filter', `!is_live & duration <? ${MAX_DURATION}`,
    '--write-info-json',
    '-o', path.join(dir, 'media.%(ext)s'),
    url.href];
  let r = await run(YTDLP, args, 240e3);
  let kind = 'video';
  let mediaFile = fs.readdirSync(dir).find(f => /^media\.(mp4|webm|mkv|mov|m4v)$/.test(f));
  if (!mediaFile) {
    const code = classifyYtdlpError(r.err);
    if (code === 'NO_VIDEO') {
      // Image-only post: fall back to the post's image (thumbnail).
      r = await run(YTDLP, [...common, '--skip-download', '--write-info-json', '--write-thumbnail', '--convert-thumbnails', 'jpg', '-o', path.join(dir, 'media.%(ext)s'), url.href], 90e3);
      mediaFile = fs.readdirSync(dir).find(f => /^media\.(jpg|jpeg|png|webp)$/.test(f));
      kind = 'image';
    }
    if (!mediaFile) {
      const detail = (r.err || '').split('\n').filter(l => /ERROR/.test(l)).slice(-2).join(' ').slice(0, 400);
      const pv = await previewFallback(url.href, dir).catch(() => null);
      if (pv && pv.kind !== 'none') {
        const size = fs.statSync(pv.file).size;
        const mime = TYPES[path.extname(pv.file)] || 'application/octet-stream';
        files.set(id, { path: pv.file, mime, size, dir, name: 'post-' + id.slice(0, 6) + path.extname(pv.file) });
        setTimeout(() => { files.delete(id); fs.rmSync(dir, { recursive: true, force: true }); }, FILE_TTL).unref();
        return { id, fileId: id, kind: pv.kind, mime, size, name: files.get(id).name, fileUrl: `api/file/${id}`, info: pv.info, coverOnly: pv.coverOnly, fallbackFrom: code };
      }
      fs.rmSync(dir, { recursive: true, force: true });
      throw httpError(422, code, detail, pv?.info);
    }
  }
  let info = {};
  const infoFile = fs.readdirSync(dir).find(f => f.endsWith('.info.json'));
  if (infoFile) { try { info = pickInfo(JSON.parse(fs.readFileSync(path.join(dir, infoFile), 'utf8'))); } catch { /* ignore */ } }
  const p = path.join(dir, mediaFile);
  const size = fs.statSync(p).size;
  const mime = TYPES[path.extname(p).toLowerCase()] || 'application/octet-stream';
  files.set(id, { path: p, mime, size, dir, name: (info.platform || 'video') + '-' + id.slice(0, 6) + path.extname(p) });
  setTimeout(() => { files.delete(id); fs.rmSync(dir, { recursive: true, force: true }); }, FILE_TTL).unref();
  return { id, fileId: id, kind, mime, size, name: files.get(id).name, fileUrl: `api/file/${id}`, info };
}

/* ------------------------------ HTTP ------------------------------ */

function cors(req, res) {
  const origin = req.headers.origin;
  const allow = ORIGINS.includes('*') ? '*' : (origin && ORIGINS.includes(origin) ? origin : ORIGINS[0]);
  res.setHeader('Access-Control-Allow-Origin', allow);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-truthlens-token');
  res.setHeader('Access-Control-Expose-Headers', 'content-length, content-type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

/* ------------------------------ Built-in AI (Gemini proxy) ------------------------------ */

async function pickGeminiModel() {
  if (geminiModel || !GEMINI_KEY) return;
  geminiModel = 'gemini-2.5-flash';
  try {
    const r = await fetch(`${GEMINI_BASE}/v1beta/models?pageSize=1000`, { headers: { 'x-goog-api-key': GEMINI_KEY }, signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    const names = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace(/^models\//, ''));
    geminiCatalog = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => ({ name: m.name.replace(/^models\//, ''), display: m.displayName, in: m.inputTokenLimit, desc: (m.description || '').slice(0, 140) }));
    const ver = (n) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
    const SPECIAL = /(tts|image|banana|live|audio|transcribe|robotics|computer-use|embedding|customtools|lyria|veo|imagen|exp)/;
    const general = names.filter(n => /^gemini-/.test(n) && !SPECIAL.test(n));
    // Newest generation first. Google's newest models may use codenames instead of "flash"/"pro"
    // (e.g. gemini-4-neon); Neon is the default "medium" tier in Google's own tools.
    const TIER = { neon: 0, carbon: 1, hydrogen: 2, argon: 3 };
    const codename = (n) => (n.match(/^gemini-\d+(?:\.\d+)?-([a-z]+)$/) || [])[1];
    const isNamedTier = (n) => { const c = codename(n); return c && !['flash', 'pro', 'ultra', 'nano', 'omni'].includes(c); };
    const newest = general.filter(isNamedTier)
      .sort((a, b) => ver(b) - ver(a) || (TIER[codename(a)] ?? 9) - (TIER[codename(b)] ?? 9));
    const flash = general.filter(n => /^gemini-\d+(\.\d+)?-flash(-\d+)?$/.test(n)).sort((a, b) => ver(b) - ver(a));
    const lite = general.filter(n => /^gemini-\d+(\.\d+)?-flash-lite(-\d+)?$/.test(n)).sort((a, b) => ver(b) - ver(a));
    const pro = general.filter(n => /^gemini-\d+(\.\d+)?-pro(-\d+)?$/.test(n)).sort((a, b) => ver(b) - ver(a));
    const aliases = ['gemini-flash-latest', 'gemini-pro-latest', 'gemini-flash-lite-latest'].filter(n => names.includes(n));
    const top = Math.max(0, ...newest.map(ver));
    // Only use codename models from the newest generation ahead of everything else.
    const ordered = [...new Set([...newest.filter(n => ver(n) === top), ...aliases.slice(0, 1), ...flash.slice(0, 2), ...aliases.slice(1), ...lite.slice(0, 2), ...pro.slice(0, 1)])];
    geminiModel = ordered[0] || geminiModel;
    geminiCandidates = ordered.slice(1, 12);
  } catch { /* keep default */ }
  if (!process.env.GEMINI_MODEL) probeGeminiModels(); // pick one that actually answers (new models are often overloaded)
}

const modelHealth = {}; // model -> { ok, ms, at, error }
let probeTimer = null;
async function probeGeminiModels() {
  clearTimeout(probeTimer);
  const all = [geminiModel, ...geminiCandidates].filter(m => !(modelHealth[m] && /^404/.test(modelHealth[m].error || '')));
  let found = false;
  for (const m of all) {
    const t0 = Date.now();
    try {
      const r = await fetch(`${GEMINI_BASE}/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Reply with: OK' }] }] }), signal: AbortSignal.timeout(30000),
      });
      const j = await r.json().catch(() => ({}));
      modelHealth[m] = { ok: r.ok, ms: Date.now() - t0, at: new Date().toISOString(), error: r.ok ? undefined : `${r.status} ${(j?.error?.message || '').slice(0, 120)}` };
    } catch (e) {
      modelHealth[m] = { ok: false, ms: Date.now() - t0, at: new Date().toISOString(), error: String(e.name === 'TimeoutError' ? 'timeout' : e.message).slice(0, 120) };
    }
    if (modelHealth[m].ok && !found) {
      if (m !== geminiModel) { geminiCandidates = all.filter(x => x !== m); geminiModel = m; }
      found = true;
    }
    // Check every model so the app can list only the ones that currently work.
  }
  if (!found) geminiCandidates = all.slice(1);
  // Re-check often while everything is overloaded, otherwise every 30 minutes.
  probeTimer = setTimeout(probeGeminiModels, (found ? 30 : 3) * 60e3);
  probeTimer.unref();
}

const aiHits = new Map();
function aiRateOk(ip) {
  const now = Date.now();
  const arr = (aiHits.get(ip) || []).filter(t => now - t < 3600e3);
  if (arr.length >= AI_RATE) { aiHits.set(ip, arr); return false; }
  arr.push(now); aiHits.set(ip, arr);
  return true;
}

async function geminiUploadFile(f) {
  const start = await fetch(`${GEMINI_BASE}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': GEMINI_KEY, 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(f.size), 'X-Goog-Upload-Header-Content-Type': f.mime, 'content-type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: 'truthlens' } }),
  });
  const up = start.headers.get('x-goog-upload-url');
  if (!up) throw new Error('upload start failed ' + start.status);
  const res = await fetch(up, { method: 'POST', headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' }, body: fs.readFileSync(f.path) });
  let file = (await res.json()).file;
  const t0 = Date.now();
  while (file && file.state === 'PROCESSING' && Date.now() - t0 < 180e3) {
    await new Promise(r => setTimeout(r, 2500));
    file = await (await fetch(`${GEMINI_BASE}/v1beta/${file.name}`, { headers: { 'x-goog-api-key': GEMINI_KEY } })).json();
  }
  if (!file || file.state !== 'ACTIVE') throw new Error('video processing failed');
  return { fileData: { mimeType: f.mime, fileUri: file.uri } };
}


/* ------------------------------ Free AI pool (OpenAI-compatible providers) ------------------------------ */
// Free tiers are rationed and often busy. Configure several and the server fails over automatically.
// Each needs only a free account (no credit card at the time of writing; check each provider's terms).

const PROBE_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAhklEQVR4nO3XsQ3DIABFwZBpGMH7V4yQMRjBC5D62dJdiWmekCz9seb8nMy1jue/63rU/e/x9EUE1ATUBNTG3vv44Wn/+3/3X/8CAmoCagJqwx6ICagJqAmo2QM1ATUBNQE1e6AmoCagJqBmD9QE1ATUBNTsgZqAmoCagJo9UBNQE1ATULsBXPRkGdEPsZgAAAAASUVORK5CYII=';

const COMPAT_DEFS = [
  { id: 'zai', label: 'Z.ai GLM', env: 'ZAI_API_KEY', base: 'https://api.z.ai/api/paas/v4', models: ['glm-4.6v-flash'], discover: false, video: true, maxImages: 10 },
  { id: 'nvidia', label: 'NVIDIA', env: 'NVIDIA_API_KEY', base: 'https://integrate.api.nvidia.com/v1', discover: true, maxImagesTry: 12,
    want: /(vl|vision|omni|llava|multimodal|gemma-3|llama-4)/i, avoid: /(embed|retriev|rerank|ocr|parse|guard|safety|reward|clip|nv-dino|grounding|cosmos)/i,
    prefer: [/nemotron.*super.*vl/i, /nemotron.*(vl|omni)/i, /qwen.*vl/i, /llama-4-maverick/i, /llama-4-scout/i, /gemma-3-27b/i, /llama-3\.2-90b-vision/i, /mistral.*(small|medium)/i], maxImages: 8 },
  { id: 'openrouter', label: 'OpenRouter', env: 'OPENROUTER_API_KEY', base: 'https://openrouter.ai/api/v1', discover: true, freeOnly: true,
    prefer: [/qwen.*vl/i, /gemma-?[34]/i, /llama-4/i, /mistral-(small|medium)/i, /glm.*v/i, /kimi.*vl/i, /nemotron.*(vl|omni)/i], maxImages: 8 },
  { id: 'groq', label: 'Groq', env: 'GROQ_API_KEY', base: 'https://api.groq.com/openai/v1', discover: true, want: /(scout|maverick|vision|vl)/i, avoid: /(whisper|tts|guard)/i, prefer: [/maverick/i, /scout/i], maxImages: 5 },
  { id: 'cohere', label: 'Cohere', env: 'COHERE_API_KEY', base: 'https://api.cohere.ai/compatibility/v1', models: ['command-a-vision-07-2025'], discover: false, maxImages: 8 },
];

const compatProviders = COMPAT_DEFS
  .filter(d => process.env[d.env])
  .map(d => ({
    ...d,
    key: process.env[d.env],
    base: (process.env[d.id.toUpperCase() + '_BASE_URL'] || d.base).replace(/\/$/, ''),
    candidates: process.env[d.id.toUpperCase() + '_MODEL'] ? [process.env[d.id.toUpperCase() + '_MODEL']] : (d.models || []),
    model: null, ok: null, error: null, at: null, tried: {},
  }));

function compatHeaders(p) {
  const h = { 'content-type': 'application/json', authorization: 'Bearer ' + p.key };
  if (p.id === 'openrouter') { h['HTTP-Referer'] = 'https://github.com/csic018648/AI-analysis-system'; h['X-Title'] = 'TruthLens'; }
  return h;
}

async function discoverCompat(p) {
  if (!p.discover || (process.env[p.id.toUpperCase() + '_MODEL'])) return;
  try {
    const r = await fetch(p.base + '/models', { headers: compatHeaders(p), signal: AbortSignal.timeout(20000) });
    const j = await r.json();
    let list = (j.data || j.models || []);
    if (p.freeOnly) {
      list = list.filter(m => (String(m.id).endsWith(':free') || (m.pricing && Number(m.pricing.prompt) === 0 && Number(m.pricing.completion) === 0))
        && ((m.architecture?.input_modalities || []).includes('image') || /image/.test(m.architecture?.modality || '')));
    } else {
      list = list.filter(m => p.want.test(m.id) && !(p.avoid && p.avoid.test(m.id)));
    }
    const score = (id) => { const i = (p.prefer || []).findIndex(re => re.test(id)); return i < 0 ? 99 : i; };
    const ids = list.map(m => m.id).sort((a, b) => score(a) - score(b));
    p.candidates = [...new Set([...p.candidates, ...ids])].slice(0, 8);
  } catch (e) { p.error = 'model list: ' + String(e.message).slice(0, 80); }
}

function maxImagesFor(p, model) {
  if (/llama-3\.2.*vision/i.test(model)) return 1;
  return p.maxImages || 8;
}

/** Convert the Gemini-style request the app sends into an OpenAI chat request. */
function geminiToChat(body, maxImages, note) {
  const withVideo = !!note;
  const system = (body.systemInstruction?.parts || []).map(x => x.text).filter(Boolean).join('\n');
  const parts = (body.contents?.[0]?.parts || []).filter(x => x.text != null || (x.inlineData && /^image\//.test(x.inlineData.mimeType)));
  const imgIdx = parts.map((x, i) => (x.inlineData ? i : -1)).filter(i => i >= 0);
  const isMotion = (i) => /^Motion pair/.test(parts[i - 1]?.text || '');
  let keep = new Set(imgIdx);
  if (imgIdx.length > maxImages) {
    // Keep motion pairs whole (they only make sense together), then spread the remaining budget over the frames.
    const motion = imgIdx.filter(isMotion);
    const motionKept = maxImages >= 6 ? motion.slice(0, Math.min(motion.length, 4)) : [];
    const frames = imgIdx.filter(i => !isMotion(i));
    const budget = Math.max(1, maxImages - motionKept.length);
    const framesKept = frames.length > budget ? Array.from({ length: budget }, (_, k) => frames[Math.round(k * (frames.length - 1) / Math.max(1, budget - 1))]) : frames;
    keep = new Set([...framesKept, ...motionKept]);
  }
  const content = [];
  parts.forEach((x, i) => {
    if (x.inlineData) {
      if (keep.has(i)) content.push({ type: 'image_url', image_url: { url: `data:${x.inlineData.mimeType};base64,${x.inlineData.data}` } });
      return;
    }
    // Drop the "Frame N @ t" label of a dropped frame.
    const next = parts[i + 1];
    if (next && next.inlineData && !keep.has(i + 1) && /^(Frame \d+|Motion pair)/.test(x.text)) return;
    let text = x.text;
    // Only Gemini receives the full video; tell other models they only have stills.
    if (!withVideo) text = text.replace(/^The full original video \(with audio[^\n]*\n?/m, 'Only still frames of the video are attached (no audio, no motion). Judge from these stills.\n');
    content.push({ type: 'text', text });
  });
  if (imgIdx.length > keep.size) content.push({ type: 'text', text: `(${keep.size} of the ${imgIdx.length} frames are attached due to model limits.)` });
  if (note) content.push({ type: 'text', text: note });
  return { system, content };
}

async function callCompat(p, model, chat, opts = {}) {
  let r = await callCompatOnce(p, model, chat, opts);
  // Reasoning models can spend the whole budget "thinking" and return empty content:
  // retry with thinking switched off (NIM / vLLM style) and a bigger budget.
  if (!r.ok && r.empty) r = await callCompatOnce(p, model, chat, { ...opts, noThink: true, maxTokens: Math.max(2048, (opts.maxTokens || 4096) * 2) });
  return r;
}

async function callCompatOnce(p, model, chat, { json = true, timeoutMs = 150e3, maxTokens = 4096, video = null, noThink = false } = {}) {
  const content = video ? [{ type: 'video_url', video_url: { url: video } }, ...chat.content] : chat.content;
  const body = { model, messages: [...(chat.system ? [{ role: 'system', content: chat.system }] : []), { role: 'user', content }], max_tokens: maxTokens };
  if (json) body.response_format = { type: 'json_object' };
  if (p.id === 'zai') body.thinking = { type: 'disabled' };
  if (noThink) {
    body.chat_template_kwargs = { enable_thinking: false, thinking: false };
    body.messages = [{ role: 'system', content: '/no_think' + (chat.system ? '\n' + chat.system : '') }, { role: 'user', content }];
  }
  const r = await fetch(p.base + '/chat/completions', { method: 'POST', headers: compatHeaders(p), body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
    .catch(e => ({ ok: false, status: 599, json: async () => ({ error: { message: e.name === 'TimeoutError' ? 'timeout' : String(e.message) } }) }));
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = String(j?.error?.message || j?.message || j?.detail || j?.error || r.status).slice(0, 200);
    // Unknown extra parameters: retry plainly.
    if (noThink && r.status === 400) return callCompatOnce(p, model, chat, { json, timeoutMs, maxTokens, video, noThink: false });
    return { ok: false, status: r.status, msg };
  }
  const ch = j.choices?.[0];
  const m = ch?.message;
  const text = typeof m?.content === 'string' ? m.content : (m?.content || []).map(c => c.text || '').join('');
  if (!text || !text.trim()) {
    return { ok: false, status: 502, empty: true, msg: `empty response (finish=${ch?.finish_reason || '?'}${m?.reasoning_content || m?.reasoning ? ', reasoning only' : ''})` };
  }
  // Strip a leading <think>…</think> block some open models emit inline.
  return { ok: true, text: text.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, '') };
}

async function probeCompat(p) {
  p.ok = null;
  await discoverCompat(p);
  const chat = { system: '', content: [{ type: 'text', text: 'What color is in this image? Answer with one word.' }, { type: 'image_url', image_url: { url: PROBE_PNG } }] };
  for (const model of p.candidates.slice(0, 5)) {
    const r = await callCompat(p, model, chat, { json: false, timeoutMs: 60e3, maxTokens: 1024 });
    p.tried[model] = r.ok ? 'ok' : `${r.status} ${r.msg}`.slice(0, 120);
    if (!r.ok && r.status === 404) p.candidates = p.candidates.filter(x => x !== model); // not available for this account
    if (r.ok && !p.ok) { p.model = model; p.ok = true; p.error = null; }
  }
  p.at = new Date().toISOString();
  if (p.ok) return;
  p.ok = false;
  p.error = p.candidates.length ? 'no model answered' : (p.error || 'no vision model found');
}

let compatTimer = null;
async function probeAllCompat() {
  clearTimeout(compatTimer);
  await Promise.all(compatProviders.map(p => probeCompat(p).catch(() => {})));
  // Re-check broken providers every 10 minutes, healthy ones every hour.
  compatTimer = setTimeout(probeAllCompat, (compatProviders.every(p => p.ok) ? 60 : 10) * 60e3);
  compatTimer.unref();
}

/** Public URL of the video for providers that fetch it themselves (link downloads, or an uploaded video). */
async function videoUrlFor(payload) {
  const base = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL;
  if (!base) return null;
  let id = payload.fileId && files.has(payload.fileId) && /^video\//.test(files.get(payload.fileId).mime) ? payload.fileId : null;
  if (!id) {
    const part = (payload.body?.contents?.[0]?.parts || []).find(x => x.inlineData && /^video\//.test(x.inlineData.mimeType));
    if (!part) return null;
    id = crypto.randomBytes(9).toString('hex');
    const dir = path.join(TMP, id); fs.mkdirSync(dir);
    const fp = path.join(dir, 'upload.mp4');
    fs.writeFileSync(fp, Buffer.from(part.inlineData.data, 'base64'));
    files.set(id, { path: fp, mime: part.inlineData.mimeType, size: fs.statSync(fp).size, dir, name: 'upload-' + id.slice(0, 6) + '.mp4' });
    setTimeout(() => { files.delete(id); fs.rmSync(dir, { recursive: true, force: true }); }, FILE_TTL).unref();
    payload.fileId = id;
  }
  return `${base.replace(/\/$/, '')}/api/file/${await smallVideo(id)}`;
}

/** A shorter copy (first 45 s, no re-encoding: cheap on a tiny server) for providers that reject large videos. */
const smallCache = new Map();
async function smallVideo(id) {
  const f = files.get(id);
  if (!f || f.size <= 12 * 1024 * 1024) return id;
  if (smallCache.has(id)) return smallCache.get(id);
  const out = path.join(f.dir, 'clip.mp4');
  const r = await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', f.path, '-t', '45', '-c', 'copy', '-movflags', '+faststart', out], 30e3);
  if (r.code !== 0 || !fs.existsSync(out)) return id;
  const sid = crypto.randomBytes(9).toString('hex');
  files.set(sid, { path: out, mime: 'video/mp4', size: fs.statSync(out).size, dir: f.dir, name: 'clip-' + sid.slice(0, 6) + '.mp4' });
  setTimeout(() => files.delete(sid), FILE_TTL).unref();
  smallCache.set(id, sid);
  return sid;
}

async function tryCompat(p, payload) {
  let order = [...new Set([p.model, ...p.candidates].filter(Boolean))].slice(0, 3);
  const hasVid = (payload.fileId && files.has(payload.fileId)) || (payload.body?.contents?.[0]?.parts || []).some(x => x.inlineData && /^video\//.test(x.inlineData.mimeType));
  if (hasVid && !(payload.provider === p.id && payload.model)) {
    // Automatic mode with a video: prefer models that can watch it.
    const vid = p.candidates.filter(m => (p.video || /omni/i.test(m)) && p.videoOk?.[m] !== false);
    order = [...new Set([...vid.slice(0, 1), ...order])].slice(0, 3);
  }
  if (payload.provider === p.id && payload.model && p.candidates.includes(payload.model)) order = [payload.model, ...order.filter(m => m !== payload.model)];
  if (payload.only && payload.provider === p.id && payload.model) order = [payload.model];
  let last = null;
  for (const model of order) {
    let maxImg = p.imgLimit?.[model] || Math.max(maxImagesFor(p, model), p.maxImagesTry || 0);
    let chat = geminiToChat(payload.body, maxImg);
    let video = null;
    const canVideo = (p.video || /omni/i.test(model)) && p.videoOk?.[model] !== false;
    if (canVideo) video = await videoUrlFor(payload);
    // With the video attached, two stills are plenty (more can trip the provider's input screening).
    const vchat = video ? geminiToChat(payload.body, 2, 'The full video is attached as well; watch it.') : chat;
    let r = await callCompat(p, model, vchat, { video, maxTokens: p.id === 'nvidia' ? 8192 : 4096 });
    if (r.ok && video) chat = vchat;
    if (video) {
      // Only give up on video for a model after two rejections (one can be a size/content issue of that clip).
      p.videoFails = { ...(p.videoFails || {}), [model]: r.ok ? 0 : ((p.videoFails?.[model] || 0) + (r.status >= 400 && r.status < 500 ? 1 : 0)) };
      p.videoOk = { ...(p.videoOk || {}), [model]: r.ok ? true : (p.videoFails[model] >= 2 ? false : p.videoOk?.[model]) };
    }
    if (video && !r.ok) p.videoErr = { ...(p.videoErr || {}), [model]: `${r.status} ${r.msg}`.slice(0, 300) };
    if (!r.ok && video && r.status >= 400 && r.status < 500) { video = null; r = await callCompat(p, model, chat, { maxTokens: p.id === 'nvidia' ? 8192 : 4096 }); }
    if (!r.ok && r.status === 400 && /response_format|json/i.test(r.msg)) r = await callCompat(p, model, chat, { json: false });
    // Too many images for this model: halve until it accepts (remembered per model).
    // (NVIDIA reports too many images as "input rejected by content safety screening".)
    while (!r.ok && [400, 413, 422].includes(r.status) && /image|too (many|large)|limit|exceed|payload|safety|screening|rejected/i.test(r.msg) && maxImg > 1) {
      maxImg = Math.max(1, Math.floor(maxImg / 2));
      p.imgLimit = { ...(p.imgLimit || {}), [model]: maxImg };
      chat = geminiToChat(payload.body, maxImg);
      r = await callCompat(p, model, chat, { maxTokens: p.id === 'nvidia' ? 8192 : 4096 });
    }
    p.tried[model] = r.ok ? 'ok' : `${r.status} ${r.msg}`.slice(0, 120); // keeps the app's model list current
    if (r.ok) {
      p.ok = true; p.error = null;
      return { candidates: [{ content: { parts: [{ text: r.text }] }, finishReason: 'STOP' }], _truthlens: { model: `${p.label} · ${model}`, provider: p.id, nativeVideo: !!video, images: chat.content.filter(c => c.type === 'image_url').length } };
    }
    const err = { provider: p.id, model, status: r.status, msg: r.msg };
    if (!last || last.status === 404) last = err; // keep the first meaningful error
    if (r.status === 404) p.candidates = p.candidates.filter(x => x !== model); // not available for this account
    if ([401, 403].includes(r.status)) { p.ok = false; p.error = `${r.status} ${r.msg}`; break; }
  }
  throw Object.assign(new Error('compat failed'), { last });
}

function geminiUsable() { return !!GEMINI_KEY && (Object.values(modelHealth).some(h => h.ok) || !Object.keys(modelHealth).length); }

/** Built-in AI: Gemini (can watch the video) first when it works, then the free pool. */
async function builtinAI(payload) {
  const errors = [];
  const order = [];
  if (geminiUsable()) order.push('gemini');
  for (const p of compatProviders.filter(x => x.ok !== false)) order.push(p);
  for (const p of compatProviders.filter(x => x.ok === false)) order.push(p); // last resort: maybe recovered
  if (GEMINI_KEY && !geminiUsable()) order.push('gemini');
  if (!order.length) throw httpError(503, 'AI_DISABLED');
  // Optional: ask for a specific provider first (used for diagnostics).
  if (payload.provider) {
    const want = payload.provider === 'gemini' ? 'gemini' : compatProviders.find(x => x.id === payload.provider);
    if (want) { order.splice(order.indexOf(want), 1); order.unshift(want); }
    if (want && payload.only) order.splice(1); // diagnostics: this provider/model only, no fallback
  }
  for (const p of order) {
    try {
      const out = p === 'gemini' ? await builtinGemini(JSON.parse(JSON.stringify(payload))) : await tryCompat(p, payload);
      if (errors.length) out._truthlens.skipped = errors.map(e => `${e.provider}${e.model ? '/' + e.model : ''}: ${e.status} ${String(e.msg).slice(0, 160)}`);
      return out;
    } catch (e) {
      if (e.code === 'BAD_REQUEST' && p === 'gemini' && !compatProviders.length) throw e;
      errors.push(e.last || { provider: 'gemini', status: e.status === 429 ? 429 : 503, msg: `${e.code}: ${e.detail || ''}` });
    }
  }
  const main = errors.find(e => e.status === 429) ? errors.find(e => e.status !== 429 && e.status !== 404) || errors[0] : errors[0];
  const code = errors.every(e => e.status === 429) ? 'AI_QUOTA' : errors.some(e => e.status === 599) && errors.every(e => [599, 503, 429].includes(e.status)) ? 'AI_BUSY' : 'AI_BUSY';
  throw httpError(502, code, errors.map(e => `${e.provider}${e.model ? '/' + e.model : ''}: ${e.status} ${String(e.msg).slice(0, 80)}`).join(' | ').slice(0, 600));
}

function statusOf(err) {
  if (!err) return 'untested';
  if (/^ok$/.test(err)) return 'ok';
  if (/^404/.test(err)) return 'unavailable';
  if (/^429/.test(err)) return 'quota';
  if (/^(503|599|500)|timeout|empty/i.test(err)) return 'busy';
  return 'error';
}

/** Models the user can pick for the built-in AI, with live status and what each can see. */
function aiChoices() {
  const out = [];
  if (GEMINI_KEY) {
    for (const m of [...new Set([geminiModel, ...geminiCandidates])]) {
      const h = modelHealth[m];
      const st = h ? (h.ok ? 'ok' : statusOf(h.error)) : 'untested';
      if (st === 'unavailable') continue;
      out.push({ provider: 'gemini', model: m, label: geminiCatalog.find(c => c.name === m)?.display || m, video: true, audio: true, status: st });
    }
  }
  for (const p of compatProviders) {
    for (const m of p.candidates) {
      const tr = p.tried[m];
      const st = m === p.model && p.ok ? 'ok' : statusOf(tr);
      if (st === 'unavailable') continue;
      out.push({ provider: p.id, model: m, label: `${p.label} · ${m}`, videoErr: p.videoErr?.[m], video: p.videoOk?.[m] === true ? true : ((p.video || /omni/i.test(m)) && p.videoOk?.[m] !== false ? 'maybe' : false), audio: false, status: st, maxImages: p.imgLimit?.[m] || Math.max(maxImagesFor(p, m), p.maxImagesTry || 0) });
    }
  }
  return out;
}

function aiStatus() {
  const providers = {};
  if (GEMINI_KEY) providers.gemini = { ok: geminiUsable(), model: geminiModel, video: true };
  for (const p of compatProviders) providers[p.id] = { ok: p.ok, model: p.model, error: p.error || undefined, at: p.at, tried: p.tried, candidates: p.candidates };
  const firstOk = (GEMINI_KEY && geminiUsable()) ? geminiModel : (compatProviders.find(p => p.ok)?.label ? `${compatProviders.find(p => p.ok).label} · ${compatProviders.find(p => p.ok).model}` : geminiModel);
  return { firstOk, providers, available: Object.values(providers).some(x => x.ok !== false) };
}

/** Keep at most `max` evenly spaced still frames (and drop motion pairs): Gemini already watches the video. */
function trimStills(parts, max) {
  const isImg = (x) => x.inlineData && /^image\//.test(x.inlineData.mimeType);
  const labelOf = (i) => (parts[i - 1] && parts[i - 1].text != null ? parts[i - 1].text : '');
  const frameIdx = parts.map((x, i) => (isImg(x) && /^Frame \d+/.test(labelOf(i)) ? i : -1)).filter(i => i >= 0);
  const keep = new Set(frameIdx.length > max ? Array.from({ length: max }, (_, k) => frameIdx[Math.round(k * (frameIdx.length - 1) / (max - 1))]) : frameIdx);
  const drop = new Set();
  parts.forEach((x, i) => { if (isImg(x) && !keep.has(i)) { drop.add(i); if (parts[i - 1] && parts[i - 1].text != null && /^(Frame|Motion pair)/.test(parts[i - 1].text)) drop.add(i - 1); } });
  return parts.filter((_, i) => !drop.has(i));
}

/** Forward a Gemini generateContent body with the server's key. Optionally attaches a downloaded file. */
async function builtinGemini(payload) {
  const body = payload.body;
  if (!body || !Array.isArray(body.contents) || !body.contents.length) throw httpError(400, 'BAD_REQUEST');
  // Only allow plain content generation (+ Google Search grounding / URL context).
  const allowedTools = new Set(['google_search', 'url_context']);
  if (body.tools && !body.tools.every(tl => Object.keys(tl).every(k => allowedTools.has(k)))) throw httpError(400, 'BAD_REQUEST');
  const clean = { contents: body.contents, systemInstruction: body.systemInstruction, generationConfig: { ...(body.generationConfig || {}) }, tools: body.tools };
  // Low media resolution uses ~1/4 of the tokens per video frame / image; enough to spot generation artifacts.
  if (!lowResUnsupported && !clean.generationConfig.mediaResolution) clean.generationConfig.mediaResolution = 'MEDIA_RESOLUTION_LOW';
  let nativeVideo = false;
  // The app may already have attached the video (local uploads) or a YouTube URL.
  const hasVideo = (clean.contents[0].parts || []).some(x => (x.inlineData && /^video\//.test(x.inlineData.mimeType)) || x.fileData);
  if (hasVideo) { nativeVideo = true; clean.contents[0].parts = trimStills(clean.contents[0].parts, 6); }
  if (!hasVideo && payload.fileId && files.has(payload.fileId)) {
    const f = files.get(payload.fileId);
    if (/^video\//.test(f.mime)) {
      try {
        const part = f.size <= 14 * 1024 * 1024
          ? { inlineData: { mimeType: f.mime, data: fs.readFileSync(f.path).toString('base64') } }
          : await geminiUploadFile(f);
        clean.contents[0].parts = [part, ...trimStills(clean.contents[0].parts || [], 6)];
        nativeVideo = true;
      } catch { /* frames only */ }
    }
  }
  // Try the model that last answered, then other models. Transient errors (busy / quota / timeout)
  // are retried with backoff; models Google reports as gone (404) are remembered and skipped.
  const usable = (m) => !(modelHealth[m] && /^404/.test(modelHealth[m].error || ''));
  const okFirst = [geminiModel, ...geminiCandidates].filter(usable)
    .sort((a, b) => (modelHealth[b]?.ok ? 1 : 0) - (modelHealth[a]?.ok ? 1 : 0));
  // With other free providers configured, give up on Gemini sooner and let the pool answer.
  const poolExists = compatProviders.length > 0;
  let models = [...new Set(okFirst)].slice(0, poolExists ? 3 : 6);
  if (payload.model && (geminiCatalog.some(m => m.name === payload.model) || payload.model === geminiModel)) models = [payload.model, ...models.filter(m => m !== payload.model)];
  if (payload.only && payload.model) models = [payload.model];
  let payloadJson = JSON.stringify(clean);
  const errors = [];
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const tries = modelHealth[model]?.ok ? (poolExists ? 2 : 3) : 1; // keep trying a model that is known to work
    for (let attempt = 0; attempt < tries; attempt++) {
      const r = await fetch(`${GEMINI_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_KEY }, body: payloadJson, signal: AbortSignal.timeout(poolExists ? 100e3 : 240e3),
      }).catch(e => ({ ok: false, status: 599, json: async () => ({ error: { message: e.name === 'TimeoutError' ? 'timeout' : String(e.message) } }) }));
      const j = await r.json().catch(() => ({}));
      if (r.ok) {
        modelHealth[model] = { ...(modelHealth[model] || {}), ok: true, at: new Date().toISOString(), error: undefined };
        if (model !== geminiModel) { geminiCandidates = [geminiModel, ...geminiCandidates].filter(x => x !== model); geminiModel = model; }
        j._truthlens = { model, nativeVideo, images: (clean.contents[0].parts || []).filter(x => x.inlineData && /^image\//.test(x.inlineData.mimeType)).length };
        return j;
      }
      const msg = (j?.error?.message || '').slice(0, 200);
      if (r.status === 400 && /media_?resolution/i.test(msg) && clean.generationConfig.mediaResolution) {
        lowResUnsupported = true; delete clean.generationConfig.mediaResolution; payloadJson = JSON.stringify(clean); attempt--; continue;
      }
      errors.push({ model, status: r.status, msg });
      if ([429, 503, 500, 599].includes(r.status)) modelHealth[model] = { ok: false, at: new Date().toISOString(), error: `${r.status} ${msg}` };
      if (r.status === 404) { modelHealth[model] = { ok: false, at: new Date().toISOString(), error: `404 ${msg}` }; break; }
      if (r.status === 400 || r.status === 401 || r.status === 403) break; // not transient
      if (attempt < tries - 1) await new Promise(res => setTimeout(res, 4000 * (attempt + 1)));
    }
    const lastErr = errors[errors.length - 1];
    if (lastErr && [401, 403].includes(lastErr.status)) break;
    if (lastErr && lastErr.status === 400 && !/model|not found|not supported/i.test(lastErr.msg)) break;
  }
  // Report the most meaningful error (not a "model not available" from a last-resort fallback).
  const main = errors.find(e => e.status !== 404) || errors[0] || { status: 503, msg: 'no model available' };
  const all404 = errors.length && errors.every(e => e.status === 404);
  const code = all404 ? 'AI_NO_MODEL' : main.status === 429 ? 'AI_QUOTA' : main.status === 400 ? 'BAD_REQUEST' : [401, 403].includes(main.status) ? 'AI_KEY_INVALID' : main.status === 599 ? 'AI_TIMEOUT' : 'AI_BUSY';
  throw httpError(main.status === 429 ? 429 : 502, code, `${main.model ? main.model + ': ' : ''}${main.msg}`.slice(0, 300));
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > limit) { reject(httpError(413, 'BODY_TOO_LARGE')); req.destroy(); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function tokenOk(req) {
  if (!TOKEN) return true;
  const got = Buffer.from(String(req.headers['x-truthlens-token'] || ''));
  const want = Buffer.from(TOKEN);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

async function handleApi(req, res, p) {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (p === 'api/health') {
    return sendJson(res, 200, {
      ok: true, service: 'truthlens-fetcher', version: VERSION, ytdlp: ytdlpVersion, tokenRequired: !!TOKEN,
      ai: (GEMINI_KEY || compatProviders.length) ? (() => {
        const st = aiStatus();
        return { provider: 'pool', model: st.firstOk, available: st.available, providers: st.providers, choices: aiChoices(), fallbacks: geminiCandidates, models: modelHealth, catalog: geminiCatalog };
      })() : null,
    });
  }
  if (p === 'api/ai' && req.method === 'POST') {
    if (!tokenOk(req)) return sendJson(res, 401, { error: 'BAD_TOKEN' });
    if (!GEMINI_KEY && !compatProviders.length) return sendJson(res, 503, { error: 'AI_DISABLED' });
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!aiRateOk(ip)) return sendJson(res, 429, { error: 'RATE_LIMIT' });
    try {
      const payload = JSON.parse(await readBody(req, 40 * 1024 * 1024) || '{}');
      return sendJson(res, 200, await builtinAI(payload));
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.code || 'AI_ERROR', detail: e.detail || String(e.message).slice(0, 200) });
    }
  }
  if (p === 'api/fetch' && req.method === 'POST') {
    if (!tokenOk(req)) return sendJson(res, 401, { error: 'BAD_TOKEN' });
    if (!ytdlpVersion) return sendJson(res, 503, { error: 'YTDLP_MISSING' });
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!rateOk(ip)) return sendJson(res, 429, { error: 'RATE_LIMIT' });
    if (active >= MAX_ACTIVE) return sendJson(res, 429, { error: 'BUSY' });
    active++;
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const out = await downloadLink(String(body.url || ''));
      return sendJson(res, 200, out);
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.code || 'SERVER_ERROR', detail: e.detail || (e.status ? undefined : String(e.message)), info: e.info });
    } finally { active--; }
  }
  const m = p.match(/^api\/file\/([a-f0-9]{18})$/);
  if (m && req.method === 'GET') {
    if (!tokenOk(req)) return sendJson(res, 401, { error: 'BAD_TOKEN' });
    const f = files.get(m[1]);
    if (!f || !fs.existsSync(f.path)) return sendJson(res, 404, { error: 'EXPIRED' });
    res.writeHead(200, { 'content-type': f.mime, 'content-length': f.size, 'cache-control': 'no-store', 'content-disposition': `inline; filename="${f.name}"` });
    return fs.createReadStream(f.path).pipe(res);
  }
  return sendJson(res, 404, { error: 'NOT_FOUND' });
}

const server = http.createServer(async (req, res) => {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, ''); } catch { res.writeHead(400); return res.end(); }
  if (p.startsWith('api/')) {
    try { return await handleApi(req, res, p); } catch (e) { return sendJson(res, 500, { error: 'SERVER_ERROR' }); }
  }
  if (p === '') p = 'index.html';
  if (req.method === 'POST' && p === 'share-target') { res.writeHead(303, { Location: './' }); return res.end(); }
  const allowed = PUBLIC.has(p) || PUBLIC_DIRS.some(d => p.startsWith(d));
  const file = path.normalize(path.join(ROOT, p));
  if (!allowed || !file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found');
  }
  res.writeHead(200, {
    'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  fs.createReadStream(file).pipe(res);
});

probeAllCompat();
Promise.all([checkYtdlp(), pickGeminiModel()]).then(([v]) => {
  ytdlpVersion = v;
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n  TruthLens is running:\n`);
    console.log(`  ➜ This computer:  http://localhost:${PORT}/`);
    for (const ifs of Object.values(os.networkInterfaces())) {
      for (const i of ifs || []) if (i.family === 'IPv4' && !i.internal) console.log(`  ➜ Phone / LAN:    http://${i.address}:${PORT}/`);
    }
    console.log(v ? `\n  🔗 Link downloader: ON (yt-dlp ${v})` : `\n  🔗 Link downloader: OFF — install yt-dlp to analyze social-media links (pip install yt-dlp)`);
    if (TOKEN) console.log('  🔒 API token required');
    const pool = [GEMINI_KEY ? 'Gemini' : '', ...compatProviders.map(p => p.label)].filter(Boolean);
    console.log(pool.length ? `  🤖 Built-in AI: ON (${pool.join(' → ')})` : '  🤖 Built-in AI: OFF — set GEMINI_API_KEY / NVIDIA_API_KEY / OPENROUTER_API_KEY / ZAI_API_KEY to give users AI analysis without their own key');
    console.log('');
  });
});

process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
