// Report rendering (DOM) and export helpers.
import { fmtTime } from './media.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function linkify(s) {
  return esc(s).replace(/https?:\/\/[^\s<>"')\]]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);
}

const STRENGTH_ORDER = { strong: 0, moderate: 1, weak: 2 };

export function verdictClass(mode, verdict) {
  if (mode === 'text') return ({ false: 'ai', likely_false: 'ai', misleading: 'warn', uncertain: 'warn', likely_true: 'real', true: 'real' })[verdict] || 'warn';
  return ({ ai_generated: 'ai', likely_ai: 'ai', uncertain: 'warn', likely_real: 'real', real: 'real', not_analyzed: 'none' })[verdict] || 'warn';
}

function gauge(value, cls, label) {
  const r = 52, c = 2 * Math.PI * r;
  if (value == null) {
    return `<div class="gauge"><svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="${r}" fill="none" stroke="rgba(255,255,255,.08)" stroke-width="12"/></svg><div class="num"><b>—</b><span>${esc(label)}</span></div></div>`;
  }
  const color = cls === 'ai' ? 'var(--ai)' : cls === 'real' ? 'var(--real)' : 'var(--warn)';
  return `<div class="gauge" aria-label="${esc(label)} ${value}%">
    <svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="${r}" fill="none" stroke="rgba(255,255,255,.08)" stroke-width="12"/>
    <circle cx="60" cy="60" r="${r}" fill="none" stroke="${color}" stroke-width="12" stroke-linecap="round" stroke-dasharray="${(value / 100) * c} ${c}"/></svg>
    <div class="num"><b>${value}%</b><span>${esc(label)}</span></div></div>`;
}

function frameBox(frame, ev, cls) {
  if (!frame) return '';
  const b = ev.box && ev.box.length === 4 ? ev.box : null;
  // Accept both 0..1 and 0..100 / 0..1000 coordinates.
  let box = '';
  if (b) {
    let [x, y, w, h] = b;
    const mx = Math.max(x, y, w, h);
    const div = mx > 100 ? 1000 : mx > 1.5 ? 100 : 1;
    x /= div; y /= div; w /= div; h /= div;
    if (w > 0 && h > 0) box = `<div class="bbox" style="left:${(x * 100).toFixed(2)}%;top:${(y * 100).toFixed(2)}%;width:${(Math.min(w, 1 - x) * 100).toFixed(2)}%;height:${(Math.min(h, 1 - y) * 100).toFixed(2)}%"></div>`;
  }
  const ts = frame.time != null ? `<span class="ts">#${frame.index} · ${fmtTime(frame.time)}</span>` : `<span class="ts">#${frame.index}</span>`;
  return `<div class="frame-box ${cls}" data-zoom="1" data-time="${frame.time ?? ''}"><img src="${frame.thumb}" alt="frame ${frame.index}" loading="lazy"/>${box}${ts}</div>`;
}

function evidenceHtml(list, frames, kind, t) {
  if (!list.length) return `<p class="muted">${esc(t('noEvidence'))}</p>`;
  return `<div class="ev-list">${list.map(ev => {
    const frame = frames.find(f => f.index === ev.frame_index);
    const cls = kind === 'fake' ? 'fake' : 'genuine';
    const tags = [
      `<span class="pill ${ev.strength === 'strong' ? (kind === 'fake' ? 'ai' : 'real') : ''}">${esc(t('strength_' + ev.strength))}</span>`,
      `<span class="pill">${esc(t('cat_' + ev.category) || ev.category)}</span>`,
      ev.timestamp ? `<span class="pill">⏱ ${esc(ev.timestamp)}</span>` : '',
      ev.frame_index > 0 && !frame ? `<span class="pill">#${ev.frame_index}</span>` : '',
    ].join('');
    return `<div class="ev ${cls} ${frame ? '' : 'noframe'}">
      ${frame ? frameBox(frame, ev, cls) : ''}
      <div><h4>${esc(ev.title)}</h4><p>${esc(ev.detail)}</p><div class="tags">${tags}</div>${ev.source ? `<div class="src">— ${esc(ev.source)}</div>` : ''}</div>
    </div>`;
  }).join('')}</div>`;
}

function findingsHtml(findings) {
  const icon = { ai: '🚩', real: '✅', warn: '⚠️', info: 'ℹ️' };
  return `<div class="local-grid">${findings.map(f => `<div class="finding ${f.level}"><span class="ic">${icon[f.level] || 'ℹ️'}</span><div><b>${esc(f.title)}</b><span>${linkify(f.detail)}</span></div></div>`).join('')}</div>`;
}

function modelCards(results, mode, t) {
  return `<div class="model-results">${results.map(r => {
    if (!r.ok) return `<div class="model-card err"><div class="mh"><span class="mn">${esc(r.providerName)}</span><span class="pill ai">${esc(t('failed'))}</span></div><div class="mm">${esc(r.model || '')}</div><p class="errmsg">${esc(r.errorText)}</p><button class="btn small" data-act="retry">🔄 ${esc(t('retry'))}</button></div>`;
    const v = r.result.verdict;
    const val = mode === 'text' ? r.result.credibility : r.result.ai_probability;
    const cls = verdictClass(mode, v);
    const color = cls === 'ai' ? 'var(--ai)' : cls === 'real' ? 'var(--real)' : 'var(--warn)';
    const extras = [r.nativeVideo ? `<span class="pill">🎞 ${esc(t('nativeVideoUsed'))}</span>` : (mode === 'text' ? '' : `<span class="pill warn">📷 ${esc(t('sawStills', { n: r.imagesUsed ?? '?' }))}</span>`), r.ms ? `<span class="pill">${(r.ms / 1000).toFixed(1)}s</span>` : ''].join('');
    return `<div class="model-card"><div class="mh"><span class="mn">${esc(r.providerName)}</span><span class="pill ${cls}">${esc(t((mode === 'text' ? 'tv_' : 'v_') + v))}</span></div>
      <div class="mm">${esc(r.model)}</div>
      <div class="bar"><i style="width:${val}%;background:${color}"></i></div>
      <div class="small muted">${esc(mode === 'text' ? t('credibility') : t('aiProb'))}: <b>${val}%</b> · ${esc(t('confidence'))}: ${esc(t('conf_' + r.result.confidence))}</div>
      <div class="row wrap gap" style="margin-top:6px">${extras}</div>
      ${r.note ? `<div class="small muted" style="margin-top:6px">${esc(r.note)}</div>` : ''}</div>`;
  }).join('')}</div>`;
}

function listHtml(items) {
  return items.length ? `<ul class="plain tips">${items.map(x => `<li>${linkify(x)}</li>`).join('')}</ul>` : '';
}

function reverseSearchTips(kind, t) {
  if (kind === 'text') return [];
  return [
    `${t('tipReverse')}: https://lens.google.com/ · https://tineye.com/ · https://yandex.com/images/`,
    `${t('tipC2pa')}: https://contentcredentials.org/verify`,
  ];
}

