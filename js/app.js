import { t, setLang, getLang, applyI18n } from './i18n.js';
import { PROVIDERS, analyzeWith, listModels, autoPickModel } from './providers.js';
import { analyzeMetadata, detectKind } from './metadata.js';
import { extractVideoFrames, extractImageFrames, imagesToDataUrls, fmtTime, extractFramesAt } from './media.js';
import { analyzeVideoFrames, analyzeImage } from './forensics.js';
import {
  MEDIA_SCHEMA, TEXT_SCHEMA, FOLLOWUP_SCHEMA, followupUserPrompt, mediaSystemPrompt, mediaUserPrompt, textSystemPrompt, textUserPrompt,
  normalizeMedia, normalizeText, probToVerdict, credToVerdict,
} from './prompt.js';
import { renderReport, toMarkdown, download, factsRows, esc } from './report.js';
import { loadSettings, saveSettings, isConfigured, saveReport, listReports, getReport, deleteReport, clearReports } from './store.js';
import { DEFAULT_FETCHER_URL, APP_VERSION, RECOMMENDED_MODELS } from './config.js';
import { analyzePostText, analyzeTextLocal, verifyLinks } from './heuristics.js';
import { extractUrl, platformOf, youtubeId, isDirectMedia, fetcherHealth, fetchViaService, fetchDirect, youtubeThumb, canonicalYoutube, LinkError } from './link.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

let settings = loadSettings();
let linkStepDone = null; // [label, extra, status] of the link-download step, kept across step lists
const state = { mode: 'media', file: null, kind: null, previewUrl: null, metaPromise: null, textImages: [], abort: null, report: null, busy: false, link: null, fetcher: null };

/* ------------------------------ Init ------------------------------ */

setLang(settings.lang);
$('#langSelect').value = getLang();
applyI18n();
buildProviderForms();
renderChips();
bindEvents();
const fetcherProbe = initFetcher();
handleLaunch();
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  // Always check for a new version; when it takes over, reload into it (or offer a button if busy).
  const hadController = !!navigator.serviceWorker.controller;
  // Opened from "Share" / ?url= : never reload underneath it (that would drop the shared item).
  const launchedWithItem = /[?&](shared|url|text)=/.test(location.search);
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => reg.update()).catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return; // first install, nothing old to replace
    if (launchedWithItem || state.busy || state.report || state.file || state.link) showUpdateBanner();
    else location.reload();
  });
}

function showUpdateBanner() {
  if ($('#updateBanner')) return;
  const b = document.createElement('div');
  b.id = 'updateBanner'; b.className = 'toast';
  b.innerHTML = `${esc(t('updateReady'))} <button class="btn small primary">${esc(t('updateNow'))}</button>`;
  b.querySelector('button').onclick = () => location.reload();
  document.body.appendChild(b);
}

function toast(msg, ms = 3200) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, ms);
}

function builtinAvailable() { return !!(state.fetcher?.ai && state.fetcher.ok); }

function configuredIds() {
  return Object.keys(PROVIDERS).filter(id => id === 'builtin2' ? false : id === 'builtin' ? builtinAvailable() : isConfigured(id, settings.providers[id]));
}

function ownKeyIds() { return configuredIds().filter(id => id !== 'builtin'); }

function isBuiltin(id) { return id === 'builtin' || id === 'builtin2'; }
function builtinChoice() {
  const c = settings.builtinChoice || 'recommended';
  return c === 'auto' ? 'recommended' : c;
}
/** Recommended models the server can use right now. */
function recommendedAvailable() {
  const choices = state.fetcher?.ai?.choices || [];
  return RECOMMENDED_MODELS.filter(m => { const c = choices.find(x => x.provider === 'gemini' && x.model === m); return !c || !['unavailable'].includes(c.status); })
    .filter(m => !choices.length || choices.some(x => x.model === m));
}
/** In recommended mode the built-in AI runs once per recommended model (cross-check). */
function expandBuiltin(ids) {
  state.builtinPins = null;
  if (!ids.includes('builtin') || builtinChoice() !== 'recommended') return ids;
  const rec = recommendedAvailable();
  if (!rec.length) return ids;
  state.builtinPins = { builtin: rec[0], ...(rec[1] ? { builtin2: rec[1] } : {}) };
  return ids.flatMap(id => (id === 'builtin' ? Object.keys(state.builtinPins) : [id]));
}

function providerCfg(id) {
  if (isBuiltin(id)) {
    const base = { base: state.fetcher.base, token: state.fetcher.token, fileId: state.link?.fileId || null };
    if (state.builtinPins?.[id]) return { proxy: { ...base, provider: 'gemini', model: state.builtinPins[id], only: true }, model: state.builtinPins[id] };
    const ch = builtinChoice();
    const [prov, ...rest] = ch.split(':');
    const pick = ch !== 'recommended' && prov ? { provider: prov, model: rest.join(':') } : {};
    return { proxy: { ...base, ...pick }, model: pick.model || state.fetcher.ai?.model || '' };
  }
  return settings.providers[id];
}

function isNative(id) { return !!PROVIDERS[id].nativeVideo; }

/* ------------------------------ Model chips ------------------------------ */

function renderChips() {
  const box = $('#modelChips');
  const ids = configuredIds();
  // Built-in AI is used automatically unless the user has their own key(s) or switched it off.
  if (builtinAvailable() && !settings.builtinOff && !ownKeyIds().length && !settings.selected.includes('builtin')) settings.selected = [...(settings.selected || []), 'builtin'];
  if (!settings.selected?.length) settings.selected = ids.slice();
  settings.selected = settings.selected.filter(id => ids.includes(id) || id === 'builtin');
  if (!settings.selected.some(id => ids.includes(id))) settings.selected = [...new Set([...settings.selected, ...ids.filter(id => id !== 'builtin' || !settings.builtinOff)])];
  $('#setupBanner').hidden = ids.length > 0;
  box.innerHTML = Object.entries(PROVIDERS).filter(([id]) => id !== 'builtin2' && (id !== 'builtin' || builtinAvailable())).map(([id, p]) => {
    const cfg = providerCfg(id) || {};
    const ok = ids.includes(id);
    if (id === 'builtin') {
      const on = settings.selected.includes('builtin');
      return `<label class="chip ${on ? 'on' : ''}" data-id="builtin" title="${esc(t('builtinTitle'))}"><input type="checkbox" ${on ? 'checked' : ''}/><span>✨ ${esc(t('builtinName'))}</span><span class="m">${esc(t('builtinFree'))}</span></label>`;
    }
    const on = ok && settings.selected.includes(id);
    return `<label class="chip ${on ? 'on' : ''} ${ok ? '' : 'disabled'}" data-id="${id}">
      <input type="checkbox" ${on ? 'checked' : ''} ${ok ? '' : 'disabled'} />
      <span>${p.icon} ${esc(p.name)}</span><span class="m">${ok ? esc(cfg.model || '') : esc(t('notSet'))}</span></label>`;
  }).join('') + `<label class="chip ${state.mode === 'media' ? '' : 'disabled'}" data-id="local" title="${esc(t('localAlways'))}"><input type="checkbox" checked disabled/><span>🔬 ${esc(t('localForensicsShort'))}</span></label>`;
  $('#optSearch').checked = !!settings.search;
  renderBuiltinPicker();
}

