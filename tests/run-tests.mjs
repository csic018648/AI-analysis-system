// TruthLens test suite: unit tests (Node) + end-to-end browser tests (Playwright,
// with mocked Claude / Gemini / OpenAI endpoints so no real API key is needed).
//
//   npm test                 (generates fixtures on first run: needs ffmpeg + python3 Pillow/numpy)
//   TRUTHLENS_LIVE=1 ANTHROPIC_API_KEY=... npm test   (also runs one real Claude call)
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'tests', 'fixtures');
const OUT = path.join(ROOT, 'tests', 'output');
fs.mkdirSync(OUT, { recursive: true });

let passed = 0, failed = 0;
async function test(name, fn) {
  if (process.env.ONLY && !new RegExp(process.env.ONLY).test(name)) return; // ONLY=regex runs a subset
  try { await fn(); passed++; console.log('  ✅', name); } catch (e) { failed++; console.log('  ❌', name, '\n     ', process.env.ONLY ? String(e?.message).slice(0, 1500) : e?.stack?.split('\n').slice(0, 4).join('\n      ')); }
}

if (!fs.existsSync(path.join(FIX, 'ai_like.mp4'))) {
  console.log('Generating fixtures…');
  execFileSync('bash', [path.join(ROOT, 'tests', 'make-fixtures.sh')], { stdio: 'inherit' });
}

/* ------------------------------ Unit tests ------------------------------ */
globalThis.document = { documentElement: {}, querySelectorAll: () => [] };
const { t, setLang, _dicts } = await import(path.join(ROOT, 'js/i18n.js'));
const prompt = await import(path.join(ROOT, 'js/prompt.js'));
const { analyzeMetadata } = await import(path.join(ROOT, 'js/metadata.js'));
const link = await import(path.join(ROOT, 'js/link.js'));
setLang('zh-TW');

console.log('\nUnit tests');

await test('i18n: all languages define the same keys', () => {
  const base = Object.keys(_dicts['zh-TW']).sort();
  for (const [l, d] of Object.entries(_dicts)) {
    const keys = Object.keys(d).sort();
    const missing = base.filter(k => !keys.includes(k));
    const extra = keys.filter(k => !base.includes(k));
    assert.deepEqual({ l, missing, extra }, { l, missing: [], extra: [] });
  }
});

await test('i18n: every key used in code/HTML exists', () => {
  const src = ['index.html', ...fs.readdirSync(path.join(ROOT, 'js')).filter(f => f.endsWith('.js')).map(f => 'js/' + f)]
    .map(f => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
  const used = new Set();
  for (const m of src.matchAll(/\bt\('([A-Za-z0-9_]+)'\s*[,)]/g)) used.add(m[1]);
  for (const v of ['size', 'format', 'resolution', 'duration', 'fps', 'codec', 'audio', 'created', 'brand', 'vfr', 'audioCodec', 'jpegQuality']) used.add('fact_' + v);
  for (const v of ['uploading', 'processing']) used.add('status_' + v);
  for (const m of src.matchAll(/data-i18n(?:-placeholder|-title)?="([A-Za-z0-9_]+)"/g)) used.add(m[1]);
  // Dynamic prefixes
  for (const v of prompt.MEDIA_SCHEMA.properties.verdict.enum) used.add('v_' + v);
  for (const v of prompt.TEXT_SCHEMA.properties.verdict.enum) used.add('tv_' + v);
  for (const v of prompt.MEDIA_SCHEMA.properties.manipulation_type.enum) used.add('mt_' + v);
  for (const v of prompt.MEDIA_SCHEMA.properties.fake_evidence.items.properties.category.enum) used.add('cat_' + v);
  for (const v of ['low', 'medium', 'high']) used.add('conf_' + v);
  for (const v of ['weak', 'moderate', 'strong']) used.add('strength_' + v);
  for (const v of ['true', 'false', 'misleading', 'unverified']) used.add('ca_' + v);
  for (const v of ['claude', 'gemini', 'openai', 'custom']) used.add('pdesc_' + v);
  for (const v of ['AUTH', 'NOT_FOUND', 'RATE_LIMIT', 'TOO_LARGE', 'SERVER', 'BAD_REQUEST', 'NETWORK', 'ABORTED', 'REFUSAL', 'INVALID_JSON', 'UPLOAD', 'CONFIG', 'DECODE', 'ALL_FAILED', 'UNKNOWN']) used.add('err_' + v);
  const missing = [...used].filter(k => !(k in _dicts['zh-TW']));
  assert.deepEqual(missing, []);
});

await test('version numbers agree (package.json, js/config.js, sw.js)', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const { APP_VERSION } = await import(path.join(ROOT, 'js/config.js'));
  assert.equal(APP_VERSION, pkg);
  assert.match(fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8'), new RegExp(`truthlens-v${pkg.replace(/\./g, '\\.')}'`));
  assert.ok(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').includes(`js/app.js?v=${pkg}"`), 'index.html script tag version');
});

await test('parseJsonLoose handles fences, prose and trailing commas', () => {
  assert.equal(prompt.parseJsonLoose('```json\n{"a":1}\n```').a, 1);
  assert.equal(prompt.parseJsonLoose('Here is the result: {"a":2} hope it helps').a, 2);
  assert.equal(prompt.parseJsonLoose('{"a":[1,2,],}').a.length, 2);
  assert.throws(() => prompt.parseJsonLoose('no json here'));
  const slip = prompt.parseJsonLoose('{"fake_evidence":[{"title":"x","box":[0.1,0.2,0.3,0.4],"strong"}],"verdict":"ai_generated"}');
  assert.equal(slip.fake_evidence[0].strength, 'strong');
});

await test('normalizeMedia fills defaults and clamps values', () => {
  const r = prompt.normalizeMedia({ ai_probability: 140, fake_evidence: [{ title: 'x', box: [0.1, 0.2] }], verdict: 'bogus' });
  assert.equal(r.ai_probability, 100);
  assert.equal(r.verdict, 'ai_generated');
  assert.deepEqual(r.fake_evidence[0].box, []);
  assert.equal(r.fake_evidence[0].frame_index, -1);
  assert.deepEqual(r.real_evidence, []);
});

await test('schemas are strict-mode compatible (all properties required, no extra props)', () => {
  const walk = (s, p) => {
    if (s.type === 'object') {
      assert.equal(s.additionalProperties, false, p);
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort(), p);
      for (const [k, v] of Object.entries(s.properties)) walk(v, p + '.' + k);
    }
    if (s.type === 'array') walk(s.items, p + '[]');
  };
  walk(prompt.MEDIA_SCHEMA, 'media'); walk(prompt.TEXT_SCHEMA, 'text'); walk(prompt.FOLLOWUP_SCHEMA, 'followup');
});

