'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  TEXT_EXTENSIONS,
  DOC_EXTENSIONS,
  normalizeExt,
  isSupportedDocumentExt,
  isBinaryDocumentExt,
  decodeTextBuffer,
  extractDocumentText,
  xlsxColLettersToIndex,
  xlsxIndexToColLetters,
} = require('./doc-parser');

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'what', 'how', 'are', 'was',
  'were', 'been', 'will', 'would', 'could', 'should', 'into', 'about', 'there', 'their', 'then',
  'than', 'when', 'where', 'which', 'while', 'does', 'dont', 'just', 'only', 'also', 'very',
  '이거', '이것', '그거', '그것', '문서', '파일', '내용', '알려줘', '해줘', '설명해', '분석해',
  '요약해', '검토해', '대해', '에서', '으로', '하는', '있는', '없는', '어떻게', '무엇', '어떤', '관련',
]);

const CODE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts', '.py', '.java', '.cs', '.c', '.cpp', '.h', '.hpp',
  '.go', '.rs', '.rb', '.php', '.swift', '.kt', '.sql', '.css', '.scss', '.sh', '.bash', '.ps1',
]);

const JS_TS_SYMBOL_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown']);

const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', 'out', 'coverage',
  '__pycache__', '.venv', 'venv', 'target', 'bin', 'obj', '.gradle', '.idea',
  '.vscode', '.cache', '.turbo', '.parcel-cache', 'vendor',
]);

// Light Korean particle/ending stripper (preserves stems of length >= 2)
const KO_SUFFIX_RE = /(으로부터|에서부터|으로써|으로서|에서는|에서도|에게는|한테서|이라고|처럼|만큼|보다|까지|부터|에서|에게|한테|으로|로는|와는|과는|이랑|하고|들은|들이|들을|들의|은|는|이|가|을|를|의|에|로|과|와|도|만|께|들)$/;

// In-memory LRU file cache keyed by resolved path + mtimeMs + size
const FILE_CACHE_MAX = 32;
const MAX_RAW_FILE_BYTES = 20 * 1024 * 1024;
const fileCache = new Map();

function getConfiguredAllowedRoots(explicitRoots) {
  const rawList = Array.isArray(explicitRoots) && explicitRoots.length > 0
    ? explicitRoots
    : process.env.TRIM_ALLOWED_ROOTS
      ? String(process.env.TRIM_ALLOWED_ROOTS).split(new RegExp(`[${path.delimiter === ';' ? ';,' : ':,'}]`))
      : [];
  const resolved = [];
  for (const r of rawList) {
    const trimmed = String(r || '').trim();
    if (!trimmed) continue;
    try {
      resolved.push(fs.realpathSync(path.resolve(trimmed)));
    } catch {
      resolved.push(path.resolve(trimmed));
    }
  }
  return resolved;
}

function assertPathAllowed(targetPath, explicitRoots) {
  const roots = getConfiguredAllowedRoots(explicitRoots);
  if (roots.length === 0) return;
  let realTarget;
  try {
    realTarget = fs.realpathSync(targetPath);
  } catch {
    realTarget = path.resolve(targetPath);
  }
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const ok = roots.some((root) => {
    const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;
    return normTarget === normRoot || normTarget.startsWith(normRoot + path.sep);
  });
  if (!ok) {
    throw new Error(`Access denied: "${targetPath}" is outside allowed roots.`);
  }
}

function stripKoreanSuffix(word) {
  let w = word;
  for (let i = 0; i < 2; i++) {
    const stripped = w.replace(KO_SUFFIX_RE, '');
    if (stripped.length >= 2 && stripped !== w) {
      w = stripped;
    } else {
      break;
    }
  }
  return w;
}

/**
 * Split identifiers (camelCase, PascalCase, snake_case, kebab-case) and stem Korean terms.
 * Returns { exact: string[], bigrams: string[] } for BM25 scoring.
 */
function tokenizeText(text, includeBigrams = false) {
  const raw = String(text || '');
  const matches = raw.match(/[가-힣]{2,}|[A-Za-z][A-Za-z0-9_.-]{1,}|[0-9]{2,}/g) || [];
  const exact = [];
  const bigrams = [];

  for (const token of matches) {
    if (/^[가-힣]+$/.test(token)) {
      const stem = stripKoreanSuffix(token);
      if (!STOPWORDS.has(stem) && !STOPWORDS.has(token)) {
        exact.push(stem);
        if (stem !== token) exact.push(token);
        if (includeBigrams && stem.length >= 4) {
          for (let i = 0; i < stem.length - 1; i++) {
            bigrams.push(stem.slice(i, i + 2));
          }
        }
      }
    } else {
      const lower = token.toLowerCase();
      if (!STOPWORDS.has(lower)) exact.push(lower);
      // Split camelCase / PascalCase / snake_case / kebab-case / dot-case
      const parts = token
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(/[_\-.\s]+/);
      if (parts.length > 1) {
        for (const p of parts) {
          const pl = p.toLowerCase();
          if (pl.length >= 2 && !STOPWORDS.has(pl) && pl !== lower) {
            exact.push(pl);
          }
        }
      }
    }
  }
  return { exact, bigrams };
}

function extractQueryTerms(query) {
  const { exact, bigrams } = tokenizeText(query, true);
  const uniqueExact = [];
  const seenExact = new Set();
  for (const t of exact) {
    if (seenExact.has(t)) continue;
    seenExact.add(t);
    uniqueExact.push(t);
    if (uniqueExact.length >= 32) break;
  }
  const uniqueBigrams = [];
  const seenBi = new Set();
  for (const b of bigrams) {
    if (seenExact.has(b) || seenBi.has(b)) continue;
    seenBi.add(b);
    uniqueBigrams.push(b);
    if (uniqueBigrams.length >= 24) break;
  }
  return { exact: uniqueExact, bigrams: uniqueBigrams };
}

// Detect code symbol declarations for code-aware chunking & outlines
const CODE_SYMBOL_PATTERNS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/,
  /^\s*(?:pub\s+)?(?:async\s+)?(?:fn|func|struct|trait|impl|enum)\s+([A-Za-z_][\w]*)/,
  /^\s*(?:public|private|protected|internal|static|\s)*\s*(?:class|interface|struct|enum|record)\s+([A-Za-z_][\w]*)/,
  /^\s*(?:CREATE|ALTER)\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|FUNCTION|PROCEDURE|INDEX)\s+([A-Za-z_][\w."`]*)/i,
  /^\s*function\s+([A-Za-z_-][\w-]*)\s*\{/,
];

function detectCodeSymbol(line) {
  for (const re of CODE_SYMBOL_PATTERNS) {
    const m = line.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;
const KO_ARTICLE_RE = /^(제\s*\d+\s*[조장절항관]|【[^】]+】|\[[^\]]{2,30}\])\s*(.*)$/;

function detectDocHeading(line) {
  const trimmed = line.trim();
  const md = trimmed.match(HEADING_RE);
  if (md) return { level: md[1].length, title: md[2].trim() };
  const ko = trimmed.match(KO_ARTICLE_RE);
  if (ko) return { level: 2, title: trimmed.slice(0, 80) };
  return null;
}

function buildCodeChunks(text) {
  const lines = text.split('\n');
  const rawSections = [];
  let curStart = 1;
  let curSymbol = '';
  let curLines = [];

  const flush = () => {
    if (curLines.length === 0) return;
    rawSections.push({
      startLine: curStart,
      endLine: curStart + curLines.length - 1,
      label: curSymbol,
      text: curLines.join('\n'),
    });
    curLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    const sym = detectCodeSymbol(line);
    const isTopLevelBoundary = sym && /^\s{0,2}\S/.test(line);

    if (isTopLevelBoundary && curLines.length >= 6) {
      flush();
      curStart = lineNo;
      curSymbol = sym;
    } else if (sym && !curSymbol) {
      curSymbol = sym;
    }
    curLines.push(line);

    // Prevent oversized single chunks so excerpting remains granular
    if (curLines.length >= 55 || curLines.join('\n').length >= 1800) {
      flush();
      curStart = lineNo + 1;
      curSymbol = '';
    }
  }
  flush();

  return rawSections.filter((s) => s.text.trim().length > 0);
}

function buildTextChunks(text, isMarkdown = false) {
  const lines = text.split('\n');
  const chunks = [];
  const headingStack = [];
  let curStart = 1;
  let curLines = [];
  let curSection = '';

  const currentBreadcrumb = () => headingStack.map((h) => h.title).join(' > ');

  const flush = () => {
    const body = curLines.join('\n').trim();
    if (!body) {
      curLines = [];
      return;
    }
    chunks.push({
      startLine: curStart,
      endLine: curStart + curLines.length - 1,
      label: curSection,
      text: body,
    });
    curLines = [];
  };

  let bufLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    const heading = detectDocHeading(line);

    if (heading && (isMarkdown || heading.level <= 3)) {
      if (curLines.length > 0) {
        flush();
        bufLen = 0;
      }
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= heading.level) {
        headingStack.pop();
      }
      headingStack.push(heading);
      curSection = currentBreadcrumb();
      curStart = lineNo;
      curLines.push(line);
      bufLen += line.length + 1;
      continue;
    }

    const isBlank = line.trim() === '';
    if (isBlank && bufLen >= 520) {
      flush();
      bufLen = 0;
      curStart = lineNo + 1;
      curSection = currentBreadcrumb();
      continue;
    }

    if (curLines.length === 0) {
      curStart = lineNo;
      curSection = currentBreadcrumb();
    }

    curLines.push(line);
    bufLen += line.length + 1;

    if (bufLen >= 920) {
      flush();
      bufLen = 0;
      curStart = lineNo + 1;
      curSection = currentBreadcrumb();
    }
  }
  flush();
  return chunks;
}

/**
 * Extract compact structure outline (code symbols or document headings + line ranges).
 */
function buildOutline(text, ext = '', maxChars = 4800) {
  const clean = String(text || '').replace(/\r\n/g, '\n');
  const lines = clean.split('\n');
  const e = normalizeExt(ext);
  const isCode = CODE_EXTENSIONS.has(e);
  const items = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isCode) {
      const sym = detectCodeSymbol(line);
      if (sym) {
        const preview = line.trim().slice(0, 100);
        items.push(`L${i + 1}: ${preview}`);
      }
    } else {
      const heading = detectDocHeading(line);
      if (heading) {
        const indent = '  '.repeat(Math.max(0, heading.level - 1));
        items.push(`L${i + 1}: ${indent}${heading.title}`);
      }
    }
  }

  let body = '';
  if (items.length > 0) {
    body = items.join('\n');
  } else {
    // Fallback: first non-empty line of each ~40-line block
    const step = Math.max(20, Math.floor(lines.length / 25));
    const sampled = [];
    for (let i = 0; i < lines.length; i += step) {
      const snippet = lines[i].trim().slice(0, 90);
      if (snippet) sampled.push(`L${i + 1}: ${snippet}`);
    }
    body = sampled.join('\n');
  }

  const limit = Math.max(600, Math.min(20000, Number(maxChars) || 4800));
  const out = body.length > limit ? body.slice(0, limit) + '\n... (outline truncated)' : body;
  const savedPct = clean.length > 0 ? Math.max(0, Math.round((1 - out.length / clean.length) * 100)) : 0;

  return {
    text: out,
    sliced: true,
    totalLines: lines.length,
    outlineItems: items.length,
    originalChars: clean.length,
    outputChars: out.length,
    savedPct,
  };
}

/**
 * Lossless line-range reader (with line numbers) for accurate follow-up edits.
 * Strictly validates integer bounds and enforces maxChars even on single ultra-long lines.
 */
function readLineRange(text, startLine = 1, endLine, maxChars = 12000) {
  const clean = String(text || '').replace(/\u0000/g, '').replace(/\r\n/g, '\n');
  const lines = clean.split('\n');
  const totalLines = lines.length;

  const parseLineArg = (val, name, defaultVal) => {
    if (val === undefined || val === null || val === '') return defaultVal;
    const n = Number(val);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      throw new Error(`${name} must be a positive integer (received: ${val})`);
    }
    return n;
  };

  const reqStart = parseLineArg(startLine, 'startLine', 1);
  const reqEnd = parseLineArg(endLine, 'endLine', Math.min(totalLines, reqStart + 99));
  if (reqEnd < reqStart) {
    throw new Error(`endLine (${reqEnd}) must be >= startLine (${reqStart})`);
  }

  const s = Math.min(totalLines, reqStart);
  const e = Math.min(totalLines, reqEnd);
  const limit = Math.max(600, Math.min(24000, Number(maxChars) || 12000));

  // First check whether the entire requested range fits within limit (no unnecessary truncation)
  let fullLen = 0;
  let fitsAll = true;
  for (let i = s; i <= e; i++) {
    fullLen += (i > s ? 1 : 0) + String(i).length + 2 + lines[i - 1].length;
    if (fullLen > limit) {
      fitsAll = false;
      break;
    }
  }

  const numbered = [];
  let used = 0;
  let actualEnd = s - 1;
  let truncatedByChars = false;

  if (fitsAll) {
    for (let i = s; i <= e; i++) {
      numbered.push(`${i}: ${lines[i - 1]}`);
      actualEnd = i;
    }
  } else {
    for (let i = s; i <= e; i++) {
      const formatted = `${i}: ${lines[i - 1]}`;
      const sepLen = numbered.length > 0 ? 1 : 0;
      const truncNotice = `\n... (truncated at L${Math.max(s, i - 1)} due to maxChars=${limit})`;
      const maxAllowedWithThis = limit - truncNotice.length;

      if (used + sepLen + formatted.length > maxAllowedWithThis) {
        if (numbered.length === 0) {
          const suffix = `... (line truncated at maxChars=${limit})`;
          const sliceLen = Math.max(10, limit - suffix.length);
          numbered.push(formatted.slice(0, sliceLen) + suffix);
          actualEnd = i;
        } else {
          const noticeLine = `... (truncated at L${actualEnd} due to maxChars=${limit})`;
          while (numbered.length > 0 && numbered.join('\n').length + 1 + noticeLine.length > limit) {
            numbered.pop();
            actualEnd = Math.max(s, actualEnd - 1);
          }
          const finalNotice = `... (truncated at L${actualEnd} due to maxChars=${limit})`;
          if (numbered.length === 0) {
            const sliceLen = Math.max(10, limit - finalNotice.length - 1);
            numbered.push(formatted.slice(0, sliceLen));
          }
          numbered.push(finalNotice);
        }
        truncatedByChars = true;
        break;
      }
      numbered.push(formatted);
      used += sepLen + formatted.length;
      actualEnd = i;
    }
  }

  let out = numbered.join('\n');
  if (out.length > limit) {
    out = out.slice(0, limit);
    truncatedByChars = true;
  }
  const savedPct = clean.length > 0 ? Math.max(0, Math.round((1 - out.length / clean.length) * 100)) : 0;
  return {
    text: out,
    sliced: s > 1 || actualEnd < totalLines || truncatedByChars,
    truncated: truncatedByChars,
    startLine: s,
    endLine: actualEnd,
    totalLines,
    originalChars: clean.length,
    outputChars: out.length,
    savedPct,
  };
}

/**
 * 1. BM25 + LongLLMLingua-inspired query-aware excerpt selection (zero external deps)
 *    Preserves exact 1-based original line numbers (never trims leading blank lines).
 */
function selectRelevantExcerpt(text, query, maxChars = 4800, options = {}) {
  const clean = String(text || '').replace(/\u0000/g, '').replace(/\r\n/g, '\n');
  const limit = Math.max(600, Math.min(20000, Number(maxChars) || 4800));
  const ext = normalizeExt(options.ext || '');
  const isCode = CODE_EXTENSIONS.has(ext);
  const isMarkdown = MARKDOWN_EXTENSIONS.has(ext);
  const includeLineHeaders = options.includeLineHeaders !== undefined ? Boolean(options.includeLineHeaders) : isCode;

  if (clean.length <= limit) {
    return {
      text: clean,
      sliced: false,
      originalChars: clean.length,
      outputChars: clean.length,
      savedPct: 0,
      totalLines: clean ? clean.split('\n').length : 0,
    };
  }

  const chunks = isCode ? buildCodeChunks(clean) : buildTextChunks(clean, isMarkdown);
  if (chunks.length === 0) {
    const sliced = clean.slice(0, limit);
    return {
      text: sliced,
      sliced: true,
      originalChars: clean.length,
      outputChars: sliced.length,
      savedPct: Math.max(0, Math.round((1 - sliced.length / clean.length) * 100)),
      totalLines: clean.split('\n').length,
    };
  }

  const qTerms = extractQueryTerms(query);
  const rawQueryLower = String(query || '').trim().toLowerCase();

  // Precompute per-chunk term frequency maps for BM25
  const chunkTokenInfo = chunks.map((c) => {
    const combined = c.label ? `${c.label}\n${c.text}` : c.text;
    const { exact, bigrams } = tokenizeText(combined, true);
    const tf = new Map();
    for (const t of exact) tf.set(t, (tf.get(t) || 0) + 1);
    const biSet = new Set(bigrams);
    return { tf, biSet, len: Math.max(1, exact.length), lower: combined.toLowerCase() };
  });

  const N = chunks.length;
  const avgLen = chunkTokenInfo.reduce((acc, c) => acc + c.len, 0) / Math.max(1, N);

  // Document frequency for each query term
  const dfMap = new Map();
  for (const term of qTerms.exact) {
    let df = 0;
    for (const info of chunkTokenInfo) {
      if (info.tf.has(term) || info.lower.includes(term)) df += 1;
    }
    dfMap.set(term, df);
  }

  const k1 = 1.5;
  const b = 0.75;

  const scored = chunks.map((chunk, idx) => {
    const info = chunkTokenInfo[idx];
    let score = 0;
    let distinctHits = 0;

    for (const term of qTerms.exact) {
      let tf = info.tf.get(term) || 0;
      if (tf === 0 && term.length >= 3 && info.lower.includes(term)) {
        tf = 0.6; // Substring fallback for compound identifiers/words
      }
      if (tf > 0) {
        distinctHits += 1;
        const df = dfMap.get(term) || 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const bm25 = idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (info.len / avgLen))));
        score += bm25;
      }
    }

    // Coverage bonus: hitting multiple distinct query terms strongly favors precision
    if (qTerms.exact.length > 1 && distinctHits > 0) {
      score += (distinctHits / qTerms.exact.length) * 3.0;
    }

    // Exact phrase bonus
    if (rawQueryLower.length >= 4 && rawQueryLower.length <= 80 && info.lower.includes(rawQueryLower)) {
      score += 4.0;
    }

    // Korean bigram fallback (gentle weight so exact stems dominate)
    if (qTerms.bigrams.length > 0) {
      let biHits = 0;
      for (const bi of qTerms.bigrams) {
        if (info.biSet.has(bi)) biHits += 1;
      }
      score += biHits * 0.35;
    }

    // Slight boost if label/heading/symbol itself matches a query term
    if (chunk.label) {
      const labelLow = chunk.label.toLowerCase();
      for (const term of qTerms.exact) {
        if (labelLow.includes(term)) {
          score += 1.2;
          break;
        }
      }
    }

    return { idx, chunk, score };
  });

  const formatChunk = (c) => {
    if (includeLineHeaders) {
      const tag = c.label ? `[L${c.startLine}-L${c.endLine} · ${c.label}]` : `[L${c.startLine}-L${c.endLine}]`;
      return `${tag}\n${c.text}`;
    }
    if (c.label) {
      return `[${c.label} · L${c.startLine}-L${c.endLine}]\n${c.text}`;
    }
    return c.text;
  };

  const formattedChunks = chunks.map(formatChunk);
  const selectedIdx = new Set();
  let usedChars = 0;
  const hasAnyHit = scored.some((s) => s.score > 0);

  if (hasAnyHit) {
    // Prioritize highest-scoring chunks FIRST so intro boilerplate never crowds out the actual answer
    const ranked = [...scored].sort((a, b) => b.score - a.score || a.idx - b.idx);
    for (const item of ranked) {
      if (item.score <= 0) break;
      const chunkLen = formattedChunks[item.idx].length + 28;
      if (usedChars + chunkLen > limit) {
        // Ensure at least the top-1 matched chunk is always included
        if (selectedIdx.size === 0) {
          selectedIdx.add(item.idx);
          usedChars += chunkLen;
        }
        continue;
      }
      selectedIdx.add(item.idx);
      usedChars += chunkLen;
    }
    // Include document intro (chunk 0) only if budget still allows
    if (!selectedIdx.has(0) && usedChars + formattedChunks[0].length + 28 <= limit) {
      selectedIdx.add(0);
      usedChars += formattedChunks[0].length + 28;
    }
  } else {
    selectedIdx.add(0);
    usedChars = formattedChunks[0].length;
    const lastIdx = chunks.length - 1;
    const sampleOrder = [lastIdx];
    const step = Math.max(1, Math.floor(chunks.length / 5));
    for (let i = step; i < lastIdx; i += step) sampleOrder.push(i);
    for (const idx of sampleOrder) {
      if (selectedIdx.has(idx)) continue;
      const chunkLen = formattedChunks[idx].length + 28;
      if (usedChars + chunkLen > limit) continue;
      selectedIdx.add(idx);
      usedChars += chunkLen;
    }
  }

  const ordered = [...selectedIdx].sort((a, b) => a - b);
  const joined = [];
  for (let i = 0; i < ordered.length; i++) {
    if (i > 0 && ordered[i] > ordered[i - 1] + 1) {
      const skippedStart = chunks[ordered[i - 1] + 1].startLine;
      const skippedEnd = chunks[ordered[i] - 1].endLine;
      const skippedLabels = [];
      for (let k = ordered[i - 1] + 1; k < ordered[i]; k++) {
        if (chunks[k].label && !skippedLabels.includes(chunks[k].label)) {
          skippedLabels.push(chunks[k].label);
          if (skippedLabels.length >= 4) break;
        }
      }
      const labelHint = skippedLabels.length > 0 ? `: ${skippedLabels.join(', ')}` : '';
      joined.push(`...[omitted L${skippedStart}-L${skippedEnd}${labelHint}]...`);
    }
    joined.push(formattedChunks[ordered[i]]);
  }

  const out = joined.join('\n\n');
  const savedPct = clean.length > 0 ? Math.max(0, Math.round((1 - out.length / clean.length) * 100)) : 0;
  return {
    text: out,
    sliced: true,
    originalChars: clean.length,
    outputChars: out.length,
    savedPct,
    totalLines: clean.split('\n').length,
  };
}

/**
 * Load & parse a local file with mtime+size LRU caching.
 */
