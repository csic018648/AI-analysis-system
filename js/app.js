import { t, setLang, getLang, applyI18n } from './i18n.js';
import { PROVIDERS, analyzeWith, listModels, autoPickModel } from './providers.js';
import { analyzeMetadata, detectKind } from './metadata.js';
import { extractVideoFrames, extractImageFrames, imagesToDataUrls, fmtTime } from './media.js';
import { analyzeVideoFrames, analyzeImage } from './forensics.js';
import {
  MEDIA_SCHEMA, TEXT_SCHEMA, mediaSystemPrompt, mediaUserPrompt, textSystemPrompt, textUserPrompt,
  normalizeMedia, normalizeText, probToVerdict, credToVerdict,
} from './prompt.js';
import { renderReport, toMarkdown, download, factsRows, esc } from './report.js';
import { loadSettings, saveSettings, isConfigured, saveReport, listReports, getReport, deleteReport, clearReports } from './store.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

let settings = loadSettings();
const state = { mode: 'media', file: null, kind: null, previewUrl: null, metaPromise: null, textImages: [], abort: null, report: null, busy: false };

/* ------------------------------ Init ------------------------------ */

setLang(settings.lang);
$('#langSelect').value = getLang();
applyI18n();
buildProviderForms();
renderChips();
bindEvents();
handleSharedLaunch();
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

function toast(msg, ms = 3200) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, ms);
}

function configuredIds() {
  return Object.keys(PROVIDERS).filter(id => isConfigured(id, settings.providers[id]));
}

/* ------------------------------ Model chips ------------------------------ */

function renderChips() {
  const box = $('#modelChips');
  const ids = configuredIds();
  if (!settings.selected?.length) settings.selected = ids.slice();
  settings.selected = settings.selected.filter(id => ids.includes(id));
  if (!settings.selected.length) settings.selected = ids.slice();
  $('#setupBanner').hidden = ids.length > 0;
  box.innerHTML = Object.entries(PROVIDERS).map(([id, p]) => {
    const cfg = settings.providers[id];
    const ok = ids.includes(id);
    const on = ok && settings.selected.includes(id);
    return `<label class="chip ${on ? 'on' : ''} ${ok ? '' : 'disabled'}" data-id="${id}">
      <input type="checkbox" ${on ? 'checked' : ''} ${ok ? '' : 'disabled'} />
      <span>${p.icon} ${esc(p.name)}</span><span class="m">${ok ? esc(cfg.model || '') : esc(t('notSet'))}</span></label>`;
  }).join('') + `<label class="chip ${state.mode === 'media' ? '' : 'disabled'}" data-id="local" title="${esc(t('localAlways'))}"><input type="checkbox" checked disabled/><span>🔬 ${esc(t('localForensicsShort'))}</span></label>`;
  $('#optSearch').checked = !!settings.search;
}

/* ------------------------------ Events ------------------------------ */