export function renderReport(el, rep, t) {
  const mode = rep.mode;
  const c = rep.consensus;
  const cls = verdictClass(mode, c.verdict);
  const ok = rep.results.filter(r => r.ok);
  const val = mode === 'text' ? c.credibility : c.ai_probability;
  const gLabel = mode === 'text' ? t('credibility') : t('aiProb');
  const pills = [
    `<span class="pill">${esc(t('confidence'))}: ${esc(t('conf_' + c.confidence))}</span>`,
    ok.length ? `<span class="pill">${esc(t('modelsUsed', { n: ok.length }))}</span>` : `<span class="pill warn">${esc(t('localOnly'))}</span>`,
    ok.length > 1 ? `<span class="pill ${c.agreement === 'agree' ? 'real' : 'warn'}">${esc(t(c.agreement === 'agree' ? 'modelsAgree' : 'modelsDisagree'))}</span>` : '',
    c.manipulation_type && c.manipulation_type !== 'unknown' && mode !== 'text' ? `<span class="pill">${esc(t('mt_' + c.manipulation_type))}</span>` : '',
    c.suspected_generator ? `<span class="pill ai">${esc(t('generator'))}: ${esc(c.suspected_generator)}</span>` : '',
    mode === 'text' && ok.length ? `<span class="pill">${esc(t('aiWritten'))}: ${c.ai_written_probability}%</span>` : '',
    c.metaOverride ? `<span class="pill ai">${esc(t('metaOverride'))}</span>` : '',
  ].join('');
  // Who judged, and what did it actually see?
  const judged = ok.map(r => `<div class="judged">🤖 ${esc(t('judgedBy'))} <b>${esc(r.model || r.providerName)}</b>${mode === 'text' ? '' : ` · ${esc(r.nativeVideo ? t('sawVideo') : t('sawStills', { n: r.imagesUsed ?? '?' }))}`}</div>`).join('');

  let html = `<div class="verdict-card ${cls}">
    <div class="verdict-top">${gauge(val, cls, gLabel)}
      <div class="verdict-text"><div class="muted small">${esc(t('verdictTitle'))}</div>
      <div class="verdict-label">${esc(t((mode === 'text' ? 'tv_' : 'v_') + c.verdict))}</div>
      <div class="verdict-meta">${pills}</div>${judged}</div></div>
    <div class="summary">${c.summaries.map(s => `<p>${s.who ? `<b>${esc(s.who)}：</b>` : ''}${esc(s.text)}</p>`).join('')}</div>
  </div>`;

  if (rep.dialog?.length) {
    html += `<div class="section-title">💬 ${esc(t('dialogTitle'))}</div><div class="dialog">${rep.dialog.map(d => `
      <div class="q">🙋 <b>${esc(t('youSaid'))}</b> ${esc(d.q)}${d.closeups?.length ? `<div class="small muted">🔍 ${esc(t('closeupsAt', { t: d.closeups.join('、') }))}</div>` : ''}</div>
      ${d.replies.map(r => `<div class="a">🤖 <b>${esc(r.who)}：</b>${esc(r.text)}</div>`).join('')}
      <div class="small muted">${esc(t('verdictChange', { a: d.before, b: d.after }))}</div>`).join('<hr/>')}</div>`;
  }
  if (rep.notice) {
    const nk = { noVideo: 'noticeNoVideo', noVideoBasic: 'noticeNoVideoBasic', coverOnly: 'noticeCoverOnly', thumbOnly: 'noticeThumbOnly' }[rep.notice.type] || 'noticeThumbOnly';
    html += `<div class="notice">⚠️ ${esc(t(nk))}${rep.notice.reason ? `<div class="small muted" style="margin-top:4px">${esc(rep.notice.reason)}</div>` : ''}</div>`;
  }
  if (rep.source) html += sourceHtml(rep.source, t);
  if (rep.results.length) {
    html += `<div class="section-title">🤖 ${esc(t('perModel'))}</div>${modelCards(rep.results, mode, t)}`;
  }

  if (mode === 'text') {
    const claims = ok.flatMap(r => r.result.claims.map(cl => ({ ...cl, who: r.providerName })));
    if (claims.length) {
      html += `<div class="section-title">🧾 ${esc(t('claimsTitle'))}</div><div class="claims">${claims.map(cl => `
        <div class="claim ${cl.assessment}"><q>${esc(cl.claim)}</q>
        <span class="pill ${cl.assessment === 'true' ? 'real' : cl.assessment === 'false' ? 'ai' : 'warn'}">${esc(t('ca_' + cl.assessment))}</span>
        <p>${esc(cl.explanation)}</p>${cl.sources.length ? `<div class="small">${esc(t('sources'))}: ${cl.sources.map(linkify).join(' · ')}</div>` : ''}
        <div class="src small muted">— ${esc(cl.who)}</div></div>`).join('')}</div>`;
    }
    if (rep.local?.textFindings) html += `<div class="section-title">🔎 ${esc(t('textLocalTitle'))}</div>${findingsHtml(rep.local.textFindings)}`;
    const flags = ok.flatMap(r => r.result.red_flags.map(x => ({ ...x, source: r.providerName, frame_index: -1, category: 'context_plausibility' })));
    const trust = ok.flatMap(r => r.result.trust_signals.map(x => ({ ...x, source: r.providerName, frame_index: -1, category: 'context_plausibility' })));
    if (ok.length) {
      html += `<div class="section-title">🚩 ${esc(t('redFlags'))}</div>${evidenceHtml(sortEv(flags), [], 'fake', t)}`;
      html += `<div class="section-title">✅ ${esc(t('trustSignals'))}</div>${evidenceHtml(sortEv(trust), [], 'real', t)}`;
    }
    const gsrc = [...new Set(ok.flatMap(r => r.sources || []))];
    if (gsrc.length) html += `<div class="section-title">🔗 ${esc(t('sources'))}</div>${listHtml(gsrc.slice(0, 20))}`;
  } else {
    const fake = sortEv(ok.flatMap(r => r.result.fake_evidence.map(e => ({ ...e, source: ok.length > 1 ? r.providerName : '' }))));
    const real = sortEv(ok.flatMap(r => r.result.real_evidence.map(e => ({ ...e, source: ok.length > 1 ? r.providerName : '' }))));
    if (ok.length) {
      html += `<div class="section-title">🚩 ${esc(t('fakeEvidence'))} <span class="pill ai">${fake.length}</span></div>${evidenceHtml(fake, rep.frames, 'fake', t)}`;
      html += `<div class="section-title">✅ ${esc(t('realEvidence'))} <span class="pill real">${real.length}</span></div>${evidenceHtml(real, rep.frames, 'real', t)}`;
    }
    html += `<div class="section-title">🔬 ${esc(t('localForensics'))}</div><p class="muted small">${esc(t('localForensicsNote'))}</p>${findingsHtml([...(rep.local.meta?.findings || []), ...(rep.local.pixel?.findings || [])])}`;
    if (rep.local.facts && Object.keys(rep.local.facts).length) {
      html += `<details class="card" style="margin-top:10px"><summary>${esc(t('techFacts'))}</summary><div class="file-facts">${factsRows(rep.local.facts, t)}</div>
        ${rep.local.meta?.metadataStrings?.length ? `<div class="small muted" style="word-break:break-all">${esc(rep.local.meta.metadataStrings.slice(0, 40).join(' | '))}</div>` : ''}</details>`;
    }
    if (rep.maps) {
      html += `<div class="section-title">🗺️ ${esc(t('forensicMaps'))}</div><div class="maps">
        <figure><img src="${rep.maps.elaUrl}" data-zoom-img="1" alt="ELA"/><figcaption>${esc(t('elaCaption'))}</figcaption></figure>
        <figure><img src="${rep.maps.noiseUrl}" data-zoom-img="1" alt="noise"/><figcaption>${esc(t('noiseCaption'))}</figcaption></figure></div>`;
    }
    if (rep.frames?.length > 1) {
      html += `<div class="section-title">🎞️ ${esc(t('framesAnalyzed'))}</div><div class="frames-strip">${rep.frames.map(f => frameBox(f, {}, '')).join('')}</div>`;
    }
  }

  const lim = [...new Set(ok.flatMap(r => r.result.limitations))];
  const tips = [...new Set([...ok.flatMap(r => r.result.verification_tips), ...(rep.tips || []), ...reverseSearchTips(mode, t)])];
  if (tips.length) html += `<div class="section-title">🧭 ${esc(t('nextSteps'))}</div>${listHtml(tips)}`;
  if (lim.length) html += `<div class="section-title">📌 ${esc(t('limitations'))}</div>${listHtml(lim)}`;

  if (rep.canFollowup && ok.length) {
    html += `<div class="card followup"><div class="section-title" style="margin-top:0">🤔 ${esc(t('followupTitle'))}</div>
      <p class="small muted">${esc(t('followupHint'))}</p>
      <textarea id="followupText" rows="3" placeholder="${esc(t('followupPlaceholder'))}"></textarea>
      <button class="btn primary" data-act="followup" style="margin-top:8px">🔁 ${esc(t('followupBtn'))}</button></div>`;
  } else if (rep.mode === 'media' && ok.length) {
    html += `<p class="small muted">💬 ${esc(t('followupNoFile'))}</p>`;
  }
  html += `<div class="export-row">
    <button class="btn small" data-act="md">⬇️ ${esc(t('exportMd'))}</button>
    <button class="btn small" data-act="json">⬇️ JSON</button>
    <button class="btn small" data-act="print">🖨️ ${esc(t('printPdf'))}</button>
    ${navigator.share ? `<button class="btn small" data-act="share">📤 ${esc(t('share'))}</button>` : ''}
    <button class="btn small primary" data-act="new">➕ ${esc(t('newCheck'))}</button>
  </div>`;
  el.innerHTML = html;
}