function loadFileTextCached(filePath, options = {}) {
  const resolved = path.resolve(String(filePath || '').trim());
  assertPathAllowed(resolved, options.allowedRoots);
  if (!fs.existsSync(resolved)) {
    throw new Error(`File not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Not a file: ${resolved}`);
  }
  if (stat.size > MAX_RAW_FILE_BYTES) {
    throw new Error(`File exceeds maximum allowed size (${Math.round(MAX_RAW_FILE_BYTES / (1024 * 1024))} MiB): ${resolved}`);
  }

  const name = path.basename(resolved);
  const ext = normalizeExt(name);
  const pdfEngineKey = ext === '.pdf'
    ? `${String((options && options.pdfEngine) || process.env.TRIM_PDF_ENGINE || 'auto').toLowerCase()}|${options && options.pdftotextBin ? JSON.stringify(options.pdftotextBin) : (process.env.TRIM_PDFTOTEXT_BIN || '')}`
    : (ext === '.xlsx' && options && options.maxXlsxRowsPerSheet ? `xlsxRows=${options.maxXlsxRowsPerSheet}` : '');
  const cacheKey = `${resolved}|${stat.mtimeMs}|${stat.size}|${pdfEngineKey}`;
  if (fileCache.has(cacheKey)) {
    const hit = fileCache.get(cacheKey);
    // Refresh LRU order
    fileCache.delete(cacheKey);
    fileCache.set(cacheKey, hit);
    return { ...hit, cached: true };
  }

  let rawText = '';
  let format = ext.replace(/^\./, '') || 'txt';
  let encoding = 'utf-8';

  const buf = fs.readFileSync(resolved);
  let docTruncated = false;
  let docWarning = null;
  let docOcrNeeded = false;
  let docOcrPages = null;
  let docPartialPages = null;
  let docFailedPages = null;
  let docUnverifiedPages = null;
  let pages = null;
  let pageLineRanges = null;
  let slideLineRanges = null;
  let pptxSlides = null;
  let pptxSlideOrderUnverified = false;
  let pptxUnverifiedSlideFiles = null;
  let xlsxLineMeta = null;
  let xlsxSheets = null;
  if (isBinaryDocumentExt(ext)) {
    const parsed = extractDocumentText(buf, name, {
      maxChars: 2_000_000,
      pdfEngine: options && options.pdfEngine,
      pdftotextBin: options && options.pdftotextBin,
      maxXlsxRowsPerSheet: options && options.maxXlsxRowsPerSheet,
    });
    rawText = parsed && parsed.text ? parsed.text : '';
    format = (parsed && parsed.format) || format;
    docTruncated = Boolean(parsed && parsed.truncated);
    docWarning = (parsed && parsed.warning) || null;
    docOcrNeeded = Boolean(parsed && parsed.ocrNeeded);
    docOcrPages = (parsed && Array.isArray(parsed.ocrPages) && parsed.ocrPages.length > 0) ? parsed.ocrPages : null;
    docPartialPages = (parsed && Array.isArray(parsed.partialPages) && parsed.partialPages.length > 0) ? parsed.partialPages : null;
    docFailedPages = (parsed && Array.isArray(parsed.failedPages) && parsed.failedPages.length > 0) ? parsed.failedPages : null;
    docUnverifiedPages = (parsed && Array.isArray(parsed.unverifiedPages) && parsed.unverifiedPages.length > 0) ? parsed.unverifiedPages : null;
    pages = (parsed && Array.isArray(parsed.pages) && parsed.pages.length > 0) ? parsed.pages : null;
    pageLineRanges = (parsed && Array.isArray(parsed.pageLineRanges) && parsed.pageLineRanges.length > 0) ? parsed.pageLineRanges : null;
    slideLineRanges = (parsed && Array.isArray(parsed.slideLineRanges) && parsed.slideLineRanges.length > 0) ? parsed.slideLineRanges : null;
    pptxSlides = (parsed && Array.isArray(parsed.pptxSlides) && parsed.pptxSlides.length > 0) ? parsed.pptxSlides : null;
    pptxSlideOrderUnverified = Boolean(parsed && parsed.slideOrderUnverified);
    pptxUnverifiedSlideFiles = (parsed && Array.isArray(parsed.unverifiedSlideFiles) && parsed.unverifiedSlideFiles.length > 0) ? parsed.unverifiedSlideFiles : null;
    xlsxLineMeta = (parsed && parsed.xlsxLineMeta && typeof parsed.xlsxLineMeta === 'object') ? parsed.xlsxLineMeta : null;
    xlsxSheets = (parsed && Array.isArray(parsed.xlsxSheets) && parsed.xlsxSheets.length > 0) ? parsed.xlsxSheets : null;
  } else {
    const decoded = decodeTextBuffer(buf);
    rawText = decoded.text;
    encoding = decoded.encoding;
  }

  const entry = {
    file: name,
    path: resolved,
    ext,
    format,
    encoding,
    rawText,
    size: stat.size,
    docTruncated,
    docWarning,
    docOcrNeeded,
    docOcrPages,
    docPartialPages,
    docFailedPages,
    docUnverifiedPages,
    pages,
    pageLineRanges,
    slideLineRanges,
    pptxSlides,
    pptxSlideOrderUnverified,
    pptxUnverifiedSlideFiles,
    xlsxLineMeta,
    xlsxSheets,
  };
  fileCache.set(cacheKey, entry);
  if (fileCache.size > FILE_CACHE_MAX) {
    const oldestKey = fileCache.keys().next().value;
    fileCache.delete(oldestKey);
  }
  return { ...entry, cached: false };
}

function clearFileCache() {
  fileCache.clear();
}

function resolveLineToPdfPage(lineNo, pageLineRanges) {
  if (!Array.isArray(pageLineRanges) || pageLineRanges.length === 0) return null;
  for (const r of pageLineRanges) {
    if (r.startLine !== null && r.endLine !== null && lineNo >= r.startLine && lineNo <= r.endLine) {
      return r.page;
    }
  }
  return null;
}

function resolveLineToPptxSlide(lineNo, slideLineRanges) {
  if (!Array.isArray(slideLineRanges) || slideLineRanges.length === 0) return null;
  for (const r of slideLineRanges) {
    if (lineNo >= r.startLine && lineNo <= r.endLine) {
      return r.slide;
    }
  }
  return null;
}

function resolveLineToXlsxCellCitation(lineNo, xlsxLineMeta, qTermsExact, rawQueryLower) {
  if (!xlsxLineMeta || !xlsxLineMeta[lineNo]) return null;
  const info = xlsxLineMeta[lineNo];
  const sheet = info.sheet || 'Sheet';
  if (!Array.isArray(info.cells) || info.cells.length === 0) {
    return info.row ? `${sheet}!R${info.row}` : sheet;
  }
  const matchedRefs = [];
  for (const c of info.cells) {
    const valLow = String(c.val || '').toLowerCase();
    const hitRaw = rawQueryLower && rawQueryLower.length >= 2 && valLow.includes(rawQueryLower);
    const hitTerm = Array.isArray(qTermsExact) && qTermsExact.some((t) => valLow.includes(t));
    if (hitRaw || hitTerm) matchedRefs.push(c.ref);
  }
  if (matchedRefs.length > 0) {
    const shown = matchedRefs.slice(0, 3).join(',');
    return `${sheet}!${shown}${matchedRefs.length > 3 ? ',...' : ''}`;
  }
  return info.row ? `${sheet}!R${info.row}` : sheet;
}

const JS_REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof', 'of',
  'yield', 'await', 'new', 'else', 'do', 'export', 'default',
]);

const JS_DECL_DISALLOW_PREV = new Set([
  '.', '?.', '=', '(', '[', ',', ':', '?', '=>', '+', '-', '*', '/', '%', '!', '&', '|', '&&', '||', '??',
  'return', 'throw', 'new', 'typeof', 'void', 'delete', 'yield', 'in', 'of', 'instanceof', 'extends', 'implements', 'case',
]);

const JS_DECL_MODIFIERS = new Set(['export', 'default', 'async', 'abstract', 'declare']);

const JS_CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const JS_EXPR_BRACE_PREV = new Set([
  '=', '(', '[', ',', ':', '?', '+', '-', '*', '/', '%', '!', '&', '|', '&&', '||', '??',
  'return', 'throw', 'yield', 'await', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'case',
]);

/**
 * Lightweight zero-dependency JS/TS lexer that skips comments, strings, nested template literals,
 * and regex literals so braces/keywords inside literals never corrupt declaration scanning.
 */
function tokenizeJsTs(sourceText) {
  const src = String(sourceText || '').replace(/\r\n/g, '\n');
  const n = src.length;
  const tokens = [];
  let i = 0;
  let line = 1;
  let braceDepth = 0;
  const templateBraceStack = [];
  const parenControlStack = [];
  const braceBlockStack = [];
  let ternaryDepth = 0;
  let hadNewline = false;

  const isIdentStart = (ch) => /[A-Za-z_$\u00A0-\uFFFF]/.test(ch);
  const isIdentPart = (ch) => /[A-Za-z0-9_$\u00A0-\uFFFF]/.test(ch);

  const canStartRegex = () => {
    if (tokens.length === 0) return true;
    const prev = tokens[tokens.length - 1];
    if (prev.type === 'punct') {
      if (prev.value === ')') return Boolean(prev.isControlParen);
      if (prev.value === '}') return Boolean(prev.isStatementBlockClose);
      return prev.value !== ']' && prev.value !== '++' && prev.value !== '--';
    }
    if (prev.type === 'ident') {
      return JS_REGEX_PREFIX_KEYWORDS.has(prev.value);
    }
    return false;
  };

  const scanTemplateSegment = (startLine) => {
    while (i < n) {
      const c = src[i];
      if (c === '\\') {
        if (i + 1 < n && src[i + 1] === '\n') line += 1;
        i += 2;
        continue;
      }
      if (c === '`') {
        i += 1;
        tokens.push({ type: 'template', value: '`', line: startLine, hadNewlineBefore: hadNewline });
        hadNewline = false;
        return;
      }
      if (c === '$' && i + 1 < n && src[i + 1] === '{') {
        i += 2;
        tokens.push({ type: 'template_open', value: '${', line, hadNewlineBefore: hadNewline });
        hadNewline = false;
        templateBraceStack.push(braceDepth);
        braceDepth += 1;
        return;
      }
      if (c === '\n') line += 1;
      i += 1;
    }
  };

  while (i < n) {
    const ch = src[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      line += 1;
      hadNewline = true;
      i += 1;
      continue;
    }

    // Line comment
    if (ch === '/' && i + 1 < n && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }

    // Block comment
    if (ch === '/' && i + 1 < n && src[i + 1] === '*') {
      i += 2;
      while (i < n) {
        if (src[i] === '*' && i + 1 < n && src[i + 1] === '/') {
          i += 2;
          break;
        }
        if (src[i] === '\n') {
          line += 1;
          hadNewline = true;
        }
        i += 1;
      }
      continue;
    }

    // String literal
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const startLine = line;
      i += 1;
      while (i < n) {
        const c = src[i];
        if (c === '\\') {
          if (i + 1 < n && src[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        if (c === '\n') {
          line += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ type: 'string', value: quote, line: startLine, hadNewlineBefore: hadNewline });
      hadNewline = false;
      continue;
    }

    // Template literal
    if (ch === '`') {
      const startLine = line;
      i += 1;
      scanTemplateSegment(startLine);
      continue;
    }

    // Regex literal vs division operator
    if (ch === '/' && canStartRegex()) {
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n) {
        const c = src[j];
        if (c === '\n') break;
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          j += 1;
          while (j < n && /[a-z]/i.test(src[j])) j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        i = j;
        tokens.push({ type: 'regex', value: '/.../', line: startLine, hadNewlineBefore: hadNewline });
        hadNewline = false;
        continue;
      }
    }

    // Number literal
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < n && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      const startLine = line;
      let j = i;
      while (j < n && /[0-9a-fA-FxXoObBn._eE]/.test(src[j])) j += 1;
      tokens.push({ type: 'number', value: src.slice(i, j), line: startLine, hadNewlineBefore: hadNewline });
      hadNewline = false;
      i = j;
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const startLine = line;
      let j = i + 1;
      while (j < n && isIdentPart(src[j])) j += 1;
      tokens.push({ type: 'ident', value: src.slice(i, j), line: startLine, hadNewlineBefore: hadNewline });
      hadNewline = false;
      i = j;
      continue;
    }

    // Parentheses (track whether matching `)` closes a control-statement header like `if (...)` or `for await (...)` where `/` starts a regex)
    if (ch === '(') {
      const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      const beforePrev = tokens.length > 1 ? tokens[tokens.length - 2] : null;
      const beforeBeforePrev = tokens.length > 2 ? tokens[tokens.length - 3] : null;
      const isMemberProp = beforePrev && beforePrev.type === 'punct' && (beforePrev.value === '.' || beforePrev.value === '?.');
      const isForAwait = Boolean(
        prev && prev.type === 'ident' && prev.value === 'await' &&
        beforePrev && beforePrev.type === 'ident' && beforePrev.value === 'for' &&
        !(beforeBeforePrev && beforeBeforePrev.type === 'punct' && (beforeBeforePrev.value === '.' || beforeBeforePrev.value === '?.'))
      );
      const isControlHeader = Boolean(
        isForAwait ||
        (prev && prev.type === 'ident' && !isMemberProp && JS_CONTROL_PAREN_KEYWORDS.has(prev.value))
      );
      parenControlStack.push(isControlHeader);
      tokens.push({ type: 'punct', value: '(', line, hadNewlineBefore: hadNewline });
      hadNewline = false;
      i += 1;
      continue;
    }
    if (ch === ')') {
      const isControlParen = parenControlStack.length > 0 ? parenControlStack.pop() : false;
      tokens.push({ type: 'punct', value: ')', line, hadNewlineBefore: hadNewline, isControlParen });
      hadNewline = false;
      i += 1;
      continue;
    }

    // Braces (handle template interpolation closing brace and statement-block vs expression-object braces)
    if (ch === '{') {
      const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      const inStmtBlock = braceBlockStack.length === 0 || braceBlockStack[braceBlockStack.length - 1] === true;
      let isExprObj;
      if (prev && prev.type === 'punct' && prev.value === ':') {
        // After `:`, `{` is a statement block for `label: { ... }`, `case x: { ... }`, `default: { ... }`
        // at statement level outside a ternary; otherwise (object property or ternary branch) it is an expression object.
        isExprObj = Boolean(prev.isTernaryColon) || !inStmtBlock;
      } else {
        isExprObj = Boolean(prev && JS_EXPR_BRACE_PREV.has(prev.value));
      }
      braceBlockStack.push(!isExprObj);
      braceDepth += 1;
      tokens.push({ type: 'punct', value: '{', line, hadNewlineBefore: hadNewline });
      hadNewline = false;
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
        templateBraceStack.pop();
        tokens.push({ type: 'template_close', value: '}', line, hadNewlineBefore: hadNewline });
        hadNewline = false;
        i += 1;
        scanTemplateSegment(line);
        continue;
      }
      const isStatementBlockClose = braceBlockStack.length > 0 ? braceBlockStack.pop() : true;
      tokens.push({ type: 'punct', value: '}', line, hadNewlineBefore: hadNewline, isStatementBlockClose });
      hadNewline = false;
      i += 1;
      continue;
    }

    // Multi-char punctuators (keep `=>` distinct from `>` so TS generics never miscount arrows)
    const three = src.slice(i, i + 3);
    if (three === '...' || three === '===' || three === '!==') {
      tokens.push({ type: 'punct', value: three, line, hadNewlineBefore: hadNewline });
      hadNewline = false;
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (
      two === '=>' || two === '?.' || two === '??' || two === '&&' || two === '||' ||
      two === '++' || two === '--' || two === '<=' || two === '>=' || two === '==' || two === '!='
    ) {
      tokens.push({ type: 'punct', value: two, line, hadNewlineBefore: hadNewline });
      hadNewline = false;
      i += 2;
      continue;
    }

    if (ch === '?') {
      // Distinguish ternary `?` from TS optional parameter/property `foo?: T` (followed by `:`, `,`, `)`, `;`, `=`)
      let k = i + 1;
      while (k < n && (src[k] === ' ' || src[k] === '\t')) k += 1;
      const nextNonWs = k < n ? src[k] : '';
      const isOptionalMarker = nextNonWs === ':' || nextNonWs === ',' || nextNonWs === ')' || nextNonWs === ';' || nextNonWs === '=';
      if (!isOptionalMarker) ternaryDepth += 1;
      tokens.push({ type: 'punct', value: '?', line, hadNewlineBefore: hadNewline });
      hadNewline = false;
      i += 1;
      continue;
    }
    if (ch === ':') {
      const isTernaryColon = ternaryDepth > 0;
      if (isTernaryColon) ternaryDepth -= 1;
      tokens.push({ type: 'punct', value: ':', line, hadNewlineBefore: hadNewline, isTernaryColon });
      hadNewline = false;
      i += 1;
      continue;
    }

    tokens.push({ type: 'punct', value: ch, line, hadNewlineBefore: hadNewline });
    hadNewline = false;
    i += 1;
  }

  return tokens;
}

function findMatchingToken(tokens, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === openVal) depth += 1;
      else if (t.value === closeVal) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

/**
 * Extract named JS/TS function and class declarations with exact 1-based line ranges and enclosing scope.
 * Handles export/default/async/abstract/declare modifiers, generators, TS generics, TS parameter/return types,
 * and folds consecutive preceding TS overload signatures into the implementation declaration.
 */
function extractJsTsSymbolDeclarations(sourceText) {
  const clean = String(sourceText || '').replace(/\r\n/g, '\n');
  const rawLines = clean.split('\n');
  const tokens = tokenizeJsTs(clean);
  const decls = [];

  // Track active enclosing declarations by their closing brace token index
  const activeScopes = [];
  // Track pending TS overload signatures keyed by `${braceDepth}:${name}`
  const pendingOverloads = new Map();
  let braceDepth = 0;

  const currentScopeLabel = () => {
    if (activeScopes.length === 0) return null;
    return activeScopes.map((s) => s.name).join('.');
  };

  const findDeclStartIdx = (kwIdx) => {
    let startIdx = kwIdx;
    while (startIdx > 0) {
      const prev = tokens[startIdx - 1];
      if (prev.type === 'ident' && JS_DECL_MODIFIERS.has(prev.value)) {
        // Ensure the modifier itself isn't a property name like `obj.default` or `{ async: 1 }`
        const beforeMod = startIdx - 2 >= 0 ? tokens[startIdx - 2] : null;
        if (beforeMod && beforeMod.type === 'punct' && (beforeMod.value === '.' || beforeMod.value === '?.')) break;
        startIdx -= 1;
        continue;
      }
      break;
    }
    return startIdx;
  };

  const isStatementDeclContext = (declStartIdx) => {
    if (declStartIdx === 0) return true;
    const prev = tokens[declStartIdx - 1];
    if (!prev) return true;
    if (prev.type === 'punct') {
      if (prev.value === ';' || prev.value === '{' || prev.value === '}') return true;
      if (JS_DECL_DISALLOW_PREV.has(prev.value)) return false;
      // After `)` or `]` on a new line (ASI statement boundary), allow declaration
      return Boolean(tokens[declStartIdx].hadNewlineBefore);
    }
    if (prev.type === 'ident') {
      if (JS_DECL_DISALLOW_PREV.has(prev.value)) return false;
      if (prev.value === 'else' || prev.value === 'do' || prev.value === 'try') return true;
      return Boolean(tokens[declStartIdx].hadNewlineBefore);
    }
    return Boolean(tokens[declStartIdx].hadNewlineBefore);
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    // Pop any scopes whose closing brace we just passed
    while (activeScopes.length > 0 && i > activeScopes[activeScopes.length - 1].closeIdx) {
      activeScopes.pop();
    }

    if (tok.type === 'punct' && tok.value === '{') {
      braceDepth += 1;
      continue;
    }
    if (tok.type === 'punct' && tok.value === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }

    if (tok.type !== 'ident' || (tok.value !== 'function' && tok.value !== 'class')) {
      continue;
    }

    // Immediate predecessor check (blocks `obj.function`, `const f = function foo()`, etc.)
    const immediatePrev = i > 0 ? tokens[i - 1] : null;
    if (immediatePrev && JS_DECL_DISALLOW_PREV.has(immediatePrev.value)) continue;

    const declStartIdx = findDeclStartIdx(i);
    if (!isStatementDeclContext(declStartIdx)) continue;

    if (tok.value === 'function') {
      let cursor = i + 1;
      if (cursor < tokens.length && tokens[cursor].type === 'punct' && tokens[cursor].value === '*') {
        cursor += 1;
      }
      if (cursor >= tokens.length || tokens[cursor].type !== 'ident') continue;
      const nameTok = tokens[cursor];
      cursor += 1;

      // Optional TS generic <T, ...>
      if (cursor < tokens.length && tokens[cursor].type === 'punct' && tokens[cursor].value === '<') {
        const endAngle = findMatchingToken(tokens, cursor, '<', '>');
        if (endAngle === -1) continue;
        cursor = endAngle + 1;
      }

      // Parameter list (...)
      if (cursor >= tokens.length || tokens[cursor].type !== 'punct' || tokens[cursor].value !== '(') continue;
      const endParen = findMatchingToken(tokens, cursor, '(', ')');
      if (endParen === -1) continue;
      cursor = endParen + 1;

      // Locate function body `{` or overload terminator `;` (handling TS return types including inline object types)
      let bodyOpenIdx = -1;
      let isOverloadSig = false;
      let overloadSemiIdx = -1;
      if (cursor < tokens.length && tokens[cursor].type === 'punct' && tokens[cursor].value === '{') {
        bodyOpenIdx = cursor;
      } else if (cursor < tokens.length && tokens[cursor].type === 'punct' && tokens[cursor].value === ';') {
        isOverloadSig = true;
        overloadSemiIdx = cursor;
      } else if (cursor < tokens.length && tokens[cursor].type === 'punct' && tokens[cursor].value === ':') {
        let angle = 0;
        let paren = 0;
        let bracket = 0;
        let j = cursor + 1;
        while (j < tokens.length) {
          const t = tokens[j];
          if (t.type === 'punct') {
            if (t.value === '<') angle += 1;
            else if (t.value === '>') angle = Math.max(0, angle - 1);
            else if (t.value === '(') paren += 1;
            else if (t.value === ')') paren = Math.max(0, paren - 1);
            else if (t.value === '[') bracket += 1;
            else if (t.value === ']') bracket = Math.max(0, bracket - 1);
            else if (angle === 0 && paren === 0 && bracket === 0) {
              if (t.value === ';') {
                isOverloadSig = true;
                overloadSemiIdx = j;
                break;
              }
              if (t.value === '{') {
                const closeIdx = findMatchingToken(tokens, j, '{', '}');
                if (closeIdx === -1) break;
                const prevBeforeBrace = j > 0 ? tokens[j - 1] : null;
                const afterClose = closeIdx + 1 < tokens.length ? tokens[closeIdx + 1] : null;
                const canBeInlineObjectType = Boolean(
                  prevBeforeBrace &&
                  (
                    (prevBeforeBrace.type === 'punct' && (prevBeforeBrace.value === ':' || prevBeforeBrace.value === '|' || prevBeforeBrace.value === '&' || prevBeforeBrace.value === '=>')) ||
                    (prevBeforeBrace.type === 'ident' && (prevBeforeBrace.value === 'is' || prevBeforeBrace.value === 'readonly'))
                  )
                );
                // Only skip `{ ... }` as an inline object return type when `{` is in a type-expecting position
                // (never misclassify `function first(): number { ... };` with a trailing semicolon!)
                if (
                  canBeInlineObjectType &&
                  afterClose &&
                  afterClose.type === 'punct' &&
                  (afterClose.value === '{' || afterClose.value === '|' || afterClose.value === '&' ||
                   afterClose.value === '[' || afterClose.value === ';' || afterClose.value === '=>')
                ) {
                  j = closeIdx + 1;
                  continue;
                }
                bodyOpenIdx = j;
                break;
              }
            }
          }
          j += 1;
        }
      }

      const overloadKey = `${braceDepth}:${nameTok.value}`;
      if (isOverloadSig) {
        const prevPending = pendingOverloads.get(overloadKey);
        if (prevPending && prevPending.nextTokenIdx === declStartIdx) {
          pendingOverloads.set(overloadKey, { startLine: prevPending.startLine, nextTokenIdx: overloadSemiIdx + 1 });
        } else {
          pendingOverloads.set(overloadKey, { startLine: tokens[declStartIdx].line, nextTokenIdx: overloadSemiIdx + 1 });
        }
        continue;
      }
      if (bodyOpenIdx === -1) continue;
      const bodyCloseIdx = findMatchingToken(tokens, bodyOpenIdx, '{', '}');
      if (bodyCloseIdx === -1) continue;

      let startLine = tokens[declStartIdx].line;
      const pending = pendingOverloads.get(overloadKey);
      if (pending && pending.nextTokenIdx === declStartIdx) {
        startLine = Math.min(startLine, pending.startLine);
      }
      pendingOverloads.delete(overloadKey);
      const endLine = tokens[bodyCloseIdx].line;
      decls.push({
        kind: 'function',
        name: nameTok.value,
        startLine,
        endLine,
        scope: currentScopeLabel(),
        signature: (rawLines[tokens[declStartIdx].line - 1] || '').trim(),
      });
      activeScopes.push({ name: nameTok.value, closeIdx: bodyCloseIdx });
      continue;
    }

    if (tok.value === 'class') {
      const cursor = i + 1;
      if (cursor >= tokens.length || tokens[cursor].type !== 'ident') continue;
      const nameTok = tokens[cursor];
      if (nameTok.value === 'extends' || nameTok.value === 'implements') continue;

      const afterName = cursor + 1 < tokens.length ? tokens[cursor + 1] : null;
      if (!afterName) continue;
      const validClassHead =
        (afterName.type === 'punct' && (afterName.value === '{' || afterName.value === '<')) ||
        (afterName.type === 'ident' && (afterName.value === 'extends' || afterName.value === 'implements'));
      if (!validClassHead) continue;

      let angle = 0;
      let paren = 0;
      let bracket = 0;
      let bodyOpenIdx = -1;
      for (let j = cursor + 1; j < tokens.length; j++) {
        const t = tokens[j];
        if (t.type === 'punct') {
          if (t.value === '<') angle += 1;
          else if (t.value === '>') angle = Math.max(0, angle - 1);
          else if (t.value === '(') paren += 1;
          else if (t.value === ')') paren = Math.max(0, paren - 1);
          else if (t.value === '[') bracket += 1;
          else if (t.value === ']') bracket = Math.max(0, bracket - 1);
          else if (angle === 0 && paren === 0 && bracket === 0) {
            if (t.value === ';') break;
            if (t.value === '{') {
              bodyOpenIdx = j;
              break;
            }
          }
        }
      }
      if (bodyOpenIdx === -1) continue;
      const bodyCloseIdx = findMatchingToken(tokens, bodyOpenIdx, '{', '}');
      if (bodyCloseIdx === -1) continue;

      const startLine = tokens[declStartIdx].line;
      const endLine = tokens[bodyCloseIdx].line;
      decls.push({
        kind: 'class',
        name: nameTok.value,
        startLine,
        endLine,
        scope: currentScopeLabel(),
        signature: (rawLines[startLine - 1] || '').trim(),
      });
      activeScopes.push({ name: nameTok.value, closeIdx: bodyCloseIdx });
    }
  }

  return decls;
}

