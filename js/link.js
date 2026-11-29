// Social-media / web link handling.

export const PLATFORMS = [
  { id: 'youtube', name: 'YouTube', icon: '▶️', re: /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i },
  { id: 'tiktok', name: 'TikTok', icon: '🎵', re: /(^|\.)tiktok\.com$/i },
  { id: 'douyin', name: '抖音 Douyin', icon: '🎵', re: /(^|\.)(douyin\.com|iesdouyin\.com)$/i },
  { id: 'instagram', name: 'Instagram', icon: '📸', re: /(^|\.)(instagram\.com|instagr\.am)$/i },
  { id: 'facebook', name: 'Facebook', icon: '📘', re: /(^|\.)(facebook\.com|fb\.watch|fb\.com)$/i },
  { id: 'x', name: 'X / Twitter', icon: '✖️', re: /(^|\.)(x\.com|twitter\.com|t\.co)$/i },
  { id: 'threads', name: 'Threads', icon: '🧵', re: /(^|\.)(threads\.net|threads\.com)$/i },
  { id: 'bilibili', name: 'Bilibili', icon: '📺', re: /(^|\.)(bilibili\.com|b23\.tv)$/i },
  { id: 'xiaohongshu', name: '小紅書', icon: '📕', re: /(^|\.)(xiaohongshu\.com|xhslink\.com)$/i },
  { id: 'weibo', name: '微博', icon: '🟠', re: /(^|\.)(weibo\.com|weibo\.cn)$/i },
  { id: 'kuaishou', name: '快手', icon: '⚡', re: /(^|\.)(kuaishou\.com|gifshow\.com)$/i },
  { id: 'reddit', name: 'Reddit', icon: '👽', re: /(^|\.)(reddit\.com|redd\.it)$/i },
  { id: 'vimeo', name: 'Vimeo', icon: '🎞', re: /(^|\.)vimeo\.com$/i },
  { id: 'line', name: 'LINE', icon: '💬', re: /(^|\.)(line\.me|linevoom\.line\.me)$/i },
  { id: 'dailymotion', name: 'Dailymotion', icon: '🎞', re: /(^|\.)(dailymotion\.com|dai\.ly)$/i },
  { id: 'pinterest', name: 'Pinterest', icon: '📌', re: /(^|\.)(pinterest\.\w+|pin\.it)$/i },
  { id: 'snapchat', name: 'Snapchat', icon: '👻', re: /(^|\.)snapchat\.com$/i },
  { id: 'linkedin', name: 'LinkedIn', icon: '💼', re: /(^|\.)linkedin\.com$/i },
];

export function extractUrl(text) {
  if (!text) return null;
  const m = String(text).match(/https?:\/\/[^\s<>"'，。、）)】\]]+/i);
  if (m) return m[0].replace(/[.,;:!?]+$/, '');
  // Bare domains like "vm.tiktok.com/ZMabc/" (some apps share without scheme)
  const b = String(text).match(/\b(?:[a-z0-9-]+\.)+(?:com|net|tv|me|be|it|co|ly|watch)\/[^\s<>"']+/i);
  return b ? 'https://' + b[0] : null;
}

export function platformOf(url) {
  try {
    const h = new URL(url).hostname;
    return PLATFORMS.find(p => p.re.test(h)) || { id: 'web', name: new URL(url).hostname.replace(/^www\./, ''), icon: '🌐' };
  } catch { return null; }
}

export function youtubeId(url) {
  try {
    const u = new URL(url);
    if (/youtu\.be$/i.test(u.hostname)) return u.pathname.slice(1).split('/')[0] || null;
    if (/youtube/i.test(u.hostname)) {
      if (u.searchParams.get('v')) return u.searchParams.get('v');
      const m = u.pathname.match(/\/(shorts|embed|live|v)\/([\w-]{6,})/);
      if (m) return m[2];
    }
  } catch { /* ignore */ }
  return null;
}

export const isDirectMedia = (url) => /\.(mp4|mov|m4v|webm|mkv|jpe?g|png|webp|gif|avif)(\?|#|$)/i.test(url);

function normBase(b) { return b ? (b.endsWith('/') ? b : b + '/') : ''; }

export class LinkError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

/** Check a downloader service. Returns its health JSON or throws. */
export async function fetcherHealth(base, token, timeoutMs = 60000) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(normBase(base) + 'api/health', { headers: token ? { 'x-truthlens-token': token } : {}, signal: ctl.signal, cache: 'no-store' });
    if (!res.ok) throw new LinkError('FETCHER_DOWN', String(res.status));
    const j = await res.json();
    if (!j.ok || j.service !== 'truthlens-fetcher') throw new LinkError('FETCHER_DOWN', 'not a TruthLens service');
    return j;
  } catch (e) {
    if (e instanceof LinkError) throw e;
    throw new LinkError('FETCHER_DOWN', e.name === 'AbortError' ? 'timeout' : e.message);
  } finally { clearTimeout(to); }
}

/** Download a social-media post's video through the TruthLens downloader service. */
export async function fetchViaService(base, token, url, signal) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-truthlens-token'] = token;
  let res;
  try {
    res = await fetch(normBase(base) + 'api/fetch', { method: 'POST', headers, body: JSON.stringify({ url }), signal });
  } catch (e) {
    if (e.name === 'AbortError') throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
    throw new LinkError('FETCHER_DOWN', e.message);
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new LinkError(j.error || 'DOWNLOAD_FAILED', j.detail); e.info = j.info || null; throw e; }
  const fr = await fetch(new URL(j.fileUrl, normBase(base)).href, { headers: token ? { 'x-truthlens-token': token } : {}, signal });
  if (!fr.ok) throw new LinkError('DOWNLOAD_FAILED', 'file ' + fr.status);
  const blob = await fr.blob();
  const file = new File([blob], j.name || 'video.mp4', { type: j.mime || blob.type });
  return { file, info: j.info || {}, kind: j.kind, coverOnly: !!j.coverOnly, fallbackFrom: j.fallbackFrom || null, fileId: j.fileId || null };
}

/** Try to download a direct media URL from the browser (works only if the host allows CORS). */
export async function fetchDirect(url, signal) {
  const res = await fetch(url, { signal, mode: 'cors' });
  if (!res.ok) throw new LinkError('DOWNLOAD_FAILED', String(res.status));
  const blob = await res.blob();
  if (!/^(video|image)\//.test(blob.type) && !isDirectMedia(url)) throw new LinkError('NO_VIDEO');
  const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'media');
  return new File([blob], name, { type: blob.type });
}

/** YouTube thumbnail as a data URL (best effort). */
export async function youtubeThumb(id) {
  for (const q of ['maxresdefault', 'hqdefault']) {
    try {
      const res = await fetch(`https://i.ytimg.com/vi/${id}/${q}.jpg`, { mode: 'cors' });
      if (!res.ok) continue;
      const bmp = await createImageBitmap(await res.blob());
      if (bmp.width < 200) continue; // placeholder image
      const c = document.createElement('canvas');
      c.width = bmp.width; c.height = bmp.height;
      c.getContext('2d').drawImage(bmp, 0, 0);
      return { dataUrl: c.toDataURL('image/jpeg', 0.9), thumb: c.toDataURL('image/jpeg', 0.75), w: c.width, h: c.height };
    } catch { /* try next */ }
  }
  return null;
}

export function canonicalYoutube(id) { return `https://www.youtube.com/watch?v=${id}`; }
