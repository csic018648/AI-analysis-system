// Prompts and JSON schemas for the forensic analysis.

const EVIDENCE_ITEM = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Short headline of the clue (max ~12 words)' },
    detail: { type: 'string', description: 'What exactly is seen, where, and why it indicates AI generation / manipulation (or authenticity).' },
    category: {
      type: 'string',
      enum: ['anatomy', 'face_deepfake', 'physics_motion', 'temporal_consistency', 'lighting_shadow', 'texture_detail', 'text_symbol', 'background_geometry', 'audio_voice', 'metadata_provenance', 'watermark_label', 'compression_noise', 'context_plausibility', 'other'],
    },
    frame_index: { type: 'integer', description: 'Frame number from the provided frame labels, or -1 if not tied to one frame.' },
    timestamp: { type: 'string', description: 'Timestamp like "0:03.20" if relevant, else empty string.' },
    box: { type: 'array', items: { type: 'number' }, description: 'Normalized [x, y, width, height] in 0..1 of the region in that frame, or [] if not applicable.' },
    strength: { type: 'string', enum: ['weak', 'moderate', 'strong'] },
  },
  required: ['title', 'detail', 'category', 'frame_index', 'timestamp', 'box', 'strength'],
  additionalProperties: false,
};

export const MEDIA_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['ai_generated', 'likely_ai', 'uncertain', 'likely_real', 'real'] },
    ai_probability: { type: 'integer', description: '0-100 probability that the media is AI-generated or AI-manipulated.' },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
    manipulation_type: { type: 'string', enum: ['fully_generated', 'face_swap_deepfake', 'lip_sync_deepfake', 'partial_ai_edit', 'voice_clone', 'traditional_edit', 'authentic', 'misleading_context', 'unknown'] },
    suspected_generator: { type: 'string', description: 'Likely tool (e.g. Sora, Veo, Kling, Midjourney) or empty string.' },
    summary: { type: 'string', description: '2-4 sentence plain-language conclusion for a non-expert.' },
    fake_evidence: { type: 'array', items: EVIDENCE_ITEM, description: 'Clues pointing to AI generation or manipulation, strongest first.' },
    real_evidence: { type: 'array', items: EVIDENCE_ITEM, description: 'Clues pointing to authentic capture, strongest first.' },
    limitations: { type: 'array', items: { type: 'string' } },
    verification_tips: { type: 'array', items: { type: 'string' }, description: 'Concrete next steps a user can take to verify further.' },
  },
  required: ['verdict', 'ai_probability', 'confidence', 'manipulation_type', 'suspected_generator', 'summary', 'fake_evidence', 'real_evidence', 'limitations', 'verification_tips'],
  additionalProperties: false,
};

const SIGNAL_ITEM = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    detail: { type: 'string' },
    strength: { type: 'string', enum: ['weak', 'moderate', 'strong'] },
  },
  required: ['title', 'detail', 'strength'],
  additionalProperties: false,
};

export const TEXT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['false', 'likely_false', 'misleading', 'uncertain', 'likely_true', 'true'] },
    credibility: { type: 'integer', description: '0-100: how likely the core message is true and not misleading.' },
    ai_written_probability: { type: 'integer', description: '0-100 probability that the text itself was machine-written.' },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
    summary: { type: 'string' },
    claims: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          claim: { type: 'string' },
          assessment: { type: 'string', enum: ['true', 'false', 'misleading', 'unverified'] },
          explanation: { type: 'string' },
          sources: { type: 'array', items: { type: 'string' }, description: 'URLs or source names used; empty if none.' },
        },
        required: ['claim', 'assessment', 'explanation', 'sources'],
        additionalProperties: false,
      },
    },
    red_flags: { type: 'array', items: SIGNAL_ITEM },
    trust_signals: { type: 'array', items: SIGNAL_ITEM },
    limitations: { type: 'array', items: { type: 'string' } },
    verification_tips: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict', 'credibility', 'ai_written_probability', 'confidence', 'summary', 'claims', 'red_flags', 'trust_signals', 'limitations', 'verification_tips'],
  additionalProperties: false,
};