await test('link: URL extraction from shared text and platform detection', () => {
  assert.equal(link.extractUrl('看看這個 https://vm.tiktok.com/ZMabc123/ 太扯了'), 'https://vm.tiktok.com/ZMabc123/');
  assert.equal(link.extractUrl('Check this out! https://www.instagram.com/reel/C1x2y3/?igsh=abc.'), 'https://www.instagram.com/reel/C1x2y3/?igsh=abc');
  assert.equal(link.extractUrl('7.10 复制打开抖音，看看【某某的作品】 https://v.douyin.com/iRNBho6/ 极速版'), 'https://v.douyin.com/iRNBho6/');
  assert.equal(link.platformOf('https://vm.tiktok.com/x').id, 'tiktok');
  assert.equal(link.platformOf('https://fb.watch/abc').id, 'facebook');
  assert.equal(link.platformOf('https://x.com/a/status/1').id, 'x');
  assert.equal(link.platformOf('https://www.threads.net/@a/post/1').id, 'threads');
  assert.equal(link.platformOf('https://example.org/v.mp4').id, 'web');
  assert.equal(link.youtubeId('https://youtu.be/dQw4w9WgXcQ?t=3'), 'dQw4w9WgXcQ');
  assert.equal(link.youtubeId('https://www.youtube.com/shorts/abcDEF12345'), 'abcDEF12345');
  assert.equal(link.youtubeId('https://m.youtube.com/watch?v=abcDEF12345&feature=share'), 'abcDEF12345');
  assert.equal(link.extractUrl('no link here'), null);
});

const heur = await import(path.join(ROOT, 'js/heuristics.js'));
await test('heuristics: post AI disclosure and hoax patterns', () => {
  const a = heur.analyzePostText({ description: '太扯了 #aivideo #sora #fyp', uploader: 'dream.ai.studio' }, t);
  assert.ok(a.score >= 40 && a.generators.includes('Sora'), JSON.stringify(a));
  const b = heur.analyzePostText({ description: '今天去海邊玩 #travel', uploader: 'amy' }, t);
  assert.equal(b.score, 0);
  const c = heur.analyzeTextLocal('緊急通知！！某市明天全面停水三天，趕快轉給親友！！據說是水管破裂', t);
  assert.ok(c.penalty >= 20 && c.findings.length >= 3, JSON.stringify(c));
});

const fileOf = (name, type) => new File([fs.readFileSync(path.join(FIX, name))], name, { type });

await test('metadata: AI tool tag in MP4 is detected', async () => {
  const r = await analyzeMetadata(fileOf('ai_like.mp4', 'video/mp4'), t);
  assert.ok(r.generators.includes('Sora'), JSON.stringify(r.generators));
  assert.equal(r.facts.audio, false);
  assert.equal(r.facts.fps, 24);
  assert.equal(r.facts.resolution, '1280x720');
  assert.ok(r.score > 30);
});

await test('metadata: phone video recognized as camera capture', async () => {
  const r = await analyzeMetadata(fileOf('phone_like.mp4', 'video/mp4'), t);
  assert.ok(r.cameras.some(c => /iPhone 15 Pro/.test(c)), JSON.stringify(r.cameras));
  assert.equal(r.facts.audio, true);
  assert.ok(r.facts.created.startsWith('2025-03-01'));
  assert.ok(r.score < 0);
});

await test('metadata: Stable Diffusion PNG parameters detected', async () => {
  const r = await analyzeMetadata(fileOf('sd_image.png', 'image/png'), t);
  assert.ok(r.findings.some(f => f.level === 'ai'));
  assert.ok(r.score >= 40);
});

await test('metadata: camera JPEG EXIF parsed', async () => {
  const r = await analyzeMetadata(fileOf('camera_photo.jpg', 'image/jpeg'), t);
  assert.equal(r.exif.Make, 'Canon');
  assert.equal(r.exif.Model, 'Canon EOS R6');
  assert.ok(r.exif.ExposureTime && r.exif.ISO);
  assert.ok(r.facts.jpegQuality >= 85 && r.facts.jpegQuality <= 96, String(r.facts.jpegQuality));
});

