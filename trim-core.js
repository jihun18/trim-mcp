'use strict';

const fs = require('fs');
const path = require('path');
const { extractDocumentText, isSupportedDocumentExt } = require('./doc-parser');

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'what', 'how', 'are', 'was',
  '이거', '이것', '문서', '파일', '내용', '알려줘', '해줘', '설명해', '분석해', '요약해', '검토해', '대해', '에서', '으로', '하는', '있는',
]);

function extractQueryTerms(query) {
  const raw = String(query || '').toLowerCase();
  const tokens = raw.match(/[가-힣]{2,}|[a-z0-9_.-]{2,}/g) || [];
  const unique = [];
  const seen = new Set();
  for (const t of tokens) {
    if (STOPWORDS.has(t) || seen.has(t)) continue;
    seen.add(t);
    unique.push(t);
    if (unique.length >= 24) break;
  }
  return unique;
}

/**
 * 1. LongLLMLingua-inspired query-aware excerpt selection (zero external deps)
 */
function selectRelevantExcerpt(text, query, maxChars = 4800) {
  const clean = String(text || '').replace(/\u0000/g, '').trim();
  const limit = Math.max(600, Math.min(20000, Number(maxChars) || 4800));
  if (clean.length <= limit) {
    return { text: clean, sliced: false, originalChars: clean.length, outputChars: clean.length, savedPct: 0 };
  }

  const paragraphs = clean.split(/\n{2,}/);
  const chunks = [];
  let buf = '';
  for (const para of paragraphs) {
    if (buf && buf.length + para.length + 2 > 680) {
      chunks.push(buf.trim());
      buf = para;
    } else {
      buf = buf ? `${buf}\n\n${para}` : para;
    }
    while (buf.length > 900) {
      chunks.push(buf.slice(0, 680).trim());
      buf = buf.slice(680);
    }
  }
  if (buf.trim()) chunks.push(buf.trim());

  const terms = extractQueryTerms(query);
  const scored = chunks.map((chunk, idx) => {
    const low = chunk.toLowerCase();
    let score = 0;
    let distinctHits = 0;
    for (const term of terms) {
      if (low.includes(term)) {
        distinctHits += 1;
        let pos = 0;
        let cnt = 0;
        while (cnt < 4 && (pos = low.indexOf(term, pos)) !== -1) {
          cnt += 1;
          pos += term.length;
        }
        score += 2 + cnt;
      }
    }
    score += distinctHits * 2.5;
    return { idx, chunk, score };
  });

  const selectedIdx = new Set([0]);
  let usedChars = chunks[0].length;
  const hasAnyHit = scored.some((s, i) => i > 0 && s.score > 0);

  if (hasAnyHit) {
    const ranked = scored.slice(1).sort((a, b) => b.score - a.score || a.idx - b.idx);
    for (const item of ranked) {
      if (item.score <= 0) break;
      if (usedChars + item.chunk.length + 14 > limit) continue;
      selectedIdx.add(item.idx);
      usedChars += item.chunk.length + 14;
    }
  } else {
    const lastIdx = chunks.length - 1;
    const sampleOrder = [lastIdx];
    const step = Math.max(1, Math.floor(chunks.length / 5));
    for (let i = step; i < lastIdx; i += step) sampleOrder.push(i);
    for (const idx of sampleOrder) {
      if (selectedIdx.has(idx)) continue;
      if (usedChars + chunks[idx].length + 14 > limit) continue;
      selectedIdx.add(idx);
      usedChars += chunks[idx].length + 14;
    }
  }

  const ordered = [...selectedIdx].sort((a, b) => a - b);
  const joined = [];
  for (let i = 0; i < ordered.length; i++) {
    if (i > 0 && ordered[i] > ordered[i - 1] + 1) joined.push('...[omitted]...');
    joined.push(chunks[ordered[i]]);
  }
  const out = joined.join('\n\n');
  const savedPct = clean.length > 0 ? Math.max(0, Math.round((1 - out.length / clean.length) * 100)) : 0;
  return { text: out, sliced: true, originalChars: clean.length, outputChars: out.length, savedPct };
}

function readFileExcerpt(filePath, query = '', maxChars = 4800) {
  const resolved = path.resolve(String(filePath || '').trim());
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`File not found: ${resolved}`);
  }
  const name = path.basename(resolved);
  let rawText = '';
  let format = path.extname(name).replace(/^\./, '').toLowerCase() || 'txt';
  if (isSupportedDocumentExt(name)) {
    const parsed = extractDocumentText(resolved, 200000);
    rawText = parsed && parsed.text ? parsed.text : '';
    format = (parsed && parsed.format) || format;
  } else {
    rawText = fs.readFileSync(resolved, 'utf8');
  }
  const res = selectRelevantExcerpt(rawText, query, maxChars);
  return { file: name, path: resolved, format, ...res };
}

/**
 * 5. Large log / terminal output compressor (dedupes noise, keeps errors/warnings + head/tail)
 */
const ERROR_LINE_RE = /(error|exception|fail|failed|fatal|panic|traceback|typeerror|referenceerror|syntaxerror|enoent|econn|warn|warning|assert|at\s+\S+:\d+)/i;