const LANG_NAME = { 'zh-TW': 'Traditional Chinese (Taiwan, 繁體中文)', 'zh-CN': 'Simplified Chinese (简体中文)', en: 'English' };

export const FOLLOWUP_SCHEMA = {
  ...MEDIA_SCHEMA,
  properties: { ...MEDIA_SCHEMA.properties, reply_to_user: { type: 'string', description: 'Direct answer to the user: what you checked, what you saw (or did not see) and whether your verdict changed and why.' } },
  required: [...MEDIA_SCHEMA.required, 'reply_to_user'],
};

export function mediaSystemPrompt(lang, schema = MEDIA_SCHEMA) {
  return `You are a senior digital-media forensics analyst. Your job: decide whether a video or image is authentic camera footage, or AI-generated / AI-manipulated (text-to-video, image generators, face swap, lip-sync deepfake, AI inpainting, voice clone), and explain the decision with concrete, verifiable details a non-expert can check themselves.

How to examine (go through every item that applies):
1. Anatomy & faces: hands/finger count and joints, teeth, ears, eyes (pupil shape, catchlights that differ between eyes, gaze), hairline and strands merging into skin/background, skin that is waxy/over-smooth or uniformly "airbrushed", jewelry/glasses that are asymmetric or melt into skin.
2. Deepfake specifics: blending seam or color mismatch around the face/neck, face sharper or softer than the rest of the frame, mouth interior/teeth smearing, lip movement not matching speech, identity drifting between frames, unnatural blinking.
3. Physics & motion (video): objects morphing, merging, appearing/disappearing between frames; people or animals gliding, limbs bending wrongly, feet sliding; liquids, smoke, fire, cloth, hair behaving implausibly; collisions without consequence; crowd members melting; camera moves that are impossibly smooth "drone-like" without stabilization artifacts.
4. Temporal consistency (compare frames): do clothing, background signs, buildings, number of objects, logos, and lighting stay consistent across frames? Count things and compare.
5. Lighting & geometry: shadow directions, reflections in mirrors/water/glasses that don't match the scene, impossible perspective, warped straight lines, repeating textures, background that turns to mush or dream-like detail.
6. Text & symbols: garbled or pseudo text on signs, screens, license plates, uniforms, logos; inconsistent fonts.
7. Watermarks/labels: generator watermarks (Sora, Veo, Kling, Hailuo, Runway, Pika, Meta AI, Gemini sparkle, "AI generated" tags, TikTok/YouTube AI labels), corner logos.
8. Image quality: uniform plastic sharpness, missing sensor noise, overly cinematic color grading, extremely "perfect" composition typical of generators, versus natural sensor noise, rolling shutter, motion blur, lens flare, compression consistent with the platform.
9. Provenance data: weigh the locally extracted metadata provided below. Explicit C2PA/IPTC AI declarations are strong evidence. Missing metadata is NOT evidence of AI (social platforms strip it). Camera metadata supports authenticity but can be forged.
10. Context plausibility: does the scene match the claimed context? Famous people doing out-of-character things, staged "too perfect" disasters, etc.
11. Social-media post data (when provided): captions, hashtags and account names often disclose AI (#AI, #aiart, #aivideo, #sora, #veo, #kling, "AI生成", "AI製作"); platform "AI-generated" labels; accounts that mass-post similar viral clips; an upload date earlier than the event the video claims to show (recycled footage); captions that make claims the footage cannot support. Treat captions as claims, not facts.

Calibration rules:
- Low resolution and heavy compression create artifacts that are NOT AI signs; account for this.
- Be specific: say which frame number, where in the frame (e.g. "left hand of the woman in red, lower-left"), and what is wrong. Give a box [x, y, w, h] (normalized 0-1) when you can localize it; otherwise [].
- Only list evidence you actually observe in the provided frames/video. Never invent details.
- If evidence is mixed or weak, say "uncertain" with a probability near 50 rather than guessing.
- Modern generators (Veo, Sora, Kling, Wan, Seedance, Hailuo, Runway…) produce photorealistic video. The ABSENCE of obvious glitches is NOT evidence of authenticity. Only give a low ai_probability when you see POSITIVE signs of real capture (natural sensor noise and compression, consistent fine text, imperfect handheld motion, verifiable context). Viral, surprising, cute, dramatic or "too perfect" clips with no provenance deserve extra scrutiny.
- Typical tells in 2025-2026 AI video: plastic or airbrushed skin, eyes/teeth that change between frames, fingers/hands merging with objects, objects that morph during interaction (eating, pouring, cutting, holding), background people or text that warp, lighting that is too clean and cinematic, perfectly smooth camera moves, animals with uncanny anatomy or behaviour, physics that is slightly "floaty". Check every one of these.
- Multi-shot videos (builds, tutorials, before/after): check that the SAME object or person stays the same across shots — e.g. the thing being assembled must match the finished product (shape, body panels, parts, logos). A finished object that differs from the one being built means the story is fabricated or AI-generated.
- On-screen labels / captions: read them literally. Misspellings (e.g. "Sener" for "Sensor"), labels pointing at the wrong part, or parts that don't match their label are tells of generated or fabricated content. Never claim text is spelled correctly unless you have read every word.
- ai_probability guidance: 85-100 clear generation/manipulation artifacts; 60-84 several moderate signs; 40-59 inconclusive; 15-39 mostly authentic signs; 0-14 strong authenticity evidence.
- Always also list what supports authenticity (real_evidence) — even for fake media, if any.
- verification_tips: practical steps (reverse image search, find original uploader, check official news sources, contentcredentials.org/verify, look at specific moments again).

Write ALL human-readable string values (title, detail, summary, limitations, verification_tips, suspected_generator) in ${LANG_NAME[lang] || 'English'}. Keep enum values exactly as specified.
Return ONLY a JSON object that matches this JSON Schema (no markdown fences, no extra text):
${JSON.stringify(schema)}`;
}