/* ------------------------------ Built-in AI model picker ------------------------------ */

const STATUS_ICON = { ok: '✅', quota: '🚫', busy: '⏳', untested: '❔', error: '⚠️' };

function choiceNote(c) {
  const m = c.model.toLowerCase();
  if (/lite/.test(m)) return t('capLite');
  if (/gemini-\d+-(neon|carbon|argon|hydrogen)|pro/.test(m)) return t('capGeminiTop');
  if (/super.*vl/.test(m)) return t('capNvSuper');
  if (/omni/.test(m)) return t('capOmni');
  if (/nano|mini|small|4b|12b/.test(m)) return t('capSmall');
  return '';
}

function choiceCaps(c) {
  if (c.video === true) return '🎞 ' + t(c.audio ? 'capVideo' : 'capVideoNoAudio');
  if (c.video === 'maybe') return '🎞 ' + t('capVideoMaybe', { n: c.maxImages || 8 });
  return '📷 ' + t('capStills', { n: c.maxImages || 8 });
}

function renderBuiltinPicker() {
  const box = $('#builtinPicker');
  const show = builtinAvailable() && settings.selected.includes('builtin') && state.mode === 'media';
  box.hidden = !show;
  if (!show) return;
  const choices = state.fetcher.ai?.choices || [];
  const cur = builtinChoice();
  const opt = (v, txt) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(txt)}</option>`;
  // Other models: only ones that currently work (no out-of-quota / overloaded / unavailable ones).
  const others = choices.filter(c => c.status === 'ok' && !(c.provider === 'gemini' && RECOMMENDED_MODELS.includes(c.model)));
  const rec = recommendedAvailable();
  const recNames = rec.map(m => choices.find(c => c.model === m)?.label || m).join(' + ');
  const tag = (c) => (c.video === true ? '🎞 ' + t('tagVideo') : c.video === 'maybe' ? '🎞? ' + t('tagVideoMaybe') : '📷 ' + t('tagStills'));
  $('#builtinSelect').innerHTML = opt('recommended', `⭐ ${t('choiceRecommended')}：${recNames || t('choiceAutoShort')}`) +
    (others.length ? `<optgroup label="${esc(t('otherModels'))}">${others.map(c => opt(`${c.provider}:${c.model}`, `${c.label} — ${tag(c)}`)).join('')}</optgroup>` : '');
  if (![...$('#builtinSelect').options].some(o => o.value === cur)) $('#builtinSelect').value = 'recommended';
  const sel = $('#builtinSelect').value;
  const c = choices.find(x => `${x.provider}:${x.model}` === sel);
  $('#builtinDesc').innerHTML = c
    ? `<span class="cap">${esc(choiceCaps(c))}</span>${choiceNote(c) ? `<span class="cap">💡 ${esc(choiceNote(c))}</span>` : ''}`
    : `<span class="cap">${esc(rec.length ? t('choiceRecommendedDesc', { m: recNames }) : t('choiceAutoDesc'))}</span>`;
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
  $('#clearFileBtn').addEventListener('click', () => { clearFile(); clearLink(); });
  document.addEventListener('paste', (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const fileItem = items.find(i => i.kind === 'file');
    if (!fileItem) {
      const tag = (e.target?.tagName || '').toLowerCase();
      if (state.mode === 'media' && tag !== 'input' && tag !== 'textarea') {
        const u = extractUrl(e.clipboardData?.getData('text') || '');
        if (u) { $('#urlInput').value = u; setLink(u); e.preventDefault(); }
      }
      return;
    }
    const f = fileItem.getAsFile();
    if (!f) return;
    if (state.mode === 'media') { setFile(f); e.preventDefault(); }
    else if (f.type.startsWith('image/')) { state.textImages.push(f); updateTextImages(); e.preventDefault(); }
  });

  const urlIn = $('#urlInput');
  const takeUrl = (autoRun) => {
    const u = extractUrl(urlIn.value.trim());
    if (!u) { if (urlIn.value.trim()) toast(t('invalidLink')); return; }
    setLink(u);
    if (autoRun) run();
  };
  urlIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); takeUrl(true); } });
  urlIn.addEventListener('change', () => takeUrl(false));
  urlIn.addEventListener('paste', () => setTimeout(() => takeUrl(false), 0));
  $('#urlPasteBtn').addEventListener('click', async () => {
    try {
      const txt = await navigator.clipboard.readText();
      const u = extractUrl(txt);
      if (!u) { toast(t('clipboardNoLink')); return; }
      urlIn.value = u; setLink(u);
    } catch { urlIn.focus(); toast(t('pasteManually')); }
  });
  $('#clearLinkBtn').addEventListener('click', () => { clearLink(); clearFile(); });
  $('#shareHelpLink').addEventListener('click', (e) => { e.preventDefault(); openShareHelp(); });
  $('#testFetcherBtn').addEventListener('click', testFetcher);

  $('#textImages').addEventListener('change', (e) => { state.textImages.push(...e.target.files); updateTextImages(); e.target.value = ''; });

  $('#modelChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    if (chip.classList.contains('disabled')) { if (chip.dataset.id !== 'local') { e.preventDefault(); openSettings(); } return; }
    if (e.target.tagName !== 'INPUT') return;
    const id = chip.dataset.id;
    const on = e.target.checked;
    settings.selected = on ? [...new Set([...settings.selected, id])] : settings.selected.filter(x => x !== id);
    if (id === 'builtin') settings.builtinOff = !on;
    chip.classList.toggle('on', on);
    saveSettings(settings);
  });
  $('#optSearch').addEventListener('change', (e) => { settings.search = e.target.checked; saveSettings(settings); });
  $('#builtinSelect').addEventListener('change', (e) => { settings.builtinChoice = e.target.value; saveSettings(settings); renderBuiltinPicker(); });
  $('#builtinRefresh').addEventListener('click', async () => {
    const f = state.fetcher; if (!f) return;
    $('#builtinRefresh').disabled = true;
    try { const j = await fetcherHealth(f.base, f.token, 90000); f.ok = !!(j.ytdlp || j.ai); f.ai = j.ai || null; f.version = j.version || ''; } catch { /* keep */ }
    $('#builtinRefresh').disabled = false;
    updateFetcherStatus(); renderChips();
  });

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
      for (const k of ['frames', 'res', 'geminiVideo', 'remember', 'fetcherUrl', 'fetcherToken']) if (k in s) settings[k] = s[k];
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

function setFile(file, { fromLink = false } = {}) {
  const kind = detectKind(file);
  if (kind === 'unknown') { toast(t('unsupported')); return; }
  clearFile();
  if (!fromLink) clearLink();
  $('#urlBox').hidden = true; $('#orDivider').hidden = true;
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
  if (!state.link) { $('#dropzone').hidden = false; $('#urlBox').hidden = false; $('#orDivider').hidden = false; }
}

/* ------------------------------ Links ------------------------------ */

function setLink(url) {
  const plat = platformOf(url);
  if (!plat) { toast(t('invalidLink')); return; }
  clearFile();
  state.link = { url, platform: plat, info: null };
  setMode('media');
  $('#urlBox').hidden = true; $('#orDivider').hidden = true; $('#dropzone').hidden = true;
  $('#linkCard').hidden = false;
  $('#lcIcon').textContent = plat.icon;
  $('#lcPlatform').textContent = plat.name;
  $('#lcUrl').textContent = url;
  $('#lcNote').textContent = linkPlanText(url, plat);
}

function clearLink() {
  state.link = null;
  $('#linkCard').hidden = true;
  $('#urlInput').value = '';
  if (!state.file) { $('#urlBox').hidden = false; $('#orDivider').hidden = false; $('#dropzone').hidden = false; }
}

function fetcherAvailable() { return !!state.fetcher?.base; }

function linkPlanText(url, plat) {
  const ids = configuredIds().filter(id => settings.selected.includes(id));
  if (fetcherAvailable()) return t('planFetcher');
  if (plat.id === 'youtube' && ids.some(isNative)) return t('planYoutubeGemini');
  if (isDirectMedia(url)) return t('planDirect');
  return t('planNoFetcher');
}

function updateVersionLine() {
  $('#appVersion').textContent = 'v' + APP_VERSION;
  const f = state.fetcher;
  const parts = [`${t('verApp')} v${APP_VERSION}`];
  if (f && f.version) parts.push(`${t('verServer')} v${f.version}`);
  else if (f && f.ok === null) parts.push(`${t('verServer')} …`);
  else if (f && f.ok === false) parts.push(`${t('verServer')} ✕`);
  if (f && f.ai && f.ai.model) parts.push(`${t('verAi')} ${f.ai.model}`);
  $('#versionLine').textContent = parts.join(' · ');
}

function updateFetcherStatus() {
  updateVersionLine();
  const el = $('#fetcherStatus');
  const f = state.fetcher;
  if (!f) { el.innerHTML = `<span class="dot"></span>${esc(t('fetcherNone'))}`; return; }
  const cls = f.ok === true ? 'ok' : f.ok === false ? 'bad' : 'wait';
  const txt = f.ok === true ? t('fetcherOk') : f.ok === false ? t('fetcherBad') : t('fetcherWaking');
  el.innerHTML = `<span class="dot ${cls}"></span>${esc(txt)}`;
  if (state.link) $('#lcNote').textContent = linkPlanText(state.link.url, state.link.platform);
}

// Resolves as soon as we know which downloader to use (remote ones may keep waking up in the background).
function effectiveFetcherUrl() {
  const u = (settings.fetcherUrl || '').trim();
  if (u.toLowerCase() === 'none') return '';
  return u || DEFAULT_FETCHER_URL;
}

function initFetcher() {
  const base = effectiveFetcherUrl();
  state.fetcher = base ? { base, token: settings.fetcherToken, ok: null } : null;
  updateFetcherStatus();
  return probeFetchers(base);
}

async function probeFetchers(base) {
  // A TruthLens server serving this page (e.g. `node server.js` or Docker) is used automatically.
  if (/^https?:$/.test(location.protocol)) {
    const here = new URL('.', location.href).href;
    try {
      const j = await fetcherHealth(here, settings.fetcherToken, 4000);
      if (!j.ytdlp && !j.ai) throw new Error('no yt-dlp');
      state.fetcher = { base: here, token: settings.fetcherToken, ok: true, sameOrigin: true, ai: j.ai || null, ytdlp: !!j.ytdlp, version: j.version || '' };
      updateFetcherStatus(); renderChips();
      return;
    } catch { /* not served by a TruthLens server */ }
  }
  if (!base) { state.fetcher = null; updateFetcherStatus(); return; }
  // Wake / check the remote downloader in the background (free hosts sleep).
  const f = state.fetcher;
  f.health = fetcherHealth(base, settings.fetcherToken, 75000)
    .then(j => { f.ok = !!(j.ytdlp || j.ai); f.ai = j.ai || null; f.ytdlp = !!j.ytdlp; f.version = j.version || ''; }, () => { f.ok = false; })
    .finally(() => { updateFetcherStatus(); renderChips(); });
}

async function testFetcher() {
  const typed = $('#setFetcherUrl').value.trim();
  const base = typed.toLowerCase() === 'none' ? '' : (typed || DEFAULT_FETCHER_URL);
  const token = $('#setFetcherToken').value.trim();
  const st = $('#fetcherTestStatus');
  if (!base) { st.className = 'status'; st.textContent = ''; return; }
  st.className = 'status'; st.textContent = t('fetcherTesting');
  try {
    const j = await fetcherHealth(base, token, 90000);
    if (!j.ytdlp) throw new LinkError('YTDLP_MISSING');
    st.className = 'status ok'; st.textContent = t('fetcherTestOk', { v: j.ytdlp });
  } catch (e) {
    st.className = 'status bad'; st.textContent = '✕ ' + linkErrorText(e);
  }
}

function linkErrorText(e) {
  const code = e?.code || 'DOWNLOAD_FAILED';
  return (t('lerr_' + code) || t('lerr_DOWNLOAD_FAILED')) + (e?.detail ? ` (${String(e.detail).slice(0, 160)})` : '');
}

function openShareHelp() {
  const base = new URL('.', location.href).href;
  const tpl = base + '?url=';
  const bm = `javascript:location.href='${tpl}'+encodeURIComponent(location.href)`;
  $('#shareHelpBody').innerHTML = `
    <h3>🤖 Android</h3>
    <ol>${t('helpAndroid').split('\n').map(x => `<li>${esc(x)}</li>`).join('')}</ol>
    <h3>🍎 iPhone / iPad</h3>
    <p class="muted small">${esc(t('helpIosIntro'))}</p>
    <ol>${t('helpIos').split('\n').map(x => `<li>${esc(x)}</li>`).join('')}</ol>
    <div class="code" id="tplCode">${esc(tpl)}</div>
    <button class="btn small" data-copy="${esc(tpl)}">📋 ${esc(t('copy'))}</button>
    <p class="muted small">${esc(t('helpIosNote'))}</p>
    <h3>💻 ${esc(t('helpDesktop'))}</h3>
    <p class="small">${esc(t('helpBookmarklet'))}</p>
    <div class="code">${esc(bm)}</div>
    <button class="btn small" data-copy="${esc(bm)}">📋 ${esc(t('copy'))}</button>
    <h3>📋 ${esc(t('helpAnyTitle'))}</h3>
    <p class="small">${esc(t('helpAny'))}</p>`;
  $('#shareHelpBody').onclick = async (e) => {
    const b = e.target.closest('[data-copy]');
    if (!b) return;
    try { await navigator.clipboard.writeText(b.dataset.copy); toast(t('copied')); } catch { toast(b.dataset.copy); }
  };
  $('#shareHelpDlg').showModal();
}

function updateTextImages() {
  $('#textImagesInfo').textContent = state.textImages.length ? t('imagesAttached', { n: state.textImages.length }) : '';
}

async function handleLaunch() {
  const params = new URLSearchParams(location.search);
  if (!params.has('shared') && !params.has('url') && !params.has('text')) return;
  history.replaceState(null, '', location.pathname);
  let file = null, text = '';
  if (params.has('shared')) {
    try {
      const cache = await caches.open('truthlens-share');
      const res = await cache.match('shared-file');
      const txt = await cache.match('shared-text');
      if (res) {
        const blob = await res.blob();
        const name = decodeURIComponent(res.headers.get('x-filename') || 'shared');
        file = new File([blob], name, { type: blob.type });
      }
      if (txt) text = (await txt.text()).trim();
      await cache.delete('shared-file'); await cache.delete('shared-text');
    } catch (e) { console.warn('share load failed', e); }
  }
  text = [text, params.get('url'), params.get('text'), params.get('title')].filter(Boolean).join('\n').trim();
  const url = extractUrl(text);
  if (file) {
    setFile(file);
    if (text) $('#mediaContext').value = text;
  } else if (url) {
    setLink(url);
    const rest = text.replace(url, '').trim();
    if (rest) $('#mediaContext').value = rest;
  } else if (text) {
    setMode('text'); $('#newsText').value = text;
  } else return;
  if (params.get('auto') === '0') return;
  await fetcherProbe;
  // Shared from another app → analyze right away (works without any API key; keys add AI analysis).
  run();
}

/* ------------------------------ Progress UI ------------------------------ */

const steps = {};
function resetSteps(list) {
  const ol = $('#steps');
  ol.innerHTML = '';
  if (linkStepDone && !list.some(([id]) => id === 'link')) list = [['link', linkStepDone[0]], ...list];
  for (const [id, label] of list) {
    const li = document.createElement('li');
    li.dataset.id = id;
    li.innerHTML = `<span class="st">○</span><span class="lb">${esc(label)}</span>`;
    ol.appendChild(li);
    steps[id] = li;
  }
  if (linkStepDone && steps.link && !list.__fresh) step('link', linkStepDone[2] || 'done', linkStepDone[1]);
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
  if (e?.code === 'LINK') return e.message;
  const m = String(e?.message || '').match(/^(AI_BUSY|AI_QUOTA|AI_TIMEOUT|AI_NO_MODEL|AI_KEY_INVALID|AI_DISABLED)\b:?\s*(.*)$/s);
  if (m) return t('err_' + m[1]) + (m[2] ? ` (${m[2].slice(0, 160)})` : '');
  const code = e?.code || (e?.message === 'DECODE_FAILED' ? 'DECODE' : 'UNKNOWN');
  const base = t('err_' + code) || t('err_UNKNOWN');
  const msg = e?.message && e.message !== code && e.message !== 'DECODE_FAILED' ? e.message : '';
  return base + (msg ? ` (${msg})` : '');
}

/* ------------------------------ Run analysis ------------------------------ */

async function run() {
  if (state.busy) return;
  if (state.mode === 'media' && !state.file && !state.link) { toast(t('needFile')); return; }
  if (state.mode === 'text') {
    if (!$('#newsText').value.trim() && !state.textImages.length) { toast(t('needText')); return; }
  }
  state.busy = true;
  state.abort = new AbortController();
  $('#runBtn').disabled = true;
  $('#report').hidden = true;
  $('#progress').hidden = false;
  $('#progress').scrollIntoView({ behavior: 'smooth', block: 'start' });
  const stopTimer = startTimer();
  linkStepDone = null;
  try {
    await wakeServer();
    const ids = expandBuiltin(configuredIds().filter(id => settings.selected.includes(id)));
    const rep = state.mode === 'media' ? await runMedia(ids) : await runText(ids);
    if (rep && state.link) rep.source = { url: state.link.url, platform: state.link.platform.name, icon: state.link.platform.icon, info: state.link.info || null };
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

/** Times mentioned in the user's text: "0:05", "1:02.5", "5秒", "第5秒", "5s". */
function parseTimes(text, duration) {
  const out = [];
  for (const m of text.matchAll(/(\d{1,2}):(\d{1,2}(?:\.\d+)?)/g)) out.push(+m[1] * 60 + +m[2]);
  for (const m of text.matchAll(/(?:第\s*)?(\d+(?:\.\d+)?)\s*(?:秒|s\b|sec)/gi)) out.push(+m[1]);
  const uniq = [...new Set(out.filter(x => Number.isFinite(x) && x >= 0 && (!duration || x <= duration + 1)).map(x => Math.round(x * 10) / 10))];
  return uniq.slice(0, 2);
}

async function runFollowup(question) {
  if (state.busy) return;
  const rep = state.report;
  const lr = state.lastRun;
  if (!rep || !lr || lr.reportId !== rep.id) { toast(t('followupNoFile')); return; }
  if (!question) { toast(t('needQuestion')); $('#followupText')?.focus(); return; }
  const prevOk = rep.results.filter(r => r.ok);
  const ids = [...new Set(prevOk.map(r => r.providerId))].filter(id => configuredIds().includes(id) || (id === 'builtin2' && builtinAvailable()));
  if (!ids.length) { toast(t('err_AI_DISABLED') || t('needModelForLink')); return; }
  state.busy = true;
  state.abort = new AbortController();
  $('#report').hidden = true;
  $('#progress').hidden = false;
  $('#progress').scrollIntoView({ behavior: 'smooth', block: 'start' });
  const stopTimer = startTimer();
  try {
    await wakeServer();
    const times = lr.kind === 'video' ? parseTimes(question, lr.duration) : [];
    resetSteps([
      ...(times.length ? [['close', t('stepCloseups')]] : []),
      ...ids.map(id => ['p_' + id, t('stepModel', { m: providerLabel(id) })]),
      ['report', t('stepReport')],
    ]);
    let closeups = [];
    if (times.length) {
      step('close', 'active');
      const at = times.flatMap(tm => [-0.8, -0.4, 0, 0.4, 0.8].map(d => tm + d));
      const shots = await extractFramesAt(lr.file, at, { maxDim: 1280 });
      closeups = shots.map((f, k) => ({ label: `Close-up C${Math.floor(k / 5) + 1}.${(k % 5) + 1} @ ${fmtTime(f.time)}`, dataUrl: f.dataUrl, thumb: f.thumb, time: f.time }));
      step('close', 'done', closeups.length + '');
    }
    const previous = prevOk.map(r => ({ who: r.providerName, verdict: r.result.verdict, ai_probability: r.result.ai_probability, summary: r.result.summary, fake: r.result.fake_evidence.map(e => e.title), real: r.result.real_evidence.map(e => e.title) }));
    // Close-ups first, then some of the original frames for context (models have image limits).
    const images = closeups.length ? [...closeups, ...lr.allImages.filter(im => /^Frame/.test(im.label)).filter((_, i, a) => i % Math.ceil(a.length / 4) === 0)] : lr.allImages;
    const system = mediaSystemPrompt(getLang(), FOLLOWUP_SCHEMA);
    const user = followupUserPrompt({ previous, question, closeups, nativeVideo: false, kind: lr.kind });
    const userNative = followupUserPrompt({ previous, question, closeups, nativeVideo: true, kind: lr.kind });
    const results = await runProviders(ids, (id) => ({
      system, user, userNative, schema: FOLLOWUP_SCHEMA, images,
      videoFile: isNative(id) && lr.nativeGemini ? lr.file : null,
    }), (j) => ({ ...normalizeMedia(j), reply_to_user: String(j?.reply_to_user || '') }));
    step('report', 'active');
    const okNew = results.filter(r => r.ok);
    if (!okNew.length) throw Object.assign(new Error(results.map(r => `${r.providerName}: ${r.errorText}`).join('\n')), { code: 'ALL_FAILED' });
    const consensus = mediaConsensus(okNew, lr.meta, lr.pixel);
    const label = (c) => `${t('v_' + c.verdict)}${c.ai_probability != null ? ` ${c.ai_probability}%` : ''}`;
    const next = {
      ...rep,
      results,
      consensus,
      frames: [...rep.frames.filter(f => !f.closeup), ...closeups.map((c, k) => ({ index: 100 + k, time: c.time, thumb: c.thumb, closeup: true }))],
      dialog: [...(rep.dialog || []), {
        q: question, closeups: times.map(fmtTime),
        replies: okNew.map(r => ({ who: r.model || r.providerName, text: r.result.reply_to_user || r.result.summary })),
        before: label(rep.consensus), after: label(consensus),
      }],
    };
    step('report', 'done');
    state.report = next;
    showReport(next);
    saveReport(stripForHistory(next));
  } catch (e) {
    if (e?.code === 'ABORTED' || e?.name === 'AbortError') toast(t('cancelled'));
    else { console.error(e); toast(errorText(e), 6000); $('#report').hidden = false; }
  } finally {
    stopTimer();
    state.busy = false;
    $('#progress').hidden = true;
  }
}

/** The free server sleeps when idle: wake it as a visible step (30–90 s) before analysing. */
async function wakeServer() {
  const f = state.fetcher;
  if (!f || f.ok === true || f.sameOrigin) return;
  resetSteps([['wake', t('stepWake')]]);
  step('wake', 'active', t('stepWakeHint'));
  try {
    if (f.ok === null && f.health) await f.health;
    if (f.ok !== true) {
      // The first check may have timed out during a cold start: ask again.
      const j = await fetcherHealth(f.base, f.token, 120000);
      f.ok = !!(j.ytdlp || j.ai); f.ai = j.ai || null; f.ytdlp = !!j.ytdlp; f.version = j.version || '';
    }
  } catch { f.ok = false; }
  updateFetcherStatus(); renderChips();
  step('wake', f.ok ? 'done' : 'fail', f.ok ? '' : t('fetcherBad'));
  if (f.ok) linkStepDone = null;
  if (state.abort?.signal.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
}

function providerLabel(id) {
  if (isBuiltin(id)) return `✨ ${t('builtinName')}${state.builtinPins?.[id] ? ` (${state.builtinPins[id]})` : ''}`;
  return `${PROVIDERS[id].icon} ${PROVIDERS[id].name}`;
}

async function runProviders(ids, buildReq, normalize) {
  const signal = state.abort.signal;
  const tasks = ids.map(async (id) => {
    const cfg = providerCfg(id);
    step('p_' + id, 'active');
    try {
      const req = buildReq(id);
      req.onStatus = (s) => step('p_' + id, 'active', t('status_' + s));
      const out = await analyzeWith(id, cfg, req, signal);
      step('p_' + id, 'done', `${(out.ms / 1000).toFixed(1)}s`);
      let note = '';
      if (out.note) note = t('nativeFallbackNote');
      if (isBuiltin(id) && out.skipped?.length && cfg.proxy?.model) note = t('choiceSkipped', { m: cfg.proxy.model, why: out.skipped[0].replace(/^[^:]+:\s*/, '').slice(0, 120) });
      return { providerId: id, providerName: isBuiltin(id) ? t('builtinName') : PROVIDERS[id].name, model: out.model, ok: true, result: normalize(out.json), ms: out.ms, nativeVideo: !!out.nativeVideo, imagesUsed: out.imagesUsed ?? (req.images || []).length, sources: out.sources || [], note };
    } catch (e) {
      if (e?.code === 'ABORTED') throw e;
      step('p_' + id, 'fail', e.code || '');
      return { providerId: id, providerName: isBuiltin(id) ? t('builtinName') : PROVIDERS[id].name, model: cfg.model, ok: false, errorText: errorText(e) };
    }
  });
  let results = await Promise.all(tasks);
  // Both recommended models unavailable this time → let the server pick any working model.
  const pinned = results.filter(r => isBuiltin(r.providerId) && state.builtinPins?.[r.providerId]);
  if (pinned.length && pinned.every(r => !r.ok)) {
    const why = pinned.map(r => `${r.model}: ${r.errorText}`).join('；').slice(0, 200);
    const pins = state.builtinPins;
    state.builtinPins = null;
    step('p_builtin', 'active', t('recFallbackStep'));
    try {
      const req = buildReq('builtin');
      const out = await analyzeWith('builtin', providerCfg('builtin'), req, signal);
      step('p_builtin', 'done', `${(out.ms / 1000).toFixed(1)}s`);
      const fb = { providerId: 'builtin', providerName: t('builtinName'), model: out.model, ok: true, result: normalize(out.json), ms: out.ms, nativeVideo: !!out.nativeVideo, imagesUsed: out.imagesUsed ?? (req.images || []).length, sources: out.sources || [], note: t('recBothFailed', { why }) };
      results = [...results.filter(r => !isBuiltin(r.providerId)), fb];
    } catch (e) {
      if (e?.code === 'ABORTED') throw e;
      step('p_builtin', 'fail', e.code || '');
    } finally { state.builtinPins = pins; }
  }
  return results;
}

async function resolveLink(ids) {
  const { url, platform } = state.link;
  const label = t('stepLink', { p: platform.name });
  const list = [['link', label]]; list.__fresh = true;
  resetSteps(list);
  step('link', 'active');
  const signal = state.abort.signal;
  const errors = [];
  if (fetcherAvailable()) {
    step('link', 'active', state.fetcher.ok === true ? t('downloading') : t('fetcherWaking'));
    try {
      const r = await fetchViaService(state.fetcher.base, state.fetcher.token, url, signal);
      state.fetcher.ok = true; updateFetcherStatus();
      state.link.info = r.info || null;
      state.link.coverOnly = !!r.coverOnly;
      state.link.fileId = r.fileId || null;
      setFile(r.file, { fromLink: true });
      const extra = r.coverOnly ? t('coverOnlyShort') : `${(r.file.size / 1048576).toFixed(1)} MB`;
      step('link', 'done', extra);
      linkStepDone = [label, extra];
      return { mode: 'file' };
    } catch (e) {
      if (e.code === 'ABORTED' || e.name === 'AbortError') throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
      if (e.code === 'FETCHER_DOWN') { state.fetcher.ok = false; updateFetcherStatus(); }
      if (e.info) state.link.info = e.info;
      errors.push(e);
    }
  }
  if (isDirectMedia(url)) {
    try {
      const f = await fetchDirect(url, signal);
      setFile(f, { fromLink: true });
      step('link', 'done'); linkStepDone = [label, ''];
      return { mode: 'file' };
    } catch (e) {
      if (e.name === 'AbortError') throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
      errors.push(new LinkError('DIRECT_BLOCKED'));
    }
  }
  const yid = platform.id === 'youtube' ? youtubeId(url) : null;
  if (yid) {
    const thumb = await youtubeThumb(yid);
    if (ids.some(isNative) || thumb) {
      const extra = ids.some(isNative) ? t('youtubeViaGemini') : t('thumbOnlyShort');
      step('link', 'done', extra); linkStepDone = [label, extra];
      return { mode: 'youtube', url: canonicalYoutube(yid), thumb, errors };
    }
  }
  const err = errors[0] || new LinkError('NO_FETCHER');
  const short = t('lerr_' + err.code) || err.code;
  step('link', 'fail', short);
  linkStepDone = [label, short, 'fail'];
  return { mode: 'context', error: err };
}

function postInfoForPrompt() {
  if (!state.link) return null;
  const i = state.link.info || {};
  const o = { url: state.link.url, platform: state.link.platform.name };
  for (const k of ['title', 'description', 'uploader', 'uploader_id', 'channel_follower_count', 'upload_date', 'duration', 'view_count', 'like_count', 'comment_count', 'repost_count', 'tags']) if (i[k] != null && i[k] !== '') o[k] = i[k];
  return o;
}

async function runMedia(ids) {
  if (state.link && !state.file) {
    const r = await resolveLink(ids);
    if (r.mode === 'youtube') return runYoutube(ids, r);
    if (r.mode === 'context') {
      if (!ids.length) return runLinkBasic(r.error);
      return runLinkContext(ids, r.error);
    }
  }
  return runMediaFile(ids);
}

async function runYoutube(ids, yt) {
  resetSteps([
    ...ids.map(id => ['p_' + id, t('stepModel', { m: providerLabel(id) }) + (isNative(id) ? ` (${t('withFullVideo')})` : ` (${t('thumbOnlyShort')})`)]),
    ['report', t('stepReport')],
  ]);
  const frames = yt.thumb ? [{ index: 1, time: null, thumb: yt.thumb.thumb, dataUrl: yt.thumb.dataUrl }] : [];
  const images = frames.map(f => ({ label: 'Frame 1 (video cover thumbnail)', dataUrl: f.dataUrl }));
  const post = postInfoForPrompt();
  const ctx = $('#mediaContext').value.trim();
  const base = { kind: 'video', fileName: '', facts: {}, metaFindings: [], pixelFindings: [], pixelMetrics: {}, frames, context: ctx, post };
  const system = mediaSystemPrompt(getLang());
  let thumbUsed = false;
  const results = await runProviders(ids, (id) => {
    if (isNative(id)) {
      return { system, user: mediaUserPrompt({ ...base, nativeVideo: true }), userNative: mediaUserPrompt({ ...base, nativeVideo: true }), schema: MEDIA_SCHEMA, images, videoUrl: yt.url, search: PROVIDERS[id].search && settings.search };
    }
    if (!images.length) throw Object.assign(new Error(''), { code: 'NEED_FETCHER' });
    thumbUsed = true;
    return { system, user: mediaUserPrompt({ ...base, thumbnailOnly: true }), schema: MEDIA_SCHEMA, images, search: PROVIDERS[id].search && settings.search };
  }, normalizeMedia);
  step('report', 'active');
  const empty = { findings: [], score: 0, metadataStrings: [] };
  const consensus = mediaConsensus(results, empty, { score: 0 });
  step('report', 'done');
  return {
    id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    mode: 'media', kind: 'video', fileName: state.link.url, createdAt: Date.now(),
    consensus, results, local: { meta: empty, pixel: { findings: [] }, facts: {} },
    frames: frames.map(f => ({ index: f.index, time: null, thumb: f.thumb })), maps: null,
    notice: thumbUsed ? { type: 'thumbOnly' } : null,
  };
}

async function runLinkContext(ids, err) {
  const { url, platform } = state.link;
  const ctx = $('#mediaContext').value.trim();
  const text = `Social-media / web post to verify: ${url}
