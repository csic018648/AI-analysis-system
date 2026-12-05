// Bring-your-own-key AI providers. All requests go directly from the
// browser to the provider; keys never leave the user's device otherwise.

import { parseJsonLoose } from './prompt.js';

export const PROVIDERS = {
  builtin: {
    name: 'TruthLens AI',
    vendor: 'Gemini',
    icon: '✨',
    defaultModel: '',
    models: [],
    keyUrl: '',
    search: true,
    nativeVideo: true,
    builtin: true,
  },
  // Second built-in slot: used when two recommended models are cross-checked.
  builtin2: {
    name: 'TruthLens AI',
    vendor: 'Gemini',
    icon: '✨',
    defaultModel: '',
    models: [],
    keyUrl: '',
    search: true,
    nativeVideo: true,
    builtin: true,
  },
  claude: {
    name: 'Claude',
    vendor: 'Anthropic',
    icon: '🟠',
    defaultModel: 'claude-opus-5-5',
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyPlaceholder: 'sk-ant-...',
    search: true,
    nativeVideo: false,
  },
  gemini: {
    name: 'Gemini',
    vendor: 'Google',
    icon: '🔷',
    defaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-3-pro-preview'],
    keyUrl: 'https://aistudio.google.com/apikey',
    keyPlaceholder: 'AIza...',
    search: true,
    nativeVideo: true,
  },
  openai: {
    name: 'ChatGPT',
    vendor: 'OpenAI',
    icon: '🟢',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini', 'gpt-4.1', 'gpt-4o'],
    keyUrl: 'https://platform.openai.com/api-keys',
    keyPlaceholder: 'sk-...',
    search: false,
    nativeVideo: false,
  },
  custom: {
    name: 'OpenAI-compatible',
    vendor: 'OpenRouter / xAI Grok / Ollama / LM Studio …',
    icon: '🧩',
    defaultModel: '',
    models: [],
    keyUrl: 'https://openrouter.ai/keys',
    keyPlaceholder: 'sk-or-... (optional for local)',
    search: false,
    nativeVideo: false,
    needsBaseUrl: true,
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
  },
};

export class ProviderError extends Error {
  constructor(code, message, status) { super(message || code); this.code = code; this.status = status; }
}

const b64 = (dataUrl) => dataUrl.slice(dataUrl.indexOf(',') + 1);

async function readError(res) {
  let msg = `${res.status} ${res.statusText}`;
  try {
    const txt = await res.text();
    try {
      const j = JSON.parse(txt);
      msg = j?.error?.message || j?.message || j?.error?.status || (typeof j?.error === 'string' ? [j.error, j.detail].filter(Boolean).join(': ') : '') || txt.slice(0, 400);
    } catch { msg = txt.slice(0, 400) || msg; }
  } catch { /* ignore */ }
  const code = res.status === 401 || res.status === 403 ? 'AUTH'
    : res.status === 404 ? 'NOT_FOUND'
      : res.status === 429 ? 'RATE_LIMIT'
        : res.status === 413 ? 'TOO_LARGE'
          : res.status >= 500 ? 'SERVER' : 'BAD_REQUEST';
  return new ProviderError(code, msg, res.status);
}

async function doFetch(url, opts) {
  let res;
  try {
    res = await fetch(url, opts);
  } catch (e) {
    if (e.name === 'AbortError') throw new ProviderError('ABORTED', 'aborted');
    throw new ProviderError('NETWORK', e.message || 'network error');
  }
  if (!res.ok) throw await readError(res);
  return res.json();
}

/** Try request variants in order; move to the next only on 400-type errors. */
async function withFallbacks(variants) {
  let firstErr;
  for (const v of variants) {
    try { return await v(); } catch (e) {
      if (!firstErr) firstErr = e;
      if (!(e instanceof ProviderError) || e.code !== 'BAD_REQUEST') throw e;
    }
  }
  throw firstErr;
}

/* ------------------------------ Claude ------------------------------ */