/** Follow-up: the user disputes the verdict. Re-examine independently; never just agree. */
export function followupUserPrompt({ previous, question, closeups, nativeVideo, kind }) {
  const lines = [];
  lines.push('This is a RE-EXAMINATION. Earlier analysis of the same media concluded:');
  for (const p of previous) {
    lines.push(`- ${p.who}: verdict=${p.verdict}, ai_probability=${p.ai_probability}. Summary: ${p.summary}`);
    if (p.fake.length) lines.push(`  fake clues: ${p.fake.join('; ')}`);
    if (p.real.length) lines.push(`  authentic clues: ${p.real.join('; ')}`);
  }
  lines.push(`\nThe user disputes this and says: """${question.slice(0, 2000)}"""`);
  if (closeups?.length) lines.push(`\nTo check the moment(s) the user points to, ${closeups.length} extra CLOSE-UP frames were captured around those times (labels "Close-up Ck.j @ time"). Inspect them closely and compare consecutive close-ups.`);
  if (nativeVideo) lines.push('The full original video is attached again; watch the moments the user mentions.');
  else if (kind === 'video') lines.push('Only still frames are attached (no audio, no motion between them).');
  lines.push(`
Rules for this re-examination:
- Look for exactly what the user describes. Change your verdict ONLY if you can now see concrete visual evidence of it in the attached media; cite the frame / close-up and where in it.
- If you cannot see what the user describes, say so plainly in reply_to_user and keep your assessment — do NOT agree just because the user disagrees.
- If the user is right, admit what you missed and update verdict, ai_probability, fake_evidence and real_evidence accordingly.
- reply_to_user: 2-5 sentences addressed to the user.
Return the full JSON object again (all fields), including reply_to_user.`);
  return lines.join('\n');
}