function bindEvents() {
  $('#langSelect').addEventListener('change', (e) => {
    settings.lang = e.target.value; setLang(settings.lang); saveSettings(settings);
    applyI18n(); buildProviderForms(); renderChips();
    if (state.file) showFacts();
    if (state.report) showReport(state.report);
  });

  $$('.tab').forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));

  const dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', (e) => { const f = e.dataTransfer?.files?.[0]; if (f) setFile(f); });
  // Allow dropping anywhere on the page.
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => { e.preventDefault(); const f = e.dataTransfer?.files?.[0]; if (f && state.mode === 'media') setFile(f); });
  $('#fileInput').addEventListener('change', (e) => { const f = e.target.files?.[0]; if (f) setFile(f); e.target.value = ''; });
  $('#clearFileBtn').addEventListener('click', clearFile);
  document.addEventListener('paste', (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const fileItem = items.find(i => i.kind === 'file');
    if (!fileItem) return;
    const f = fileItem.getAsFile();
    if (!f) return;
    if (state.mode === 'media') { setFile(f); e.preventDefault(); }
    else if (f.type.startsWith('image/')) { state.textImages.push(f); updateTextImages(); e.preventDefault(); }
  });

  $('#textImages').addEventListener('change', (e) => { state.textImages.push(...e.target.files); updateTextImages(); e.target.value = ''; });

  $('#modelChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    if (chip.classList.contains('disabled')) { if (chip.dataset.id !== 'local') { e.preventDefault(); openSettings(); } return; }
    if (e.target.tagName !== 'INPUT') return;
    const id = chip.dataset.id;
    const on = e.target.checked;
    settings.selected = on ? [...new Set([...settings.selected, id])] : settings.selected.filter(x => x !== id);
    chip.classList.toggle('on', on);
    saveSettings(settings);
  });
  $('#optSearch').addEventListener('change', (e) => { settings.search = e.target.checked; saveSettings(settings); });

  $('#runBtn').addEventListener('click', run);
  $('#cancelBtn').addEventListener('click', () => state.abort?.abort());

  $('#settingsBtn').addEventListener('click', openSettings);
  $('#setupBannerBtn').addEventListener('click', openSettings);
  $('#settingsDlg').addEventListener('close', () => { readSettingsForm(); saveSettings(settings); renderChips(); });
  $('#clearKeysBtn').addEventListener('click', () => {
    if (!confirm(t('confirmClearKeys'))) return;
    for (const p of Object.values(settings.providers)) p.key = '';
    saveSettings(settings); buildProviderForms(); renderChips(); toast(t('keysCleared'));
  });
  $('#exportSettingsBtn').addEventListener('click', () => {
    readSettingsForm();
    if (!confirm(t('exportWarn'))) return;
    download('truthlens-settings.json', JSON.stringify(settings, null, 2), 'application/json');
  });
  $('#importSettingsInput').addEventListener('change', async (e) => {
    const f = e.target.files?.[0]; if (!f) return;
    try {
      const s = JSON.parse(await f.text());
      for (const id of Object.keys(settings.providers)) Object.assign(settings.providers[id], s.providers?.[id] || {});
      for (const k of ['frames', 'res', 'geminiVideo', 'remember']) if (k in s) settings[k] = s[k];
      saveSettings(settings); buildProviderForms(); renderChips(); toast(t('imported'));
    } catch { toast(t('importFailed')); }
    e.target.value = '';
  });

  $('#historyBtn').addEventListener('click', openHistory);
  $('#clearHistoryBtn').addEventListener('click', async () => {
    if (!confirm(t('confirmClearHistory'))) return;
    await clearReports(); openHistory();
  });

  $('#report').addEventListener('click', onReportClick);
}

function setMode(mode) {
  state.mode = mode;
  $$('.tab').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  $('#mediaInput').hidden = mode !== 'media';
  $('#textInput').hidden = mode !== 'text';
  renderChips();
}

/* ------------------------------ File handling ------------------------------ */

function setFile(file) {
  const kind = detectKind(file);
  if (kind === 'unknown') { toast(t('unsupported')); return; }
  clearFile();
  state.file = file; state.kind = kind;
  state.previewUrl = URL.createObjectURL(file);
  const pm = $('#previewMedia');
  if (kind === 'video') pm.innerHTML = `<video src="${state.previewUrl}" controls playsinline muted preload="metadata"></video>`;
  else pm.innerHTML = `<img src="${state.previewUrl}" alt="preview" />`;
  $('#fileName').textContent = file.name || (kind === 'video' ? 'video' : 'image');
  $('#dropzone').hidden = true;
  $('#preview').hidden = false;
  state.metaPromise = analyzeMetadata(file, t).catch((e) => { console.warn(e); return { kind, facts: {}, findings: [], score: 0 }; });
  showFacts();
}