function claudeHeaders(cfg, beta) {
  const h = {
    'content-type': 'application/json',
    'x-api-key': cfg.key,
    'anthropic-version': '2026-10-21',
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (beta) h['anthropic-beta'] = beta;
  return h;
}

const claudeSupportsFallback = (m) => /claude-(opus-5|sonnet-5-5|fable-5|mythos-5)/.test(m);

async function callClaude(cfg, req, signal) {
  const base = (cfg.baseUrl || 'https://api.anthropic.com').replace(/\/$/, '');
  const model = cfg.model || PROVIDERS.claude.defaultModel;
  const content = [];
  for (const im of req.images) {
    if (im.label) content.push({ type: 'text', text: im.label });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64(im.dataUrl) } });
  }
  content.push({ type: 'text', text: req.user });

  const build = ({ fallback, structured, effort, fetch: useFetch }) => {
    const body = { model, max_tokens: 16000, system: req.system, messages: [{ role: 'user', content }] };
    if (structured || effort) {
      body.output_config = {};
      if (effort) body.output_config.effort = 'high';
      if (structured) body.output_config.format = { type: 'json_schema', schema: req.schema };
    }
    if (fallback) body.fallbacks = 'default';
    if (req.search) {
      body.tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: 6 }];
      if (useFetch) body.tools.push({ type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 3 });
    }
    return body;
  };

  const run = async (opts) => {
    const body = build(opts);
    const headers = claudeHeaders(cfg, opts.fallback ? 'server-side-fallback-2026-07-01' : null);
    let data;
    for (let turn = 0; turn < 5; turn++) {
      data = await doFetch(base + '/v1/messages', { method: 'POST', headers, body: JSON.stringify(body), signal });
      if (data.stop_reason === 'pause_turn') {
        body.messages = [...body.messages, { role: 'assistant', content: data.content }];
        continue;
      }
      break;
    }
    return data;
  };

  const fb = claudeSupportsFallback(model);
  const data = await withFallbacks([
    () => run({ fallback: fb, structured: true, effort: true, fetch: true }),
    () => run({ fallback: false, structured: true, effort: true, fetch: false }),
    () => run({ fallback: false, structured: false, effort: false, fetch: false }),
  ]);
  if (data.stop_reason === 'refusal') {
    throw new ProviderError('REFUSAL', data.stop_details?.explanation || data.stop_details?.category || 'refusal');
  }
  const texts = (data.content || []).filter(b => b.type === 'text').map(b => b.text);
  const sources = [];
  for (const b of data.content || []) {
    if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) for (const r of b.content) if (r.url) sources.push(r.url);
  }
  const parsed = parseFromTexts(texts);
  return { json: parsed, model: data.model || model, usage: data.usage, sources };
}

function parseFromTexts(texts) {
  try { return parseJsonLoose(texts.join('')); } catch { /* try blocks individually */ }
  for (let i = texts.length - 1; i >= 0; i--) {
    try { return parseJsonLoose(texts[i]); } catch { /* continue */ }
  }
  throw new ProviderError('INVALID_JSON', (texts.join('') || '').slice(0, 300));
}

/* ------------------------------ Gemini ------------------------------ */

const GEMINI_BASE = 'https://generativelanguage.googleapis.com';
const GEMINI_INLINE_MAX = 14 * 1024 * 1024;

function geminiModel(m) { return (m || PROVIDERS.gemini.defaultModel).replace(/^models\//, ''); }

async function geminiUpload(file, key, signal, onStatus) {
  const mime = file.type || 'video/mp4';
  let start;
  try {
    start = await fetch(`${GEMINI_BASE}/upload/v1beta/files`, {
      method: 'POST', signal,
      headers: {
        'x-goog-api-key': key,
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(file.size),
        'X-Goog-Upload-Header-Content-Type': mime,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ file: { display_name: 'truthlens-' + Date.now() } }),
    });
  } catch (e) { throw new ProviderError('NETWORK', e.message); }
  if (!start.ok) throw await readError(start);
  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!uploadUrl) throw new ProviderError('UPLOAD', 'no upload url');
  onStatus && onStatus('uploading');
  const up = await doFetch(uploadUrl, {
    method: 'POST', signal,
    headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
    body: file,
  });
  let f = up.file;
  const t0 = Date.now();
  while (f && f.state === 'PROCESSING') {
    if (Date.now() - t0 > 5 * 60 * 1000) throw new ProviderError('UPLOAD', 'processing timeout');
    onStatus && onStatus('processing');
    await new Promise(r => setTimeout(r, 2500));
    f = await doFetch(`${GEMINI_BASE}/v1beta/${f.name}`, { headers: { 'x-goog-api-key': key }, signal });
  }
  if (!f || f.state === 'FAILED') throw new ProviderError('UPLOAD', 'video processing failed');
  return f;
}