function compressLogText(logText, maxLines = 80) {
  const raw = String(logText || '').replace(/\r\n/g, '\n');
  const lines = raw.split('\n');
  const limit = Math.max(20, Math.min(300, Number(maxLines) || 80));
  if (lines.length <= limit) {
    return { text: raw, originalLines: lines.length, outputLines: lines.length, savedPct: 0 };
  }

  // Deduplicate consecutive identical/near-identical lines
  const deduped = [];
  let prevNorm = '';
  let repeatCount = 0;
  for (const line of lines) {
    const norm = line.replace(/\d{2}:\d{2}:\d{2}(\.\d+)?/g, '<TIME>').replace(/\b\d+\b/g, '<N>').trim();
    if (norm && norm === prevNorm) {
      repeatCount += 1;
      continue;
    }
    if (repeatCount > 0) {
      deduped.push(`  ... (repeated ${repeatCount} more times)`);
      repeatCount = 0;
    }
    deduped.push(line);
    prevNorm = norm;
  }
  if (repeatCount > 0) deduped.push(`  ... (repeated ${repeatCount} more times)`);

  if (deduped.length <= limit) {
    const out = deduped.join('\n');
    const savedPct = Math.max(0, Math.round((1 - out.length / Math.max(1, raw.length)) * 100));
    return { text: out, originalLines: lines.length, outputLines: deduped.length, savedPct };
  }

  const headCount = Math.min(12, Math.floor(limit * 0.2));
  const tailCount = Math.min(20, Math.floor(limit * 0.3));
  const keepIdx = new Set();
  for (let i = 0; i < headCount; i++) keepIdx.add(i);
  for (let i = Math.max(0, deduped.length - tailCount); i < deduped.length; i++) keepIdx.add(i);

  for (let i = headCount; i < deduped.length - tailCount; i++) {
    if (keepIdx.size >= limit) break;
    if (ERROR_LINE_RE.test(deduped[i])) {
      if (i > 0) keepIdx.add(i - 1);
      keepIdx.add(i);
      if (i + 1 < deduped.length) keepIdx.add(i + 1);
    }
  }

  const sorted = [...keepIdx].sort((a, b) => a - b);
  const outLines = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i] > sorted[i - 1] + 1) {
      outLines.push(`... [${sorted[i] - sorted[i - 1] - 1} non-error lines omitted] ...`);
    }
    outLines.push(deduped[sorted[i]]);
  }
  const out = outLines.join('\n');
  const savedPct = Math.max(0, Math.round((1 - out.length / Math.max(1, raw.length)) * 100));
  return { text: out, originalLines: lines.length, outputLines: outLines.length, savedPct };
}

/**
 * 2-4. Plan-and-Budget (ICLR 2026) + TALE (ACL 2025) + CONCISON (AACL 2026)
 */
const LITE_RE = /(번역|영어로|한국어로|translate|오타|맞춤법|요약|summarize|tldr|json|csv|뜻이\s*뭐|단축키)/i;
const PRO_RE = /(아키텍처|시스템\s*설계|디버깅|메모리\s*누수|데드락|race\s*condition|전체\s*리팩토링|성능\s*최적화|보안\s*감사|알고리즘\s*최적화|architecture|deadlock|refactor)/i;
const DETAIL_RE = /(자세히|상세히|길게|전부|빠짐없이|구체적으로|detailed|in-depth|comprehensive)/i;

function evaluateBudget(prompt, concise = false) {
  const text = String(prompt || '').trim();
  let score = 25;
  if (text.length > 600) score += 25;
  else if (text.length > 200) score += 12;
  if (/```/.test(text)) score += 15;
  if (PRO_RE.test(text)) score += 40;
  else if (LITE_RE.test(text)) score -= 18;
  score = Math.max(0, Math.min(100, score));

  const tier = score <= 35 ? 'lite' : score <= 70 ? 'standard' : 'pro';
  const effort = tier === 'lite' ? 'low' : tier === 'standard' ? 'medium' : 'high';
  const wantsDetail = DETAIL_RE.test(text);

  let guidance = '';
  if (tier === 'lite') {
    const words = wantsDetail ? '' : ' Target ~150-300 words.';
    guidance = `Token budget: LOW (TALE/CONCISON).${words} Skip planning overhead and repeated self-checking; answer directly and stop as soon as the goal is met.`;
  } else if (tier === 'pro') {
    guidance = 'Token budget: HIGH (Plan-and-Budget). Decompose into brief sub-steps, pass trivial parts with minimal tokens, concentrate deep reasoning on core bottlenecks and edge cases, and avoid circular re-verification.';
  } else {
    const words = wantsDetail ? '' : ' Target ~350-700 words.';
    guidance = `Token budget: MEDIUM (TALE/CONCISON).${words} Be structured and accurate without redundant re-checking or repetitive closing summaries.`;
  }
  if (concise) {
    guidance += ' [Concise Mode: Skip greetings, filler, and repetitive summaries; lead with the answer or essential code.]';
  }
  return { score, recommendedTier: tier, recommendedEffort: effort, guidance };
}

module.exports = {
  selectRelevantExcerpt,
  readFileExcerpt,
  compressLogText,
  evaluateBudget,
};