Platform: ${platform.name}
${ctx ? `Context supplied by the user: ${ctx}\n` : ''}${state.link.info ? `Post data visible without login: ${JSON.stringify({ title: state.link.info.title, description: state.link.info.description, uploader: state.link.info.uploader })}\n` : ''}The video itself could not be downloaded for frame-by-frame analysis. Find out (search the web / open the link) what this post shows, whether this video is known to be AI-generated, edited, staged or misattributed, whether fact-checkers covered it, who posted it originally and when. Put the post's key claims in "claims" — including the implicit claim that the footage is real and shows what the caption says.`;
  const rep = await runTextCore(ids, { text, imgs: [], forceSearch: true, fileName: url });
  rep.notice = { type: 'noVideo', reason: linkErrorText(err) };
  return rep;
}

/** No AI model and no video: show what can be checked without a model. */
async function runLinkBasic(err) {
  const post = analyzePostText(state.link.info, t);
  const meta = { findings: post.findings, score: post.score, generators: post.generators, metadataStrings: [], postAi: post.score >= 30 };
  const consensus = mediaConsensus([], meta, { score: 0 });
  return {
    id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    mode: 'media', kind: 'video', fileName: state.link.url, createdAt: Date.now(),
    consensus, results: [], local: { meta, pixel: { findings: [] }, facts: {} }, frames: [], maps: null,
    notice: { type: 'noVideoBasic', reason: linkErrorText(err) },
    tips: verifyLinks(state.link.url, getLang(), { isLink: true }),
  };
}