function parseXlsxSheetAndRange(sheetOpt, cellRangeOpt) {
  const MAX_XLSX_ROW = 1048576;
  const MAX_XLSX_COL = 16383; // XFD
  let explicitSheet = sheetOpt !== undefined && sheetOpt !== null ? String(sheetOpt).trim() : '';
  const rawCellRange = cellRangeOpt !== undefined && cellRangeOpt !== null ? String(cellRangeOpt).trim() : '';

  let embeddedSheet = '';
  let rangePart = rawCellRange;
  if (rawCellRange) {
    const quotedM = rawCellRange.match(/^'((?:[^']|'')+)'!(.+)$/);
    if (quotedM) {
      embeddedSheet = quotedM[1].replace(/''/g, "'");
      rangePart = quotedM[2].trim();
    } else if (rawCellRange.includes('!')) {
      const bangIdx = rawCellRange.indexOf('!');
      embeddedSheet = rawCellRange.slice(0, bangIdx).trim();
      rangePart = rawCellRange.slice(bangIdx + 1).trim();
      if (!embeddedSheet || !rangePart) {
        throw new Error(`Invalid cellRange "${rawCellRange}": expected e.g. "B10", "A1:D20", "매출!B10", or "'Q1 Sales'!A1:C10".`);
      }
    }
  }

  if (explicitSheet && embeddedSheet && explicitSheet.toLowerCase() !== embeddedSheet.toLowerCase()) {
    throw new Error(`Conflicting sheet names: sheet="${explicitSheet}" vs cellRange sheet="${embeddedSheet}".`);
  }
  const sheetName = explicitSheet || embeddedSheet || '';

  if (!rangePart) {
    return {
      sheetName,
      hasRange: false,
      kind: 'sheet',
      startRow: 1,
      endRow: null,
      startCol: 0,
      endCol: null,
      label: 'all rows',
    };
  }

  const cleanRange = rangePart.replace(/\$/g, '').trim();
  const singleCellM = cleanRange.match(/^([A-Za-z]{1,3})(\d+)$/);
  if (singleCellM) {
    const col = xlsxColLettersToIndex(singleCellM[1]);
    const row = Number(singleCellM[2]);
    if (col < 0 || col > MAX_XLSX_COL || !Number.isInteger(row) || row < 1 || row > MAX_XLSX_ROW) {
      throw new Error(`Invalid cellRange "${rawCellRange}": cell coordinate out of Excel bounds.`);
    }
    const normLabel = `${xlsxIndexToColLetters(col)}${row}`;
    return {
      sheetName,
      hasRange: true,
      kind: 'cell',
      startRow: row,
      endRow: row,
      startCol: col,
      endCol: col,
      label: normLabel,
    };
  }

  const rectM = cleanRange.match(/^([A-Za-z]{1,3})(\d+):([A-Za-z]{1,3})(\d+)$/);
  if (rectM) {
    const c1 = xlsxColLettersToIndex(rectM[1]);
    const r1 = Number(rectM[2]);
    const c2 = xlsxColLettersToIndex(rectM[3]);
    const r2 = Number(rectM[4]);
    if (
      c1 < 0 || c1 > MAX_XLSX_COL || c2 < 0 || c2 > MAX_XLSX_COL ||
      !Number.isInteger(r1) || r1 < 1 || r1 > MAX_XLSX_ROW ||
      !Number.isInteger(r2) || r2 < 1 || r2 > MAX_XLSX_ROW
    ) {
      throw new Error(`Invalid cellRange "${rawCellRange}": range coordinates out of Excel bounds.`);
    }
    const startCol = Math.min(c1, c2);
    const endCol = Math.max(c1, c2);
    const startRow = Math.min(r1, r2);
    const endRow = Math.max(r1, r2);
    const normLabel = `${xlsxIndexToColLetters(startCol)}${startRow}:${xlsxIndexToColLetters(endCol)}${endRow}`;
    return {
      sheetName,
      hasRange: true,
      kind: 'rect',
      startRow,
      endRow,
      startCol,
      endCol,
      label: normLabel,
    };
  }

  const rowRangeM = cleanRange.match(/^(\d+)(?::(\d+))?$/);
  if (rowRangeM) {
    const r1 = Number(rowRangeM[1]);
    const r2 = rowRangeM[2] ? Number(rowRangeM[2]) : r1;
    if (!Number.isInteger(r1) || r1 < 1 || r1 > MAX_XLSX_ROW || !Number.isInteger(r2) || r2 < 1 || r2 > MAX_XLSX_ROW) {
      throw new Error(`Invalid cellRange "${rawCellRange}": row range out of Excel bounds.`);
    }
    const startRow = Math.min(r1, r2);
    const endRow = Math.max(r1, r2);
    return {
      sheetName,
      hasRange: true,
      kind: 'rows',
      startRow,
      endRow,
      startCol: 0,
      endCol: null,
      label: startRow === endRow ? `${startRow}:${startRow}` : `${startRow}:${endRow}`,
    };
  }

  const colRangeM = cleanRange.match(/^([A-Za-z]{1,3}):([A-Za-z]{1,3})$/);
  if (colRangeM) {
    const c1 = xlsxColLettersToIndex(colRangeM[1]);
    const c2 = xlsxColLettersToIndex(colRangeM[2]);
    if (c1 < 0 || c1 > MAX_XLSX_COL || c2 < 0 || c2 > MAX_XLSX_COL) {
      throw new Error(`Invalid cellRange "${rawCellRange}": column range out of Excel bounds.`);
    }
    const startCol = Math.min(c1, c2);
    const endCol = Math.max(c1, c2);
    return {
      sheetName,
      hasRange: true,
      kind: 'cols',
      startRow: 1,
      endRow: null,
      startCol,
      endCol,
      label: `${xlsxIndexToColLetters(startCol)}:${xlsxIndexToColLetters(endCol)}`,
    };
  }

  throw new Error(`Invalid cellRange "${rawCellRange}": expected A1 notation such as "B10", "A1:D20", "10:20", "A:C", or "Sheet!A1:D20".`);
}

function readFileExcerpt(filePath, query = '', maxChars = 4800, options = {}) {
  const loaded = loadFileTextCached(filePath, options);
  const hasPageParam = options && options.page !== undefined && options.page !== null && options.page !== '';
  const hasSymbolParam = options && options.symbol !== undefined && options.symbol !== null && String(options.symbol).trim() !== '';
  const hasSlideParam = options && options.slide !== undefined && options.slide !== null && options.slide !== '';
  const hasSheetParam = options && options.sheet !== undefined && options.sheet !== null && String(options.sheet).trim() !== '';
  const hasCellRangeParam = options && options.cellRange !== undefined && options.cellRange !== null && String(options.cellRange).trim() !== '';
  const hasXlsxParam = hasSheetParam || hasCellRangeParam;

  const directSelectorCount = [hasPageParam, hasSymbolParam, hasSlideParam, hasXlsxParam].filter(Boolean).length;
  if (directSelectorCount > 1) {
    throw new Error('Provide only one direct selector among "page" (PDF), "slide" (PPTX), "sheet"/"cellRange" (XLSX), or "symbol" (JS/TS), not both.');
  }
  const mode = hasPageParam
    ? 'page'
    : (hasSlideParam
        ? 'slide'
        : (hasXlsxParam
            ? 'xlsx-range'
            : (hasSymbolParam ? 'symbol' : String(options.mode || 'excerpt').toLowerCase())));

  if (hasSlideParam) {
    const slideNum = Number(options.slide);
    if (!Number.isInteger(slideNum) || slideNum < 1) {
      throw new Error(`Invalid slide "${options.slide}": must be a 1-based physical slide integer.`);
    }
    if (loaded.ext !== '.pptx') {
      throw new Error(`slide option is only supported for PPTX files: ${loaded.file}`);
    }
    if (loaded.pptxSlideOrderUnverified) {
      const filesPart = Array.isArray(loaded.pptxUnverifiedSlideFiles) && loaded.pptxUnverifiedSlideFiles.length > 0
        ? ` Extracted entries: ${loaded.pptxUnverifiedSlideFiles.join(', ')}.`
        : '';
      throw new Error(`Slide order cannot be verified in ${loaded.file} (pptx-slide-order-unverified: missing presentation.xml or presentation.xml.rels). Cannot confirm slide ${slideNum}; use mode="outline", "excerpt", or "range" instead.${filesPart}`);
    }
    if (!Array.isArray(loaded.pptxSlides) || loaded.pptxSlides.length === 0) {
      const reason = loaded.docWarning ? ` (${loaded.docWarning})` : '';
      throw new Error(`No slides available in ${loaded.file}${reason}`);
    }
    if (slideNum > loaded.pptxSlides.length) {
      throw new Error(`Slide ${slideNum} out of range (1..${loaded.pptxSlides.length}) for ${loaded.file}`);
    }
    const rec = loaded.pptxSlides[slideNum - 1];
    const limit = Math.max(200, Math.min(20000, Number(maxChars) || 4800));
    const rawSlideText = rec.text || '';
    let outText = rawSlideText;
    let charTruncated = false;
    if (outText.length > limit) {
      let cut = limit;
      if (cut > 0 && cut < outText.length) {
        const c = outText.charCodeAt(cut - 1);
        if (c >= 0xD800 && c <= 0xDBFF) cut -= 1;
      }
      outText = outText.slice(0, cut) + '\n... (slide text truncated)';
      charTruncated = true;
    }
    const origLen = loaded.rawText.length || rawSlideText.length;
    const savedPct = origLen > 0 ? Math.max(0, Math.round((1 - outText.length / origLen) * 100)) : 0;
    const slideWarning = rec.status === 'failed'
      ? `pptx-failed-slides:slides=${slideNum}`
      : (rec.status === 'image-only'
          ? `pptx-image-only-slides:slides=${slideNum}`
          : (rec.status === 'visual-media' ? `pptx-visual-media-slides:slides=${slideNum}` : null));
    // Preserve unlocated document-level warnings (without `:slides=`) without leaking other slides' warnings
    const docLevelWarnings = loaded.docWarning
      ? String(loaded.docWarning)
          .split(/\s*;\s*/)
          .filter((w) => w && !/:slides=/.test(w))
      : [];
    const warningParts = [];
    if (slideWarning) warningParts.push(slideWarning);
    for (const dw of docLevelWarnings) {
      if (!warningParts.includes(dw)) warningParts.push(dw);
    }
    const combinedWarning = warningParts.length > 0 ? warningParts.join('; ') : null;
    const out = {
      file: loaded.file,
      path: loaded.path,
      format: loaded.format,
      encoding: loaded.encoding,
      mode: 'slide',
      cached: loaded.cached,
      slide: slideNum,
      totalSlides: loaded.pptxSlides.length,
      slideStatus: rec.status,
      hasVisualMedia: Boolean(rec.hasVisualMedia),
      text: outText,
      sliced: loaded.pptxSlides.length > 1 || charTruncated,
      truncated: Boolean(charTruncated || rec.status === 'failed' || docLevelWarnings.length > 0),
      originalChars: origLen,
      outputChars: outText.length,
      savedPct,
    };
    if (rec.reason) out.slideReason = rec.reason;
    if (combinedWarning) out.warning = combinedWarning;
    if (docLevelWarnings.length > 0) out.docWarning = docLevelWarnings.join('; ');
    return out;
  }

  if (hasXlsxParam) {
    if (loaded.ext !== '.xlsx') {
      throw new Error(`sheet/cellRange options are only supported for XLSX files: ${loaded.file}`);
    }
    if (!Array.isArray(loaded.xlsxSheets) || loaded.xlsxSheets.length === 0) {
      const reason = loaded.docWarning ? ` (${loaded.docWarning})` : '';
      throw new Error(`No sheets available in ${loaded.file}${reason}`);
    }
    const parsedReq = parseXlsxSheetAndRange(options.sheet, options.cellRange);
    const availableNames = loaded.xlsxSheets.map((s) => s.name);
    let sheetObj = null;
    if (parsedReq.sheetName) {
      const targetRaw = parsedReq.sheetName;
      const unquoted = (targetRaw.startsWith("'") && targetRaw.endsWith("'") && targetRaw.length >= 2)
        ? targetRaw.slice(1, -1).replace(/''/g, "'")
        : targetRaw;
      sheetObj = loaded.xlsxSheets.find((s) => s.name === targetRaw || s.name === unquoted) || null;
      if (!sheetObj) {
        const ciMatches = loaded.xlsxSheets.filter(
          (s) => s.name.toLowerCase() === targetRaw.toLowerCase() || s.name.toLowerCase() === unquoted.toLowerCase()
        );
        if (ciMatches.length === 1) sheetObj = ciMatches[0];
      }
      if (!sheetObj) {
        throw new Error(`Sheet "${parsedReq.sheetName}" not found in ${loaded.file}. Available sheets: ${availableNames.join(', ')}`);
      }
    } else if (loaded.xlsxSheets.length === 1) {
      sheetObj = loaded.xlsxSheets[0];
    } else {
      throw new Error(`Multiple sheets in ${loaded.file}; specify "sheet" or "Sheet!Range". Available sheets: ${availableNames.join(', ')}`);
    }

    const { startRow, endRow, startCol, endCol, label: rangeLabel } = parsedReq;
    const matchedRows = [];
    for (const r of sheetObj.rows) {
      if (r.row < startRow) continue;
      if (endRow !== null && r.row > endRow) continue;
      const filteredCells = r.cells.filter((c) => {
        const colIdx = Number.isInteger(c.colIdx) ? c.colIdx : xlsxColLettersToIndex((c.ref.match(/^([A-Za-z]+)/) || [])[1]);
        if (colIdx < startCol) return false;
        if (endCol !== null && colIdx > endCol) return false;
        return true;
      });
      if (filteredCells.length === 0) continue;
      matchedRows.push({
        row: r.row,
        lineText: `[R${r.row}] ${filteredCells.map((c) => `${c.ref}=${c.val}`).join('\t')}`,
      });
    }

    // Distinguish verified-empty ranges from unverified ranges (row-limit / ZIP / encryption)
    const rowLimitAffectsRange = Boolean(
      sheetObj.rowLimitReached && (endRow === null || endRow > sheetObj.maxRow)
    );
    const docLevelWarnings = loaded.docWarning
      ? String(loaded.docWarning)
          .split(/\s*;\s*/)
          .filter((w) => w && w !== 'xlsx-row-limit')
      : [];
    const warningParts = [];
    if (rowLimitAffectsRange) warningParts.push('xlsx-row-limit');
    for (const dw of docLevelWarnings) {
      if (!warningParts.includes(dw)) warningParts.push(dw);
    }
    const combinedWarning = warningParts.length > 0 ? warningParts.join('; ') : null;
    const hasUnverifiedWarning = warningParts.length > 0;

    const buildNextCellRange = (nextRowNum) => {
      const boundEndRow = endRow !== null ? endRow : Math.max(nextRowNum, sheetObj.maxRow || nextRowNum);
      if (endCol !== null) {
        return `${xlsxIndexToColLetters(startCol)}${nextRowNum}:${xlsxIndexToColLetters(endCol)}${boundEndRow}`;
      }
      return `${nextRowNum}:${boundEndRow}`;
    };

    const limit = Math.max(200, Math.min(20000, Number(maxChars) || 4800));
    const header = `## Sheet: ${sheetObj.name} (${rangeLabel})`;
    const sliceSafe = (str, maxLen) => {
      if (maxLen <= 0) return '';
      if (str.length <= maxLen) return str;
      if (maxLen <= 4) return str.slice(0, maxLen);
      let cut = maxLen - 4;
      if (cut > 0 && cut < str.length) {
        const c = str.charCodeAt(cut - 1);
        if (c >= 0xD800 && c <= 0xDBFF) cut -= 1;
      }
      return str.slice(0, cut) + ' ...';
    };
    const makeContFooter = (nh) =>
      `\n\n[TRUNCATED: more rows remain — next: sheet="${nh.sheet}", cellRange="${nh.cellRange}"]`;
    const makeOversizedFooter = (rowNum, nh) =>
      nh
        ? `\n\n[TRUNCATED: R${rowNum} > maxChars; narrow columns. next: sheet="${nh.sheet}", cellRange="${nh.cellRange}"]`
        : `\n\n[TRUNCATED: R${rowNum} > maxChars; narrow columns]`;

    const emittedLines = [];
    let bodyLen = 0;
    let charTruncated = false;
    let oversizedRow = null;
    let nextHint = null;

    if (matchedRows.length === 0) {
      const emptyMsg = hasUnverifiedWarning
        ? `(no non-empty cells extracted in ${sheetObj.name}!${rangeLabel} — range could not be fully verified due to ${warningParts.join(', ')})`
        : `(no non-empty cells in ${sheetObj.name}!${rangeLabel})`;
      emittedLines.push(emptyMsg);
    } else {
      for (let i = 0; i < matchedRows.length; i++) {
        const line = matchedRows[i].lineText;
        const isLast = i === matchedRows.length - 1;
        const nextIfStopAfterThis = isLast
          ? null
          : { sheet: sheetObj.name, cellRange: buildNextCellRange(matchedRows[i + 1].row) };
        const footerLenIfStopAfterThis = nextIfStopAfterThis ? makeContFooter(nextIfStopAfterThis).length : 0;
        const addLen = (emittedLines.length === 0 ? 0 : 1) + line.length;
        const totalIfAdded = header.length + 1 + bodyLen + addLen + footerLenIfStopAfterThis;

        if (emittedLines.length > 0 && totalIfAdded > limit) {
          charTruncated = true;
          nextHint = {
            sheet: sheetObj.name,
            cellRange: buildNextCellRange(matchedRows[i].row),
          };
          break;
        }
        if (emittedLines.length === 0 && totalIfAdded > limit) {
          charTruncated = true;
          oversizedRow = matchedRows[i].row;
          nextHint = nextIfStopAfterThis;
          const exactFooter = makeOversizedFooter(oversizedRow, nextHint);
          const availForRow = limit - header.length - 1 - exactFooter.length;
          emittedLines.push(availForRow > 0 ? sliceSafe(line, availForRow) : '');
          break;
        }
        emittedLines.push(line);
        bodyLen += addLen;
      }
    }

    let outText = emittedLines.length > 0 && emittedLines[0] !== ''
      ? `${header}\n${emittedLines.join('\n')}`
      : header;
    if (oversizedRow !== null) {
      outText += makeOversizedFooter(oversizedRow, nextHint);
    } else if (charTruncated && nextHint) {
      outText += makeContFooter(nextHint);
    }
    if (outText.length > limit) {
      outText = sliceSafe(outText, limit);
    }

    const origLen = loaded.rawText.length || outText.length;
    const savedPct = origLen > 0 ? Math.max(0, Math.round((1 - outText.length / origLen) * 100)) : 0;
    const out = {
      file: loaded.file,
      path: loaded.path,
      format: loaded.format,
      encoding: loaded.encoding,
      mode: 'xlsx-range',
      cached: loaded.cached,
      sheet: sheetObj.name,
      totalSheets: loaded.xlsxSheets.length,
      cellRange: rangeLabel,
      matchedRows: matchedRows.length === 0 ? 0 : emittedLines.length,
      totalMatchedRows: matchedRows.length,
      empty: matchedRows.length === 0,
      text: outText,
      sliced: true,
      truncated: Boolean(charTruncated || hasUnverifiedWarning),
      originalChars: origLen,
      outputChars: outText.length,
      savedPct,
    };
    if (oversizedRow !== null) out.oversizedRow = oversizedRow;
    if (nextHint) out.next = nextHint;
    if (combinedWarning) out.warning = combinedWarning;
    if (docLevelWarnings.length > 0) out.docWarning = docLevelWarnings.join('; ');
    return out;
  }

  if (hasSymbolParam) {
    const symbolName = String(options.symbol).trim();
    if (!JS_TS_SYMBOL_EXTENSIONS.has(loaded.ext)) {
      throw new Error(`symbol option currently supports JS/TS files (.js, .mjs, .cjs, .jsx, .ts, .tsx, .mts, .cts): ${loaded.file}`);
    }
    const allDecls = extractJsTsSymbolDeclarations(loaded.rawText);
    const matches = allDecls.filter((d) => d.name === symbolName);
    if (matches.length === 0) {
      const sampleNames = [...new Set(allDecls.map((d) => `${d.name} (L${d.startLine}-L${d.endLine})`))].slice(0, 10);
      const hint = sampleNames.length > 0 ? ` Available declarations: ${sampleNames.join(', ')}` : ' No named function or class declarations found in this file.';
      throw new Error(`Symbol "${symbolName}" not found in ${loaded.file}.${hint}`);
    }
    if (matches.length === 1) {
      const m = matches[0];
      const rangeRes = readLineRange(loaded.rawText, m.startLine, m.endLine, maxChars);
      return {
        file: loaded.file,
        path: loaded.path,
        format: loaded.format,
        encoding: loaded.encoding,
        mode: 'symbol',
        cached: loaded.cached,
        symbol: symbolName,
        symbolKind: m.kind,
        scope: m.scope,
        matchedCount: 1,
        ...rangeRes,
      };
    }
    const candLines = [
      `Multiple declarations found for "${symbolName}" in ${loaded.file} (${matches.length} matches). Use mode="range" with startLine/endLine to read one:`,
      ...matches.map((m, idx) => {
        const scopePart = m.scope ? ` (inside ${m.scope})` : '';
        return `${idx + 1}. ${m.kind} ${m.name} · L${m.startLine}-L${m.endLine}${scopePart} :: ${m.signature}`;
      }),
    ];
    const candText = candLines.join('\n');
    const origLen = loaded.rawText.length;
    const savedPct = origLen > 0 ? Math.max(0, Math.round((1 - candText.length / origLen) * 100)) : 0;
    return {
      file: loaded.file,
      path: loaded.path,
      format: loaded.format,
      encoding: loaded.encoding,
      mode: 'symbol-candidates',
      cached: loaded.cached,
      symbol: symbolName,
      matchedCount: matches.length,
      candidates: matches,
      text: candText,
      sliced: true,
      truncated: false,
      totalLines: loaded.rawText.replace(/\r\n/g, '\n').split('\n').length,
      originalChars: origLen,
      outputChars: candText.length,
      savedPct,
    };
  }

  if (hasPageParam) {
    const pageNum = Number(options.page);
    if (!Number.isInteger(pageNum) || pageNum < 1) {
      throw new Error(`Invalid page "${options.page}": must be a 1-based physical page integer.`);
    }
    if (!Array.isArray(loaded.pages) || loaded.pages.length === 0) {
      throw new Error(`page option is only supported for PDF files with page metadata: ${loaded.file}`);
    }
    if (pageNum > loaded.pages.length) {
      throw new Error(`Page ${pageNum} out of range (1..${loaded.pages.length}) for ${loaded.file}`);
    }
    const rec = loaded.pages[pageNum - 1];
    const limit = Math.max(200, Math.min(20000, Number(maxChars) || 4800));
    const rawPageText = rec.text || '';
    let outText = rawPageText;
    let charTruncated = false;
    if (outText.length > limit) {
      outText = outText.slice(0, limit) + '\n... (page text truncated)';
      charTruncated = true;
    } else if (!outText) {
      if (rec.status === 'empty') outText = '(Empty page)';
      else if (rec.status === 'ocr-needed') outText = '(Scanned page with no extracted text — OCR or visual inspection needed)';
      else if (rec.status === 'failed') outText = `(Failed to extract page${rec.reason ? `: ${rec.reason}` : ''})`;
    }
    const origLen = loaded.rawText.length || rawPageText.length;
    const savedPct = origLen > 0 ? Math.max(0, Math.round((1 - outText.length / origLen) * 100)) : 0;
    const isUnverified = rec.status === 'ocr-needed' || rec.status === 'partial' || rec.status === 'failed';
    const pageWarning = isUnverified
      ? (rec.status === 'ocr-needed'
          ? `pdf-no-text-layer-ocr-needed:pages=${pageNum}`
          : `pdf-page-${rec.status}:pages=${pageNum}${rec.reason ? ` (${rec.reason})` : ''}`)
      : null;
    // Carry over unlocated document-level warnings (those without `:pages=`) without mutating pageStatus
    const docLevelWarnings = loaded.docWarning
      ? String(loaded.docWarning)
          .split(/\s*;\s*/)
          .filter((w) => w && !/:pages=/.test(w))
      : [];
    const warningParts = [];
    if (pageWarning) warningParts.push(pageWarning);
    for (const dw of docLevelWarnings) {
      if (!warningParts.includes(dw)) warningParts.push(dw);
    }
    const combinedWarning = warningParts.length > 0 ? warningParts.join('; ') : null;
    const out = {
      file: loaded.file,
      path: loaded.path,
      format: loaded.format,
      encoding: loaded.encoding,
      mode: 'page',
      cached: loaded.cached,
      page: pageNum,
      totalPages: loaded.pages.length,
      pageStatus: rec.status,
      text: outText,
      sliced: loaded.pages.length > 1 || charTruncated,
      truncated: Boolean(charTruncated || rec.status === 'partial' || rec.status === 'failed'),
      originalChars: origLen,
      outputChars: outText.length,
      savedPct,
    };
    if (rec.reason) out.pageReason = rec.reason;
    if (combinedWarning) out.warning = combinedWarning;
    if (docLevelWarnings.length > 0) out.docWarning = docLevelWarnings.join('; ');
    if (rec.status === 'ocr-needed') {
      out.ocrNeeded = true;
      out.ocrPages = [pageNum];
    }
    return out;
  }

  const attachDocMeta = (res) => {
    const out = {
      file: loaded.file,
      path: loaded.path,
      format: loaded.format,
      encoding: loaded.encoding,
      mode,
      cached: loaded.cached,
      ...res,
    };
    if (loaded.pages) out.totalPages = loaded.pages.length;
    if (loaded.docTruncated) {
      out.truncated = true;
      out.docTruncated = true;
    }
    if (loaded.docWarning) out.warning = loaded.docWarning;
    if (loaded.docOcrNeeded) {
      out.ocrNeeded = true;
      if (loaded.docOcrPages) out.ocrPages = loaded.docOcrPages;
    }
    if (loaded.docPartialPages) out.partialPages = loaded.docPartialPages;
    if (loaded.docFailedPages) out.failedPages = loaded.docFailedPages;
    if (loaded.docUnverifiedPages) out.unverifiedPages = loaded.docUnverifiedPages;
    return out;
  };

  if (mode === 'outline') {
    const res = buildOutline(loaded.rawText, loaded.ext, maxChars);
    return attachDocMeta(res);
  }
  if (mode === 'range') {
    const res = readLineRange(loaded.rawText, options.startLine, options.endLine, maxChars);
    return attachDocMeta(res);
  }

  const res = selectRelevantExcerpt(loaded.rawText, query, maxChars, {
    ext: loaded.ext,
    includeLineHeaders: options.includeLineHeaders,
  });
  return attachDocMeta({ ...res, mode: 'excerpt' });
}