async function showFacts() {
  const facts = $('#fileFacts');
  facts.innerHTML = `<div><span>${esc(t('fact_size'))}</span><b>${(state.file.size / 1024 / 1024).toFixed(2)} MB</b></div>`;
  const meta = await state.metaPromise;
  if (!state.file) return;
  const f = { size: state.file.size, ...meta.facts };
  const quick = {};
  for (const k of ['size', 'format', 'resolution', 'duration', 'fps', 'codec', 'audio', 'created']) if (f[k] !== undefined) quick[k] = f[k];
  facts.innerHTML = factsRows(quick, t);
  const flags = meta.findings.filter(x => x.level === 'ai');
  if (flags.length) facts.innerHTML += `<div><span>🚩</span><b style="color:var(--ai)">${esc(flags.map(x => x.title).join('、'))}</b></div>`;
}

function clearFile() {
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  state.file = null; state.kind = null; state.previewUrl = null; state.metaPromise = null;
  $('#previewMedia').innerHTML = '';
  $('#preview').hidden = true;
  $('#dropzone').hidden = false;
}

function updateTextImages() {
  $('#textImagesInfo').textContent = state.textImages.length ? t('imagesAttached', { n: state.textImages.length }) : '';
}

async function handleSharedLaunch() {
  const params = new URLSearchParams(location.search);
  if (!params.has('shared')) return;
  history.replaceState(null, '', location.pathname);
  try {
    const cache = await caches.open('truthlens-share');
    const res = await cache.match('shared-file');
    const txt = await cache.match('shared-text');
    if (res) {
      const blob = await res.blob();
      const name = decodeURIComponent(res.headers.get('x-filename') || 'shared');
      setFile(new File([blob], name, { type: blob.type }));
    }
    if (txt) {
      const s = await txt.text();
      if (s.trim()) {
        if (res) $('#mediaContext').value = s; else { setMode('text'); $('#newsText').value = s; }
      }
    }
    await cache.delete('shared-file'); await cache.delete('shared-text');
  } catch (e) { console.warn('share load failed', e); }
}

/* ------------------------------ Progress UI ------------------------------ */

const steps = {};
function resetSteps(list) {
  const ol = $('#steps');
  ol.innerHTML = '';
  for (const [id, label] of list) {
    const li = document.createElement('li');
    li.dataset.id = id;
    li.innerHTML = `<span class="st">○</span><span class="lb">${esc(label)}</span>`;
    ol.appendChild(li);
    steps[id] = li;
  }
}
function step(id, status, extra) {
  const li = steps[id]; if (!li) return;
  li.className = status;
  li.querySelector('.st').textContent = { active: '◐', done: '✓', fail: '✕', skip: '–' }[status] || '○';
  if (extra !== undefined) {
    let ex = li.querySelector('.ex');
    if (!ex) { ex = document.createElement('span'); ex.className = 'ex muted'; li.appendChild(ex); }
    ex.textContent = extra;
  }
  if (status === 'active') $('#progressText').textContent = li.querySelector('.lb').textContent;
}

function startTimer() {
  const t0 = Date.now();
  const el = $('#progressTimer');
  el.textContent = '0s';
  const iv = setInterval(() => { el.textContent = Math.round((Date.now() - t0) / 1000) + 's'; }, 1000);
  return () => clearInterval(iv);
}

function errorText(e) {
  const code = e?.code || (e?.message === 'DECODE_FAILED' ? 'DECODE' : 'UNKNOWN');
  const base = t('err_' + code) || t('err_UNKNOWN');
  const msg = e?.message && e.message !== code && e.message !== 'DECODE_FAILED' ? e.message : '';
  return base + (msg ? ` (${msg})` : '');
}

/* ------------------------------ Run analysis ------------------------------ */