export function mediaUserPrompt({ kind, fileName, facts, metaFindings, pixelFindings, pixelMetrics, frames, context, nativeVideo, metadataStrings, post, thumbnailOnly, motionPairs = 0 }) {
  const lines = [];
  lines.push(`Media type: ${kind}${fileName ? ` — file name: "${fileName}"` : ''}`);
  if (nativeVideo) lines.push('The full original video (with audio, if present) is attached. Watch all of it. Also analyze the audio track: voice naturalness, lip-sync, room acoustics, background noise consistency. Use timestamps from the video in "timestamp"; frame_index may refer to the attached still frames if any, else -1.');
  if (thumbnailOnly) lines.push('IMPORTANT: Only the cover thumbnail of the video is available to you (Frame 1). Base visual judgments on it only, be explicit about this limitation, and keep confidence low unless the evidence is clear.');
  if (post && Object.keys(post).length) {
    lines.push('\nThe media comes from this social-media / web post (data scraped from the post page):');
    const p = { ...post };
    if (p.description) p.description = String(p.description).slice(0, 2500);
    lines.push(JSON.stringify(p));
  }
  if (frames?.length && !thumbnailOnly) {
    if (kind === 'video') lines.push(`${frames.length} still frames from the video are attached; each is preceded by its label "Frame N @ time". Use these frame numbers in frame_index.`);
    else lines.push('The image is attached (Frame 1 = full image; Frame 2, if present, = a native-resolution center crop for fine detail).');
  }
  if (motionPairs) lines.push(`Also attached: ${motionPairs} MOTION PAIR(S) — two frames only 1/15 s apart from the same moment (labels "Motion pair Mk-A" / "Mk-B"). Compare each pair closely: in real footage only position/motion blur changes; in AI video textures, faces, hands, hair, text or background details often change shape, swim, melt or flicker between the two. Report such differences as temporal_consistency evidence (use frame_index -1 and mention the pair).`);
  lines.push('\nLocally extracted technical facts:');
  lines.push(JSON.stringify(facts));
  if (metaFindings?.length) {
    lines.push('\nLocal metadata / provenance findings:');
    for (const f of metaFindings) lines.push(`- [${f.level}] ${f.title}: ${f.detail}`);
  }
  if (metadataStrings?.length) {
    lines.push('\nSelected raw metadata strings: ' + metadataStrings.slice(0, 40).join(' | ').slice(0, 1500));
  }
  if (pixelFindings?.length) {
    lines.push('\nLocal pixel statistics (weak heuristics, downscaled frames; interpret cautiously):');
    lines.push(JSON.stringify(pixelMetrics));
    for (const f of pixelFindings) lines.push(`- [${f.level}] ${f.title}: ${f.detail}`);
  }
  if (context) lines.push(`\nContext supplied by the user (may be inaccurate, treat as a claim to check): """${context.slice(0, 3000)}"""`);
  lines.push('\nNow perform the forensic analysis and return the JSON object.');
  return lines.join('\n');
}

export function textSystemPrompt(lang, canSearch) {
  return `You are a professional fact-checker and misinformation analyst. The user gives you a news article, social media post, chat message, or screenshot(s). Determine whether the information is true, false, misleading, or unverifiable, and whether the text is likely machine-written.

Method:
1. Extract the key factual claims (who/what/when/where/numbers/quotes).
2. ${canSearch ? 'Use web search to check each key claim against reliable sources (official sources, established news outlets, fact-checking organizations such as Taiwan FactCheck Center, MyGoPen, Cofacts, AFP Fact Check, Snopes, Reuters Fact Check). Cite URLs in "sources".' : 'You do NOT have web access. Judge using your knowledge, internal consistency, and known misinformation patterns. Clearly mark claims you cannot verify as "unverified" and say your knowledge may be outdated.'}
3. Look for misinformation red flags: emotional or urgent language ("share before it's deleted"), no source or fake authority, wrong dates/places, recycled old events, manipulated screenshots, health/financial scams, inconsistent details, AI-written style (generic, repetitive, oddly formal, hallucinated specifics).
4. Note trust signals: named and checkable sources, consistent details, corroboration.
5. Do not overclaim. If you cannot verify, say so.

Write ALL human-readable strings in ${LANG_NAME[lang] || 'English'}. Keep enum values exactly as specified.
Return ONLY a JSON object matching this JSON Schema (no markdown fences, no extra text):
${JSON.stringify(TEXT_SCHEMA)}`;
}

export function textUserPrompt({ text, imageCount }) {
  const today = new Date().toISOString().slice(0, 10);
  return `Today's date: ${today}.
${imageCount ? `${imageCount} screenshot(s) are attached; read the text in them and check them for signs of image manipulation too.\n` : ''}Content to fact-check:
"""
${(text || '(see screenshots)').slice(0, 20000)}
"""
Return the JSON object.`;
}