/**
 * 2. Fast local directory search / tree outline (prevents reading dozens of files into context)
 */
function collectSearchableFiles(rootDir, opts = {}) {
  const maxFiles = Math.max(10, Math.min(2000, Number(opts.maxFiles) || 250));
  const offset = Math.max(0, Number.isInteger(Number(opts.offset)) ? Number(opts.offset) : 0);
  const targetStop = offset + maxFiles + 1; // +1 sentinel to detect whether more files exist
  const maxFileBytes = Number(opts.maxFileBytes) || 5 * 1024 * 1024;
  const extFilter = Array.isArray(opts.extensions) && opts.extensions.length > 0
    ? new Set(opts.extensions.map((e) => normalizeExt(e.startsWith('.') ? e : `.${e}`)))
    : null;

  const files = [];
  const stack = [rootDir];

  while (stack.length > 0 && files.length < targetStop) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of entries) {
      if (files.length >= targetStop) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        stack.push(full);
      } else if (ent.isFile()) {
        const ext = normalizeExt(ent.name);
        if (extFilter && !extFilter.has(ext)) continue;
        if (!extFilter && !isSupportedDocumentExt(ext)) continue;
        try {
          const st = fs.statSync(full);
          if (st.size > maxFileBytes) continue;
          files.push({ full, rel: path.relative(rootDir, full).replace(/\\/g, '/'), ext, size: st.size });
        } catch {
          // Skip unreadable file
        }
      }
    }
  }
  const hasMore = files.length > offset + maxFiles;
  const page = files.slice(offset, offset + maxFiles);
  return { files: page, offset, maxFiles, truncated: hasMore, nextOffset: hasMore ? offset + page.length : null };
}

function searchFiles(dirPath, query = '', options = {}) {
  const rootDir = path.resolve(String(dirPath || '').trim());
  assertPathAllowed(rootDir, options.allowedRoots);
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`Directory not found: ${rootDir}`);
  }

  const mode = String(options.mode || (query && String(query).trim() ? 'search' : 'tree')).toLowerCase();
  const maxChars = Math.max(120, Math.min(20000, Number(options.maxChars) || 4500));
  const maxResults = Math.max(1, Math.min(50, Number(options.maxResults) || 15));
  const scan = collectSearchableFiles(rootDir, options);
  const files = scan.files;
  const partialNotice = scan.truncated
    ? `\n\n[PARTIAL SCAN: scanned files ${scan.offset + 1}..${scan.offset + files.length}; more files remain — pass offset=${scan.nextOffset}, increase maxFiles, or filter by extensions]`
    : '';
  const compactPartialNotice = scan.truncated ? `\n[PARTIAL: next offset=${scan.nextOffset}]` : '';

  if (mode === 'tree') {
    const lines = files.map((f) => {
      const kb = f.size >= 1024 ? `${(f.size / 1024).toFixed(1)}KB` : `${f.size}B`;
      return `${f.rel} (${kb})`;
    });
    let out = lines.join('\n');
    const chosenPartial = (partialNotice.length <= Math.floor(maxChars * 0.45)) ? partialNotice : compactPartialNotice;
    const truncMarker = '\n... (file list truncated)';
    let outputTruncated = false;
    const avail = Math.max(0, maxChars - chosenPartial.length);
    if (out.length > avail) {
      outputTruncated = true;
      if (avail > truncMarker.length + 8) {
        out = out.slice(0, avail - truncMarker.length).trimEnd() + truncMarker;
      } else if (avail > 3) {
        out = out.slice(0, avail - 3) + '...';
      } else {
        out = out.slice(0, avail);
      }
    }
    let finalOut = out + chosenPartial;
    if (finalOut.length > maxChars) {
      outputTruncated = true;
      finalOut = finalOut.slice(0, Math.max(0, maxChars - 3)) + '...';
    }
    return {
      root: rootDir,
      mode: 'tree',
      scannedFiles: files.length,
      matchedFiles: files.length,
      offset: scan.offset,
      truncated: Boolean(scan.truncated || outputTruncated),
      scanTruncated: Boolean(scan.truncated),
      outputTruncated,
      nextOffset: scan.nextOffset,
      text: finalOut,
    };
  }

  const qTerms = extractQueryTerms(query);
  const rawQueryLower = String(query || '').trim().toLowerCase();
  if (qTerms.exact.length === 0 && !rawQueryLower) {
    throw new Error('query is required when mode="search"');
  }

  const fileMatches = [];
  const partialFiles = [];
  for (const f of files) {
    let loaded;
    try {
      loaded = loadFileTextCached(f.full, options);
    } catch (err) {
      partialFiles.push({ rel: f.rel, warning: (err && err.message ? err.message : 'read-error').slice(0, 120) });
      continue;
    }
    if (loaded.docTruncated || loaded.docWarning || (loaded.docUnverifiedPages && loaded.docUnverifiedPages.length > 0)) {
      const pf = {
        rel: f.rel,
        warning: loaded.docWarning || 'document-truncated',
      };
      if (loaded.docUnverifiedPages) pf.unverifiedPages = loaded.docUnverifiedPages;
      if (loaded.docOcrPages) pf.ocrPages = loaded.docOcrPages;
      if (loaded.docPartialPages) pf.partialPages = loaded.docPartialPages;
      if (loaded.docFailedPages) pf.failedPages = loaded.docFailedPages;
      partialFiles.push(pf);
    }
    const text = loaded.rawText.replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    const lowerText = text.toLowerCase();

    let score = 0;
    let distinctHits = 0;
    const relLow = f.rel.toLowerCase();

    for (const term of qTerms.exact) {
      let matched = false;
      if (relLow.includes(term)) {
        score += 3.0;
        matched = true;
      }
      if (lowerText.includes(term)) {
        score += 2.0;
        matched = true;
      }
      if (matched) distinctHits += 1;
    }
    if (rawQueryLower.length >= 3 && lowerText.includes(rawQueryLower)) {
      score += 4.0;
    }
    if (score <= 0) continue;

    if (qTerms.exact.length > 1) {
      score += (distinctHits / qTerms.exact.length) * 3.5;
    }

    const lineHits = [];
    for (let i = 0; i < lines.length; i++) {
      const lineLow = lines[i].toLowerCase();
      let lineScore = 0;
      for (const term of qTerms.exact) {
        if (lineLow.includes(term)) lineScore += 1;
      }
      if (rawQueryLower.length >= 3 && lineLow.includes(rawQueryLower)) lineScore += 2;
      if (lineScore > 0) {
        const pg = resolveLineToPdfPage(i + 1, loaded.pageLineRanges);
        const slide = resolveLineToPptxSlide(i + 1, loaded.slideLineRanges);
        const cellRef = resolveLineToXlsxCellCitation(i + 1, loaded.xlsxLineMeta, qTerms.exact, rawQueryLower);
        const hit = { lineNo: i + 1, lineScore, text: lines[i].trim().slice(0, 140) };
        if (pg !== null) hit.page = pg;
        if (slide !== null) hit.slide = slide;
        if (cellRef !== null) hit.cellRef = cellRef;
        lineHits.push(hit);
      }
    }
    lineHits.sort((a, b) => b.lineScore - a.lineScore || a.lineNo - b.lineNo);
    const topLines = lineHits.slice(0, 3).sort((a, b) => a.lineNo - b.lineNo);
    const matchedPages = [...new Set(topLines.map((l) => l.page).filter((p) => p !== undefined))].sort((a, b) => a - b);
    const matchedSlides = [...new Set(topLines.map((l) => l.slide).filter((s) => s !== undefined))].sort((a, b) => a - b);
    const matchedCells = [...new Set(topLines.map((l) => l.cellRef).filter((c) => c !== undefined))];

    fileMatches.push({
      rel: f.rel,
      score,
      totalLines: lines.length,
      totalPages: loaded.pages ? loaded.pages.length : null,
      totalSlides: loaded.slideLineRanges ? loaded.slideLineRanges.length : null,
      matchedPages,
      matchedSlides,
      matchedCells,
      topLines,
    });
  }

  fileMatches.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  const topFiles = fileMatches.slice(0, maxResults);

  const formattedBlocks = topFiles.map((m) => {
    const locMeta = m.totalPages
      ? `, ${m.totalPages} pages${m.matchedPages.length > 0 ? `, p.${m.matchedPages.join(',')}` : ''}`
      : (m.totalSlides
          ? `, ${m.totalSlides} slides${m.matchedSlides.length > 0 ? `, Slide ${m.matchedSlides.join(',')}` : ''}`
          : (m.matchedCells && m.matchedCells.length > 0 ? `, ${m.matchedCells.slice(0, 3).join(', ')}` : ''));
    const header = `${m.rel} (${m.totalLines} lines${locMeta})`;
    const snippets = m.topLines
      .map((l) => {
        if (l.page !== undefined) return `  L${l.lineNo} (p.${l.page}): ${l.text}`;
        if (l.slide !== undefined) return `  L${l.lineNo} (Slide ${l.slide}): ${l.text}`;
        if (l.cellRef !== undefined) return `  L${l.lineNo} (${l.cellRef}): ${l.text}`;
        return `  L${l.lineNo}: ${l.text}`;
      })
      .join('\n');
    return snippets ? `${header}\n${snippets}` : header;
  });

  const fullBaseText = formattedBlocks.length > 0
    ? formattedBlocks.join('\n\n')
    : '(No matching files found in scanned range)';

  let warningsNotice = '';
  const compactWarningsNotice = partialFiles.length > 0
    ? `\n[PARTIAL DOCS (${partialFiles.length}): ${partialFiles.slice(0, 2).map((p) => p.rel).join(', ')}${partialFiles.length > 2 ? ', ...' : ''}]`
    : '';
  if (partialFiles.length > 0) {
    const shown = partialFiles.slice(0, 10).map((p) => `  - ${p.rel}: ${p.warning}`).join('\n');
    const extra = partialFiles.length > 10 ? `\n  ... (+${partialFiles.length - 10} more)` : '';
    warningsNotice = `\n\n[PARTIAL/UNREADABLE DOCUMENTS (${partialFiles.length}) — matches inside omitted/unverified pages may be missed:\n${shown}${extra}]`;
  }

  let outputTruncated = false;
  let footer = warningsNotice + partialNotice;
  let blocks = formattedBlocks;
  let finalText = '';

  if (fullBaseText.length + footer.length <= maxChars) {
    finalText = fullBaseText + footer;
  } else {
    const maxFooterBudget = Math.floor(maxChars * 0.5);
    if (footer.length > maxFooterBudget) {
      let compactFooter = '';
      if (partialFiles.length > 0) {
        compactFooter += (warningsNotice.length <= maxFooterBudget ? warningsNotice : compactWarningsNotice);
      }
      if (scan.truncated) {
        compactFooter += (compactFooter.length + partialNotice.length <= maxFooterBudget ? partialNotice : compactPartialNotice);
      }
      if (compactFooter.length > maxFooterBudget) {
        compactFooter = compactFooter.slice(0, Math.max(0, maxFooterBudget - 4)) + '...]';
      }
      if (compactFooter.length < footer.length) outputTruncated = true;
      footer = compactFooter;
    }

    const contentBudget = Math.max(0, maxChars - footer.length);
    const truncMarker = '\n... [truncated: maxChars]';
    blocks = [];
    let used = 0;

    for (let idx = 0; idx < formattedBlocks.length; idx++) {
      const block = formattedBlocks[idx];
      const sepLen = blocks.length > 0 ? 2 : 0;
      const hasMore = idx < formattedBlocks.length - 1;
      const reserve = hasMore ? truncMarker.length : 0;

      if (used + sepLen + block.length + reserve <= contentBudget) {
        blocks.push(block);
        used += sepLen + block.length;
        continue;
      }

      // If this block does not fit in full, mark truncated and clip only if it's the first block
      outputTruncated = true;
      if (blocks.length === 0) {
        const avail = contentBudget - truncMarker.length;
        if (avail >= 16) {
          blocks.push(block.slice(0, avail).trimEnd() + truncMarker);
        } else if (contentBudget > 3) {
          blocks.push(block.slice(0, contentBudget - 3) + '...');
        } else {
          blocks.push(block.slice(0, contentBudget));
        }
        used = blocks[0].length;
      } else if (used + truncMarker.length <= contentBudget) {
        blocks[blocks.length - 1] += truncMarker;
        used += truncMarker.length;
      }
      break;
    }

    let baseText = blocks.length > 0 ? blocks.join('\n\n') : '(No matching files found in scanned range)';
    if (baseText.length > contentBudget) {
      outputTruncated = true;
      baseText = contentBudget > 3 ? baseText.slice(0, contentBudget - 3) + '...' : baseText.slice(0, contentBudget);
    }
    finalText = baseText + footer;
    if (finalText.length > maxChars) {
      outputTruncated = true;
      finalText = maxChars > 3 ? finalText.slice(0, maxChars - 3) + '...' : finalText.slice(0, maxChars);
    }
  }

  return {
    root: rootDir,
    mode: 'search',
    scannedFiles: files.length,
    matchedFiles: fileMatches.length,
    returnedFiles: blocks.length,
    offset: scan.offset,
    truncated: Boolean(scan.truncated || outputTruncated),
    scanTruncated: Boolean(scan.truncated),
    outputTruncated,
    nextOffset: scan.nextOffset,
    partialFiles,
    hasDocumentWarnings: partialFiles.length > 0,
    text: finalText,
  };
}

/**
 * 3. Log / terminal / structured JSON compressor
 *    - Lossless JSON array compaction (columnar dictionary format)
 *    - ANSI color code stripping
 *    - Deduplication + error/warning/test-summary preservation + node_modules frame folding
 */
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const ERROR_LINE_RE = /(error|\berr!|exception|fail|failed|failing|fatal|panic|traceback|typeerror|referenceerror|syntaxerror|rangeerror|enoent|econn|warn|warning|assert|exit\s+code|at\s+\S+:\d+)/i;
const SUMMARY_LINE_RE = /(^\s*(?:tests?|suites?|pass(?:ed)?|fail(?:ed)?|skipped|cancelled|duration|total|ok|not ok)\b|[✔✓✗✖✘]|passed.*failed|failed.*passed|\d+\s+passing|\d+\s+failing)/i;
const INTERNAL_FRAME_RE = /^\s*at\s+.*(?:node_modules|node:internal)/i;

/**
 * Detect numeric literals outside JSON strings that would lose precision in IEEE-754 float64
 * (e.g., 64-bit integer IDs like 9007199254740993 or high-precision decimals).
 */
function hasUnsafeJsonNumber(rawJson) {
  let inString = false;
  let escaped = false;
  let i = 0;
  const n = rawJson.length;
  while (i < n) {
    const ch = rawJson[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      i += 1;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '-' && i + 1 < n && rawJson[i + 1] >= '0' && rawJson[i + 1] <= '9')) {
      let j = i + (ch === '-' ? 1 : 0);
      while (j < n && /[0-9.eE+-]/.test(rawJson[j])) j += 1;
      const numStr = rawJson.slice(i, j);
      // Preserve negative zero (-0 / -0.0 / -0e0) which JSON.stringify normalizes to 0
      if (/^-0(?:\.0+)?(?:[eE][+-]?\d+)?$/.test(numStr)) {
        return true;
      }
      const isInt = /^-?\d+$/.test(numStr);
      if (isInt) {
        const digits = numStr.startsWith('-') ? numStr.slice(1) : numStr;
        if (digits.length >= 16) {
          try {
            const bi = BigInt(numStr);
            if (bi > BigInt(Number.MAX_SAFE_INTEGER) || bi < BigInt(Number.MIN_SAFE_INTEGER)) {
              return true;
            }
          } catch {
            return true;
          }
        }
      } else {
        // Non-integer (decimal or scientific exponent): guard against overflow (1e400 -> Infinity/null),
        // underflow (1e-400 -> 0), or float64 precision loss.
        const parsed = Number(numStr);
        if (!Number.isFinite(parsed)) return true;
        const [mantissa, expPart] = numStr.split(/[eE]/);
        const hasNonZeroMantissa = /[1-9]/.test(mantissa);
        if (hasNonZeroMantissa && parsed === 0) return true;
        if (expPart !== undefined) {
          const expVal = parseInt(expPart, 10);
          if (!Number.isFinite(expVal) || Math.abs(expVal) >= 300) return true;
        }
        if (mantissa.replace(/[^0-9]/g, '').length >= 16) return true;
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return false;
}

function tryCompactJson(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return null;

  // Check if valid JSON at all (so we never mangle valid JSON via log-line dropping)
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const unchangedFallback = {
    text: trimmed,
    originalLines: trimmed.split('\n').length,
    outputLines: trimmed.split('\n').length,
    savedPct: 0,
    mode: 'json-unmodified',
  };

  if (trimmed.length < 300 || hasUnsafeJsonNumber(trimmed)) {
    return unchangedFallback;
  }

  let rows = null;
  let wrapperKey = null;
  if (Array.isArray(parsed)) {
    rows = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const keys = Object.keys(parsed);
    const arrKey = keys.find((k) => Array.isArray(parsed[k]) && parsed[k].length >= 3);
    if (arrKey && keys.length <= 5) {
      rows = parsed[arrKey];
      wrapperKey = arrKey;
    }
  }

  if (!rows || rows.length < 3) return unchangedFallback;
  if (!rows.every((r) => r && typeof r === 'object' && !Array.isArray(r))) return unchangedFallback;

  // Strictly require identical key sets across all rows so missing fields vs explicit null NEVER collide
  const keySet = Object.keys(rows[0]);
  if (keySet.length === 0) return unchangedFallback;
  const isUniformSchema = rows.every((r) => {
    const rk = Object.keys(r);
    return rk.length === keySet.length && keySet.every((k) => Object.prototype.hasOwnProperty.call(r, k));
  });
  if (!isUniformSchema) return unchangedFallback;

  const matrix = rows.map((r) => keySet.map((k) => r[k]));
  const compactObj = wrapperKey
    ? {
        ...Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== wrapperKey)),
        [wrapperKey]: { _schema: keySet, _rows: matrix },
      }
    : { _schema: keySet, _rows: matrix };

  const out = JSON.stringify(compactObj);
  if (out.length >= trimmed.length) return unchangedFallback;

  const savedPct = Math.max(0, Math.round((1 - out.length / trimmed.length) * 100));
  return {
    text: out,
    originalLines: trimmed.split('\n').length,
    outputLines: 1,
    savedPct,
    mode: 'lossless-json',
  };
}

const LOCKFILE_OR_GENERATED_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|go\.sum|flake\.lock|[^/]+\.min\.(?:js|css)|[^/]+\.(?:map|snap))$/i;

/**
 * Unescape Git C-quoted non-ASCII/Korean filenames (e.g. "b/\355\225\234\352\270\200.js" -> "b/한글.js").
 */
function unescapeGitPath(rawPath) {
  let s = String(rawPath || '').trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && i + 1 < s.length) {
        const oct = s.slice(i + 1, i + 4).match(/^[0-7]{3}/);
        if (oct) {
          bytes.push(parseInt(oct[0], 8));
          i += 3;
          continue;
        }
        const esc = s[i + 1];
        const map = { n: 10, r: 13, t: 9, '\\': 92, '"': 34 };
        if (esc in map) {
          bytes.push(map[esc]);
          i += 1;
          continue;
        }
      }
      const chunk = Buffer.from(s[i], 'utf8');
      for (const b of chunk) bytes.push(b);
    }
    s = Buffer.from(bytes).toString('utf8');
  }
  return s.replace(/^[ab]\//, '');
}

/**
 * Lossless-for-code git diff compressor:
 * - Handles both unquoted AND Git C-quoted Korean/spaced paths
 * - Summarizes noisy lockfiles / minified bundles / binary diffs into 1-line stats
 * - Keeps 100% of real code changes (+ / - / @@ hunks / file headers)
 * - Trims excessive unchanged context lines when over maxLines
 * - Never falls back to line-dropping log compression on diff-like inputs
 */