/** No AI model: rule-based check of a forwarded message. */
async function runTextLocal(text, files) {
  resetSteps([['prep', t('stepPrep')], ['report', t('stepReport')]]);
  step('prep', 'active');
  const imgs = await imagesToDataUrls(files, 720);
  const { findings, penalty } = analyzeTextLocal(text, t);
  step('prep', 'done');
  const credibility = Math.max(20, Math.min(60, 55 - penalty));
  step('report', 'done');
  return {
    id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    mode: 'text', kind: 'text', fileName: text.slice(0, 60).replace(/\s+/g, ' ') || t('screenshots'), createdAt: Date.now(),
    consensus: { verdict: credToVerdict(credibility), credibility, agreement: 'agree', ai_written_probability: 50, confidence: 'low', summaries: [{ who: '', text: t('textLocalSummary') }], localOnly: true },
    results: [], local: { textFindings: findings }, frames: imgs.map(im => ({ index: im.index, time: null, thumb: im.thumb })), maps: null,
    tips: verifyLinks(text.replace(/https?:\S+/g, '').trim() || text, getLang()),
  };
}

async function runMediaFile(ids) {
  const file = state.file;
  const kind = state.kind;
  const nativeGemini = kind === 'video' && settings.geminiVideo && ids.some(isNative);
  resetSteps([
    ['meta', t('stepMeta')],
    ['frames', kind === 'video' ? t('stepFrames') : t('stepImage')],
    ['pixel', t('stepPixel')],
    ...ids.map(id => ['p_' + id, t('stepModel', { m: providerLabel(id) }) + (isNative(id) && nativeGemini ? ` (${t('withFullVideo')})` : '')]),
    ['report', t('stepReport')],
  ]);

  step('meta', 'active');
  const meta = await state.metaPromise;
  if (state.link) {
    // Platforms always re-encode uploads and our downloader remuxes them, so these hints say nothing here.
    const drop = new Set(['editor', 'noCreation', 'genRes']);
    meta.findings = meta.findings.filter(f => !drop.has(f.code));
    meta.findings.unshift({ level: 'info', title: t('f_platformFile'), detail: t('f_platformFileDetail') });
    if (state.link.coverOnly) meta.findings.unshift({ level: 'warn', title: t('f_coverOnly'), detail: t('f_coverOnlyDetail') });
    const post = analyzePostText(state.link.info, t);
    meta.findings = [...post.findings, ...meta.findings];
    meta.score = (meta.score || 0) + post.score;
    meta.generators = [...new Set([...(meta.generators || []), ...post.generators])];
    meta.postAi = post.score >= 30;
  }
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
    frames, context: ctx, metadataStrings: meta.metadataStrings, post: postInfoForPrompt(), thumbnailOnly: !!state.link?.coverOnly,
  };
  // Motion pairs (two frames 1/15 s apart) let still-image models see temporal "texture boiling" / morphing.
  const motion = kind === 'video' ? pairs.slice(0, 2).filter(p => p.aUrl).flatMap((p, k) => [
    { label: `Motion pair M${k + 1}-A @ ${fmtTime(p.t)}`, dataUrl: p.aUrl },
    { label: `Motion pair M${k + 1}-B @ ${fmtTime(p.t + 1 / 15)} (1/15 s later)`, dataUrl: p.bUrl },
  ]) : [];
  const allImages = [...images, ...motion];
  const system = mediaSystemPrompt(getLang());
  const user = mediaUserPrompt({ ...base, nativeVideo: false, motionPairs: motion.length / 2 });
  const userNative = mediaUserPrompt({ ...base, nativeVideo: true, motionPairs: motion.length / 2 });

  const results = await runProviders(ids, (id) => {
    const supportsSearch = PROVIDERS[id].search && settings.search;
    if (!images.length && !(isNative(id) && nativeGemini)) throw Object.assign(new Error('no frames'), { code: 'DECODE' });
    if (isBuiltin(id) && nativeGemini && kind === 'video') {
      // All stills go to the server: models that can't watch the video use them; the server trims them for Gemini.
      return { system, user, userNative, schema: MEDIA_SCHEMA, images: allImages, videoFile: file, search: supportsSearch };
    }
    return {
      system, user, userNative, schema: MEDIA_SCHEMA, images: allImages,
      videoFile: isNative(id) && nativeGemini ? file : null,
      search: supportsSearch,
    };
  }, normalizeMedia);

  step('report', 'active');
  const consensus = mediaConsensus(results, meta, pixel);
  step('report', 'done');
  const reportId = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  // Keep what we need for a follow-up ("I think you're wrong because…") in this session.
  state.lastRun = { reportId, ids, file, kind, allImages, nativeGemini, meta, pixel, duration: meta.facts.duration || (frames.at(-1)?.time ?? 0) + 1 };
  return {
    id: reportId,
    mode: 'media', kind, fileName: file.name, createdAt: Date.now(),
    consensus, results,
    local: { meta: { findings: meta.findings, metadataStrings: meta.metadataStrings, score: meta.score }, pixel, facts },
    frames: frames.map(f => ({ index: f.index, time: f.time, thumb: f.thumb })),
    maps,
    notice: state.link?.coverOnly ? { type: 'coverOnly' } : null,
    tips: results.some(r => r.ok) ? null : verifyLinks(state.link ? state.link.url : file.name, getLang(), { isLink: true }),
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
    if (!meta.strongAi && !meta.generators?.length && !meta.postAi) p = Math.max(30, Math.min(70, p));
    confidence = meta.strongAi || meta.postAi ? 'medium' : 'low';
    const hasSignal = meta.strongAi || meta.generators?.length || meta.postAi;
    summaries.push({ who: '', text: t(hasSignal ? 'localOnlyAiSummary' : 'localOnlySummary') });
    if (!hasSignal) {
      // Without an AI model nothing looked at the picture: don't pretend with a 50% score.
      return { verdict: 'not_analyzed', ai_probability: null, confidence: 'low', agreement: 'agree', summaries, manipulation_type: 'unknown', suspected_generator: '', metaOverride: false, localOnly: true };
    }
  }
  let metaOverride = false;
  if (meta.strongAi && p < 90) { p = 92; metaOverride = true; }
  verdict = probToVerdict(p);
  if (!suspected_generator && meta.generators?.length) suspected_generator = meta.generators.join(', ');
  return { verdict, ai_probability: p, confidence, agreement, summaries, manipulation_type, suspected_generator, metaOverride };
}