/* ------------------------------ E2E tests ------------------------------ */
console.log('\nBrowser end-to-end tests');
const { chromium, devices } = require('playwright');
const PORT = 8765, PORT_DL = 8766, PORT_FIX = 8767, PORT_GEM = 8768, PORT_NV = 8769;
// Fake OpenAI-compatible free provider (stands in for NVIDIA NIM) used by the built-in AI pool.
const nvCapture = { down: false };
const nvSrv = (await import('node:http')).createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  res.setHeader('content-type', 'application/json');
  if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'google/gemma-3-12b-it' }, { id: 'meta/llama-3.2-90b-vision-instruct' }, { id: 'nvidia/nemotron-nano-12b-v2-vl' }, { id: 'nvidia/nemotron-3.5-super-vl-120b-a12b' }, { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning' }, { id: 'nvidia/nv-embedqa-e5-v5' }] }));
  const j = JSON.parse(body || '{}');
  if (nvCapture.down) { res.statusCode = 503; return res.end(JSON.stringify({ error: { message: 'busy' } })); }
  if (j.model === 'nvidia/nemotron-3.5-super-vl-120b-a12b' && !j.chat_template_kwargs) {
    return res.end(JSON.stringify({ model: j.model, choices: [{ finish_reason: 'length', message: { role: 'assistant', content: null, reasoning_content: 'thinking...' } }] }));
  }
  if (j.model === 'google/gemma-3-12b-it') { res.statusCode = 404; return res.end(JSON.stringify({ error: { message: "Function 'x': Not found for account" } })); }
  const isProbe = JSON.stringify(j).includes('What color is in this image');
  if (!isProbe) { nvCapture.body = j; nvCapture.auth = req.headers.authorization; }
  const hasVideo = JSON.stringify(j.messages || []).includes('"video_url"');
  if (hasVideo) {
    nvCapture.videoUrl = j.messages.at(-1).content.find(c => c.type === 'video_url').video_url.url;
    if (!j.model.includes('omni')) { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: 'video not supported' } })); }
  }
  const text = isProbe ? 'red' : JSON.stringify({ verdict: 'likely_ai', ai_probability: 77, confidence: 'medium', manipulation_type: 'fully_generated', suspected_generator: '', summary: 'nvidia mock', fake_evidence: [], real_evidence: [], limitations: [], verification_tips: [] });
  res.end(JSON.stringify({ model: j.model, choices: [{ message: { role: 'assistant', content: text } }] }));
}).listen(PORT_NV);
// Fake Google Gemini API used by the server's built-in AI.
const gemCapture = {};
const http0 = await import('node:http');
const gemSrv = http0.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  res.setHeader('content-type', 'application/json');
  if (req.method === 'GET' && req.url.startsWith('/v1beta/models')) {
    return res.end(JSON.stringify({ models: ['gemini-2.5-flash', 'gemini-3-flash', 'gemini-3-pro', 'gemini-3-flash-lite', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-3.8-flash-tts', 'gemini-flash-latest'].map(n => ({ name: 'models/' + n, supportedGenerationMethods: ['generateContent'] })) }));
  }
  if (gemCapture.allBusy && req.method === 'POST') { res.statusCode = 503; return res.end(JSON.stringify({ error: { code: 503, message: 'This model is currently experiencing high demand.' } })); }
  if (gemCapture.failPrimary && req.url.includes('/gemini-4-neon:')) { res.statusCode = 503; return res.end(JSON.stringify({ error: { code: 503, message: 'This model is currently experiencing high demand.' } })); }
  gemCapture.url = req.url; gemCapture.key = req.headers['x-goog-api-key']; gemCapture.body = JSON.parse(body || '{}');
  res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ verdict: 'ai_generated', ai_probability: 93, confidence: 'high', manipulation_type: 'fully_generated', suspected_generator: 'Sora', summary: 'built-in mock', fake_evidence: [{ title: '手指融合', detail: 'x', category: 'anatomy', frame_index: 2, timestamp: '', box: [0.1, 0.1, 0.2, 0.2], strength: 'strong' }], real_evidence: [], limitations: [], verification_tips: [] }) }] }, finishReason: 'STOP' }] }));
}).listen(PORT_GEM);
// App server WITHOUT link downloader (like GitHub Pages)
const srv = spawn(process.execPath, [path.join(ROOT, 'server.js'), String(PORT)], { stdio: 'ignore', env: { ...process.env, YTDLP_PATH: '/nonexistent/yt-dlp' } });
// App server WITH link downloader (like the Docker / Render deployment)
let hasYtdlp = true;
try { execFileSync('yt-dlp', ['--version']); } catch { hasYtdlp = false; }
const srvDl = spawn(process.execPath, [path.join(ROOT, 'server.js'), String(PORT_DL)], { stdio: 'ignore', env: { ...process.env, ALLOW_PRIVATE: '1', RATE_LIMIT: '100', GEMINI_API_KEY: 'server-test-key', GEMINI_BASE: `http://127.0.0.1:${PORT_GEM}`, NVIDIA_API_KEY: 'nv-test-key', NVIDIA_BASE_URL: `http://127.0.0.1:${PORT_NV}/v1`, RENDER_EXTERNAL_URL: `http://localhost:${PORT_DL}` } });
// A plain file host standing in for a social-media site
const http = await import('node:http');
const POST_HTML = `<!doctype html><html><head><meta property="og:site_name" content="Instagram">
<meta property="og:title" content="Amazing tiger rescue">
<meta property="og:description" content="Watch till the end 😱 #aivideo #sora #animals">
<meta property="og:image" content="http://127.0.0.1:${PORT_FIX}/camera_photo.jpg"></head><body>login required</body></html>`;
const fixSrv = http.createServer((req, res) => {
  if (req.url.startsWith('/post.html')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(POST_HTML); }
  const f = path.join(FIX, path.basename(decodeURIComponent(req.url.split('?')[0])));
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': f.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream', 'content-length': fs.statSync(f).size });
  fs.createReadStream(f).pipe(res);
}).listen(PORT_FIX);
await new Promise(r => setTimeout(r, 900));
const URL0 = `http://localhost:${PORT}/`;
const URL_DL = `http://localhost:${PORT_DL}/`;
const FIX_URL = `http://127.0.0.1:${PORT_FIX}/ai_like.mp4`;
const browser = await chromium.launch();

const MEDIA_FAKE = {
  verdict: 'ai_generated', ai_probability: 91, confidence: 'high', manipulation_type: 'fully_generated', suspected_generator: 'Sora',
  summary: '影片中的時鐘數字在不同影格間變形，背景圖樣出現無意義的重複，且沒有任何感光雜訊，屬於典型 AI 生成影片。',
  fake_evidence: [
    { title: '數字在影格間變形', detail: '第 3 格右上角的數字筆畫融化，與第 4 格不一致。', category: 'temporal_consistency', frame_index: 3, timestamp: '0:01.04', box: [0.62, 0.05, 0.3, 0.25], strength: 'strong' },
    { title: '缺乏感光雜訊', detail: '整個畫面平滑得不自然。', category: 'compression_noise', frame_index: -1, timestamp: '', box: [], strength: 'moderate' },
  ],
  real_evidence: [{ title: '色彩穩定', detail: '色彩在所有影格中一致。', category: 'lighting_shadow', frame_index: 1, timestamp: '', box: [], strength: 'weak' }],
  limitations: ['僅分析取樣影格'], verification_tips: ['用 Google Lens 搜尋第一格截圖：https://lens.google.com/'],
};
const MEDIA_FAKE_2 = { ...MEDIA_FAKE, ai_probability: 84, verdict: 'ai_generated', summary: 'Gemini：聲音缺失、動作不自然。' };
const TEXT_RESULT = {
  verdict: 'likely_false', credibility: 18, ai_written_probability: 70, confidence: 'medium',
  summary: '這則訊息是舊聞重製，官方已闢謠。',
  claims: [{ claim: '某市明天全面停水', assessment: 'false', explanation: '自來水公司公告無此事。', sources: ['https://example.com/notice'] }],
  red_flags: [{ title: '要求轉傳', detail: '「趕快轉給親友」是典型謠言話術', strength: 'strong' }],
  trust_signals: [], limitations: [], verification_tips: ['查詢台灣事實查核中心'],
};

async function newPage({ settings, mobile } = {}) {
  const ctx = await browser.newContext({ ...(mobile ? devices['iPhone 13'] : { viewport: { width: 1280, height: 900 } }), serviceWorkers: 'block', locale: 'zh-TW' });
  // The real default downloader is not reachable from tests: answer as "online but no yt-dlp".
  await ctx.route('https://truthlens-7zs4.onrender.com/**', r => r.request().url().endsWith('/api/health')
    ? r.fulfill({ json: { ok: true, service: 'truthlens-fetcher', ytdlp: null } })
    : r.fulfill({ status: 503, json: { error: 'YTDLP_MISSING' } }));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  if (settings) {
    await page.addInitScript((s) => {
      const keys = {}; for (const [id, p] of Object.entries(s.providers)) { keys[id] = p.key || ''; }
      localStorage.setItem('truthlens.settings.v1', JSON.stringify(s));
      localStorage.setItem('truthlens.keys.v1', JSON.stringify(keys));
    }, settings);
  }
  return { ctx, page, errors };
}