function tryCompressGitDiff(rawText, maxLines = 80) {
  const normalized = String(rawText || '').replace(ANSI_RE, '').replace(/\r\n/g, '\n');
  const origLines = normalized.split('\n');

  // Merge conflict / combined diff (git diff --cc / --combined / @@@): preserve 100% intact
  const isCombinedDiff = /^diff --(?:cc|combined)\s+/m.test(normalized) || /^@@@\s+-\d+/m.test(normalized);
  if (isCombinedDiff) {
    return {
      text: normalized,
      originalLines: origLines.length,
      outputLines: origLines.length,
      lockfilesCollapsed: 0,
      savedPct: 0,
      mode: 'git-diff',
    };
  }

  const hasGitHeader = /^diff --git\s+(?:"a\/|a\/)/m.test(normalized);
  const hasUnifiedHeader = /^---\s+\S+\n\+\+\+\s+\S+\n@@\s+-\d+/m.test(normalized);
  const looksLikeDiff = hasGitHeader || hasUnifiedHeader || (/^diff --git\b/m.test(normalized) && /^@@\s+-\d+/m.test(normalized));

  if (!looksLikeDiff) return null;

  const limit = Math.max(20, Math.min(300, Number(maxLines) || 80));

  const sections = [];
  if (hasGitHeader) {
    let cur = null;
    for (let i = 0; i < origLines.length; i++) {
      const line = origLines[i];
      if (/^diff --git\s+(?:"a\/|a\/)/.test(line)) {
        cur = { startLine: i + 1, lines: [line] };
        sections.push(cur);
      } else if (cur) {
        cur.lines.push(line);
      } else if (line.trim().length > 0) {
        cur = { startLine: i + 1, lines: [line] };
        sections.push(cur);
      }
    }
  } else {
    sections.push({ startLine: 1, lines: origLines });
  }

  if (sections.length === 0) {
    return {
      text: normalized,
      originalLines: origLines.length,
      outputLines: origLines.length,
      lockfilesCollapsed: 0,
      savedPct: 0,
      mode: 'git-diff',
    };
  }

  const outEntries = [];
  let lockfilesCollapsed = 0;

  for (const sec of sections) {
    const lines = sec.lines;
    const secStart = sec.startLine;
    const secEnd = secStart + lines.length - 1;
    const header = lines[0] || '';
    const fileMatch = header.match(/^diff --git\s+("[^"]+"|\S+)\s+("[^"]+"|\S+)$/);
    const filePath = fileMatch ? unescapeGitPath(fileMatch[2]) : '';

    let added = 0;
    let removed = 0;
    for (const l of lines) {
      if (l.startsWith('+') && !l.startsWith('+++')) added += 1;
      else if (l.startsWith('-') && !l.startsWith('---')) removed += 1;
    }

    const isBinary = lines.some((l) => /^Binary files\s+.*differ$/i.test(l) || /^GIT binary patch$/i.test(l));
    if (isBinary) {
      outEntries.push({ text: header, lineNo: secStart, synthetic: false });
      outEntries.push({ text: '  [binary file changed]', lineNo: secEnd, synthetic: true });
      continue;
    }

    if (filePath && LOCKFILE_OR_GENERATED_RE.test(filePath)) {
      lockfilesCollapsed += 1;
      const span = secStart === secEnd ? `L${secStart}` : `L${secStart}-L${secEnd}`;
      outEntries.push({ text: header, lineNo: secStart, synthetic: false });
      outEntries.push({
        text: `  [lockfile/generated file collapsed: +${added} / -${removed} lines, ${span}]`,
        lineNo: secEnd,
        synthetic: true,
      });
      continue;
    }

    for (let idx = 0; idx < lines.length; idx++) {
      const l = lines[idx];
      if (l.startsWith('index ') && origLines.length > limit) continue;
      outEntries.push({ text: l, lineNo: secStart + idx, synthetic: false });
    }
  }

  let combinedEntries = outEntries;
  if (combinedEntries.length > limit) {
    const trimmed = [];
    let ctxBuf = [];
    const flushCtx = () => {
      if (ctxBuf.length <= 2) {
        trimmed.push(...ctxBuf);
      } else {
        trimmed.push(ctxBuf[0]);
        const omitStart = ctxBuf[1].lineNo;
        const omitEnd = ctxBuf[ctxBuf.length - 2].lineNo;
        const span = omitStart === omitEnd ? `L${omitStart}` : `L${omitStart}-L${omitEnd}`;
        trimmed.push({
          text: `  ... [${ctxBuf.length - 2} unchanged context lines omitted, ${span}] ...`,
          lineNo: omitStart,
          synthetic: true,
        });
        trimmed.push(ctxBuf[ctxBuf.length - 1]);
      }
      ctxBuf = [];
    };

    for (const entry of combinedEntries) {
      if (!entry.synthetic && entry.text.startsWith(' ')) {
        ctxBuf.push(entry);
      } else {
        flushCtx();
        trimmed.push(entry);
      }
    }
    flushCtx();
    combinedEntries = trimmed;
  }

  const combinedLines = combinedEntries.map((e) => e.text);
  const combined = combinedLines.join('\n');

  const savedPct = normalized.length > 0 ? Math.max(0, Math.round((1 - combined.length / normalized.length) * 100)) : 0;
  return {
    text: combined,
    originalLines: origLines.length,
    outputLines: combinedLines.length,
    lockfilesCollapsed,
    savedPct,
    mode: 'git-diff',
  };
}

/**
 * Session-scoped in-memory raw log cache for lossless follow-up line-range re-reads (`refId`).
 * Bounded by max entries, per-entry byte cap, total byte cap (LRU eviction), and fixed TTL.
 */
const DEFAULT_LOG_CACHE_MAX_ENTRIES = 20;
const DEFAULT_LOG_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_LOG_CACHE_MAX_TOTAL_BYTES = 8 * 1024 * 1024; // 8 MiB
const DEFAULT_LOG_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const RETIRED_LOG_REFS_MAX = 200;

const logCache = new Map();
const retiredLogRefs = new Map();
let logCacheTotalBytes = 0;
let logCacheSeq = 0;

function parseBoundedIntEnv(envVal, optVal, fallback, minVal, maxVal) {
  const candidate = optVal !== undefined && optVal !== null ? optVal : envVal;
  if (candidate === undefined || candidate === null || candidate === '') return fallback;
  const n = Number(candidate);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(minVal, Math.min(maxVal, Math.floor(n)));
}

function resolveLogCacheConfig(options = {}) {
  const maxEntries = parseBoundedIntEnv(
    process.env.TRIM_LOG_CACHE_MAX_ENTRIES,
    options.maxEntries,
    DEFAULT_LOG_CACHE_MAX_ENTRIES,
    1,
    200
  );
  const maxEntryBytes = parseBoundedIntEnv(
    process.env.TRIM_LOG_CACHE_MAX_ENTRY_BYTES,
    options.maxEntryBytes,
    DEFAULT_LOG_CACHE_MAX_ENTRY_BYTES,
    128,
    16 * 1024 * 1024
  );
  const maxTotalBytes = parseBoundedIntEnv(
    process.env.TRIM_LOG_CACHE_MAX_TOTAL_BYTES,
    options.maxTotalBytes,
    DEFAULT_LOG_CACHE_MAX_TOTAL_BYTES,
    maxEntryBytes,
    64 * 1024 * 1024
  );
  const ttlMs = parseBoundedIntEnv(
    process.env.TRIM_LOG_CACHE_TTL_MS,
    options.ttlMs,
    DEFAULT_LOG_CACHE_TTL_MS,
    10,
    24 * 60 * 60 * 1000
  );
  return { maxEntries, maxEntryBytes, maxTotalBytes, ttlMs };
}

function formatTtlLabel(ttlMs) {
  if (ttlMs >= 60000 && ttlMs % 60000 === 0) return `${ttlMs / 60000}m`;
  if (ttlMs >= 1000 && ttlMs % 1000 === 0) return `${ttlMs / 1000}s`;
  if (ttlMs >= 1000) return `${Math.round(ttlMs / 1000)}s`;
  return `${ttlMs}ms`;
}

function recordRetiredLogRef(refId, reason) {
  if (!refId) return;
  if (retiredLogRefs.has(refId)) retiredLogRefs.delete(refId);
  retiredLogRefs.set(refId, reason);
  while (retiredLogRefs.size > RETIRED_LOG_REFS_MAX) {
    const oldest = retiredLogRefs.keys().next().value;
    retiredLogRefs.delete(oldest);
  }
}

function pruneExpiredLogs(now = Date.now()) {
  for (const [id, entry] of logCache.entries()) {
    if (now >= entry.expiresAt) {
      logCache.delete(id);
      logCacheTotalBytes = Math.max(0, logCacheTotalBytes - entry.bytes);
      recordRetiredLogRef(id, 'expired');
    }
  }
}

function splitRawLinesPreservingEol(rawStr) {
  const lines = [];
  const n = rawStr.length;
  let start = 0;
  for (let i = 0; i < n; i++) {
    const ch = rawStr.charCodeAt(i);
    if (ch === 0x0A) {
      lines.push({ content: rawStr.slice(start, i), eol: '\n', raw: rawStr.slice(start, i + 1) });
      start = i + 1;
    } else if (ch === 0x0D && i + 1 < n && rawStr.charCodeAt(i + 1) === 0x0A) {
      lines.push({ content: rawStr.slice(start, i), eol: '\r\n', raw: rawStr.slice(start, i + 2) });
      i += 1;
      start = i + 1;
    }
  }
  lines.push({ content: rawStr.slice(start), eol: '', raw: rawStr.slice(start) });
  return lines;
}

function storeLogInCache(rawText, meta = {}, options = {}) {
  const cfg = resolveLogCacheConfig(options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  pruneExpiredLogs(now);

  const rawStr = String(rawText || '');
  const bytes = Buffer.byteLength(rawStr, 'utf8');
  const ttlLabel = formatTtlLabel(cfg.ttlMs);

  if (bytes > cfg.maxEntryBytes) {
    return {
      refId: null,
      cached: false,
      skipReason: 'exceeds-max-entry-bytes',
      bytes,
      maxEntryBytes: cfg.maxEntryBytes,
      ttlMs: cfg.ttlMs,
      ttlLabel,
    };
  }

  while (
    logCache.size > 0 &&
    (logCache.size >= cfg.maxEntries || logCacheTotalBytes + bytes > cfg.maxTotalBytes)
  ) {
    const oldestId = logCache.keys().next().value;
    const oldest = logCache.get(oldestId);
    logCache.delete(oldestId);
    if (oldest) logCacheTotalBytes = Math.max(0, logCacheTotalBytes - oldest.bytes);
    recordRetiredLogRef(oldestId, 'evicted');
  }

  const lines = splitRawLinesPreservingEol(rawStr);
  const refId = `log-${++logCacheSeq}-${crypto.randomBytes(2).toString('hex')}`;
  const entry = {
    refId,
    rawText: rawStr,
    lines,
    totalLines: lines.length,
    bytes,
    mode: meta.mode || 'log',
    createdAt: now,
    expiresAt: now + cfg.ttlMs,
  };
  logCache.set(refId, entry);
  logCacheTotalBytes += bytes;

  return {
    refId,
    cached: true,
    bytes,
    totalLines: lines.length,
    ttlMs: cfg.ttlMs,
    ttlLabel,
    expiresAt: entry.expiresAt,
  };
}

function readCachedLogRange(refId, startLine = 1, endLine, options = {}) {
  const key = String(refId || '').trim();
  if (!key) {
    const err = new Error('refId must be a non-empty string.');
    err.code = 'LOG_REF_INVALID';
    throw err;
  }

  const now = Number.isFinite(options.now) ? options.now : Date.now();
  pruneExpiredLogs(now);

  const entry = logCache.get(key);
  if (!entry) {
    const retiredReason = retiredLogRefs.get(key);
    if (retiredReason === 'expired') {
      const err = new Error(`Log refId "${key}" has expired. Re-run trim_compress_log with the original text to create a new refId.`);
      err.code = 'LOG_REF_EXPIRED';
      throw err;
    }
    if (retiredReason === 'evicted') {
      const err = new Error(`Log refId "${key}" was evicted from the bounded session cache. Re-run trim_compress_log with the original text to create a new refId.`);
      err.code = 'LOG_REF_EVICTED';
      throw err;
    }
    const err = new Error(`Log refId "${key}" was not found in this session cache (expired, evicted, or from another session).`);
    err.code = 'LOG_REF_NOT_FOUND';
    throw err;
  }

  // Touch LRU order while keeping fixed expiration timestamp (bounded lifetime)
  logCache.delete(key);
  logCache.set(key, entry);

  const totalLines = entry.totalLines;
  const parseLineArg = (val, name, defaultVal) => {
    if (val === undefined || val === null || val === '') return defaultVal;
    const n = Number(val);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      throw new Error(`${name} must be a positive integer (received: ${val})`);
    }
    return n;
  };
  const parseNonNegIntArg = (val, name, defaultVal) => {
    if (val === undefined || val === null || val === '') return defaultVal;
    const n = Number(val);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
      throw new Error(`${name} must be a non-negative integer (received: ${val})`);
    }
    return n;
  };

  const reqStart = parseLineArg(startLine, 'startLine', 1);
  const reqEnd = parseLineArg(endLine, 'endLine', Math.min(totalLines, reqStart + 99));
  if (reqEnd < reqStart) {
    throw new Error(`endLine (${reqEnd}) must be >= startLine (${reqStart})`);
  }
  if (reqStart > totalLines) {
    throw new Error(`startLine (${reqStart}) exceeds total lines (${totalLines}) for refId "${key}"`);
  }

  const s = reqStart;
  const e = Math.min(totalLines, reqEnd);
  const startLineObj = entry.lines[s - 1];
  const reqOffset = parseNonNegIntArg(options.charOffset, 'charOffset', 0);
  if (reqOffset > 0 && reqOffset >= startLineObj.raw.length) {
    throw new Error(`charOffset (${reqOffset}) out of range for L${s} (length ${startLineObj.raw.length}) in refId "${key}"`);
  }

  const limit = Math.max(200, Math.min(24000, Number(options.maxChars) || 12000));
  const parts = [];
  let used = 0;
  let actualEnd = s;
  let endCharOffset = reqOffset;
  let truncated = false;
  let nextStartLine = null;
  let nextCharOffset = null;

  for (let i = s; i <= e; i++) {
    const lineRaw = entry.lines[i - 1].raw;
    const offsetInLine = i === s ? reqOffset : 0;
    const remaining = offsetInLine > 0 ? lineRaw.slice(offsetInLine) : lineRaw;

    if (used + remaining.length <= limit) {
      parts.push(remaining);
      used += remaining.length;
      actualEnd = i;
      endCharOffset = lineRaw.length;
      continue;
    }

    if (parts.length > 0) {
      truncated = true;
      nextStartLine = i;
      nextCharOffset = 0;
      break;
    }

    // Single line exceeds maxChars: emit maximal safe UTF-16/CRLF prefix and report exact continuation offset
    let take = Math.min(limit, remaining.length);
    if (take < remaining.length && take > 1) {
      const lastCode = remaining.charCodeAt(take - 1);
      const nextCode = remaining.charCodeAt(take);
      if (lastCode >= 0xD800 && lastCode <= 0xDBFF && nextCode >= 0xDC00 && nextCode <= 0xDFFF) {
        take -= 1;
      }
      if (take > 1 && remaining.charCodeAt(take - 1) === 0x0D && remaining.charCodeAt(take) === 0x0A) {
        take -= 1;
      }
    }
    parts.push(remaining.slice(0, take));
    used += take;
    actualEnd = i;
    endCharOffset = offsetInLine + take;
    truncated = true;
    nextStartLine = i;
    nextCharOffset = offsetInLine + take;
    break;
  }

  const out = parts.join('');
  const savedPct = entry.rawText.length > 0
    ? Math.max(0, Math.round((1 - out.length / entry.rawText.length) * 100))
    : 0;

  return {
    refId: key,
    mode: 'raw-range',
    sourceMode: entry.mode,
    text: out,
    rawText: out,
    startLine: s,
    endLine: actualEnd,
    charOffset: reqOffset,
    endCharOffset,
    totalLines,
    sliced: s > 1 || reqOffset > 0 || actualEnd < totalLines || truncated,
    truncated,
    hasMore: truncated,
    nextStartLine,
    nextEndLine: truncated ? e : null,
    nextCharOffset,
    originalChars: entry.rawText.length,
    outputChars: out.length,
    savedPct,
    expiresAt: entry.expiresAt,
  };
}

function clearLogCache() {
  logCache.clear();
  retiredLogRefs.clear();
  logCacheTotalBytes = 0;
}

function getLogCacheStats(now = Date.now()) {
  pruneExpiredLogs(now);
  return {
    entries: logCache.size,
    totalBytes: logCacheTotalBytes,
    retiredCount: retiredLogRefs.size,
  };
}

function formatTopCounts(countMap, maxItems = 5) {
  return [...countMap.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxItems)
    .map(([k, v]) => `${k} x${v}`)
    .join(', ');
}

function formatRawSpan(startLine, endLine) {
  return startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
}

function formatRawSpans(ranges, lines = null, maxRanges = 4) {
  if (!Array.isArray(ranges) || ranges.length === 0) return '';
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const onlyBlanksBetween = (afterLine, beforeLine) => {
    if (!Array.isArray(lines)) return false;
    for (let ln = afterLine + 1; ln < beforeLine; ln++) {
      if ((lines[ln - 1] || '').trim() !== '') return false;
    }
    return true;
  };
  const merged = [];
  for (const [s, e] of sorted) {
    if (merged.length === 0) {
      merged.push([s, e]);
    } else {
      const prev = merged[merged.length - 1];
      if (s <= prev[1] + 1 || onlyBlanksBetween(prev[1], s)) {
        if (e > prev[1]) prev[1] = e;
      } else {
        merged.push([s, e]);
      }
    }
  }
  const shown = merged.slice(0, maxRanges).map(([s, e]) => formatRawSpan(s, e));
  if (merged.length > maxRanges) shown.push(`+${merged.length - maxRanges} more`);
  return shown.join(', ');
}

const TSC_DIAG_LINE_RE = /^(?:[^\s].*?(?:\(\d+,\d+\):|:\d+:\d+\s+-)\s+(?:error|warning)\s+TS\d{4,5}:|(?:error|warning)\s+TS\d{4,5}:)/;
const ESLINT_SIGNAL_LINE_RE = /^(?:\s+\d+:\d+\s+(?:error|warning)\s+\S|[^\s].+?:\s+line\s+\d+,\s+col\s+\d+,\s+(?:Error|Warning)\s+-|[^\s].+?:\d+:\d+:\s+.+\[(?:Error|Warning)(?:\/[@a-z0-9_/-]+)?\]|[✖×]\s+\d+\s+problems?\s+\(\d+\s+errors?,\s+\d+\s+warnings?\))/i;
const PYTEST_SIGNAL_LINE_RE = /^(?:=+\s*(?:test session starts|FAILURES|ERRORS|short test summary info)\s*=+|=+\s*(?:\d+\s+(?:failed|passed|skipped|errors?|xfailed|xpassed|warnings?|deselected)[\s,]*)+in\s+[\d.]+s.*=+)$/i;
const NON_TSC_FAILURE_LINE_RE = /^\s*(?:(?:npm|pnpm|yarn|bun)\s+(?:err!|warn\b)|error:\s+command\s+failed|command\s+failed|exited\s+with\s+(?:exit\s+)?code|elife?cycle|traceback\s+\(most\s+recent\s+call\s+last\)|=+\s*(?:test session starts|failures|errors|short\s+test\s+summary\s+info)\s*=+)/i;
const CLI_CMD_ECHO_RE = /^(?:[>$]\s+\S|npm\s+run\s+|pnpm\s+run\s+|yarn\s+run\s+)/i;

/**
 * Deterministic TypeScript (`tsc` standard & `--pretty`) CLI output compressor.
 * Preserves file, line, column, severity, TS error code, and message; collapses pretty code frames,
 * squiggles, and summary tables with exact raw line spans so any omitted detail is recoverable via `refId`.
 * Never hijacks mixed-tool logs (e.g. tsc + eslint/pytest) and never silently drops unparsed non-tsc lines.
 */
function tryCompressTscOutput(rawInput, maxLines = 80) {
  const clean = String(rawInput || '').replace(ANSI_RE, '').replace(/\r\n/g, '\n');
  const lines = clean.split('\n');
  const limit = Math.max(20, Math.min(300, Number(maxLines) || 80));

  // If output mixes tsc with ESLint or pytest diagnostics/summaries, do not hijack as single-tool tsc output
  if (lines.some((l) => ESLINT_SIGNAL_LINE_RE.test(l) || PYTEST_SIGNAL_LINE_RE.test(l))) {
    return null;
  }

  const TSC_STD_RE = /^([^\s].*?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d{4,5}):\s*(.+)$/;
  const TSC_PRETTY_RE = /^([^\s].*?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d{4,5}):\s*(.+)$/;
  const TSC_GLOBAL_RE = /^(error|warning)\s+(TS\d{4,5}):\s*(.+)$/;
  const TSC_SUMMARY_RE = /^Found\s+(\d+)\s+errors?(?:\s+in\s+(\d+)\s+files?)?\.?\s*$/i;
  const TSC_TABLE_HEADER_RE = /^Errors\s+Files\s*$/;
  const TSC_TABLE_ROW_RE = /^\s+\d+\s+\S+/;
  const TSC_FRAME_LINE_RE = /^(?:\s+\S|\d+\s+|~+\s*$)/;

  const diags = [];
  let summaryLineIdx = -1;
  let reportedErrors = null;
  const consumed = new Uint8Array(lines.length);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const sm = trimmed.match(TSC_SUMMARY_RE);
    if (sm) {
      if (summaryLineIdx === -1) summaryLineIdx = i;
      reportedErrors = Number(sm[1]);
      consumed[i] = 1;
      continue;
    }
    let m = line.match(TSC_STD_RE);
    if (!m) m = line.match(TSC_PRETTY_RE);
    if (m) {
      diags.push({
        file: m[1].trim(),
        line: Number(m[2]),
        col: Number(m[3]),
        severity: m[4].toLowerCase(),
        code: m[5],
        message: m[6].trim(),
        rawStartLine: i + 1,
        rawEndLine: i + 1,
      });
      consumed[i] = 1;
      continue;
    }
    const gm = line.match(TSC_GLOBAL_RE);
    if (gm) {
      diags.push({
        file: '(global)',
        line: 0,
        col: 0,
        severity: gm[1].toLowerCase(),
        code: gm[2],
        message: gm[3].trim(),
        rawStartLine: i + 1,
        rawEndLine: i + 1,
      });
      consumed[i] = 1;
    }
  }

  const fileLocatedCount = diags.filter((d) => d.file !== '(global)').length;
  if (diags.length === 0 || (fileLocatedCount === 0 && summaryLineIdx === -1 && diags.length < 2)) {
    return null;
  }

  // Mark tsc summary table rows after `Found N errors...`
  if (summaryLineIdx !== -1) {
    let inTable = false;
    for (let i = summaryLineIdx + 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!t) {
        consumed[i] = 1;
        continue;
      }
      if (TSC_TABLE_HEADER_RE.test(t)) {
        inTable = true;
        consumed[i] = 1;
        continue;
      }
      if (inTable && TSC_TABLE_ROW_RE.test(lines[i])) {
        consumed[i] = 1;
        continue;
      }
      inTable = false;
    }
  }

  // Only claim genuine tsc code-frame / elaboration lines immediately following each diagnostic
  for (let dIdx = 0; dIdx < diags.length; dIdx++) {
    const cur = diags[dIdx];
    const stopIdx = dIdx + 1 < diags.length
      ? diags[dIdx + 1].rawStartLine - 1
      : (summaryLineIdx !== -1 && summaryLineIdx + 1 > cur.rawStartLine ? summaryLineIdx : lines.length);
    let lastDetailLine = cur.rawStartLine;
    for (let i = cur.rawStartLine; i < stopIdx; i++) {
      if (consumed[i]) break;
      const line = lines[i];
      if (line.trim() === '') {
        consumed[i] = 1;
        continue;
      }
      if (NON_TSC_FAILURE_LINE_RE.test(line)) {
        // Never swallow indented npm ERR! / command failure lines as tsc detail frames
        break;
      }
      if (TSC_FRAME_LINE_RE.test(line)) {
        consumed[i] = 1;
        lastDetailLine = i + 1;
        continue;
      }
      // Hit a non-tsc line (e.g. another tool or npm ERR!): stop claiming detail lines
      break;
    }
    cur.rawEndLine = lastDetailLine;
  }

  // Collect any unconsumed non-blank lines (ignoring harmless command echo preamble)
  const unconsumed = [];
  for (let i = 0; i < lines.length; i++) {
    if (consumed[i]) continue;
    const t = lines[i].trim();
    if (!t || CLI_CMD_ECHO_RE.test(t)) continue;
    unconsumed.push({ lineNo: i + 1, text: lines[i] });
  }

  // If significant non-tsc output is mixed in (>4 extra lines), fall back to generic log mode so nothing is obscured
  if (unconsumed.length > 4) {
    return null;
  }

  let errorCount = 0;
  let warningCount = 0;
  const codeCounts = new Map();
  const byFile = new Map();
  for (const d of diags) {
    if (d.severity === 'warning') warningCount += 1;
    else errorCount += 1;
    codeCounts.set(d.code, (codeCounts.get(d.code) || 0) + 1);
    if (!byFile.has(d.file)) byFile.set(d.file, []);
    byFile.get(d.file).push(d);
  }

  const fileCount = byFile.size;
  const codeSummary = formatTopCounts(codeCounts, 6);
  const countMismatch = reportedErrors !== null && reportedErrors !== errorCount;
  const countLabel = countMismatch
    ? `parsed ${errorCount} error${errorCount === 1 ? '' : 's'} vs reported ${reportedErrors}`
    : `${errorCount} error${errorCount === 1 ? '' : 's'}`;
  const header = `tsc${countMismatch ? ' (partial parse)' : ''}: ${countLabel}${warningCount ? `, ${warningCount} warning${warningCount === 1 ? '' : 's'}` : ''} in ${fileCount} file${fileCount === 1 ? '' : 's'} (${codeSummary})`;

  const extraReserve = unconsumed.length > 0 ? unconsumed.length + 1 : 0;
  const effectiveLimit = Math.max(10, limit - extraReserve);
  const outLines = [header];
  const omitted = [];
  const fileEntries = [...byFile.entries()];

  for (let fIdx = 0; fIdx < fileEntries.length; fIdx++) {
    const [file, items] = fileEntries[fIdx];
    const hasMoreFiles = fIdx < fileEntries.length - 1;
    if (outLines.length + 2 > effectiveLimit - (hasMoreFiles || omitted.length > 0 ? 1 : 0)) {
      omitted.push(...items);
      continue;
    }
    outLines.push(`${file}:`);
    for (let k = 0; k < items.length; k++) {
      const d = items[k];
      const remainingInFile = items.length - k;
      const slotsLeft = effectiveLimit - outLines.length;
      if (slotsLeft <= 1 && (remainingInFile > 1 || hasMoreFiles || omitted.length > 0)) {
        omitted.push(...items.slice(k));
        break;
      }
      const loc = d.line > 0 ? `${d.line}:${d.col} ` : '';
      const rawSpan = formatRawSpan(d.rawStartLine, d.rawEndLine);
      outLines.push(`  ${loc}${d.severity} ${d.code}: ${d.message} [raw ${rawSpan}]`);
    }
  }

  if (omitted.length > 0) {
    const omCodes = new Map();
    const omRanges = [];
    for (const d of omitted) {
      omCodes.set(d.code, (omCodes.get(d.code) || 0) + 1);
      omRanges.push([d.rawStartLine, d.rawEndLine]);
    }
    outLines.push(`... [${omitted.length} more tsc diagnostics omitted (${formatTopCounts(omCodes, 5)}), raw ${formatRawSpans(omRanges, lines)}] ...`);
  }

  if (unconsumed.length > 0) {
    outLines.push(`additional non-tsc lines (${unconsumed.length}):`);
    for (const u of unconsumed) {
      outLines.push(`  [raw L${u.lineNo}] ${u.text.trim()}`);
    }
  }

  const out = outLines.join('\n');
  const savedPct = rawInput.length > 0 ? Math.max(0, Math.round((1 - out.length / rawInput.length) * 100)) : 0;
  return {
    text: out,
    originalLines: lines.length,
    outputLines: outLines.length,
    errorCount,
    warningCount,
    reportedErrorCount: reportedErrors,
    partialParse: countMismatch,
    fileCount,
    savedPct,
    mode: 'cli-tsc',
  };
}