async function runText(ids) {
  const text = $('#newsText').value.trim();
  const imgs0 = state.textImages;
  if (!ids.length) return runTextLocal(text, imgs0);
  return runTextCore(ids, { text, files: imgs0, forceSearch: false });
}

async function runTextCore(ids, { text, files = [], imgs: given, forceSearch, fileName }) {
  resetSteps([
    ['prep', t('stepPrep')],
    ...ids.map(id => ['p_' + id, t('stepModel', { m: providerLabel(id) })]),
    ['report', t('stepReport')],
  ]);
  step('prep', 'active');
  const imgs = given || await imagesToDataUrls(files, +settings.res || 1568);
  step('prep', 'done');
  const useSearch = (id) => PROVIDERS[id].search && (settings.search || forceSearch);
  const results = await runProviders(ids, (id) => ({
    system: textSystemPrompt(getLang(), useSearch(id)),
    user: textUserPrompt({ text, imageCount: imgs.length }),
    schema: TEXT_SCHEMA,
    images: imgs.map((im, i) => ({ label: `Screenshot ${i + 1}`, dataUrl: im.dataUrl })),
    search: useSearch(id),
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
    mode: 'text', kind: 'text', fileName: fileName || text.slice(0, 60).replace(/\s+/g, ' ') || t('screenshots'), createdAt: Date.now(),
    consensus, results, local: {}, frames: imgs.map(im => ({ index: im.index, time: null, thumb: im.thumb })), maps: null,
  };
}

function stripForHistory(rep) {
  const copy = JSON.parse(JSON.stringify(rep));
  delete copy.canFollowup;
  return copy;
}

/* ------------------------------ Report ------------------------------ */

function showReport(rep) {
  rep.canFollowup = !!(state.lastRun && state.lastRun.reportId === rep.id && rep.mode === 'media');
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
    if (act === 'retry') { run(); return; }
    if (act === 'followup') { runFollowup(($('#followupText')?.value || '').trim()); return; }
    if (act === 'share') {
      const c = rep.consensus;
      const v = t((rep.mode === 'text' ? 'tv_' : 'v_') + c.verdict);
      navigator.share({ title: 'TruthLens', text: `${v} — ${rep.mode === 'text' ? t('credibility') : t('aiProb')} ${(rep.mode === 'text' ? c.credibility : c.ai_probability) ?? '—'}%\n${c.summaries.map(s => s.text).join('\n')}` }).catch(() => {});
    }
    if (act === 'new') {
      $('#report').hidden = true; state.report = null;
      if (state.mode === 'media') { clearLink(); clearFile(); } else { $('#newsText').value = ''; state.textImages = []; updateTextImages(); }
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
  box.innerHTML = Object.entries(PROVIDERS).filter(([id]) => !isBuiltin(id)).map(([id, p]) => {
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
  $('#setFetcherUrl').value = settings.fetcherUrl || '';
  $('#setFetcherUrl').placeholder = DEFAULT_FETCHER_URL ? `${DEFAULT_FETCHER_URL} (${t('defaultWord')})` : 'https://truthlens-xxxx.onrender.com';
  $('#setFetcherToken').value = settings.fetcherToken || '';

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
  const fu = $('#setFetcherUrl').value.trim().replace(/\/api\/?.*$/, '');
  const changed = fu !== (settings.fetcherUrl || '') || $('#setFetcherToken').value.trim() !== (settings.fetcherToken || '');
  settings.fetcherUrl = fu;
  settings.fetcherToken = $('#setFetcherToken').value.trim();
  if (changed) setTimeout(initFetcher, 0);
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
    const val = (r.mode === 'text' ? c.credibility : c.ai_probability) ?? '—';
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