const capture = {};
async function mockProviders(page, { openaiStatus = 200 } = {}) {
  await page.route('https://api.anthropic.com/**', async (route) => {
    const req = route.request();
    if (req.method() === 'GET') return route.fulfill({ json: { data: [{ id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5-5' }] } });
    const body = req.postDataJSON();
    capture.claude = { headers: req.headers(), body };
    const isText = body.system.includes('fact-checker');
    const lastText = body.messages[0].content.at(-1).text || '';
    if (lastText.includes('RE-EXAMINATION')) {
      capture.claudeFollowup = body;
      return route.fulfill({ json: { id: 'msg_2', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ ...MEDIA_FAKE, ai_probability: 95, reply_to_user: '我在特寫 C1.3 看到背景圖案確實在變形，你是對的。' }) }], usage: { input_tokens: 1, output_tokens: 1 } } });
    }
    await new Promise(r => setTimeout(r, 300));
    return route.fulfill({ json: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(isText ? TEXT_RESULT : MEDIA_FAKE) }], usage: { input_tokens: 1, output_tokens: 1 } } });
  });
  await page.route('https://generativelanguage.googleapis.com/**', async (route) => {
    const req = route.request();
    if (req.method() === 'GET') return route.fulfill({ json: { models: [{ name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] }] } });
    const body = req.postDataJSON();
    capture.gemini = { headers: req.headers(), body, url: req.url() };
    return route.fulfill({ json: { candidates: [{ content: { parts: [{ text: '```json\n' + JSON.stringify(MEDIA_FAKE_2) + '\n```' }] }, finishReason: 'STOP' }] } });
  });
  await page.route('https://api.openai.com/**', async (route) => {
    const req = route.request();
    capture.openai = { headers: req.headers(), body: req.postDataJSON() };
    if (openaiStatus !== 200) return route.fulfill({ status: openaiStatus, json: { error: { message: 'Incorrect API key provided' } } });
    return route.fulfill({ json: { model: 'gpt-5', choices: [{ message: { role: 'assistant', content: JSON.stringify(MEDIA_FAKE) } }] } });
  });
}

const allSettings = (overrides = {}) => ({
  providers: {
    claude: { enabled: true, key: 'sk-ant-test', model: 'claude-opus-5-5', baseUrl: '' },
    gemini: { enabled: true, key: 'AIza-test', model: 'gemini-2.5-pro', baseUrl: '' },
    openai: { enabled: true, key: 'sk-bad', model: 'gpt-5', baseUrl: '' },
    custom: { enabled: false, key: '', model: '', baseUrl: 'https://openrouter.ai/api/v1' },
  },
  frames: 8, res: 768, geminiVideo: true, remember: true, lang: 'zh-TW', selected: ['claude', 'gemini', 'openai'], search: false, fetcherUrl: 'none', ...overrides,
});

await test('video: 3 providers in parallel, one failing, report with evidence boxes', async () => {
  const { ctx, page, errors } = await newPage({ settings: allSettings() });
  await mockProviders(page, { openaiStatus: 401 });
  await page.goto(URL0);
  await page.setInputFiles('#fileInput', path.join(FIX, 'ai_like.mp4'));
  await page.waitForSelector('#fileFacts b');
  await page.click('#runBtn');
  await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 60000 });
  const verdict = await page.textContent('.verdict-label');
  assert.match(verdict, /AI 生成/);
  assert.equal(await page.locator('.model-card').count(), 3);
  assert.equal(await page.locator('.model-card.err').count(), 1);
  assert.match(await page.textContent('.model-card.err'), /API 金鑰無效/);
  assert.ok(await page.locator('.ev.fake .bbox').count() >= 1, 'bbox drawn');
  assert.ok(await page.locator('.finding.ai').count() >= 1, 'metadata AI finding');
  // Request checks
  const c = capture.claude;
  assert.equal(c.headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.equal(c.headers['x-api-key'], 'sk-ant-test');
  assert.equal(c.headers['anthropic-version'], '2026-10-21');
  assert.equal(c.body.output_config.format.type, 'json_schema');
  assert.equal(c.body.fallbacks, 'default');
  assert.equal(c.body.model, 'claude-opus-5-5');
  assert.equal(c.body.messages[0].content.filter(x => x.type === 'image').length, 12, '8 frames + 2 motion pairs');
  assert.equal(c.body.temperature, undefined);
  const g = capture.gemini;
  assert.equal(g.headers['x-goog-api-key'], 'AIza-test');
  const parts = g.body.contents[0].parts;
  assert.ok(parts.some(p => p.inlineData?.mimeType === 'video/mp4'), 'gemini got full video');
  assert.match(g.url, /gemini-2\.5-pro:generateContent/);
  assert.equal(capture.openai.body.response_format.type, 'json_schema');
  await page.screenshot({ path: path.join(OUT, 'desktop-video-report.png'), fullPage: true });
  // Zoom an evidence frame
  await page.locator('.ev.fake .frame-box').first().click();
  assert.ok(await page.locator('#lightbox[open]').count() === 1);
  await page.keyboard.press('Escape');
  // History persisted
  await page.click('#historyBtn');
  await page.waitForSelector('.hist');
  assert.equal(await page.locator('.hist').count(), 1);
  assert.deepEqual(errors.filter(e => !/Failed to load resource/.test(e)), []);
  await ctx.close();
});