/**
 * Deterministic ESLint (`stylish`, `compact`, `unix`) CLI output compressor.
 * Preserves file, line, column, severity, rule ID (including ruleless warnings/errors like ignored files),
 * and message; cross-checks parsed totals against `✖ N problems (E errors, W warnings)` and never silently drops
 * unparsed lines or misreports mismatched totals as exact.
 */
function tryCompressEslintOutput(rawInput, maxLines = 80) {
  const clean = String(rawInput || '').replace(ANSI_RE, '').replace(/\r\n/g, '\n');
  const lines = clean.split('\n');
  const limit = Math.max(20, Math.min(300, Number(maxLines) || 80));

  // Do not hijack mixed tsc/pytest + eslint output as single-tool eslint output
  if (lines.some((l) => TSC_DIAG_LINE_RE.test(l) || PYTEST_SIGNAL_LINE_RE.test(l))) {
    return null;
  }

  const STYLISH_ISSUE_WITH_RULE_RE = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)\s{2,}([@a-z0-9_./-]+)\s*$/i;
  const STYLISH_ISSUE_NO_RULE_RE = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)\s*$/i;
  const COMPACT_RE = /^([^\s].+?):\s+line\s+(\d+),\s+col\s+(\d+),\s+(Error|Warning)\s+-\s+(.+?)(?:\s+\(([@a-z0-9_./-]+)\))?\s*$/i;
  const UNIX_RE = /^([^\s].+?):(\d+):(\d+):\s+(.+?)\s+\[(Error|Warning)(?:\/([@a-z0-9_./-]+))?\]\s*$/i;
  const SUMMARY_RE = /^[✖×]\s+(\d+)\s+problems?\s+\((\d+)\s+errors?,\s+(\d+)\s+warnings?\)/i;
  const FIXABLE_HINT_RE = /^\s*\d+\s+errors?\s+and\s+\d+\s+warnings?\s+potentially\s+fixable/i;

  const issues = [];
  const consumed = new Uint8Array(lines.length);
  let currentFile = null;
  let currentFileHeaderLine = 0;
  let reportedErrors = null;
  let reportedWarnings = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      consumed[i] = 1;
      currentFile = null;
      continue;
    }
    const sm = trimmed.match(SUMMARY_RE);
    if (sm) {
      reportedErrors = Number(sm[2]);
      reportedWarnings = Number(sm[3]);
      consumed[i] = 1;
      currentFile = null;
      continue;
    }
    if (FIXABLE_HINT_RE.test(line)) {
      consumed[i] = 1;
      continue;
    }

    let m = line.match(COMPACT_RE);
    if (m) {
      issues.push({
        file: m[1].trim(),
        line: Number(m[2]),
        col: Number(m[3]),
        severity: m[4].toLowerCase(),
        message: m[5].trim(),
        rule: (m[6] || '(no-rule)').trim(),
        rawLine: i + 1,
        fileHeaderLine: i + 1,
      });
      consumed[i] = 1;
      continue;
    }

    m = line.match(UNIX_RE);
    if (m) {
      issues.push({
        file: m[1].trim(),
        line: Number(m[2]),
        col: Number(m[3]),
        severity: m[5].toLowerCase(),
        message: m[4].trim(),
        rule: (m[6] || '(no-rule)').trim(),
        rawLine: i + 1,
        fileHeaderLine: i + 1,
      });
      consumed[i] = 1;
      continue;
    }

    if (currentFile) {
      m = line.match(STYLISH_ISSUE_WITH_RULE_RE);
      if (m) {
        issues.push({
          file: currentFile,
          line: Number(m[1]),
          col: Number(m[2]),
          severity: m[3].toLowerCase(),
          message: m[4].trim(),
          rule: m[5].trim(),
          rawLine: i + 1,
          fileHeaderLine: currentFileHeaderLine,
        });
        consumed[i] = 1;
        continue;
      }
      m = line.match(STYLISH_ISSUE_NO_RULE_RE);
      if (m) {
        issues.push({
          file: currentFile,
          line: Number(m[1]),
          col: Number(m[2]),
          severity: m[3].toLowerCase(),
          message: m[4].trim(),
          rule: '(no-rule)',
          rawLine: i + 1,
          fileHeaderLine: currentFileHeaderLine,
        });
        consumed[i] = 1;
        continue;
      }
    }

    // Potential stylish file header line: non-indented path followed by an indented eslint issue line
    if (!/^\s/.test(line) && !/^[>$#✖×]/.test(trimmed) && i + 1 < lines.length) {
      const next = lines[i + 1];
      if (STYLISH_ISSUE_WITH_RULE_RE.test(next) || STYLISH_ISSUE_NO_RULE_RE.test(next)) {
        currentFile = trimmed;
        currentFileHeaderLine = i + 1;
        consumed[i] = 1;
      }
    }
  }

  if (issues.length === 0) return null;

  const unconsumed = [];
  for (let i = 0; i < lines.length; i++) {
    if (consumed[i]) continue;
    const t = lines[i].trim();
    if (!t || CLI_CMD_ECHO_RE.test(t)) continue;
    unconsumed.push({ lineNo: i + 1, text: lines[i] });
  }

  if (unconsumed.length > 6) {
    return null;
  }

  let errorCount = 0;
  let warningCount = 0;
  const ruleCounts = new Map();
  const byFile = new Map();
  for (const it of issues) {
    if (it.severity === 'error') errorCount += 1;
    else warningCount += 1;
    ruleCounts.set(it.rule, (ruleCounts.get(it.rule) || 0) + 1);
    if (!byFile.has(it.file)) byFile.set(it.file, []);
    byFile.get(it.file).push(it);
  }

  const fileCount = byFile.size;
  const countMismatch =
    (reportedErrors !== null && reportedErrors !== errorCount) ||
    (reportedWarnings !== null && reportedWarnings !== warningCount);
  const countDesc = countMismatch
    ? `parsed ${errorCount} error${errorCount === 1 ? '' : 's'}, ${warningCount} warning${warningCount === 1 ? '' : 's'} vs reported ${reportedErrors} error${reportedErrors === 1 ? '' : 's'}, ${reportedWarnings} warning${reportedWarnings === 1 ? '' : 's'}`
    : `${errorCount} error${errorCount === 1 ? '' : 's'}, ${warningCount} warning${warningCount === 1 ? '' : 's'}`;
  const header = `eslint${countMismatch ? ' (partial parse)' : ''}: ${countDesc} in ${fileCount} file${fileCount === 1 ? '' : 's'} (${formatTopCounts(ruleCounts, 6)})`;

  const extraReserve = unconsumed.length > 0 ? unconsumed.length + 1 : 0;
  const effectiveLimit = Math.max(10, limit - extraReserve);

  // Decide which issues to display within `effectiveLimit` (prioritize errors over warnings when over budget)
  const totalNeededLines = 1 + fileCount + issues.length;
  const keepSet = new Set();
  if (totalNeededLines <= effectiveLimit) {
    for (let idx = 0; idx < issues.length; idx++) keepSet.add(idx);
  } else {
    const maxKeptIssues = Math.max(5, effectiveLimit - Math.min(fileCount, 12) - 4);
    const errorIndices = [];
    const warnIndices = [];
    for (let idx = 0; idx < issues.length; idx++) {
      if (issues[idx].severity === 'error') errorIndices.push(idx);
      else warnIndices.push(idx);
    }
    for (const idx of errorIndices) {
      if (keepSet.size >= maxKeptIssues) break;
      keepSet.add(idx);
    }
    for (const idx of warnIndices) {
      if (keepSet.size >= maxKeptIssues) break;
      keepSet.add(idx);
    }
  }

  const issueIndexMap = new Map();
  issues.forEach((it, idx) => issueIndexMap.set(it, idx));

  const outLines = [header];
  const skippedFilesIssues = [];
  const skippedFileSet = new Set();

  for (const [file, items] of byFile.entries()) {
    const keptInFile = items.filter((it) => keepSet.has(issueIndexMap.get(it)));
    const omittedInFile = items.filter((it) => !keepSet.has(issueIndexMap.get(it)));

    if (keptInFile.length === 0) {
      skippedFileSet.add(file);
      skippedFilesIssues.push(...omittedInFile);
      continue;
    }

    const needed = 1 + keptInFile.length + (omittedInFile.length > 0 ? 1 : 0);
    if (outLines.length + needed > effectiveLimit - (skippedFilesIssues.length > 0 ? 1 : 0) && outLines.length > 1) {
      skippedFileSet.add(file);
      skippedFilesIssues.push(...items);
      continue;
    }

    outLines.push(`${file}:`);
    for (const it of keptInFile) {
      outLines.push(`  ${it.line}:${it.col} ${it.severity} ${it.rule}: ${it.message} [raw L${it.rawLine}]`);
    }
    if (omittedInFile.length > 0) {
      const omRules = new Map();
      const omRanges = [];
      for (const it of omittedInFile) {
        omRules.set(it.rule, (omRules.get(it.rule) || 0) + 1);
        omRanges.push([it.rawLine, it.rawLine]);
      }
      outLines.push(`  ... [${omittedInFile.length} more eslint issues omitted (${formatTopCounts(omRules, 4)}), raw ${formatRawSpans(omRanges, lines)}] ...`);
    }
  }

  if (skippedFilesIssues.length > 0) {
    const omRules = new Map();
    const omRanges = [];
    for (const it of skippedFilesIssues) {
      omRules.set(it.rule, (omRules.get(it.rule) || 0) + 1);
      const startL = Math.min(it.fileHeaderLine || it.rawLine, it.rawLine);
      omRanges.push([startL, it.rawLine]);
    }
    outLines.push(`... [${skippedFilesIssues.length} more eslint issues across ${skippedFileSet.size} file${skippedFileSet.size === 1 ? '' : 's'} omitted (${formatTopCounts(omRules, 5)}), raw ${formatRawSpans(omRanges, lines)}] ...`);
  }

  if (unconsumed.length > 0) {
    outLines.push(`additional unparsed lines (${unconsumed.length}):`);
    for (const u of unconsumed) {
      outLines.push(`  [raw L${u.lineNo}] ${u.text.trim()}`);
    }
  }

  const out = outLines.join('\n');
  const savedPct = rawInput.length > 0 ? Math.max(0, Math.round((1 - out.length / rawInput.length) * 100)) : 0;
  return {
    text: out,
    originalLines: lines.length,
    outputLines: outLines.length,
    errorCount,
    warningCount,
    reportedErrorCount: reportedErrors,
    reportedWarningCount: reportedWarnings,
    partialParse: countMismatch,
    fileCount,
    savedPct,
    mode: 'cli-eslint',
  };
}

/**
 * Deterministic pytest CLI output compressor.
 * Separates collection/setup errors from test failures, preserves test/module names, locations,
 * and failure reasons, collapses verbose PASSED lines and full tracebacks behind exact `raw Lstart-Lend`
 * spans for verbatim `refId` recovery, and cross-checks counts against pytest's final summary line.
 */