async function run() {
  if (state.busy) return;
  const ids = configuredIds().filter(id => settings.selected.includes(id));
  if (state.mode === 'media' && !state.file) { toast(t('needFile')); return; }
  if (state.mode === 'text') {
    if (!$('#newsText').value.trim() && !state.textImages.length) { toast(t('needText')); return; }
    if (!ids.length) { toast(t('needModelForText')); openSettings(); return; }
  }
  state.busy = true;
  state.abort = new AbortController();
  $('#runBtn').disabled = true;
  $('#report').hidden = true;
  $('#progress').hidden = false;
  $('#progress').scrollIntoView({ behavior: 'smooth', block: 'start' });
  const stopTimer = startTimer();
  try {
    const rep = state.mode === 'media' ? await runMedia(ids) : await runText(ids);
    if (!rep) return;
    state.report = rep;
    showReport(rep);
    saveReport(stripForHistory(rep));
  } catch (e) {
    if (e?.code === 'ABORTED' || e?.name === 'AbortError') toast(t('cancelled'));
    else { console.error(e); toast(errorText(e), 6000); }
  } finally {
    stopTimer();
    state.busy = false;
    $('#runBtn').disabled = false;
    $('#progress').hidden = true;
  }
}

function providerLabel(id) { return `${PROVIDERS[id].icon} ${PROVIDERS[id].name}`; }

async function runProviders(ids, buildReq, normalize) {
  const signal = state.abort.signal;
  const tasks = ids.map(async (id) => {
    const cfg = settings.providers[id];
    step('p_' + id, 'active');
    try {
      const req = buildReq(id);
      req.onStatus = (s) => step('p_' + id, 'active', t('status_' + s));
      const out = await analyzeWith(id, cfg, req, signal);
      step('p_' + id, 'done', `${(out.ms / 1000).toFixed(1)}s`);
      let note = '';
      if (out.note) note = t('nativeFallbackNote');
      return { providerId: id, providerName: PROVIDERS[id].name, model: out.model, ok: true, result: normalize(out.json), ms: out.ms, nativeVideo: !!out.nativeVideo, sources: out.sources || [], note };
    } catch (e) {
      if (e?.code === 'ABORTED') throw e;
      step('p_' + id, 'fail', e.code || '');
      return { providerId: id, providerName: PROVIDERS[id].name, model: cfg.model, ok: false, errorText: errorText(e) };
    }
  });
  return Promise.all(tasks);
}