await test('video on mobile (iPhone 13 emulation): Claude only', async () => {
  const s = allSettings({ selected: ['claude'] });
  const { ctx, page, errors } = await newPage({ settings: s, mobile: true });
  await mockProviders(page);
  await page.goto(URL0);
  await page.setInputFiles('#fileInput', path.join(FIX, 'phone_like.mp4'));
  await page.click('#runBtn');
  await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 60000 });
  assert.equal(await page.locator('.model-card').count(), 1);
  await page.screenshot({ path: path.join(OUT, 'mobile-video-report.png'), fullPage: true });
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('follow-up: user disputes with a time → close-ups captured, AI re-checks and replies', async () => {
  const { ctx, page, errors } = await newPage({ settings: allSettings({ selected: ['claude'] }) });
  await mockProviders(page);
  await page.goto(URL0);
  await page.setInputFiles('#fileInput', path.join(FIX, 'ai_like.mp4'));
  await page.click('#runBtn');
  await page.waitForSelector('#report:not([hidden]) #followupText', { timeout: 60000 });
  await page.fill('#followupText', '0:02 背景圖案在變形，你沒看到嗎？');
  await page.click('[data-act=followup]');
  await page.waitForSelector('#report:not([hidden]) .dialog', { timeout: 60000 });
  assert.match(await page.textContent('.dialog'), /特寫 C1\.3 看到背景圖案/);
  assert.match(await page.textContent('.dialog'), /已擷取特寫：0:02/);
  const fb = capture.claudeFollowup;
  const texts = fb.messages[0].content.filter(c => c.type === 'text').map(c => c.text);
  assert.equal(texts.filter(x => /^Close-up C1\.\d @/.test(x)).length, 5, 'five close-ups around 0:02');
  assert.match(texts.at(-1), /do NOT agree just because the user disagrees/);
  assert.ok(fb.output_config.format.schema.required.includes('reply_to_user'));
  assert.match(await page.textContent('.verdict-label'), /AI 生成/);
  await page.screenshot({ path: path.join(OUT, 'desktop-followup.png'), fullPage: true });
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('image, local-only (no API keys): SD PNG flagged, ELA maps rendered', async () => {
  const { ctx, page, errors } = await newPage();
  await page.goto(URL0);
  assert.equal(await page.isVisible('#setupBanner'), true);
  await page.setInputFiles('#fileInput', path.join(FIX, 'sd_image.png'));
  await page.click('#runBtn');
  await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 30000 });
  assert.match(await page.textContent('.verdict-label'), /AI/);
  assert.equal(await page.locator('.maps img').count(), 2);
  assert.match(await page.textContent('.verdict-card'), /僅本地鑑識/);
  await page.screenshot({ path: path.join(OUT, 'desktop-image-local.png'), fullPage: true });
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('image, camera JPEG with Claude (EXIF supports authenticity in local findings)', async () => {
  const { ctx, page } = await newPage({ settings: allSettings({ selected: ['claude'] }) });
  await mockProviders(page);
  await page.goto(URL0);
  await page.setInputFiles('#fileInput', path.join(FIX, 'camera_photo.jpg'));
  await page.click('#runBtn');
  await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 30000 });
  assert.ok(await page.locator('.finding.real').count() >= 1);
  const imgs = capture.claude.body.messages[0].content.filter(x => x.type === 'image');
  assert.equal(imgs.length, 2, 'full image + native crop');
  await ctx.close();
});

await test('webm video frames extract', async () => {
  const { ctx, page, errors } = await newPage();
  await page.goto(URL0);
  await page.setInputFiles('#fileInput', path.join(FIX, 'clip.webm'));
  await page.click('#runBtn');
  await page.waitForSelector('#report:not([hidden]) .frames-strip .frame-box', { timeout: 30000 });
  assert.ok(await page.locator('.frames-strip .frame-box').count() >= 6);
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('text / news fact-check with web search (Claude)', async () => {
  const { ctx, page, errors } = await newPage({ settings: allSettings({ selected: ['claude'], search: true }) });
  await mockProviders(page);
  await page.goto(URL0);
  await page.click('.tab[data-mode=text]');
  await page.fill('#newsText', '緊急通知！某市明天全面停水三天，趕快轉給親友！');
  await page.click('#runBtn');
  await page.waitForSelector('#report:not([hidden]) .claim', { timeout: 30000 });
  assert.match(await page.textContent('.verdict-label'), /很可能是假的/);
  assert.equal(capture.claude.body.tools[0].type, 'web_search_20260209');
  assert.equal(capture.claude.body.output_config.format.schema.properties.credibility.type, 'integer');
  await page.screenshot({ path: path.join(OUT, 'desktop-text-report.png'), fullPage: true });
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('settings: test connection lists models and enables provider', async () => {
  const { ctx, page } = await newPage();
  await mockProviders(page);
  await page.goto(URL0);
  await page.click('#settingsBtn');
  const card = page.locator('.prov[data-id=gemini]');
  await card.locator('[data-f=key]').fill('AIza-new');
  await card.locator('[data-f=model]').fill('gemini-old-model');
  await card.locator('[data-act=test]').click();
  await card.locator('.status.ok').waitFor();
  assert.equal(await card.locator('[data-f=model]').inputValue(), 'gemini-2.5-pro');
  await page.screenshot({ path: path.join(OUT, 'desktop-settings.png') });
  await page.click('#saveSettingsBtn');
  await page.waitForSelector('.chip.on[data-id=gemini]');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('truthlens.keys.v1')));
  assert.equal(saved.gemini, 'AIza-new');
  await ctx.close();
});

await test('language switch to English and Simplified Chinese', async () => {
  const { ctx, page } = await newPage();
  await page.goto(URL0);
  await page.selectOption('#langSelect', 'en');
  assert.match(await page.textContent('#runBtn'), /Analyze/);
  await page.selectOption('#langSelect', 'zh-CN');
  assert.match(await page.textContent('#runBtn'), /开始鉴定/);
  await ctx.close();
});

await test('service worker registers and app works offline', async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(URL0);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForTimeout(500);
  await ctx.setOffline(true);
  await page.reload();
  assert.match(await page.textContent('.brand-name'), /TruthLens/);
  await ctx.close();
});

await test('downloader API: health, download, file, errors, SSRF guard', async () => {
  if (!hasYtdlp) throw new Error('yt-dlp not installed (pip install yt-dlp)');
  const h = await (await fetch(URL_DL + 'api/health')).json();
  assert.ok(h.ok && h.ytdlp);
  const r = await fetch(URL_DL + 'api/fetch', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: FIX_URL }) });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.kind, 'video');
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  const f = await fetch(URL_DL + j.fileUrl);
  assert.equal((await f.arrayBuffer()).byteLength, fs.statSync(path.join(FIX, 'ai_like.mp4')).size);
  const bad = await (await fetch(URL_DL + 'api/fetch', { method: 'POST', body: JSON.stringify({ url: `http://127.0.0.1:${PORT_FIX}/missing.mp4` }) })).json();
  assert.equal(bad.error, 'NOT_FOUND');
  const bad2 = await (await fetch(URL_DL + 'api/fetch', { method: 'POST', body: JSON.stringify({ url: 'file:///etc/passwd' }) })).json();
  assert.equal(bad2.error, 'INVALID_URL');
  // SSRF guard (on a server without ALLOW_PRIVATE)
  const priv = await (await fetch(URL0 + 'api/fetch', { method: 'POST', body: JSON.stringify({ url: 'http://127.0.0.1/' }) })).json();
  assert.ok(['YTDLP_MISSING', 'PRIVATE_URL'].includes(priv.error));
  const noYt = await (await fetch(URL0 + 'api/health')).json();
  assert.equal(noYt.ytdlp, null);
});

await test('downloader API: login-walled post falls back to page preview (cover + caption)', async () => {
  const r = await fetch(URL_DL + 'api/fetch', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: `http://127.0.0.1:${PORT_FIX}/post.html` }) });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.kind, 'image');
  assert.equal(j.coverOnly, true);
  assert.match(j.info.description, /#sora/);
});