function fmtDate(d) {
  return /^\d{8}$/.test(d || '') ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : d;
}
function fmtNum(n) { return n == null ? '' : Number(n).toLocaleString(); }

function sourceHtml(src, t) {
  const i = src.info || {};
  const facts = [
    i.uploader ? `👤 ${esc(i.uploader)}${i.channel_follower_count ? ` (${fmtNum(i.channel_follower_count)} ${esc(t('followers'))})` : ''}` : '',
    i.upload_date ? `📅 ${esc(t('postedOn'))} ${esc(fmtDate(i.upload_date))}` : '',
    i.view_count != null ? `👁 ${fmtNum(i.view_count)}` : '',
    i.like_count != null ? `❤️ ${fmtNum(i.like_count)}` : '',
    i.duration ? `⏱ ${Math.round(i.duration)}s` : '',
  ].filter(Boolean).map(x => `<span class="pill">${x}</span>`).join(' ');
  const desc = [i.title && i.title !== i.description ? i.title : '', i.description].filter(Boolean).join('\n\n');
  return `<div class="section-title">📍 ${esc(t('sourceTitle'))}</div>
    <div class="source-card"><div class="st">${esc(src.icon || '🔗')} ${esc(src.platform)}</div>
    <div class="small"><a href="${esc(src.url)}" target="_blank" rel="noopener noreferrer">${esc(src.url)}</a></div>
    ${facts ? `<div class="row wrap gap" style="margin-top:8px">${facts}</div>` : ''}
    ${desc ? `<div class="desc">${esc(desc.slice(0, 1500))}</div>` : ''}
    ${i.tags?.length ? `<div class="small muted" style="margin-top:6px">${i.tags.slice(0, 20).map(x => '#' + esc(x)).join(' ')}</div>` : ''}</div>`;
}