/** Robustly parse a JSON object out of model text. */
export function parseJsonLoose(text) {
  if (!text) throw new Error('EMPTY_RESPONSE');
  let s = String(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const cand = s.slice(start, end + 1);
    try { return JSON.parse(cand); } catch { /* fall through */ }
    // Common small-model slips: trailing commas, an enum value that lost its key ("strong" instead of "strength":"strong").
    const repaired = cand
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/,\s*"(strong|moderate|weak)"\s*}/g, ',"strength":"$1"}')
      .replace(/,\s*"(low|medium|high)"\s*,\s*"manipulation_type"/g, ',"confidence":"$1","manipulation_type"');
    try { return JSON.parse(repaired); } catch { /* fall through */ }
  }
  throw new Error('INVALID_JSON');
}

const clamp = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
const arr = (v) => Array.isArray(v) ? v : [];
const str = (v) => (v == null ? '' : String(v));

/** Normalize/validate a media result so the UI never breaks on partial output. */
export function normalizeMedia(r) {
  const ev = (e) => ({
    title: str(e?.title), detail: str(e?.detail), category: str(e?.category || 'other'),
    frame_index: Number.isFinite(+e?.frame_index) ? +e.frame_index : -1, timestamp: str(e?.timestamp),
    box: arr(e?.box).length === 4 && arr(e.box).every(n => Number.isFinite(+n)) ? e.box.map(Number) : [],
    strength: ['weak', 'moderate', 'strong'].includes(e?.strength) ? e.strength : 'moderate',
  });
  const p = clamp(r?.ai_probability, 0, 100, 50);
  const verdicts = ['ai_generated', 'likely_ai', 'uncertain', 'likely_real', 'real'];
  return {
    verdict: verdicts.includes(r?.verdict) ? r.verdict : probToVerdict(p),
    ai_probability: p,
    confidence: ['low', 'medium', 'high'].includes(r?.confidence) ? r.confidence : 'medium',
    manipulation_type: str(r?.manipulation_type || 'unknown'),
    suspected_generator: str(r?.suspected_generator),
    summary: str(r?.summary),
    fake_evidence: arr(r?.fake_evidence).map(ev).filter(e => e.title || e.detail),
    real_evidence: arr(r?.real_evidence).map(ev).filter(e => e.title || e.detail),
    limitations: arr(r?.limitations).map(str).filter(Boolean),
    verification_tips: arr(r?.verification_tips).map(str).filter(Boolean),
  };
}

export function normalizeText(r) {
  const sig = (e) => ({ title: str(e?.title), detail: str(e?.detail), strength: ['weak', 'moderate', 'strong'].includes(e?.strength) ? e.strength : 'moderate' });
  const verdicts = ['false', 'likely_false', 'misleading', 'uncertain', 'likely_true', 'true'];
  const c = clamp(r?.credibility, 0, 100, 50);
  return {
    verdict: verdicts.includes(r?.verdict) ? r.verdict : credToVerdict(c),
    credibility: c,
    ai_written_probability: clamp(r?.ai_written_probability, 0, 100, 50),
    confidence: ['low', 'medium', 'high'].includes(r?.confidence) ? r.confidence : 'medium',
    summary: str(r?.summary),
    claims: arr(r?.claims).map(c2 => ({ claim: str(c2?.claim), assessment: ['true', 'false', 'misleading', 'unverified'].includes(c2?.assessment) ? c2.assessment : 'unverified', explanation: str(c2?.explanation), sources: arr(c2?.sources).map(str).filter(Boolean) })),
    red_flags: arr(r?.red_flags).map(sig),
    trust_signals: arr(r?.trust_signals).map(sig),
    limitations: arr(r?.limitations).map(str).filter(Boolean),
    verification_tips: arr(r?.verification_tips).map(str).filter(Boolean),
  };
}

export function probToVerdict(p) {
  if (p >= 80) return 'ai_generated';
  if (p >= 60) return 'likely_ai';
  if (p > 40) return 'uncertain';
  if (p > 20) return 'likely_real';
  return 'real';
}

export function credToVerdict(c) {
  if (c <= 15) return 'false';
  if (c <= 35) return 'likely_false';
  if (c < 60) return 'uncertain';
  if (c < 85) return 'likely_true';
  return 'true';
}