await test('BUILT-IN AI: user without any key gets real AI analysis of a shared link', async () => {
  const h = await (await fetch(URL_DL + 'api/health')).json();
  assert.equal(h.ai?.model, 'gemini-4-neon');
  assert.deepEqual(h.ai.fallbacks.slice(0, 3), ['gemini-4-hydrogen', 'gemini-flash-latest', 'gemini-3-flash']);
  const { ctx, page, errors } = await newPage({ mobile: true });
  await page.goto(URL_DL + '?url=' + encodeURIComponent(FIX_URL));
  await page.waitForSelector('#report:not([hidden]) .model-card', { timeout: 90000 });
  assert.match(await page.textContent('.model-card'), /TruthLens AI/);
  const pkgV = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  assert.equal(await page.textContent('#appVersion'), 'v' + pkgV);
  assert.match(await page.textContent('#versionLine'), new RegExp(`伺服器 v${pkgV.replace(/\./g, '\\.')}.*gemini-4-neon`));
  assert.match(await page.textContent('.verdict-label'), /AI 生成/);
  assert.equal(gemCapture.key, 'server-test-key');
  assert.match(gemCapture.url, /gemini-4-neon:generateContent/);
  const parts = gemCapture.body.contents[0].parts;
  assert.ok(parts[0].inlineData?.mimeType === 'video/mp4', 'server attached the downloaded video');
  assert.ok(!parts.some(p => /^Motion pair/.test(p.text || '')), 'motion pairs trimmed for Gemini (it has the video)');
  assert.match(await page.textContent('.verdict-card .judged'), /判斷模型：.*gemini-4-neon.*看了完整影片/);
  assert.equal(parts.filter(p => p.inlineData?.mimeType === 'image/jpeg').length, 6, 'only 6 stills alongside the full video (saves quota)');
  assert.equal(gemCapture.body.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');
  assert.ok(await page.locator('.model-card .pill', { hasText: /完整影片/ }).count() === 1);
  await page.screenshot({ path: path.join(OUT, 'mobile-builtin-ai.png'), fullPage: true });
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('BUILT-IN AI: overloaded model falls back to another Flash model', async () => {
  gemCapture.failPrimary = true;
  try {
    const r = await fetch(URL_DL + 'api/ai', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }) });
    const j = await r.json();
    assert.equal(r.status, 200, JSON.stringify(j));
    assert.equal(j._truthlens.model, 'gemini-4-hydrogen');
  } finally { gemCapture.failPrimary = false; }
});

await test('FREE POOL: Gemini busy → NVIDIA (OpenAI-compatible) answers from the frames', async () => {
  const h = await (await fetch(URL_DL + 'api/health')).json();
  assert.equal(h.ai.providers.nvidia.ok, true, JSON.stringify(h.ai.providers.nvidia));
  assert.equal(h.ai.providers.nvidia.model, 'nvidia/nemotron-3.5-super-vl-120b-a12b', JSON.stringify(h.ai.providers.nvidia.tried));
  gemCapture.allBusy = true;
  // Pick the stills-only model explicitly (automatic mode would prefer a video-capable one).
  const { ctx, page } = await newPage({ settings: { ...allSettings({ selected: [] }), providers: { claude: { enabled: false }, gemini: { enabled: false }, openai: { enabled: false }, custom: { enabled: false } }, fetcherUrl: '', builtinChoice: 'nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b' } });
  try {
    await page.goto(URL_DL);
    await page.waitForSelector('.chip[data-id=builtin]');
    await page.setInputFiles('#fileInput', path.join(FIX, 'ai_like.mp4'));
    await page.click('#runBtn');
    await page.waitForSelector('#report:not([hidden]) .model-card:not(.err)', { timeout: 120000 });
    assert.match(await page.textContent('.model-card'), /NVIDIA · nvidia\/nemotron-3\.5-super-vl-120b-a12b/);
    assert.deepEqual(nvCapture.body.chat_template_kwargs, { enable_thinking: false, thinking: false });
    assert.equal(nvCapture.auth, 'Bearer nv-test-key');
    const content = nvCapture.body.messages.at(-1).content;
    assert.ok(content.filter(c => c.type === 'image_url').length >= 4, 'frames sent');
    assert.ok(content.some(c => c.type === 'text' && /Only still frames/.test(c.text)), 'told it has stills only');
    assert.ok(content.some(c => c.type === 'text' && /^Motion pair M1-A/.test(c.text)), 'motion pairs sent');
    assert.match(await page.textContent('.verdict-card .judged'), /判斷模型：.*NVIDIA.*只看了 \d+ 張截圖/);
    assert.equal(nvCapture.body.messages[0].role, 'system');
  } finally { gemCapture.allBusy = false; await ctx.close(); }
});