async function runMedia(ids) {
  const file = state.file;
  const kind = state.kind;
  const nativeGemini = kind === 'video' && settings.geminiVideo && ids.includes('gemini');
  resetSteps([
    ['meta', t('stepMeta')],
    ['frames', kind === 'video' ? t('stepFrames') : t('stepImage')],
    ['pixel', t('stepPixel')],
    ...ids.map(id => ['p_' + id, t('stepModel', { m: providerLabel(id) }) + (id === 'gemini' && nativeGemini ? ` (${t('withFullVideo')})` : '')]),
    ['report', t('stepReport')],
  ]);

  step('meta', 'active');
  const meta = await state.metaPromise;
  step('meta', 'done');

  step('frames', 'active');
  let frames = [], pairs = [], workCanvas = null, decodeFailed = false;
  try {
    if (kind === 'video') {
      const r = await extractVideoFrames(file, {
        count: +settings.frames, maxDim: +settings.res,
        onProgress: (p) => step('frames', 'active', Math.round(p * 100) + '%'),
      });
      frames = r.frames; pairs = r.pairs;
      meta.facts.resolution = meta.facts.resolution || `${r.width}x${r.height}`;
      meta.facts.duration = meta.facts.duration || Math.round(r.duration * 100) / 100;
    } else {
      const r = await extractImageFrames(file, { maxDim: Math.max(1024, +settings.res) });
      frames = r.frames; workCanvas = r.workCanvas;
      meta.facts.resolution = meta.facts.resolution || `${r.width}x${r.height}`;
    }
    step('frames', 'done', kind === 'video' ? t('nFrames', { n: frames.length }) : '');
  } catch (e) {
    if (e.message !== 'DECODE_FAILED' && !String(e.message).startsWith('timeout')) throw e;
    decodeFailed = true;
    step('frames', 'fail', t('err_DECODE'));
    if (!nativeGemini) throw Object.assign(new Error(t('err_DECODE_HINT')), { code: 'DECODE' });
  }
  if (state.abort.signal.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' });

  step('pixel', 'active');
  let pixel = { findings: [], metrics: {}, score: 0 };
  let maps = null;
  if (!decodeFailed) {
    await new Promise(r => setTimeout(r, 20));
    if (kind === 'video') pixel = analyzeVideoFrames(frames, pairs, t);
    else { pixel = await analyzeImage(frames[0], workCanvas, meta, t); maps = pixel.maps; delete pixel.maps; }
  }
  step('pixel', decodeFailed ? 'skip' : 'done');

  const facts = { size: file.size, ...meta.facts };
  const images = frames.map(f => ({
    label: kind === 'video' ? `Frame ${f.index} @ ${fmtTime(f.time)} (${f.time.toFixed(2)}s)` : (f.label === 'crop' ? 'Frame 2 (native-resolution center crop)' : 'Frame 1 (full image)'),
    dataUrl: f.dataUrl,
  }));
  const ctx = $('#mediaContext').value.trim();
  const base = {
    kind, fileName: file.name, facts, metaFindings: meta.findings, pixelFindings: pixel.findings, pixelMetrics: pixel.metrics,
    frames, context: ctx, metadataStrings: meta.metadataStrings,
  };
  const system = mediaSystemPrompt(getLang());
  const user = mediaUserPrompt({ ...base, nativeVideo: false });
  const userNative = mediaUserPrompt({ ...base, nativeVideo: true });

  const results = await runProviders(ids, (id) => {
    const supportsSearch = PROVIDERS[id].search && settings.search;
    if (!images.length && !(id === 'gemini' && nativeGemini)) throw Object.assign(new Error('no frames'), { code: 'DECODE' });
    return {
      system, user, userNative, schema: MEDIA_SCHEMA, images,
      videoFile: id === 'gemini' && nativeGemini ? file : null,
      search: supportsSearch,
    };
  }, normalizeMedia);

  step('report', 'active');
  const consensus = mediaConsensus(results, meta, pixel);
  step('report', 'done');
  return {
    id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    mode: 'media', kind, fileName: file.name, createdAt: Date.now(),
    consensus, results,
    local: { meta: { findings: meta.findings, metadataStrings: meta.metadataStrings, score: meta.score }, pixel, facts },
    frames: frames.map(f => ({ index: f.index, time: f.time, thumb: f.thumb })),
    maps,
  };
}

function mediaConsensus(results, meta, pixel) {
  const ok = results.filter(r => r.ok);
  let p, confidence, agreement = 'agree', verdict;
  const summaries = [];
  let manipulation_type = 'unknown', suspected_generator = '';
  if (ok.length) {
    const ps = ok.map(r => r.result.ai_probability);
    p = Math.round(ps.reduce((a, b) => a + b, 0) / ps.length);
    const spread = Math.max(...ps) - Math.min(...ps);
    agreement = spread <= 25 && new Set(ok.map(r => r.result.ai_probability >= 50)).size === 1 ? 'agree' : 'disagree';
    const confRank = { low: 0, medium: 1, high: 2 };
    const avgConf = ok.reduce((a, r) => a + confRank[r.result.confidence], 0) / ok.length;
    confidence = agreement === 'disagree' ? 'low' : avgConf >= 1.5 ? 'high' : avgConf >= 0.75 ? 'medium' : 'low';
    for (const r of ok) if (r.result.summary) summaries.push({ who: ok.length > 1 ? r.providerName : '', text: r.result.summary });
    const top = [...ok].sort((a, b) => Math.abs(b.result.ai_probability - 50) - Math.abs(a.result.ai_probability - 50))[0];
    manipulation_type = top.result.manipulation_type;
    suspected_generator = ok.map(r => r.result.suspected_generator).find(Boolean) || '';
  } else {
    // Local-only estimate: deliberately conservative.
    p = Math.max(5, Math.min(95, 50 + (meta.score || 0) + (pixel.score || 0)));
    if (!meta.strongAi && !meta.generators?.length) p = Math.max(30, Math.min(70, p));
    confidence = 'low';
    summaries.push({ who: '', text: t('localOnlySummary') });
  }
  let metaOverride = false;
  if (meta.strongAi && p < 90) { p = 92; metaOverride = true; }
  verdict = probToVerdict(p);
  if (!suspected_generator && meta.generators?.length) suspected_generator = meta.generators.join(', ');
  return { verdict, ai_probability: p, confidence, agreement, summaries, manipulation_type, suspected_generator, metaOverride };
}

async function runText(ids) {
  const text = $('#newsText').value.trim();
  resetSteps([
    ['prep', t('stepPrep')],
    ...ids.map(id => ['p_' + id, t('stepModel', { m: providerLabel(id) })]),
    ['report', t('stepReport')],
  ]);
  step('prep', 'active');
  const imgs = await imagesToDataUrls(state.textImages, +settings.res || 1568);
  step('prep', 'done');
  const results = await runProviders(ids, (id) => ({
    system: textSystemPrompt(getLang(), PROVIDERS[id].search && settings.search),
    user: textUserPrompt({ text, imageCount: imgs.length }),
    schema: TEXT_SCHEMA,
    images: imgs.map((im, i) => ({ label: `Screenshot ${i + 1}`, dataUrl: im.dataUrl })),
    search: PROVIDERS[id].search && settings.search,
  }), normalizeText);
  step('report', 'active');
  const ok = results.filter(r => r.ok);
  if (!ok.length) {
    step('report', 'fail');
    throw Object.assign(new Error(results.map(r => `${r.providerName}: ${r.errorText}`).join('\n')), { code: 'ALL_FAILED' });
  }
  const cs = ok.map(r => r.result.credibility);
  const credibility = Math.round(cs.reduce((a, b) => a + b, 0) / cs.length);
  const spread = Math.max(...cs) - Math.min(...cs);
  const agreement = spread <= 25 ? 'agree' : 'disagree';
  const confRank = { low: 0, medium: 1, high: 2 };
  const avgConf = ok.reduce((a, r) => a + confRank[r.result.confidence], 0) / ok.length;
  const consensus = {
    verdict: ok.length === 1 ? ok[0].result.verdict : credToVerdict(credibility),
    credibility, agreement,
    ai_written_probability: Math.round(ok.reduce((a, r) => a + r.result.ai_written_probability, 0) / ok.length),
    confidence: agreement === 'disagree' ? 'low' : avgConf >= 1.5 ? 'high' : avgConf >= 0.75 ? 'medium' : 'low',
    summaries: ok.filter(r => r.result.summary).map(r => ({ who: ok.length > 1 ? r.providerName : '', text: r.result.summary })),
  };
  step('report', 'done');
  return {
    id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    mode: 'text', kind: 'text', fileName: text.slice(0, 60).replace(/\s+/g, ' ') || t('screenshots'), createdAt: Date.now(),
    consensus, results, local: {}, frames: imgs.map(im => ({ index: im.index, time: null, thumb: im.thumb })), maps: null,
  };
}

function stripForHistory(rep) {
  return JSON.parse(JSON.stringify(rep));
}

/* ------------------------------ Report ------------------------------ */

function showReport(rep) {
  const el = $('#report');
  renderReport(el, rep, t);
  el.hidden = false;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function onReportClick(e) {
  const act = e.target.closest('[data-act]')?.dataset.act;
  const rep = state.report;
  if (act && rep) {
    const base = 'truthlens-' + new Date(rep.createdAt).toISOString().slice(0, 19).replace(/[:T]/g, '-');
    if (act === 'md') download(base + '.md', toMarkdown(rep, t), 'text/markdown');
    if (act === 'json') download(base + '.json', JSON.stringify(rep, null, 2), 'application/json');
    if (act === 'print') window.print();
    if (act === 'share') {
      const c = rep.consensus;
      const v = t((rep.mode === 'text' ? 'tv_' : 'v_') + c.verdict);
      navigator.share({ title: 'TruthLens', text: `${v} — ${rep.mode === 'text' ? t('credibility') : t('aiProb')} ${rep.mode === 'text' ? c.credibility : c.ai_probability}%\n${c.summaries.map(s => s.text).join('\n')}` }).catch(() => {});
    }
    if (act === 'new') {
      $('#report').hidden = true; state.report = null;
      if (state.mode === 'media') clearFile(); else { $('#newsText').value = ''; state.textImages = []; updateTextImages(); }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    return;
  }
  const fb = e.target.closest('[data-zoom]');
  if (fb) {
    const time = parseFloat(fb.dataset.time);
    const v = $('#previewMedia video');
    if (v && isFinite(time)) { v.currentTime = time; }
    const clone = fb.cloneNode(true);
    clone.removeAttribute('data-zoom');
    clone.style.width = 'min(92vw, 1000px)';
    $('#lightboxBody').innerHTML = '';
    $('#lightboxBody').appendChild(clone);
    $('#lightbox').showModal();
    return;
  }
  const im = e.target.closest('[data-zoom-img]');
  if (im) {
    $('#lightboxBody').innerHTML = `<img src="${im.src}" alt=""/>`;
    $('#lightbox').showModal();
  }
}
$('#lightbox').addEventListener('click', (e) => { if (e.target.id === 'lightbox') $('#lightbox').close(); });

/* ------------------------------ Settings dialog ------------------------------ */

function buildProviderForms() {
  const box = $('#providerForms');
  box.innerHTML = Object.entries(PROVIDERS).map(([id, p]) => {
    const c = settings.providers[id];
    return `<div class="prov" data-id="${id}">
      <div class="prov-head">
        <div class="prov-name">${p.icon} ${esc(p.name)} <span class="muted small">${esc(p.vendor)}</span></div>
        <label class="switch"><input type="checkbox" data-f="enabled" ${c.enabled ? 'checked' : ''}/><span></span></label>
      </div>
      <div class="prov-desc">${esc(t('pdesc_' + id))} <a href="${p.keyUrl}" target="_blank" rel="noopener">${esc(t('getKey'))} ↗</a></div>
      ${p.needsBaseUrl ? `<label>${esc(t('baseUrl'))}<input type="url" data-f="baseUrl" value="${esc(c.baseUrl)}" placeholder="https://openrouter.ai/api/v1  ·  http://localhost:11434/v1"/></label>` : ''}
      <label>API Key<div class="key-row"><input type="password" data-f="key" value="${esc(c.key)}" placeholder="${esc(p.keyPlaceholder)}" autocomplete="off" spellcheck="false"/><button type="button" class="btn small ghost" data-act="eye">👁</button></div></label>
      <label>${esc(t('model'))}<div class="key-row"><input type="text" data-f="model" list="dl-${id}" value="${esc(c.model)}" spellcheck="false" autocomplete="off"/>
        <datalist id="dl-${id}">${[...new Set([...(c.models || []), ...p.models])].map(m => `<option value="${esc(m)}">`).join('')}</datalist>
        <button type="button" class="btn small" data-act="test">${esc(t('testConn'))}</button></div></label>
      <div class="status" data-status></div>
    </div>`;
  }).join('');
  $('#setFrames').value = String(settings.frames);
  $('#setRes').value = String(settings.res);
  $('#setGeminiVideo').checked = !!settings.geminiVideo;
  $('#setRemember').checked = !!settings.remember;

  box.onclick = async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const card = btn.closest('.prov');
    const id = card.dataset.id;
    if (btn.dataset.act === 'eye') {
      const inp = card.querySelector('[data-f=key]');
      inp.type = inp.type === 'password' ? 'text' : 'password';
    }
    if (btn.dataset.act === 'test') {
      const cfg = readProviderCard(card);
      const st = card.querySelector('[data-status]');
      st.className = 'status'; st.textContent = t('testing');
      btn.disabled = true;
      try {
        const list = await listModels(id, cfg);
        settings.providers[id].models = list.slice(0, 200);
        const dl = card.querySelector('datalist');
        dl.innerHTML = [...new Set([...list, ...PROVIDERS[id].models])].map(m => `<option value="${esc(m)}">`).join('');
        const picked = autoPickModel(id, list, cfg.model);
        const mi = card.querySelector('[data-f=model]');
        if (picked && picked !== cfg.model) { mi.value = picked; st.textContent = t('connOkPicked', { n: list.length, m: picked }); }
        else st.textContent = t('connOk', { n: list.length });
        st.className = 'status ok';
        card.querySelector('[data-f=enabled]').checked = true;
      } catch (err) {
        st.className = 'status bad';
        st.textContent = '✕ ' + errorText(err);
      } finally { btn.disabled = false; }
    }
  };
  // Typing a key auto-enables the provider.
  box.oninput = (e) => {
    if (e.target.dataset.f === 'key' && e.target.value.trim()) e.target.closest('.prov').querySelector('[data-f=enabled]').checked = true;
  };
}

function readProviderCard(card) {
  const get = (f) => card.querySelector(`[data-f=${f}]`);
  return {
    enabled: get('enabled').checked,
    key: (get('key')?.value || '').trim(),
    model: (get('model')?.value || '').trim(),
    baseUrl: (get('baseUrl')?.value || '').trim(),
  };
}

function readSettingsForm() {
  for (const card of $$('#providerForms .prov')) {
    const id = card.dataset.id;
    Object.assign(settings.providers[id], readProviderCard(card));
    if (id !== 'custom' && !settings.providers[id].baseUrl) settings.providers[id].baseUrl = '';
  }
  settings.frames = +$('#setFrames').value;
  settings.res = +$('#setRes').value;
  settings.geminiVideo = $('#setGeminiVideo').checked;
  settings.remember = $('#setRemember').checked;
  const ids = configuredIds();
  for (const id of ids) if (!settings.selected.includes(id) && !settings._seen?.includes(id)) settings.selected.push(id);
  settings._seen = ids;
}

function openSettings() {
  buildProviderForms();
  $('#settingsDlg').showModal();
}

/* ------------------------------ History ------------------------------ */

async function openHistory() {
  const list = await listReports();
  const box = $('#historyList');
  if (!list.length) box.innerHTML = `<p class="muted">${esc(t('noHistory'))}</p>`;
  else box.innerHTML = list.map(r => {
    const c = r.consensus;
    const v = t((r.mode === 'text' ? 'tv_' : 'v_') + c.verdict);
    const val = r.mode === 'text' ? c.credibility : c.ai_probability;
    const thumb = r.frames?.[0]?.thumb;
    return `<div class="hist" data-id="${r.id}">${thumb ? `<img src="${thumb}" alt=""/>` : `<img alt="" style="display:flex"/>`}
      <div class="hi"><div class="hn">${r.mode === 'text' ? '📰' : r.kind === 'video' ? '🎬' : '🖼️'} ${esc(r.fileName || '')}</div>
      <div class="hd">${esc(v)} · ${val}% · ${new Date(r.createdAt).toLocaleString()}</div></div>
      <button class="icon-btn del" data-del="${r.id}" title="${esc(t('delete'))}">🗑</button></div>`;
  }).join('');
  box.onclick = async (e) => {
    const del = e.target.closest('[data-del]');
    if (del) { e.stopPropagation(); await deleteReport(del.dataset.del); openHistory(); return; }
    const it = e.target.closest('.hist');
    if (!it) return;
    const rep = await getReport(it.dataset.id);
    if (!rep) return;
    $('#historyDlg').close();
    state.report = rep;
    showReport(rep);
  };
  if (!$('#historyDlg').open) $('#historyDlg').showModal();
}

// Expose for debugging / tests.
window.__truthlens = { state, get settings() { return settings; } };