function extractPytestReason(blockLines, blockBodyStartLine = 0) {
  const eLines = [];
  let location = null;
  let locReason = null;
  let failingLine = null;
  let failingRawLine = 0;
  let lastGtIdx = -1;
  for (let idx = 0; idx < blockLines.length; idx++) {
    const raw = blockLines[idx];
    const em = raw.match(/^E\s+(.+)$/);
    if (em) {
      eLines.push(em[1].trim());
      continue;
    }
    const gm = raw.match(/^>\s+(.+)$/);
    if (gm) {
      lastGtIdx = idx;
      const code = gm[1].trim();
      if (code) {
        failingLine = code.length > 160 ? `${code.slice(0, 157)}...` : code;
        failingRawLine = blockBodyStartLine > 0 ? blockBodyStartLine + idx : 0;
      }
      continue;
    }
    const lm = raw.match(/^([^\s:]+\.py):(\d+):\s*(\S.*)$/);
    if (lm) {
      location = `${lm[1]}:${lm[2]}`;
      locReason = lm[3].trim();
    }
  }

  let verbatimLines = null;
  let verbatimStartLine = 0;
  let verbatimEndLine = 0;
  if (lastGtIdx !== -1) {
    const collected = [blockLines[lastGtIdx]];
    for (let j = lastGtIdx + 1; j < blockLines.length; j++) {
      if (/^E(?:\s|$)/.test(blockLines[j])) {
        collected.push(blockLines[j]);
      } else {
        break;
      }
    }
    verbatimLines = collected;
    if (blockBodyStartLine > 0) {
      verbatimStartLine = blockBodyStartLine + lastGtIdx;
      verbatimEndLine = verbatimStartLine + collected.length - 1;
    }
  }

  let reason = null;
  // Prefer explicit exception line (last wins for SyntaxError frames where `File ...` precedes `SyntaxError: ...`)
  for (const el of eLines) {
    if (/^[A-Za-z_]\w*(?:Error|Exception|Exit|Interrupt|Warning)\b/.test(el)) {
      reason = el;
    }
  }
  if (!reason) {
    const primary = eLines.find((el) => !/^(?:[+\-?]\s|File\s+"|\^+$)/.test(el));
    reason = primary || eLines[0] || locReason || null;
  }
  if (!reason) {
    const fallback = blockLines.find((l) => /(?:Error|Exception|AssertionError|FAILED|ImportError|SyntaxError):/i.test(l));
    if (fallback) reason = fallback.trim();
  }
  return {
    reason: reason || '(see traceback via refId)',
    location,
    failingLine,
    failingRawLine,
    verbatimLines,
    verbatimStartLine,
    verbatimEndLine,
  };
}

function tryCompressPytestOutput(rawInput, maxLines = 80, options = {}) {
  const clean = String(rawInput || '').replace(ANSI_RE, '').replace(/\r\n/g, '\n');
  const lines = clean.split('\n');
  const limit = Math.max(20, Math.min(300, Number(maxLines) || 80));

  // Do not hijack mixed logs containing tsc or eslint diagnostics
  if (lines.some((l) => TSC_DIAG_LINE_RE.test(l) || ESLINT_SIGNAL_LINE_RE.test(l))) {
    return null;
  }

  const SESSION_START_RE = /^=+\s*test session starts\s*=+$/i;
  const SECTION_RE = /^=+\s*(ERRORS|FAILURES|short test summary info|warnings summary)\s*=+$/i;
  const matchBlockHeader = (trimmed) => {
    const m = trimmed.match(/^(_+)\s+(.+?)\s+(_+)$/);
    if (!m) return null;
    const left = m[1];
    const inner = m[2].trim();
    const right = m[3];
    // Ignore pure underscore/space dividers (e.g. `_ _ _ _ _ _`, `___ ___ ___`)
    if (!inner || /^[_\s]+$/.test(inner)) return null;
    // Ignore pytest multi-frame traceback dividers built with sepchar "_ "
    // (e.g. `_ _ _ _ _ helper_name _ _ _ _ _` or `_  very_long_helper  _`)
    if (
      (left.length === 1 && (/^_\s/.test(inner) || /^_\s{2,}/.test(trimmed))) ||
      (right.length === 1 && (/\s_$/.test(inner) || /\s{2,}_$/.test(trimmed)))
    ) {
      return null;
    }
    return inner;
  };
  const FINAL_SUMMARY_RE = /^=+\s*((?:\d+\s+(?:failed|passed|skipped|errors?|xfailed|xpassed|warnings?|deselected)[\s,]*)+)\s+in\s+([\d.]+s).*?=+$/i;
  const INTERRUPTED_RE = /^!+\s*(Interrupted:.+?)\s*!+$/i;
  const SHORT_FAILED_RE = /^FAILED\s+(\S+)(?:\s+-\s+(.+))?$/;
  const SHORT_ERROR_RE = /^ERROR\s+(\S+)(?:\s+-\s+(.+))?$/;
  const SHORT_XPASS_RE = /^XPASS\s+(\S+)(?:\s+(.*))?$/;
  const VERBOSE_XPASS_RE = /^(\S+::\S+)\s+XPASS\b(?:\s*(.*))?$/;

  let hasSessionStart = false;
  let hasSection = false;
  let finalSummary = null;
  let interruptedNote = null;
  let interruptedLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (SESSION_START_RE.test(t)) hasSessionStart = true;
    else if (SECTION_RE.test(t)) hasSection = true;
    else {
      const fm = t.match(FINAL_SUMMARY_RE);
      if (fm) {
        const countsStr = fm[1];
        const duration = fm[2];
        const getNum = (pat) => {
          const m = countsStr.match(pat);
          return m ? Number(m[1]) : 0;
        };
        finalSummary = {
          failed: getNum(/(\d+)\s+failed/i),
          errors: getNum(/(\d+)\s+errors?/i),
          passed: getNum(/(\d+)\s+passed/i),
          skipped: getNum(/(\d+)\s+skipped/i),
          xfailed: getNum(/(\d+)\s+xfailed/i),
          xpassed: getNum(/(\d+)\s+xpassed/i),
          warnings: getNum(/(\d+)\s+warnings?/i),
          duration,
          lineNo: i + 1,
        };
      } else {
        const im = t.match(INTERRUPTED_RE);
        if (im) {
          interruptedNote = im[1].trim();
          interruptedLine = i + 1;
        }
      }
    }
  }

  if (!hasSessionStart && !hasSection && !finalSummary) {
    return null;
  }
  if (!hasSessionStart && !finalSummary && !lines.some((l) => Boolean(matchBlockHeader(l.trim())) || SHORT_FAILED_RE.test(l.trim()) || SHORT_ERROR_RE.test(l.trim()))) {
    return null;
  }

  // Parse ERRORS, FAILURES, and short test summary info sections
  const errors = [];
  const failures = [];
  const xpassedItems = [];
  const shortSummaryErrors = [];
  const shortSummaryFailures = [];
  const extraNonPytestLines = [];

  let activeSection = null;
  let currentBlock = null;

  const flushBlock = (endLineExclusive) => {
    if (!currentBlock) return;
    let end = endLineExclusive;
    while (end > currentBlock.rawStartLine && (lines[end - 1] || '').trim() === '') {
      end -= 1;
    }
    const blockBody = lines.slice(currentBlock.rawStartLine, end);
    const {
      reason,
      location,
      failingLine,
      failingRawLine,
      verbatimLines,
      verbatimStartLine,
      verbatimEndLine,
    } = extractPytestReason(blockBody, currentBlock.rawStartLine + 1);
    const title = currentBlock.title;
    if (currentBlock.section === 'ERRORS') {
      const isCollection = /^ERROR\s+collecting\s+/i.test(title);
      const name = title.replace(/^ERROR\s+(?:collecting\s+|at\s+(?:setup|teardown)\s+of\s+)?/i, '').trim() || title;
      const subtype = isCollection ? 'collection' : (/at\s+(?:setup|teardown)\s+of/i.test(title) ? 'fixture' : 'error');
      errors.push({
        subtype,
        name,
        rawTitle: title,
        location,
        reason,
        failingLine,
        failingRawLine,
        verbatimLines,
        verbatimStartLine,
        verbatimEndLine,
        rawStartLine: currentBlock.rawStartLine,
        rawEndLine: Math.max(currentBlock.rawStartLine, end),
      });
    } else if (currentBlock.section === 'FAILURES') {
      failures.push({
        name: title,
        location,
        reason,
        failingLine,
        failingRawLine,
        verbatimLines,
        verbatimStartLine,
        verbatimEndLine,
        rawStartLine: currentBlock.rawStartLine,
        rawEndLine: Math.max(currentBlock.rawStartLine, end),
      });
    }
    currentBlock = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (FINAL_SUMMARY_RE.test(trimmed) || INTERRUPTED_RE.test(trimmed)) {
      flushBlock(i);
      activeSection = null;
      continue;
    }

    const secM = trimmed.match(SECTION_RE);
    if (secM) {
      flushBlock(i);
      activeSection = secM[1].toUpperCase();
      continue;
    }

    if (activeSection === 'ERRORS' || activeSection === 'FAILURES') {
      const bhTitle = matchBlockHeader(trimmed);
      if (bhTitle) {
        flushBlock(i);
        currentBlock = { section: activeSection, title: bhTitle, rawStartLine: i + 1 };
      }
      continue;
    }

    if (activeSection === 'SHORT TEST SUMMARY INFO') {
      const sf = trimmed.match(SHORT_FAILED_RE);
      if (sf) {
        shortSummaryFailures.push({ nodeId: sf[1], reason: sf[2] ? sf[2].trim() : null, rawLine: i + 1 });
        continue;
      }
      const se = trimmed.match(SHORT_ERROR_RE);
      if (se) {
        shortSummaryErrors.push({ nodeId: se[1], reason: se[2] ? se[2].trim() : null, rawLine: i + 1 });
        continue;
      }
      const sx = trimmed.match(SHORT_XPASS_RE);
      if (sx) {
        const detail = sx[2] ? sx[2].trim() : null;
        const existing = xpassedItems.find((x) => x.nodeId === sx[1]);
        if (existing) {
          if (detail) existing.detail = detail;
          existing.rawLine = i + 1;
        } else {
          xpassedItems.push({ nodeId: sx[1], detail, rawLine: i + 1 });
        }
        continue;
      }
      continue;
    }

    // Track verbose XPASS lines if short test summary info is absent
    const vx = trimmed.match(VERBOSE_XPASS_RE);
    if (vx && !xpassedItems.some((x) => x.nodeId === vx[1])) {
      xpassedItems.push({ nodeId: vx[1], detail: vx[2] ? vx[2].replace(/\[\s*\d+%\s*\]$/, '').trim() || null : null, rawLine: i + 1 });
      continue;
    }

    // Outside sections (e.g. after final summary): preserve explicit non-pytest command failure lines
    if (finalSummary && i + 1 > finalSummary.lineNo && trimmed && !CLI_CMD_ECHO_RE.test(trimmed)) {
      extraNonPytestLines.push({ lineNo: i + 1, text: trimmed });
    }
  }
  flushBlock(lines.length);

  // Enrich FAILURES / ERRORS with full nodeIds from short test summary info, or add summary-only entries (--tb=no / --tb=line)
  const matchesNodeId = (itemName, nodeId) => {
    if (!itemName || !nodeId) return false;
    if (itemName === nodeId) return true;
    const normItem = itemName.replace(/\./g, '::');
    return nodeId.endsWith(`::${normItem}`) || nodeId.endsWith(`::${itemName}`) || nodeId.endsWith(itemName);
  };

  for (const sf of shortSummaryFailures) {
    const existing = failures.find((f) => !f.matchedSummary && matchesNodeId(f.name, sf.nodeId));
    if (existing) {
      existing.nodeId = sf.nodeId;
      existing.matchedSummary = true;
      if ((!existing.reason || existing.reason === '(see traceback via refId)') && sf.reason) {
        existing.reason = sf.reason;
      }
    } else {
      failures.push({
        name: sf.nodeId,
        nodeId: sf.nodeId,
        location: null,
        reason: sf.reason || '(see raw output via refId)',
        rawStartLine: sf.rawLine,
        rawEndLine: sf.rawLine,
        matchedSummary: true,
      });
    }
  }

  for (const se of shortSummaryErrors) {
    const existing = errors.find((e) => !e.matchedSummary && matchesNodeId(e.name, se.nodeId));
    if (existing) {
      existing.nodeId = se.nodeId;
      existing.matchedSummary = true;
      if ((!existing.reason || existing.reason === '(see traceback via refId)') && se.reason) {
        existing.reason = se.reason;
      }
    } else {
      errors.push({
        subtype: se.nodeId.includes('::') ? 'error' : 'collection',
        name: se.nodeId,
        nodeId: se.nodeId,
        location: null,
        reason: se.reason || '(see raw output via refId)',
        rawStartLine: se.rawLine,
        rawEndLine: se.rawLine,
        matchedSummary: true,
      });
    }
  }

  // Bail out if too many non-pytest trailing lines are mixed in
  if (extraNonPytestLines.length > 4) {
    return null;
  }

  const parsedFailed = failures.length;
  const parsedErrors = errors.length;
  const reportedFailed = finalSummary ? finalSummary.failed : null;
  const reportedErrors = finalSummary ? finalSummary.errors : null;
  const passedCount = finalSummary ? finalSummary.passed : 0;
  const skippedCount = finalSummary ? finalSummary.skipped : 0;
  const xfailedCount = finalSummary ? finalSummary.xfailed : 0;
  const xpassedCount = finalSummary ? finalSummary.xpassed : xpassedItems.length;
  const duration = finalSummary ? finalSummary.duration : null;

  const countMismatch =
    (reportedFailed !== null && reportedFailed !== parsedFailed) ||
    (reportedErrors !== null && reportedErrors !== parsedErrors);

  const summaryParts = [];
  if (countMismatch) {
    summaryParts.push(`parsed ${parsedFailed} failed, ${parsedErrors} error${parsedErrors === 1 ? '' : 's'} vs reported ${reportedFailed} failed, ${reportedErrors} error${reportedErrors === 1 ? '' : 's'}`);
  } else {
    summaryParts.push(`${parsedFailed} failed`);
    if (parsedErrors > 0) summaryParts.push(`${parsedErrors} error${parsedErrors === 1 ? '' : 's'}`);
  }
  if (passedCount > 0) summaryParts.push(`${passedCount} passed`);
  if (xpassedCount > 0) summaryParts.push(`${xpassedCount} xpassed`);
  if (xfailedCount > 0) summaryParts.push(`${xfailedCount} xfailed`);
  if (skippedCount > 0) summaryParts.push(`${skippedCount} skipped`);

  const header = `pytest${countMismatch ? ' (partial parse)' : ''}: ${summaryParts.join(', ')}${duration ? ` (${duration})` : ''}`;

  const extraReserve = (interruptedNote ? 1 : 0) + (extraNonPytestLines.length > 0 ? extraNonPytestLines.length + 1 : 0);
  const effectiveLimit = Math.max(10, limit - extraReserve);
  const outLines = [header];
  if (interruptedNote) {
    outLines.push(`! ${interruptedNote} [raw L${interruptedLine}]`);
  }

  const VERBATIM_CHAR_BUDGET = 1200;
  const TRACEBACK_CHAR_BUDGET = 4000;
  const shouldIncludeTracebacks = Boolean(options && options.includeTracebacks === true);
  const optInclude = options && options.includeFailureLines;
  const shouldIncludeVerbatim =
    optInclude === true || (optInclude !== false && (failures.length + errors.length) <= 5);
  let verbatimBudgetUsed = 0;
  let verbatimIncludedCount = 0;
  let verbatimOmittedForBudget = false;
  let tbBudgetUsed = 0;
  let tbIncludedCount = 0;
  let tbOmittedForBudget = false;

  const omittedItems = [];
  const emitGroup = (title, items, formatItem) => {
    if (items.length === 0) return;
    if (outLines.length + 2 > effectiveLimit) {
      omittedItems.push(...items);
      return;
    }
    outLines.push(`${title} (${items.length}):`);
    for (let k = 0; k < items.length; k++) {
      const remaining = items.length - k;
      const slotsLeft = effectiveLimit - outLines.length;
      if (slotsLeft <= 1 && (remaining > 1 || omittedItems.length > 0)) {
        omittedItems.push(...items.slice(k));
        break;
      }
      const formatted = formatItem(items[k], slotsLeft, remaining);
      if (Array.isArray(formatted)) {
        outLines.push(...formatted);
      } else {
        outLines.push(formatted);
      }
    }
  };

  const formatFailingSource = (item) => {
    if (!item.failingLine) return '';
    const lineTag = item.failingRawLine > 0 ? ` (raw L${item.failingRawLine})` : '';
    return ` | failing line preview${lineTag}: > ${item.failingLine}`;
  };

  const formatItemWithVerbatim = (headerBase, item, slotsLeft, remaining = 1) => {
    const span = formatRawSpan(item.rawStartLine, item.rawEndLine);
    const reserveSiblings = Math.max(0, remaining - 1);
    if (shouldIncludeTracebacks && item.rawStartLine > 0 && item.rawEndLine >= item.rawStartLine) {
      const tbLines = lines.slice(item.rawStartLine - 1, item.rawEndLine);
      const tbChars = tbLines.reduce((sum, l) => sum + l.length + 1, 0);
      const neededLines = 2 + tbLines.length;
      const reserveForNote = tbIncludedCount === 0 && verbatimIncludedCount === 0 ? 1 : 0;
      if (tbBudgetUsed + tbChars <= TRACEBACK_CHAR_BUDGET && neededLines + reserveForNote + reserveSiblings <= slotsLeft) {
        tbBudgetUsed += tbChars;
        tbIncludedCount += 1;
        return [
          `${headerBase} [traceback raw ${span}]`,
          `  [verbatim full traceback, raw ${span}, ANSI-stripped, indentation & trailing spaces preserved]:`,
          ...tbLines,
        ];
      }
      tbOmittedForBudget = true;
    }
    if (shouldIncludeVerbatim && Array.isArray(item.verbatimLines) && item.verbatimLines.length > 0) {
      const blockChars = item.verbatimLines.reduce((sum, l) => sum + l.length + 1, 0);
      const neededLines = 2 + item.verbatimLines.length; // header + raw-line label + verbatim lines
      const reserveForNote = tbIncludedCount === 0 && verbatimIncludedCount === 0 ? 1 : 0;
      if (verbatimBudgetUsed + blockChars <= VERBATIM_CHAR_BUDGET && neededLines + reserveForNote + reserveSiblings <= slotsLeft) {
        verbatimBudgetUsed += blockChars;
        verbatimIncludedCount += 1;
        const vSpan = formatRawSpan(item.verbatimStartLine, item.verbatimEndLine);
        return [
          `${headerBase} [traceback raw ${span}]`,
          `  [verbatim raw ${vSpan}, ANSI-stripped, indentation & trailing spaces preserved]:`,
          ...item.verbatimLines,
        ];
      }
      verbatimOmittedForBudget = true;
    }
    return `${headerBase}${formatFailingSource(item)} [traceback raw ${span}]`;
  };

  emitGroup('COLLECTION / SETUP ERRORS', errors, (e, slotsLeft, remaining) => {
    const label = e.nodeId || e.name;
    const loc = e.location ? ` (${e.location})` : '';
    return formatItemWithVerbatim(`  [${e.subtype}] ${label}${loc}: ${e.reason}`, e, slotsLeft, remaining);
  });

  emitGroup('FAILURES', failures, (f, slotsLeft, remaining) => {
    const label = f.nodeId || f.name;
    const loc = f.location ? ` (${f.location})` : '';
    return formatItemWithVerbatim(`  ${label}${loc}: ${f.reason}`, f, slotsLeft, remaining);
  });

  emitGroup('XPASSED', xpassedItems, (x) => {
    const detail = x.detail ? ` (${x.detail})` : '';
    return `  ${x.nodeId}${detail} [raw L${x.rawLine}]`;
  });

  if (omittedItems.length > 0) {
    const omRanges = omittedItems.map((it) => [it.rawStartLine || it.rawLine, it.rawEndLine || it.rawLine]);
    outLines.push(`... [${omittedItems.length} more pytest failures/errors omitted, raw ${formatRawSpans(omRanges, lines)}] ...`);
  }

  if (tbIncludedCount > 0 && outLines.length < effectiveLimit) {
    const budgetSuffix = tbOmittedForBudget ? ' (additional tracebacks exceeded 4000-char/line budget; use refId for those)' : '';
    outLines.push(
      `Note: full ANSI-stripped tracebacks are already included verbatim above (indentation & trailing spaces preserved); no refId re-read needed for included spans unless raw ANSI escape codes or outside lines are required.${budgetSuffix}`
    );
  } else if (verbatimIncludedCount > 0 && outLines.length < effectiveLimit) {
    const budgetSuffix = verbatimOmittedForBudget ? ' (additional blocks exceeded 1200-char budget; use refId)' : '';
    outLines.push(
      `Note: exact ANSI-stripped failing > and E lines are already included verbatim above (indentation & trailing spaces preserved); use refId only for full multi-frame traceback or surrounding context.${budgetSuffix}`
    );
  }

  if (extraNonPytestLines.length > 0) {
    outLines.push(`additional non-pytest lines (${extraNonPytestLines.length}):`);
    for (const ex of extraNonPytestLines) {
      outLines.push(`  [raw L${ex.lineNo}] ${ex.text}`);
    }
  }

  const out = outLines.join('\n');
  const savedPct = rawInput.length > 0 ? Math.max(0, Math.round((1 - out.length / rawInput.length) * 100)) : 0;
  return {
    text: out,
    originalLines: lines.length,
    outputLines: outLines.length,
    failedCount: parsedFailed,
    errorCount: parsedErrors,
    passedCount,
    xpassedCount,
    xfailedCount,
    skippedCount,
    reportedFailedCount: reportedFailed,
    reportedErrorCount: reportedErrors,
    partialParse: countMismatch,
    verbatimFailureLinesIncluded: verbatimIncludedCount,
    verbatimTracebacksIncluded: tbIncludedCount,
    savedPct,
    mode: 'cli-pytest',
  };
}

function compressLogText(logText, maxLines = 80, options = {}) {
  const rawInput = String(logText || '');
  const attachCache = (result) => {
    if (options && options.cache === false) return result;
    const cached = storeLogInCache(rawInput, { mode: result.mode }, options);
    const out = {
      ...result,
      rawTotalLines: cached.totalLines || rawInput.split(/\r?\n/).length,
      rawCached: cached.cached,
      rawTtlMs: cached.ttlMs,
      rawTtlLabel: cached.ttlLabel,
    };
    if (cached.refId) out.refId = cached.refId;
    if (cached.skipReason) out.rawCacheSkipReason = cached.skipReason;
    return out;
  };

  const jsonCompact = tryCompactJson(rawInput);
  if (jsonCompact) return attachCache(jsonCompact);

  const diffCompact = tryCompressGitDiff(rawInput, maxLines);
  if (diffCompact) return attachCache(diffCompact);

  const tscCompact = tryCompressTscOutput(rawInput, maxLines);
  if (tscCompact) return attachCache(tscCompact);

  const eslintCompact = tryCompressEslintOutput(rawInput, maxLines);
  if (eslintCompact) return attachCache(eslintCompact);

  const pytestCompact = tryCompressPytestOutput(rawInput, maxLines, options);
  if (pytestCompact) return attachCache(pytestCompact);

  const raw = rawInput.replace(ANSI_RE, '').replace(/\r\n/g, '\n');
  const lines = raw.split('\n');
  const limit = Math.max(20, Math.min(300, Number(maxLines) || 80));
  if (lines.length <= limit) {
    const savedPct = rawInput.length > raw.length
      ? Math.max(0, Math.round((1 - raw.length / rawInput.length) * 100))
      : 0;
    return attachCache({ text: raw, originalLines: lines.length, outputLines: lines.length, savedPct, mode: 'log' });
  }

  // Deduplicate consecutive identical/near-identical lines + fold consecutive internal stack frames
  // while tracking exact 1-based original line spans for refId lossless re-reads.
  const deduped = [];
  let prevNorm = '';
  let repeatCount = 0;
  let repeatStart = 0;
  let repeatEnd = 0;
  let internalFrameCount = 0;
  let internalFrameStart = 0;
  let internalFrameEnd = 0;

  const flushRepeats = () => {
    if (repeatCount > 0) {
      const span = repeatStart === repeatEnd ? `L${repeatStart}` : `L${repeatStart}-L${repeatEnd}`;
      deduped.push({
        text: `  ... (repeated ${repeatCount} more times, ${span})`,
        startLine: repeatStart,
        endLine: repeatEnd,
      });
      repeatCount = 0;
      repeatStart = 0;
      repeatEnd = 0;
    }
  };
  const flushInternalFrames = () => {
    if (internalFrameCount > 0) {
      const span = internalFrameStart === internalFrameEnd ? `L${internalFrameStart}` : `L${internalFrameStart}-L${internalFrameEnd}`;
      deduped.push({
        text: `    ... (${internalFrameCount} internal/node_modules stack frames folded, ${span})`,
        startLine: internalFrameStart,
        endLine: internalFrameEnd,
      });
      internalFrameCount = 0;
      internalFrameStart = 0;
      internalFrameEnd = 0;
    }
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const lineNo = idx + 1;
    if (INTERNAL_FRAME_RE.test(line)) {
      flushRepeats();
      if (internalFrameCount === 0) internalFrameStart = lineNo;
      internalFrameEnd = lineNo;
      internalFrameCount += 1;
      prevNorm = '';
      continue;
    }
    flushInternalFrames();

    const norm = line.replace(/\d{2}:\d{2}:\d{2}(\.\d+)?/g, '<TIME>').replace(/\b\d+\b/g, '<N>').trim();
    if (norm && norm === prevNorm) {
      if (repeatCount === 0) repeatStart = lineNo;
      repeatEnd = lineNo;
      repeatCount += 1;
      continue;
    }
    flushRepeats();
    deduped.push({ text: line, startLine: lineNo, endLine: lineNo });
    prevNorm = norm;
  }
  flushInternalFrames();
  flushRepeats();

  if (deduped.length <= limit) {
    const out = deduped.map((d) => d.text).join('\n');
    const savedPct = Math.max(0, Math.round((1 - out.length / Math.max(1, rawInput.length)) * 100));
    return attachCache({ text: out, originalLines: lines.length, outputLines: deduped.length, savedPct, mode: 'log' });
  }

  const headCount = Math.min(12, Math.floor(limit * 0.2));
  const tailCount = Math.min(20, Math.floor(limit * 0.3));
  const keepIdx = new Set();
  for (let i = 0; i < headCount; i++) keepIdx.add(i);
  for (let i = Math.max(0, deduped.length - tailCount); i < deduped.length; i++) keepIdx.add(i);

  for (let i = headCount; i < deduped.length - tailCount; i++) {
    if (keepIdx.size >= limit) break;
    if (ERROR_LINE_RE.test(deduped[i].text) || SUMMARY_LINE_RE.test(deduped[i].text)) {
      if (i > 0) keepIdx.add(i - 1);
      keepIdx.add(i);
      if (i + 1 < deduped.length) keepIdx.add(i + 1);
    }
  }

  const sorted = [...keepIdx].sort((a, b) => a - b);
  const outLines = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i] > sorted[i - 1] + 1) {
      const omitStart = deduped[sorted[i - 1] + 1].startLine;
      const omitEnd = deduped[sorted[i] - 1].endLine;
      const omitCount = Math.max(1, omitEnd - omitStart + 1);
      const span = omitStart === omitEnd ? `L${omitStart}` : `L${omitStart}-L${omitEnd}`;
      outLines.push(`... [${omitCount} non-error lines omitted, ${span}] ...`);
    }
    outLines.push(deduped[sorted[i]].text);
  }
  const out = outLines.join('\n');
  const savedPct = Math.max(0, Math.round((1 - out.length / Math.max(1, rawInput.length)) * 100));
  return attachCache({ text: out, originalLines: lines.length, outputLines: outLines.length, savedPct, mode: 'log' });
}