async function callGemini(cfg, req, signal) {
  const model = geminiModel(cfg.model);
  const proxy = cfg.proxy; // built-in AI: the TruthLens server adds its own key
  const parts = [];
  let usedNative = false;
  let nativeNote = '';
  if (proxy && proxy.fileId && req.videoFile) {
    usedNative = true; // the server attaches the video it downloaded
  } else if (proxy && req.videoFile && req.videoFile.size > GEMINI_INLINE_MAX) {
    nativeNote = 'video too large for built-in AI upload; frames used';
  } else if (req.videoFile) {
    try {
      if (req.videoFile.size <= GEMINI_INLINE_MAX) {
        const { fileToBase64 } = await import('./media.js');
        parts.push({ inlineData: { mimeType: req.videoFile.type || 'video/mp4', data: await fileToBase64(req.videoFile) } });
      } else {
        const f = await geminiUpload(req.videoFile, cfg.key, signal, req.onStatus);
        parts.push({ fileData: { mimeType: f.mimeType || req.videoFile.type, fileUri: f.uri } });
      }
      usedNative = true;
    } catch (e) {
      if (e.code === 'ABORTED' || e.code === 'AUTH') throw e;
      nativeNote = 'native video upload failed: ' + e.message;
    }
  }
  if (req.videoUrl) {
    // Public YouTube videos can be analyzed by Gemini directly from the URL.
    parts.push({ fileData: { fileUri: req.videoUrl } });
    usedNative = true;
  }
  for (const im of req.images) {
    if (im.label) parts.push({ text: im.label });
    parts.push({ inlineData: { mimeType: 'image/jpeg', data: b64(im.dataUrl) } });
  }
  parts.push({ text: usedNative ? req.userNative || req.user : req.user });

  const run = async (jsonMode, urlContext) => {
    const body = {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: [{ role: 'user', parts }],
      generationConfig: {},
    };
    if (jsonMode && !req.search) body.generationConfig.responseMimeType = 'application/json';
    if (req.search) body.tools = urlContext ? [{ google_search: {} }, { url_context: {} }] : [{ google_search: {} }];
    if (proxy) {
      const headers = { 'content-type': 'application/json' };
      if (proxy.token) headers['x-truthlens-token'] = proxy.token;
      return doFetch(proxy.base.replace(/\/?$/, '/') + 'api/ai', {
        method: 'POST', signal, headers,
        body: JSON.stringify({ body, fileId: proxy.fileId || undefined, provider: proxy.provider || undefined, model: proxy.model || undefined, only: proxy.only || undefined }),
      });
    }
    return doFetch(`${GEMINI_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.key },
      body: JSON.stringify(body),
    });
  };
  const data = await withFallbacks([() => run(true, true), () => run(false, true), () => run(false, false)]);
  const cand = data.candidates?.[0];
  if (!cand) throw new ProviderError('REFUSAL', data.promptFeedback?.blockReason || 'no candidates');
  if (['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'RECITATION'].includes(cand.finishReason) && !cand.content) {
    throw new ProviderError('REFUSAL', cand.finishReason);
  }
  const texts = (cand.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text);
  const sources = (cand.groundingMetadata?.groundingChunks || []).map(c => c.web?.uri).filter(Boolean);
  const parsed = parseFromTexts(texts);
  const meta = data._truthlens || {};
  if (proxy && meta.nativeVideo !== undefined) usedNative = !!meta.nativeVideo; // the server knows what the model saw
  return { json: parsed, model: meta.model || model, usage: data.usageMetadata, sources, nativeVideo: usedNative, note: nativeNote, imagesUsed: meta.images, skipped: meta.skipped };
}

/* ------------------------------ OpenAI & compatible ------------------------------ */

async function callOpenAI(cfg, req, signal, providerId) {
  const base = (providerId === 'custom' ? cfg.baseUrl : (cfg.baseUrl || 'https://api.openai.com/v1')).replace(/\/$/, '');
  if (!base) throw new ProviderError('CONFIG', 'base URL missing');
  const model = cfg.model || PROVIDERS[providerId].defaultModel;
  if (!model) throw new ProviderError('CONFIG', 'model missing');
  const content = [];
  for (const im of req.images) {
    if (im.label) content.push({ type: 'text', text: im.label });
    content.push({ type: 'image_url', image_url: { url: im.dataUrl, detail: 'high' } });
  }
  content.push({ type: 'text', text: req.user });
  const headers = { 'content-type': 'application/json' };
  if (cfg.key) headers.authorization = 'Bearer ' + cfg.key;
  if (/openrouter\.ai/.test(base)) { headers['X-Title'] = 'TruthLens'; }

  const run = async (format, tokenField) => {
    const body = { model, messages: [{ role: 'system', content: req.system }, { role: 'user', content }] };
    if (format === 'schema') body.response_format = { type: 'json_schema', json_schema: { name: 'forensic_report', strict: true, schema: req.schema } };
    else if (format === 'object') body.response_format = { type: 'json_object' };
    if (tokenField) body[tokenField] = 16000;
    return doFetch(base + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body), signal });
  };
  const tk = providerId === 'openai' ? 'max_completion_tokens' : 'max_tokens';
  const data = await withFallbacks([
    () => run('schema', tk),
    () => run('object', tk),
    () => run(null, null),
  ]);
  const msg = data.choices?.[0]?.message;
  if (!msg) throw new ProviderError('BAD_REQUEST', JSON.stringify(data).slice(0, 300));
  if (msg.refusal) throw new ProviderError('REFUSAL', msg.refusal);
  const text = typeof msg.content === 'string' ? msg.content : (msg.content || []).map(c => c.text || '').join('');
  const parsed = parseFromTexts([text]);
  return { json: parsed, model: data.model || model, usage: data.usage, sources: [] };
}

/* ------------------------------ Public API ------------------------------ */

/**
 * req: { system, user, userNative?, schema, images:[{label,dataUrl}], videoFile?, search?, onStatus? }
 */
export async function analyzeWith(providerId, cfg, req, signal) {
  const t0 = performance.now();
  let out;
  if (providerId === 'claude') out = await callClaude(cfg, req, signal);
  else if (providerId === 'gemini' || providerId === 'builtin' || providerId === 'builtin2') out = await callGemini(cfg, req, signal);
  else out = await callOpenAI(cfg, req, signal, providerId);
  out.ms = Math.round(performance.now() - t0);
  return out;
}

/** List available models (also used as "test connection"). */
export async function listModels(providerId, cfg) {
  if (providerId === 'claude') {
    const base = (cfg.baseUrl || 'https://api.anthropic.com').replace(/\/$/, '');
    const d = await doFetch(base + '/v1/models?limit=100', { headers: claudeHeaders(cfg) });
    return (d.data || []).map(m => m.id);
  }
  if (providerId === 'gemini') {
    const d = await doFetch(`${GEMINI_BASE}/v1beta/models?pageSize=1000`, { headers: { 'x-goog-api-key': cfg.key } });
    return (d.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .filter(n => /gemini/i.test(n) && !/(tts|embedding|image-generation|live|native-audio|aqa|robotics)/i.test(n));
  }
  const base = (providerId === 'custom' ? cfg.baseUrl : (cfg.baseUrl || 'https://api.openai.com/v1')).replace(/\/$/, '');
  const headers = {};
  if (cfg.key) headers.authorization = 'Bearer ' + cfg.key;
  const d = await doFetch(base + '/models', { headers });
  const ids = (d.data || d.models || []).map(m => m.id || m.name).filter(Boolean);
  if (providerId === 'openai') return ids.filter(id => /^(gpt|o\d|chatgpt)/.test(id) && !/(audio|realtime|tts|transcribe|search|image|embedding|instruct|moderation)/.test(id));
  return ids;
}

const ver = (s) => { const m = s.match(/(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 0; };

/** Pick the strongest vision-capable model from a list when the configured one is unavailable. */
export function autoPickModel(providerId, list, current) {
  if (!list?.length) return current;
  if (current && list.includes(current)) return current;
  if (providerId === 'claude') {
    return list.find(m => m === 'claude-opus-5-5') || list.find(m => /opus/.test(m)) || list[0];
  }
  if (providerId === 'gemini') {
    const pros = list.filter(m => /^gemini-\d+(\.\d+)?-pro/.test(m));
    const pool = pros.length ? pros : list.filter(m => /flash/.test(m));
    return pool.sort((a, b) => ver(b) - ver(a) || (a.includes('preview') ? 1 : 0) - (b.includes('preview') ? 1 : 0))[0] || list[0];
  }
  if (providerId === 'openai') {
    const main = list.filter(m => /^gpt-\d+(\.\d+)?$/.test(m));
    const pool = main.length ? main : list.filter(m => /^gpt-\d/.test(m));
    return pool.sort((a, b) => ver(b) - ver(a))[0] || list[0];
  }
  return current || list[0];
}