function sortEv(list) {
  return [...list].sort((a, b) => (STRENGTH_ORDER[a.strength] ?? 1) - (STRENGTH_ORDER[b.strength] ?? 1));
}

export function factsRows(facts, t) {
  return Object.entries(facts).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => {
    let val = v;
    if (typeof v === 'boolean') val = v ? t('yes') : t('no');
    if (k === 'duration') val = fmtTime(v) + ` (${v}s)`;
    if (k === 'size') val = (v / 1024 / 1024).toFixed(2) + ' MB';
    return `<div><span>${esc(t('fact_' + k) || k)}</span><b>${esc(val)}</b></div>`;
  }).join('');
}

/* ------------------------------ Export ------------------------------ */

export function toMarkdown(rep, t) {
  const mode = rep.mode;
  const c = rep.consensus;
  const ok = rep.results.filter(r => r.ok);
  const L = [];
  L.push(`# TruthLens ${t('reportTitle')}`);
  L.push('');
  L.push(`- ${t('file')}: ${rep.fileName || '-'}`);
  if (rep.source) L.push(`- ${t('sourceTitle')}: ${rep.source.platform} ${rep.source.url}${rep.source.info?.uploader ? ` (${rep.source.info.uploader})` : ''}`);
  if (rep.notice) L.push(`- ⚠️ ${t({ noVideo: 'noticeNoVideo', noVideoBasic: 'noticeNoVideoBasic', coverOnly: 'noticeCoverOnly' }[rep.notice.type] || 'noticeThumbOnly')}`);
  L.push(`- ${t('date')}: ${new Date(rep.createdAt).toLocaleString()}`);
  L.push(`- ${t('verdictTitle')}: **${t((mode === 'text' ? 'tv_' : 'v_') + c.verdict)}**`);
  L.push(`- ${mode === 'text' ? t('credibility') : t('aiProb')}: ${(mode === 'text' ? c.credibility : c.ai_probability) ?? '—'}%`);
  L.push(`- ${t('confidence')}: ${t('conf_' + c.confidence)}`);
  L.push('');
  for (const s of c.summaries) L.push(`> ${s.who ? `**${s.who}**: ` : ''}${s.text}`);
  L.push('');
  L.push(`## ${t('perModel')}`);
  for (const r of rep.results) {
    if (!r.ok) { L.push(`- ${r.providerName} (${r.model}): ❌ ${r.errorText}`); continue; }
    const v = mode === 'text' ? r.result.credibility : r.result.ai_probability;
    L.push(`- ${r.providerName} (${r.model}): ${t((mode === 'text' ? 'tv_' : 'v_') + r.result.verdict)} — ${v}%`);
  }
  const evLine = (e, who) => `- **${e.title}** [${t('strength_' + e.strength)}${e.frame_index > 0 ? ` · #${e.frame_index}` : ''}${e.timestamp ? ` · ${e.timestamp}` : ''}] ${e.detail}${who ? ` _(${who})_` : ''}`;
  if (mode === 'text') {
    L.push('', `## ${t('claimsTitle')}`);
    for (const r of ok) for (const cl of r.result.claims) L.push(`- ${cl.claim} → **${t('ca_' + cl.assessment)}**: ${cl.explanation}${cl.sources.length ? ` (${cl.sources.join(', ')})` : ''}`);
    if (rep.local?.textFindings) { L.push('', `## ${t('textLocalTitle')}`); for (const f of rep.local.textFindings) L.push(`- **${f.title}**: ${f.detail}`); }
    L.push('', `## ${t('redFlags')}`);
    for (const r of ok) for (const e of r.result.red_flags) L.push(`- **${e.title}**: ${e.detail}`);
    L.push('', `## ${t('trustSignals')}`);
    for (const r of ok) for (const e of r.result.trust_signals) L.push(`- **${e.title}**: ${e.detail}`);
  } else {
    L.push('', `## ${t('fakeEvidence')}`);
    for (const r of ok) for (const e of r.result.fake_evidence) L.push(evLine(e, ok.length > 1 ? r.providerName : ''));
    L.push('', `## ${t('realEvidence')}`);
    for (const r of ok) for (const e of r.result.real_evidence) L.push(evLine(e, ok.length > 1 ? r.providerName : ''));
    L.push('', `## ${t('localForensics')}`);
    for (const f of [...(rep.local.meta?.findings || []), ...(rep.local.pixel?.findings || [])]) L.push(`- [${f.level}] **${f.title}**: ${f.detail}`);
  }
  const tips = [...new Set([...ok.flatMap(r => r.result.verification_tips), ...(rep.tips || [])])];
  if (tips.length) { L.push('', `## ${t('nextSteps')}`); for (const x of tips) L.push(`- ${x}`); }
  const lim = [...new Set(ok.flatMap(r => r.result.limitations))];
  if (lim.length) { L.push('', `## ${t('limitations')}`); for (const x of lim) L.push(`- ${x}`); }
  L.push('', `---`, t('disclaimer'));
  return L.join('\n');
}

export function download(name, text, type = 'text/plain') {
  const blob = new Blob([text], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