await test('MODEL PICKER: list with status + abilities; choosing NVIDIA Omni sends the video', async () => {
  const { ctx, page, errors } = await newPage();
  try {
    await page.goto(URL_DL);
    await page.waitForSelector('#builtinPicker:not([hidden]) #builtinSelect option[value^="nvidia:"]', { timeout: 20000, state: 'attached' });
    const opts = await page.locator('#builtinSelect option').allTextContents();
    assert.match(opts[0], /⭐ 推薦（預設）/, opts.join('|'));
    assert.ok(opts.some(o => /gemini/.test(o) && /🎞/.test(o)), 'a working gemini model listed as video');
    assert.ok(opts.some(o => /super-vl/.test(o) && /📷/.test(o)), 'nvidia super listed as stills');
    assert.ok(opts.some(o => /omni/.test(o) && /🎞/.test(o)), 'omni listed as (maybe) video-capable');
    await page.selectOption('#builtinSelect', 'nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b');
    assert.match(await page.textContent('#builtinDesc'), /只看截圖.*最多 12 張/);
    assert.match(await page.textContent('#builtinDesc'), /最強的開源視覺模型/);
    await page.selectOption('#builtinSelect', 'nvidia:nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
    await page.setInputFiles('#fileInput', path.join(FIX, 'ai_like.mp4'));
    await page.click('#runBtn');
    await page.waitForSelector('#report:not([hidden]) .model-card:not(.err)', { timeout: 90000 });
    assert.match(await page.textContent('.verdict-card .judged'), /omni.*看了完整影片/);
    assert.match(nvCapture.videoUrl, new RegExp(`^http://localhost:${PORT_DL}/api/file/[a-f0-9]{18}$`));
    const v = await fetch(nvCapture.videoUrl);
    assert.equal(v.status, 200, 'video URL served to the provider');
    assert.ok(!/super-vl/.test(await page.textContent('.verdict-card .judged')));
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('truthlens.settings.v1')).builtinChoice);
    assert.equal(saved, 'nvidia:nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

await test('RECOMMENDED: two recommended models run side by side; fallback when both fail', async () => {
  const { ctx, page, errors } = await newPage();
  const calls = [];
  let failRecommended = false;
  try {
    await page.route(URL_DL + 'api/health', async (route) => {
      const res = await route.fetch(); const j = await res.json();
      j.ai.choices = [
        { provider: 'gemini', model: 'gemini-flash-lite-latest', label: 'Gemini Flash-Lite Latest', video: true, audio: true, status: 'ok' },
        { provider: 'gemini', model: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', video: true, audio: true, status: 'ok' },
        { provider: 'gemini', model: 'gemini-4-neon', label: 'Gemini 4 Neon', video: true, audio: true, status: 'quota' },
        { provider: 'gemini', model: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', video: true, audio: true, status: 'busy' },
        { provider: 'nvidia', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b', label: 'NVIDIA · super-vl', video: false, status: 'ok', maxImages: 12 },
      ];
      route.fulfill({ json: j });
    });
    await page.route(URL_DL + 'api/ai', async (route) => {
      const b = route.request().postDataJSON();
      calls.push({ model: b.model, only: b.only, provider: b.provider });
      if (failRecommended && b.only) return route.fulfill({ status: 429, json: { error: 'AI_QUOTA', detail: `${b.model}: quota` } });
      const verdict = b.model === 'gemini-3.1-flash-lite' ? { ai_probability: 90, verdict: 'ai_generated' } : { ai_probability: 80, verdict: 'ai_generated' };
      route.fulfill({ json: { candidates: [{ content: { parts: [{ text: JSON.stringify({ ...MEDIA_FAKE, ...verdict }) }] } }], _truthlens: { model: b.model || 'gemini-4-hydrogen', nativeVideo: true, images: 6 } } });
    });
    await page.goto(URL_DL);
    await page.waitForSelector('#builtinPicker:not([hidden])');
    const opts = await page.locator('#builtinSelect option').allTextContents();
    assert.match(opts[0], /推薦（預設）：Gemini Flash-Lite Latest \+ Gemini 3\.1 Flash Lite/);
    assert.ok(!opts.some(o => /Neon|3\.8 Flash/.test(o)), 'quota / busy models hidden: ' + opts.join('|'));
    assert.ok(opts.some(o => /super-vl.*只看截圖/.test(o)), 'other working model listed');
    await page.setInputFiles('#fileInput', path.join(FIX, 'clip.webm'));
    await page.click('#runBtn');
    await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 60000 });
    assert.equal(await page.locator('.model-card:not(.err)').count(), 2);
    assert.deepEqual(calls.map(c => c.model).sort(), ['gemini-3.1-flash-lite', 'gemini-flash-lite-latest'], JSON.stringify(calls));
    assert.ok(calls.every(c => c.only === true && c.provider === 'gemini'));
    assert.match(await page.textContent('.verdict-card'), /85%/, 'average of 80 and 90');
    // Both recommended fail → one automatic call
    calls.length = 0; failRecommended = true;
    await page.click('[data-act=new]');
    await page.setInputFiles('#fileInput', path.join(FIX, 'clip.webm'));
    await page.click('#runBtn');
    await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 60000 });
    assert.equal(calls.length, 3, JSON.stringify(calls));
    assert.ok(!calls[2].only && !calls[2].model, 'fallback call is automatic');
    assert.match(await page.textContent('.model-card'), /推薦的兩個模型這次都不能用/);
    assert.deepEqual(errors.filter(e => !/Failed to load resource/.test(e)), []);
  } finally { await ctx.close(); }
});

await test('BUILT-IN AI: all providers busy → clear message + retry button', async () => {
  gemCapture.allBusy = true; nvCapture.down = true;
  const { ctx, page } = await newPage();
  try {
    await page.goto(URL_DL);
    await page.waitForSelector('.chip[data-id=builtin]');
    await page.setInputFiles('#fileInput', path.join(FIX, 'clip.webm'));
    await page.click('#runBtn');
    await page.waitForSelector('#report:not([hidden]) .model-card.err', { timeout: 120000 });
    assert.match(await page.textContent('.model-card.err'), /太忙碌/);
    gemCapture.allBusy = false; nvCapture.down = false;
    await page.click('.model-card.err [data-act=retry]');
    await page.waitForSelector('#report:not([hidden]) .model-card:not(.err)', { timeout: 120000 });
  } finally { gemCapture.allBusy = false; nvCapture.down = false; await ctx.close(); }
});

await test('NO AI at all: report says it cannot judge instead of a fake 50%', async () => {
  const { ctx, page } = await newPage();
  await page.goto(URL0);
  await page.setInputFiles('#fileInput', path.join(FIX, 'clip.webm'));
  await page.click('#runBtn');
  await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 30000 });
  assert.match(await page.textContent('.verdict-label'), /無法判斷/);
  assert.match(await page.textContent('.gauge'), /—/);
  await ctx.close();
});

await test('NO API KEY: shared link still analyzed (basic check + post AI disclosure)', async () => {
  const { ctx, page, errors } = await newPage({ mobile: true });
  await page.goto(URL_DL + '?url=' + encodeURIComponent(`http://127.0.0.1:${PORT_FIX}/post.html`));
  await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 90000 });
  assert.equal(await page.locator('#settingsDlg[open]').count(), 0, 'settings must not pop up');
  assert.match(await page.textContent('.verdict-label'), /AI/);
  assert.match(await page.textContent('#report'), /貼文自己標示了 AI/);
  assert.equal(await page.locator('.notice').count(), 1, 'cover-only notice');
  await page.screenshot({ path: path.join(OUT, 'mobile-nokey-link.png'), fullPage: true });
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('NO API KEY: undownloadable link gives basic report with verification links', async () => {
  const { ctx, page, errors } = await newPage();
  await page.goto(URL0 + '?url=' + encodeURIComponent('https://www.instagram.com/reel/CWqAgUZgCku/'));
  await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 60000 });
  assert.equal(await page.locator('#settingsDlg[open]').count(), 0);
  assert.equal(await page.locator('.notice').count(), 1);
  assert.match(await page.textContent('#report'), /cofacts\.tw/);
  assert.deepEqual(errors.filter(e => !/Failed to load resource/.test(e)), []);
  await ctx.close();
});