function compressLogFile(filePath, maxLines = 80, options = {}) {
  const rawPath = String(filePath || '').trim();
  if (!rawPath) {
    throw new Error('filePath is required.');
  }
  const resolved = path.resolve(rawPath);
  assertPathAllowed(resolved, options.allowedRoots);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Log file not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Not a file: ${resolved}`);
  }
  const maxBytes = Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
    ? Number(options.maxBytes)
    : (Number(process.env.TRIM_MAX_LOG_FILE_BYTES) > 0 ? Number(process.env.TRIM_MAX_LOG_FILE_BYTES) : MAX_RAW_FILE_BYTES);
  if (stat.size > maxBytes) {
    const limitLabel = maxBytes >= 1024 * 1024
      ? `${Math.round((maxBytes / (1024 * 1024)) * 10) / 10} MiB`
      : `${maxBytes} bytes`;
    throw new Error(`Log file exceeds maximum allowed size (${limitLabel}): ${resolved}`);
  }

  const name = path.basename(resolved);
  const ext = normalizeExt(name);
  if (isBinaryDocumentExt(ext)) {
    throw new Error(`Binary document "${name}" is not a plain text log; use trim_read_excerpt instead.`);
  }

  const buf = fs.readFileSync(resolved);
  const decoded = decodeTextBuffer(buf);
  if (decoded.text.slice(0, 8192).includes('\0')) {
    throw new Error(`Binary file "${name}" cannot be compressed as a text log.`);
  }

  const res = compressLogText(decoded.text, maxLines, options);
  return {
    ...res,
    file: name,
    path: resolved,
    encoding: decoded.encoding,
    originalChars: decoded.text.length,
    outputChars: res.text.length,
  };
}

/**
 * 4. Plan-and-Budget (ICLR 2026) + TALE (ACL 2025) + CONCISON (AACL 2026)
 *    with strict quality-preservation guardrails.
 */
const LITE_RE = /(번역|영어로|한국어로|translate|오타|맞춤법|요약|summarize|tldr|json|csv|뜻이\s*뭐|단축키)/i;
const PRO_RE = /(아키텍처|시스템\s*설계|디버깅|메모리\s*누수|데드락|race\s*condition|전체\s*리팩토링|성능\s*최적화|보안\s*감사|알고리즘\s*최적화|architecture|deadlock|refactor)/i;
const DETAIL_RE = /(자세히|상세히|길게|전부|빠짐없이|구체적으로|detailed|in-depth|comprehensive)/i;

function estimateTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  const koChars = (s.match(/[가-힣]/g) || []).length;
  const otherChars = s.length - koChars;
  return Math.max(1, Math.round(koChars * 0.75 + otherChars * 0.28));
}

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
    const words = wantsDetail ? '' : ' Target ~120-250 words.';
    guidance = `Token budget: LOW (TALE/CONCISON).${words} Skip planning overhead and repeated self-checking; answer directly without cutting factual accuracy.`;
  } else if (tier === 'pro') {
    guidance = 'Token budget: HIGH (Plan-and-Budget). Decompose into brief sub-steps, pass trivial parts tersely, concentrate full reasoning depth on core bottlenecks and edge cases, and avoid circular re-verification.';
  } else {
    const words = wantsDetail ? '' : ' Target ~300-600 words.';
    guidance = `Token budget: MEDIUM (TALE/CONCISON).${words} Keep full technical precision and completeness while removing filler and repetitive closing summaries.`;
  }
  if (concise) {
    guidance += ' [Concise Mode: Strip greetings/filler only; NEVER omit required logic, code, or key details.]';
  }
  return {
    score,
    recommendedTier: tier,
    recommendedEffort: effort,
    estimatedInputTokens: estimateTokens(text),
    qualityGuardrail: 'Trim filler & irrelevant input only; preserve reasoning depth, accuracy, and deliverable completeness.',
    guidance,
  };
}

/**
 * 5. Cross-chat compact checkpoint (saves ~85-95% tokens vs continuing long conversations)
 */
function getCheckpointFilePath(customPath) {
  if (customPath) return path.resolve(String(customPath));
  if (process.env.TRIM_CHECKPOINT_FILE) return path.resolve(process.env.TRIM_CHECKPOINT_FILE);
  return path.join(os.homedir(), '.trim-mcp', 'checkpoints.json');
}

function readCheckpointStore(storePath) {
  if (!fs.existsSync(storePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function atomicWriteFileSync(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Fallback for rare Windows AV lock on rename
    fs.copyFileSync(tmpPath, filePath);
    try { fs.unlinkSync(tmpPath); } catch {}
  }
}

function writeCheckpointStore(storePath, store) {
  atomicWriteFileSync(storePath, JSON.stringify(store, null, 2) + '\n');
}

function cleanList(items, maxItems = 12, maxItemChars = 220) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    const s = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, maxItemChars);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function formatCheckpointHandoff(id, cp) {
  const lines = [`[TRIM Checkpoint: ${id} · ${cp.updatedAt}]`];
  if (cp.goal) lines.push(`Goal: ${cp.goal}`);
  if (cp.decisions && cp.decisions.length > 0) {
    lines.push('Decisions:');
    for (const d of cp.decisions) lines.push(`- ${d}`);
  }
  if (cp.files && cp.files.length > 0) {
    lines.push(`Files: ${cp.files.join(', ')}`);
  }
  if (cp.next && cp.next.length > 0) {
    lines.push('Next:');
    for (const n of cp.next) lines.push(`- ${n}`);
  }
  if (cp.notes) lines.push(`Notes: ${cp.notes}`);
  return lines.join('\n');
}

function manageCheckpoint(params = {}) {
  const action = String(params.action || 'list').toLowerCase();
  const id = String(params.id || 'default').trim().replace(/[^a-zA-Z0-9가-힣._-]/g, '_').slice(0, 64) || 'default';
  const storePath = getCheckpointFilePath(params.storePath);
  const store = readCheckpointStore(storePath);

  if (action === 'save') {
    const entry = {
      goal: String(params.goal || '').replace(/\s+/g, ' ').trim().slice(0, 300),
      decisions: cleanList(params.decisions, 12, 240),
      files: cleanList(params.files, 16, 180),
      next: cleanList(params.next, 10, 220),
      notes: String(params.notes || '').replace(/\s+/g, ' ').trim().slice(0, 400),
      updatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
    };
    store[id] = entry;
    writeCheckpointStore(storePath, store);
    const handoff = formatCheckpointHandoff(id, entry);
    return {
      action: 'save',
      id,
      estimatedTokens: estimateTokens(handoff),
      text: `Saved checkpoint "${id}" (~${estimateTokens(handoff)} tokens). Start a fresh chat and call trim_checkpoint(action="load", id="${id}") to resume cleanly.\n\n${handoff}`,
    };
  }

  if (action === 'load') {
    const entry = store[id];
    if (!entry) {
      const available = Object.keys(store);
      return {
        action: 'load',
        id,
        found: false,
        text: available.length > 0
          ? `Checkpoint "${id}" not found. Available: ${available.join(', ')}`
          : `Checkpoint "${id}" not found (no saved checkpoints yet).`,
      };
    }
    const handoff = formatCheckpointHandoff(id, entry);
    return {
      action: 'load',
      id,
      found: true,
      estimatedTokens: estimateTokens(handoff),
      text: handoff,
    };
  }

  if (action === 'delete') {
    const existed = Object.prototype.hasOwnProperty.call(store, id);
    if (existed) {
      delete store[id];
      writeCheckpointStore(storePath, store);
    }
    return {
      action: 'delete',
      id,
      deleted: existed,
      text: existed ? `Deleted checkpoint "${id}".` : `Checkpoint "${id}" did not exist.`,
    };
  }

  // list
  const keys = Object.keys(store).sort((a, b) => String(store[b].updatedAt || '').localeCompare(String(store[a].updatedAt || '')));
  if (keys.length === 0) {
    return { action: 'list', count: 0, items: [], text: '(No saved checkpoints)' };
  }
  const items = keys.map((k) => ({ id: k, ...store[k] }));
  const rows = keys.map((k) => {
    const c = store[k];
    return `- ${k} (${c.updatedAt || 'n/a'}): ${c.goal || '(no goal)'}`;
  });
  return {
    action: 'list',
    count: keys.length,
    items,
    text: `[TRIM Checkpoints: ${keys.length}]\n${rows.join('\n')}`,
  };
}

/**
 * 6. Zero-token-overhead local telemetry (stats.jsonl) & 5-min prompt cache observation
 */
const STATS_MAX_LINES = 2000;
const PROMPT_CACHE_WINDOW_MS = 5 * 60 * 1000;

function getStatsFilePath(customPath) {
  if (customPath) return path.resolve(String(customPath));
  if (process.env.TRIM_STATS_FILE) return path.resolve(process.env.TRIM_STATS_FILE);
  return path.join(os.homedir(), '.trim-mcp', 'stats.jsonl');
}

function recordTrimStat(event = {}, customPath) {
  try {
    const statsPath = getStatsFilePath(customPath);
    fs.mkdirSync(path.dirname(statsPath), { recursive: true });
    const originalChars = Math.max(0, Number(event.originalChars) || 0);
    const outputChars = Math.max(0, Number(event.outputChars) || 0);
    const followUp = Boolean(event.followUp);
    const savedChars = followUp
      ? 0
      : (event.savedChars !== undefined ? Math.max(0, Number(event.savedChars) || 0) : Math.max(0, originalChars - outputChars));
    const exactSavedTokens = followUp
      ? 0
      : (event.savedTokens !== undefined
          ? Math.max(0, Number(event.savedTokens) || 0)
          : Math.round(savedChars * 0.35));

    const record = {
      ts: Date.now(),
      tool: String(event.tool || 'unknown'),
      profile: String(event.profile || 'auto'),
      target: String(event.target || '').slice(0, 120),
      originalChars,
      outputChars,
      savedChars,
      savedTokens: exactSavedTokens,
      savedPct: followUp ? 0 : Math.max(0, Math.min(100, Number(event.savedPct) || 0)),
      cached: Boolean(event.cached),
      estimated: Boolean(event.estimated),
    };
    if (typeof event.opId === 'string' && event.opId.trim()) {
      record.opId = event.opId.trim().slice(0, 160);
    }
    if (followUp) {
      record.followUp = true;
    }
    if (typeof event.fidelity === 'string' && event.fidelity.trim()) {
      record.fidelity = event.fidelity.trim().slice(0, 32);
    }
    if (typeof event.coord === 'string' && event.coord.trim()) {
      record.coord = event.coord.trim().slice(0, 120);
    }
    if (typeof event.fileFormat === 'string' && event.fileFormat.trim()) {
      record.fileFormat = event.fileFormat.trim().toLowerCase().slice(0, 16);
    }
    if (event.warningFlagged) {
      record.warningFlagged = true;
      if (event.warningDetail) {
        record.warningDetail = String(event.warningDetail).slice(0, 140);
      }
    }
    fs.appendFileSync(statsPath, JSON.stringify(record) + '\n', 'utf8');

    // Trim oversized log occasionally
    const st = fs.statSync(statsPath);
    if (st.size > 512 * 1024) {
      const lines = fs.readFileSync(statsPath, 'utf8').trim().split('\n');
      if (lines.length > STATS_MAX_LINES) {
        atomicWriteFileSync(statsPath, lines.slice(-STATS_MAX_LINES).join('\n') + '\n');
      }
    }
    return record;
  } catch {
    return null;
  }
}

function getTrimStats(options = {}) {
  const statsPath = getStatsFilePath(options.statsPath);
  const now = Number(options.now) || Date.now();
  const recentLimit = Math.max(5, Math.min(100, Number(options.recentLimit) || 20));
  const events = [];

  if (fs.existsSync(statsPath)) {
    const raw = fs.readFileSync(statsPath, 'utf8').trim();
    if (raw) {
      for (const line of raw.split('\n')) {
        try {
          const obj = JSON.parse(line);
          if (obj && typeof obj === 'object') events.push(obj);
        } catch {
          // Skip corrupted line
        }
      }
    }
  }

  let cacheHits = 0;
  let verbatimReads = 0;
  let rawRecoveries = 0;
  let losslessStructured = 0;
  let warningsSurfaced = 0;
  const recentWarnings = [];

  // Aggregate by logical operation (opId) so refId re-reads and multi-page
  // reads of the same file within a session count originalChars ONCE and sum all outputChars.
  const OP_SESSION_WINDOW_MS = 30 * 60 * 1000;
  const opGroups = [];
  const activeOpByKey = new Map();
  const recentLogOps = []; // fallback matcher for legacy stats.jsonl rows lacking opId

  const createGroup = (key, profile, tool, estimated, ts, target) => ({
    key,
    profile,
    tool,
    target: target || tool,
    fileFormat: '',
    estimated,
    calls: 0,
    followUpCalls: 0,
    originalChars: 0,
    outputChars: 0,
    summaryOutputChars: 0,
    followUpOutputChars: 0,
    readCoords: [],
    followUpCoords: [],
    warnings: [],
    cached: false,
    firstTs: ts,
    lastTs: ts,
    lastEventSeq: -1,
  });

  for (let eventIdx = 0; eventIdx < events.length; eventIdx++) {
    const e = events[eventIdx];
    const orig = Math.max(0, Number(e.originalChars) || 0);
    const out = Math.max(0, Number(e.outputChars) || 0);
    const ts = Number(e.ts) || 0;
    const tool = e.tool || 'unknown';
    const target = String(e.target || '');
    const isFollowUp = Boolean(e.followUp) || (tool === 'trim_compress_log' && target.startsWith('raw:'));
    // Classify legacy v2.3.x rows lacking `estimated` accurately by tool type
    const isEstimated = e.estimated !== undefined
      ? Boolean(e.estimated)
      : (tool === 'trim_search_files' || tool === 'trim_checkpoint');

    if (e.cached) cacheHits += 1;

    // Classify quality-guardrail fidelity (verified facts only: warned/incomplete reads are NEVER verbatim)
    let fidelity = typeof e.fidelity === 'string' ? e.fidelity : '';
    if (!fidelity) {
      if (tool === 'trim_read_excerpt' && /\((?:page|symbol|range)\)$/.test(target)) {
        fidelity = e.warningFlagged ? 'partial-warning' : 'verbatim';
      } else if (tool === 'trim_compress_log' && target.startsWith('raw:')) {
        fidelity = 'raw-recovery';
      } else if (tool === 'trim_compress_log' && /(?:json-array|json-raw|git-diff)/.test(target)) {
        fidelity = 'lossless';
      }
    }
    if (fidelity === 'verbatim' && !e.warningFlagged) verbatimReads += 1;
    else if (fidelity === 'raw-recovery') rawRecoveries += 1;
    else if (fidelity === 'lossless' && !e.warningFlagged) losslessStructured += 1;

    if (e.warningFlagged) {
      warningsSurfaced += 1;
      recentWarnings.push({
        ts,
        tool,
        target,
        detail: String(e.warningDetail || 'partial/unverified content flagged'),
      });
    }

    // Resolve logical operation group (scoped by profile so cross-app reads stay separated per AI app)
    const profile = String(e.profile || 'auto').trim().toLowerCase() || 'auto';
    let group = null;
    const explicitOpId = typeof e.opId === 'string' && e.opId.trim() ? e.opId.trim() : '';
    if (explicitOpId) {
      const scopedKey = `${profile}|${explicitOpId}`;
      const existing = activeOpByKey.get(scopedKey);
      const withinWindow = existing && (explicitOpId.startsWith('log:') || Math.abs(ts - existing.lastTs) <= OP_SESSION_WINDOW_MS);
      if (withinWindow) {
        group = existing;
      } else {
        group = createGroup(scopedKey, profile, tool, isEstimated, ts, target);
        opGroups.push(group);
        activeOpByKey.set(scopedKey, group);
      }
    } else if (tool === 'trim_compress_log' && target.startsWith('raw:')) {
      const refKey = `${profile}|log:${target.slice(4)}`;
      if (activeOpByKey.has(refKey)) {
        group = activeOpByKey.get(refKey);
      } else {
        // Legacy fallback: pair raw:<refId> with most recent compress_log op of identical originalChars & profile within window
        for (let k = recentLogOps.length - 1; k >= 0; k--) {
          const cand = recentLogOps[k];
          if (cand.profile === profile && cand.originalChars === orig && Math.abs(ts - cand.lastTs) <= OP_SESSION_WINDOW_MS) {
            group = cand;
            activeOpByKey.set(refKey, group);
            break;
          }
        }
        if (!group) {
          group = createGroup(refKey, profile, tool, isEstimated, ts, target);
          opGroups.push(group);
          activeOpByKey.set(refKey, group);
        }
      }
    } else if (tool === 'trim_read_excerpt' && orig > 0) {
      const baseTarget = target.replace(/\s*\([^)]+\)\s*$/, '').trim() || target;
      const fileKey = `${profile}|file:${baseTarget}:${orig}`;
      const existing = activeOpByKey.get(fileKey);
      if (existing && Math.abs(ts - existing.lastTs) <= OP_SESSION_WINDOW_MS) {
        group = existing;
      } else {
        group = createGroup(fileKey, profile, tool, isEstimated, ts, baseTarget);
        opGroups.push(group);
        activeOpByKey.set(fileKey, group);
      }
    } else {
      group = createGroup(`op:${opGroups.length}`, profile, tool, isEstimated, ts, target);
      opGroups.push(group);
      if (tool === 'trim_compress_log' && orig > 0) {
        recentLogOps.push(group);
      }
    }

    group.calls += 1;
    group.originalChars = Math.max(group.originalChars, orig);
    group.outputChars += out;
    if (isFollowUp) {
      group.followUpCalls += 1;
      group.followUpOutputChars += out;
    } else {
      group.summaryOutputChars += out;
      if (target && (!group.target || group.target === group.tool || group.target.startsWith('raw:'))) {
        group.target = tool === 'trim_read_excerpt'
          ? (target.replace(/\s*\([^)]+\)\s*$/, '').trim() || target)
          : target;
      }
    }
    if (typeof e.fileFormat === 'string' && e.fileFormat.trim() && !group.fileFormat) {
      group.fileFormat = e.fileFormat.trim().toLowerCase();
    }
    if (e.cached) group.cached = true;
    const coord = typeof e.coord === 'string' && e.coord.trim() ? e.coord.trim() : '';
    if (e.warningFlagged) {
      const detail = String(e.warningDetail || 'partial/unverified content flagged');
      if (!group.warnings.some((w) => w.detail === detail && w.coord === coord)) {
        group.warnings.push({ coord, detail });
      }
    } else if (coord) {
      if (isFollowUp) {
        if (!group.followUpCoords.includes(coord)) group.followUpCoords.push(coord);
      } else if (!group.readCoords.includes(coord)) {
        group.readCoords.push(coord);
      }
    }
    if (ts > group.lastTs) group.lastTs = ts;
    group.lastEventSeq = eventIdx;
  }

  let totalOriginalChars = 0;
  let totalOutputChars = 0;
  let measuredOriginalChars = 0;
  let measuredOutputChars = 0;
  let measuredOps = 0;
  let estimatedOriginalChars = 0;
  let estimatedOutputChars = 0;
  const byTool = {};
  const byProfile = {};

  // Sum signed original/output across ALL operations first so losing operations
  // offset gains honestly instead of being clamped to 0 per operation.
  for (const g of opGroups) {
    totalOriginalChars += g.originalChars;
    totalOutputChars += g.outputChars;
    if (g.estimated) {
      estimatedOriginalChars += g.originalChars;
      estimatedOutputChars += g.outputChars;
    } else {
      measuredOriginalChars += g.originalChars;
      measuredOutputChars += g.outputChars;
      measuredOps += 1;
    }

    if (!byTool[g.tool]) {
      byTool[g.tool] = {
        calls: 0,
        ops: 0,
        followUpCalls: 0,
        followUpOutputChars: 0,
        warningsSurfaced: 0,
        savedTokens: 0,
        savedChars: 0,
        originalChars: 0,
        outputChars: 0,
        estimated: g.estimated,
      };
    }
    byTool[g.tool].calls += g.calls;
    byTool[g.tool].ops += 1;
    byTool[g.tool].followUpCalls += g.followUpCalls;
    byTool[g.tool].followUpOutputChars += g.followUpOutputChars;
    byTool[g.tool].warningsSurfaced += g.warnings.length;
    byTool[g.tool].originalChars += g.originalChars;
    byTool[g.tool].outputChars += g.outputChars;

    const pKey = g.profile || 'auto';
    if (!byProfile[pKey]) {
      byProfile[pKey] = {
        calls: 0,
        ops: 0,
        measuredOps: 0,
        measuredOriginalChars: 0,
        measuredOutputChars: 0,
        nonMeasuredCalls: 0,
        rawRecoveries: 0,
        warningsSurfaced: 0,
        savedTokens: 0,
        savedChars: 0,
        savedPct: 0,
        originalChars: 0,
        outputChars: 0,
      };
    }
    byProfile[pKey].calls += g.calls;
    byProfile[pKey].ops += 1;
    byProfile[pKey].rawRecoveries += g.followUpCalls;
    byProfile[pKey].warningsSurfaced += g.warnings.length;
    byProfile[pKey].originalChars += g.originalChars;
    byProfile[pKey].outputChars += g.outputChars;
    if (g.estimated) {
      byProfile[pKey].nonMeasuredCalls += g.calls;
    } else {
      byProfile[pKey].measuredOps += 1;
      byProfile[pKey].measuredOriginalChars += g.originalChars;
      byProfile[pKey].measuredOutputChars += g.outputChars;
    }
  }

  for (const tKey of Object.keys(byTool)) {
    const t = byTool[tKey];
    t.savedChars = Math.max(0, t.originalChars - t.outputChars);
    t.savedTokens = Math.round(t.savedChars * 0.35);
    t.responseRatioPct = !t.estimated && t.originalChars > 0
      ? Math.round((t.outputChars / t.originalChars) * 100)
      : null;
  }

  for (const pKey of Object.keys(byProfile)) {
    const p = byProfile[pKey];
    p.savedChars = Math.max(0, p.originalChars - p.outputChars);
    p.savedTokens = Math.round(p.savedChars * 0.35);
    p.savedPct = p.originalChars > 0 ? Math.max(0, Math.round((p.savedChars / p.originalChars) * 100)) : 0;
    p.measuredResponseRatioPct = p.measuredOriginalChars > 0
      ? Math.round((p.measuredOutputChars / p.measuredOriginalChars) * 100)
      : null;
  }

  const totalSavedChars = Math.max(0, totalOriginalChars - totalOutputChars);
  const measuredDelta = measuredOriginalChars - measuredOutputChars;
  const estimatedDelta = estimatedOriginalChars - estimatedOutputChars;
  const measuredSavedChars = Math.max(0, Math.min(totalSavedChars, measuredDelta));
  const estimatedSavedChars = Math.max(0, Math.min(totalSavedChars, estimatedDelta));
  const totalSavedTokens = Math.round(totalSavedChars * 0.35);

  const avgSavedPct = totalOriginalChars > 0
    ? Math.max(0, Math.round((totalSavedChars / totalOriginalChars) * 100))
    : 0;
  const measuredResponseRatioPct = measuredOriginalChars > 0
    ? Math.round((measuredOutputChars / measuredOriginalChars) * 100)
    : null;

  const lastEvent = events.length > 0 ? events[events.length - 1] : null;
  const elapsedMs = lastEvent && Number.isFinite(lastEvent.ts) ? Math.max(0, now - lastEvent.ts) : null;
  const remainingCacheMs = elapsedMs !== null ? Math.max(0, PROMPT_CACHE_WINDOW_MS - elapsedMs) : null;
  const cacheLikelyWarm = remainingCacheMs !== null && remainingCacheMs > 0;

  let cacheAdvice = 'No local TRIM events recorded yet.';
  if (lastEvent) {
    if (cacheLikelyWarm) {
      const mins = Math.floor(remainingCacheMs / 60000);
      const secs = Math.floor((remainingCacheMs % 60000) / 1000);
      cacheAdvice = `[Local 5-min timer estimate — not provider API telemetry] ~${mins}m ${secs}s left since last TRIM tool call.`;
    } else {
      cacheAdvice = '[Local 5-min timer estimate — not provider API telemetry] >5 min since last TRIM tool call. If this chat is long, consider saving a trim_checkpoint for a fresh chat.';
    }
  }

  const checkpoints = manageCheckpoint({ action: 'list', storePath: options.checkpointPath });
  const recentOps = [...opGroups]
    .sort((a, b) => (b.lastTs - a.lastTs) || (b.lastEventSeq - a.lastEventSeq))
    .slice(0, recentLimit)
    .map((g) => ({
    tool: g.tool,
    profile: g.profile,
    target: g.target,
    fileFormat: g.fileFormat || undefined,
    estimated: g.estimated,
    calls: g.calls,
    followUpCalls: g.followUpCalls,
    originalChars: g.estimated ? 0 : g.originalChars,
    outputChars: g.outputChars,
    summaryOutputChars: g.summaryOutputChars,
    followUpOutputChars: g.followUpOutputChars,
    responseRatioPct: !g.estimated && g.originalChars > 0
      ? Math.round((g.outputChars / g.originalChars) * 100)
      : null,
    readCoords: g.readCoords,
    followUpCoords: g.followUpCoords,
    warnings: g.warnings,
    cached: g.cached,
    ts: g.lastTs,
  }));

  return {
    totalCalls: events.length,
    totalOps: opGroups.length,
    totalOriginalChars,
    totalOutputChars,
    measuredOriginalChars,
    measuredOutputChars,
    measuredOps,
    measuredResponseRatioPct,
    nonMeasuredOutputChars: estimatedOutputChars,
    totalSavedChars,
    measuredSavedChars,
    estimatedSavedChars,
    totalSavedTokens,
    avgSavedPct,
    cacheHits,
    estimationNote: 'Measured file/log char counts reflect measured file and log inputs (including pasted logs; counting each original/extracted text once per op, including refId raw re-reads in response body total). Folder search and checkpoints are excluded from original-vs-response comparisons.',
    byTool,
    byProfile,
    qualityGuardrail: {
      verbatimReads,
      rawRecoveries,
      losslessStructured,
      warningsSurfaced,
      recentWarnings: recentWarnings.slice(-5).reverse(),
    },
    promptCache: {
      estimated: true,
      source: 'local-trim-events',
      windowMs: PROMPT_CACHE_WINDOW_MS,
      lastCallAtMs: lastEvent ? lastEvent.ts : null,
      elapsedMs,
      remainingMs: remainingCacheMs,
      likelyWarm: cacheLikelyWarm,
      advice: cacheAdvice,
    },
    checkpoints: checkpoints.items || [],
    recentOps,
    recent: events.slice(-recentLimit).reverse(),
  };
}

const INSTRUCTION_FILENAMES = new Set([
  'claude.md',
  'claude.local.md',
  'agents.md',
  'agents.override.md',
  'gemini.md',
  '.cursorrules',
]);

function isInstructionFileRel(relPosix) {
  const lower = relPosix.toLowerCase();
  const base = path.posix.basename(lower);
  if (INSTRUCTION_FILENAMES.has(base)) return true;
  if (lower === '.github/copilot-instructions.md') return true;
  if (/^\.github\/instructions\/[^/]+\.instructions\.md$/.test(lower)) return true;
  if (/^(?:.+\/)?\.claude\/rules\/.+\.md$/.test(lower)) return true;
  if (/^(?:.+\/)?\.cursor\/rules\/.+\.(?:md|mdc)$/.test(lower)) return true;
  if (/^(?:.+\/)?\.gemini\/rules\/.+\.md$/.test(lower)) return true;
  return false;
}

const AUDIT_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.svelte-kit',
  'target', 'vendor', '__pycache__', '.venv', 'venv', '.tox', '.cache',
]);

/**
 * Audit discovered AI instruction/rule files under a specified project directory.
 * Totals strictly reflect discovered files (host-loaded subset cannot be verified locally).
 */
function auditInstructionFiles(projectDir, options = {}) {
  if (!projectDir || !String(projectDir).trim()) {
    throw new Error('Project directory is required.');
  }
  const rootDir = path.resolve(String(projectDir).trim());
  assertPathAllowed(rootDir, options.allowedRoots);
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`Project directory not found: ${rootDir}`);
  }

  const maxDepth = Math.max(1, Math.min(8, Number(options.maxDepth) || 4));
  const maxEntriesVisited = Math.max(50, Math.min(5000, Number(options.maxEntries) || 1500));
  const maxFileBytes = Math.max(1024, Math.min(16 * 1024 * 1024, Number(options.maxFileBytes) || (2 * 1024 * 1024)));

  const files = [];
  const skippedOversize = [];
  let unreadableCount = 0;
  let visited = 0;
  let entryLimitHit = false;
  let depthLimitHit = false;

  const walk = (absDir, relPrefix, depth) => {
    if (entryLimitHit) return;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      unreadableCount += 1;
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (visited >= maxEntriesVisited) {
        entryLimitHit = true;
        return;
      }
      visited += 1;
      if (ent.isSymbolicLink()) continue;
      const relPosix = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const fullPath = path.join(absDir, ent.name);
      if (ent.isDirectory()) {
        if (AUDIT_SKIP_DIRS.has(ent.name)) continue;
        if (depth >= maxDepth) {
          depthLimitHit = true;
          continue;
        }
        walk(fullPath, relPosix, depth + 1);
      } else if (ent.isFile() && isInstructionFileRel(relPosix)) {
        try {
          const st = fs.statSync(fullPath);
          if (st.size > maxFileBytes) {
            skippedOversize.push({ path: relPosix, bytes: st.size, reason: 'size-limit' });
            continue;
          }
          const text = fs.readFileSync(fullPath, 'utf8');
          const estTokens = estimateTokens(text);
          const lineCount = text.length === 0 ? 0 : text.replace(/\r\n/g, '\n').split('\n').length;
          files.push({
            path: relPosix,
            bytes: st.size,
            chars: text.length,
            lines: lineCount,
            estTokens,
          });
        } catch {
          unreadableCount += 1;
        }
      }
    }
  };

  walk(rootDir, '', 0);
  files.sort((a, b) => b.estTokens - a.estTokens || a.path.localeCompare(b.path));
  skippedOversize.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));

  let totalBytes = 0;
  let totalChars = 0;
  let totalEstTokens = 0;
  for (const f of files) {
    totalBytes += f.bytes;
    totalChars += f.chars;
    totalEstTokens += f.estTokens;
  }

  const truncationReasons = [];
  if (depthLimitHit) truncationReasons.push('depth-limit');
  if (skippedOversize.length > 0) truncationReasons.push('size-limit');
  if (entryLimitHit) truncationReasons.push('entry-limit');
  if (unreadableCount > 0) truncationReasons.push('unreadable');
  const truncated = truncationReasons.length > 0;

  return {
    root: rootDir,
    basis: 'discovered-files',
    note: 'Sum reflects discovered instruction files in project; actual host-loaded files may differ.',
    fileCount: files.length,
    totalBytes,
    totalChars,
    totalEstTokens,
    truncated,
    truncationReasons,
    skippedOversize,
    unreadableCount,
    files,
  };
}

function clearTrimStats(customPath) {
  const statsPath = getStatsFilePath(customPath);
  if (fs.existsSync(statsPath)) {
    fs.unlinkSync(statsPath);
    return { cleared: true };
  }
  return { cleared: false };
}

module.exports = {
  tokenizeText,
  extractQueryTerms,
  buildOutline,
  readLineRange,
  extractJsTsSymbolDeclarations,
  selectRelevantExcerpt,
  readFileExcerpt,
  searchFiles,
  compressLogText,
  compressLogFile,
  storeLogInCache,
  readCachedLogRange,
  clearLogCache,
  getLogCacheStats,
  evaluateBudget,
  estimateTokens,
  manageCheckpoint,
  atomicWriteFileSync,
  recordTrimStat,
  getTrimStats,
  auditInstructionFiles,
  clearTrimStats,
  clearFileCache,
};