await test('share after idle: sleeping server shows a wake-up step at once, then analyzes', async () => {
  const ctx = await browser.newContext({ viewport: { width: 412, height: 900 }, locale: 'zh-TW', serviceWorkers: 'block' });
  let healthCalls = 0;
  await ctx.route('https://truthlens-7zs4.onrender.com/**', async (r) => {
    const u = r.request().url();
    if (u.endsWith('/api/health')) {
      healthCalls++;
      await new Promise(res => setTimeout(res, 4000)); // cold start
      return r.fulfill({ json: { ok: true, service: 'truthlens-fetcher', version: 'x', ytdlp: null, ai: null } });
    }
    return r.fulfill({ status: 503, json: { error: 'YTDLP_MISSING' } });
  });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.goto(URL0 + '?url=' + encodeURIComponent('https://vm.tiktok.com/ZMabc123/'));
  await page.waitForSelector('#progress:not([hidden]) #steps li[data-id=wake]', { timeout: 2500 });
  assert.match(await page.textContent('#steps'), /喚醒分析伺服器/);
  await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 30000 });
  assert.ok(healthCalls >= 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('NO API KEY: text message gets rule-based hoax check', async () => {
  const { ctx, page, errors } = await newPage();
  await page.goto(URL0);
  await page.click('.tab[data-mode=text]');
  await page.fill('#newsText', '緊急通知！！某市明天全面停水三天，趕快轉給親友！！');
  await page.click('#runBtn');
  await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 30000 });
  assert.ok(await page.locator('.finding.warn').count() >= 2);
  assert.equal(await page.locator('#settingsDlg[open]').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('link: paste URL → server downloads → full analysis with source post', async () => {
  const { ctx, page, errors } = await newPage({ settings: allSettings({ selected: ['claude', 'gemini'] }) });
  await mockProviders(page);
  await page.goto(URL_DL);
  await page.waitForFunction(() => document.querySelector('#fetcherStatus .dot.ok'));
  await page.fill('#urlInput', `看這個 ${FIX_URL}`);
  await page.press('#urlInput', 'Enter');
  await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 90000 });
  assert.match(await page.textContent('.verdict-label'), /AI 生成/);
  assert.ok(await page.locator('.source-card').count() === 1, 'source card');
  assert.ok(await page.locator('#previewMedia video').count() === 1, 'downloaded video previewed');
  assert.ok(await page.locator('.finding.ai').count() >= 1, 'metadata of downloaded file analyzed');
  assert.ok(capture.gemini.body.contents[0].parts.some(p => p.inlineData?.mimeType === 'video/mp4'));
  const userText = capture.claude.body.messages[0].content.at(-1).text;
  assert.match(userText, /social-media \/ web post/);
  await page.screenshot({ path: path.join(OUT, 'desktop-link-report.png'), fullPage: true });
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('link: ?url= launch (iOS Shortcut / bookmarklet) auto-starts analysis', async () => {
  const { ctx, page, errors } = await newPage({ settings: allSettings({ selected: ['claude'] }), mobile: true });
  await mockProviders(page);
  await page.goto(URL_DL + '?url=' + encodeURIComponent(FIX_URL));
  await page.waitForSelector('#report:not([hidden]) .source-card', { timeout: 90000 });
  assert.equal(new URL(page.url()).search, '');
  await page.screenshot({ path: path.join(OUT, 'mobile-link-report.png'), fullPage: true });
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('link: YouTube without downloader → Gemini watches URL, Claude sees thumbnail', async () => {
  const { ctx, page, errors } = await newPage({ settings: allSettings({ selected: ['claude', 'gemini'] }) });
  await mockProviders(page);
  await page.route('https://i.ytimg.com/**', r => r.fulfill({ path: path.join(FIX, 'camera_photo.jpg'), contentType: 'image/jpeg' }));
  await page.goto(URL0);
  await page.fill('#urlInput', 'https://youtube.com/shorts/abcDEF12345?si=xyz');
  await page.press('#urlInput', 'Enter');
  await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 60000 });
  const parts = capture.gemini.body.contents[0].parts;
  assert.ok(parts.some(p => p.fileData?.fileUri === 'https://www.youtube.com/watch?v=abcDEF12345'), 'gemini got youtube url');
  assert.equal(capture.claude.body.messages[0].content.filter(x => x.type === 'image').length, 1);
  assert.match(capture.claude.body.messages[0].content.at(-1).text, /Only the cover thumbnail/);
  assert.equal(await page.locator('.notice').count(), 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('link: TikTok without downloader → online fact-check fallback with notice', async () => {
  const { ctx, page, errors } = await newPage({ settings: allSettings({ selected: ['claude'] }) });
  await mockProviders(page);
  await page.goto(URL0);
  await page.fill('#urlInput', 'https://vm.tiktok.com/ZMabc123/');
  await page.press('#urlInput', 'Enter');
  await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 60000 });
  assert.equal(await page.locator('.notice').count(), 1);
  assert.equal(await page.locator('.source-card').count(), 1);
  const tools = capture.claude.body.tools.map(x => x.type);
  assert.ok(tools.includes('web_search_20260209') && tools.includes('web_fetch_20260209'), tools.join());
  await page.screenshot({ path: path.join(OUT, 'desktop-link-fallback.png'), fullPage: true });
  assert.deepEqual(errors, []);
  await ctx.close();
});

await test('share target: Android "Share → TruthLens" with a link auto-analyzes', async () => {
  const ctx = await browser.newContext({ viewport: { width: 412, height: 900 }, locale: 'zh-TW' });
  const page = await ctx.newPage();
  const s = allSettings({ selected: ['claude'] });
  await page.addInitScript((st) => {
    const keys = {}; for (const [id, p] of Object.entries(st.providers)) keys[id] = p.key || '';
    localStorage.setItem('truthlens.settings.v1', JSON.stringify(st));
    localStorage.setItem('truthlens.keys.v1', JSON.stringify(keys));
  }, s);
  await ctx.route('https://api.anthropic.com/**', route => route.fulfill({ json: { model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(MEDIA_FAKE) }] } }));
  await page.goto(URL_DL);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  // Simulate what Android Chrome does when the user shares a link to the installed app.
  await page.evaluate((u) => {
    const f = document.createElement('form');
    f.method = 'POST'; f.action = 'share-target'; f.enctype = 'multipart/form-data';
    for (const [k, v] of [['title', 'TikTok'], ['text', '這也太誇張 ' + u]]) { const i = document.createElement('input'); i.name = k; i.value = v; f.appendChild(i); }
    document.body.appendChild(f); f.submit();
  }, FIX_URL);
  await page.waitForSelector('#report:not([hidden]) .source-card', { timeout: 90000 });
  assert.match(await page.inputValue('#mediaContext'), /這也太誇張/);
  await ctx.close();
});

if (process.env.TRUTHLENS_LIVE && process.env.ANTHROPIC_API_KEY) {
  await test('LIVE: real Claude call on ai_like.mp4', async () => {
    const { ctx, page } = await newPage({ settings: allSettings({ selected: ['claude'], providers: { ...allSettings().providers, claude: { enabled: true, key: process.env.ANTHROPIC_API_KEY, model: 'claude-opus-5-5' } } }) });
    await page.goto(URL0);
    await page.setInputFiles('#fileInput', path.join(FIX, 'ai_like.mp4'));
    await page.click('#runBtn');
    await page.waitForSelector('#report:not([hidden]) .verdict-label', { timeout: 300000 });
    console.log('      live verdict:', await page.textContent('.verdict-label'));
    await ctx.close();
  });
}

await browser.close();
srv.kill(); srvDl.kill(); fixSrv.close(); gemSrv.close(); nvSrv.close();
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
