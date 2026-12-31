'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const MAX_EXTRACTED_CHARS = 12000;
const MAX_INFLATE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_ZIP_BYTES = 24 * 1024 * 1024;
const cachedPdftotextByBin = new Map();
let tmpPdfSeq = 0;

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.xml', '.yaml', '.yml', '.toml', '.ini', '.log',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.cs', '.c', '.cpp', '.h', '.hpp',
  '.go', '.rs', '.rb', '.php', '.swift', '.kt', '.sql', '.html', '.htm', '.css', '.scss', '.sh', '.bash', '.bat', '.ps1',
]);

const DOC_EXTENSIONS = new Set(['.pdf', '.docx', '.hwp', '.hwpx', '.pptx', '.xlsx']);

function normalizeExt(extOrFile) {
  const s = String(extOrFile || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('.') && !s.includes('/') && !s.includes('\\') && s.indexOf('.', 1) === -1) {
    return s;
  }
  return path.extname(s).toLowerCase();
}

function isSupportedDocumentExt(extOrFile) {
  const e = normalizeExt(extOrFile);
  return TEXT_EXTENSIONS.has(e) || DOC_EXTENSIONS.has(e);
}

function isBinaryDocumentExt(extOrFile) {
  return DOC_EXTENSIONS.has(normalizeExt(extOrFile));
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

/**
 * Pure Node.js ZIP entry extractor using Central Directory + zlib.inflateRawSync.
 */
function readZipEntries(buf, zipState) {
  const entries = new Map();
  if (!Buffer.isBuffer(buf) || buf.length < 22) return entries;

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return entries;

  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  let pos = buf.readUInt32LE(eocdOffset + 16);

  let totalExtracted = 0;
  for (let i = 0; i < cdCount && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt32LE ? buf.readUInt16LE(pos + 30) : buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    pos += 46 + nameLen + extraLen + commentLen;

    if (uncompSize > MAX_INFLATE_BYTES || totalExtracted >= MAX_TOTAL_ZIP_BYTES) {
      if (zipState) {
        zipState.truncated = true;
        if (!zipState.warnings.includes('zip-entry-size-limit')) zipState.warnings.push('zip-entry-size-limit');
      }
      continue;
    }
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) continue;

    const raw = buf.subarray(dataStart, dataEnd);
    try {
      let outBuf = null;
      if (method === 0) {
        if (raw.length <= MAX_INFLATE_BYTES) outBuf = raw;
      } else if (method === 8) {
        outBuf = zlib.inflateRawSync(raw, { maxOutputLength: MAX_INFLATE_BYTES });
      }
      if (outBuf && totalExtracted + outBuf.length <= MAX_TOTAL_ZIP_BYTES) {
        totalExtracted += outBuf.length;
        entries.set(name, outBuf);
      } else if (outBuf && zipState) {
        zipState.truncated = true;
        if (!zipState.warnings.includes('zip-total-size-limit')) zipState.warnings.push('zip-total-size-limit');
      }
    } catch {
      if (zipState) {
        zipState.truncated = true;
        if (!zipState.warnings.includes('zip-entry-corrupt')) zipState.warnings.push('zip-entry-corrupt');
      }
    }
  }
  return entries;
}

function isOle2Container(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 8 &&
    buf[0] === 0xD0 && buf[1] === 0xCF && buf[2] === 0x11 && buf[3] === 0xE0 &&
    buf[4] === 0xA1 && buf[5] === 0xB1 && buf[6] === 0x1A && buf[7] === 0xE1;
}

function buildZipLookup(entries) {
  const lower = new Map();
  for (const [k, v] of entries.entries()) {
    const norm = k.replace(/\\/g, '/').replace(/^\/+/, '');
    lower.set(norm.toLowerCase(), v);
  }
  return (targetPath) => {
    const norm = String(targetPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    return entries.get(norm) || lower.get(norm.toLowerCase()) || null;
  };
}

function resolveZipRelTarget(baseDir, rawTarget) {
  let target = String(rawTarget || '').trim().replace(/\\/g, '/');
  if (!target) return '';
  try { target = decodeURIComponent(target); } catch {}
  if (target.startsWith('/')) {
    return path.posix.normalize(target.slice(1)).replace(/^\/+/, '');
  }
  const joined = baseDir ? `${baseDir.replace(/\/+$/, '')}/${target}` : target;
  return path.posix.normalize(joined).replace(/^\/+/, '');
}

function parseXmlAttrs(attrStr) {
  const attrs = {};
  const re = /([A-Za-z0-9_.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrStr || '')) !== null) {
    attrs[m[1]] = m[2] !== undefined ? m[2] : m[3];
  }
  return attrs;
}

function parseOoxmlRels(relsBuf) {
  const rels = new Map();
  if (!relsBuf) return rels;
  const xml = relsBuf.toString('utf8');
  const re = /<Relationship\b([^>]+?)\/?\s*>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const attrs = parseXmlAttrs(m[1]);
    if (attrs.Id && attrs.Target) {
      rels.set(attrs.Id, {
        target: attrs.Target,
        type: attrs.Type || '',
        targetMode: attrs.TargetMode || '',
      });
    }
  }
  return rels;
}

function extractDrawingMlParagraph(pXml) {
  const parts = [];
  const tokenRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/?>|<a:tab\b[^>]*\/?>/gi;
  let m;
  while ((m = tokenRe.exec(pXml)) !== null) {
    if (m[1] !== undefined) {
      parts.push(decodeXmlEntities(m[1]));
    } else if (/^<a:br\b/i.test(m[0])) {
      parts.push('\n');
    } else {
      parts.push('\t');
    }
  }
  return parts.join('').trim();
}

function extractDrawingMlText(xml) {
  const lines = [];
  const blockRe = /<a:tbl\b[^>]*>[\s\S]*?<\/a:tbl>|<a:p\b[^>]*>[\s\S]*?<\/a:p>/gi;
  let m;
  while ((m = blockRe.exec(xml)) !== null) {
    const block = m[0];
    if (/^<a:tbl\b/i.test(block)) {
      const trRe = /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/gi;
      let trM;
      while ((trM = trRe.exec(block)) !== null) {
        const cells = [];
        const tcRe = /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/gi;
        let tcM;
        while ((tcM = tcRe.exec(trM[1])) !== null) {
          const pParts = [];
          const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi;
          let pM;
          while ((pM = pRe.exec(tcM[1])) !== null) {
            const pt = extractDrawingMlParagraph(pM[0]);
            if (pt) pParts.push(pt.replace(/\r?\n/g, ' '));
          }
          cells.push(pParts.join(' ').replace(/\t/g, ' ').trim());
        }
        while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop();
        if (cells.some((c) => c !== '')) lines.push(cells.join('\t'));
      }
    } else {
      const pt = extractDrawingMlParagraph(block);
      if (pt) lines.push(pt);
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Pure Node.js PowerPoint (.pptx) extractor:
 * - Resolves exact presentation slide order from ppt/presentation.xml + _rels
 * - Preserves paragraphs, DrawingML tables (TSV), and speaker notes (excluding sldNum)
 * - Emits `## Slide N` headings so outline/excerpt/range & search work seamlessly
 */
function extractPptxText(buf, state) {
  if (isOle2Container(buf)) {
    if (state) {
      state.truncated = true;
      state.warnings.push('encrypted-office-document');
    }
    return '';
  }
  const entries = readZipEntries(buf, state);
  const getEntry = buildZipLookup(entries);

  // Resolve slide slots in exact presentation order (preserve slot numbers even when a slide target is missing)
  const slideSpecs = [];
  const seenSlides = new Set();
  const presBuf = getEntry('ppt/presentation.xml');
  const presRels = parseOoxmlRels(getEntry('ppt/_rels/presentation.xml.rels'));
  if (presBuf && presRels.size > 0) {
    const presXml = presBuf.toString('utf8');
    const sldRe = /<p:sldId\b([^>]+?)\/?\s*>/gi;
    let m;
    while ((m = sldRe.exec(presXml)) !== null) {
      const attrs = parseXmlAttrs(m[1]);
      const rId = attrs['r:id'] || attrs.id;
      const rel = rId ? presRels.get(rId) : null;
      if (!rel) {
        slideSpecs.push({ path: null, missingReason: 'missing-slide-rel' });
        continue;
      }
      if (String(rel.targetMode).toLowerCase() === 'external') {
        slideSpecs.push({ path: null, missingReason: 'external-slide-target' });
        continue;
      }
      const resolved = resolveZipRelTarget('ppt', rel.target);
      const normKey = resolved ? resolved.toLowerCase() : '';
      if (!resolved || !getEntry(resolved)) {
        slideSpecs.push({ path: resolved || null, missingReason: 'missing-slide-entry' });
        continue;
      }
      if (!seenSlides.has(normKey)) {
        seenSlides.add(normKey);
        slideSpecs.push({ path: resolved, missingReason: null });
      }
    }
  }
  let slideOrderUnverified = false;
  if (slideSpecs.length === 0) {
    const fallback = [...entries.keys()]
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (fallback.length > 0) {
      slideOrderUnverified = true;
      for (const p of fallback) {
        slideSpecs.push({ path: p, missingReason: null });
      }
    }
  }

  const sections = [];
  let hasUnverifiedImageOnly = false;
  let hasUnverifiedVisualMedia = false;
  for (let idx = 0; idx < slideSpecs.length; idx++) {
    const spec = slideSpecs[idx];
    const slideNum = idx + 1;
    const slideBuf = spec.path ? getEntry(spec.path) : null;
    if (!slideBuf || spec.missingReason) {
      const reason = spec.missingReason || 'missing-slide-entry';
      const blockText = sanitizeExtractedText(`## Slide ${slideNum}\n(failed to read slide — ${reason}; verify manually)`);
      if (state) {
        state.truncated = true;
        if (!Array.isArray(state.failedSlides)) state.failedSlides = [];
        state.failedSlides.push(slideNum);
      }
      sections.push({
        slide: slideNum,
        status: 'failed',
        reason,
        hasVisualMedia: false,
        hasText: false,
        hasNotes: false,
        text: blockText,
      });
      continue;
    }
    const slidePath = spec.path;
    const slideText = extractDrawingMlText(slideBuf.toString('utf8'));

    // Check optional speaker notes via slide _rels
    let notesText = '';
    const slideDir = path.posix.dirname(slidePath);
    const slideBase = path.posix.basename(slidePath);
    const slideRels = parseOoxmlRels(getEntry(`${slideDir}/_rels/${slideBase}.rels`));
    for (const rel of slideRels.values()) {
      if (/notesSlide/i.test(rel.type) && String(rel.targetMode).toLowerCase() !== 'external') {
        const notesPath = resolveZipRelTarget(slideDir, rel.target);
        const notesBuf = getEntry(notesPath);
        if (notesBuf) {
          // Remove ONLY the specific <p:sp> shape containing type="sldNum" (never match across sibling shapes!)
          const notesXml = notesBuf.toString('utf8').replace(
            /<p:sp\b[^>]*>(?:(?!<p:sp\b|<\/p:sp>)[\s\S])*?<\/p:sp>/gi,
            (shapeXml) => (/<p:ph\b[^>]*\btype\s*=\s*(?:"sldNum"|'sldNum')/i.test(shapeXml) ? '' : shapeXml)
          );
          const extracted = extractDrawingMlText(notesXml);
          if (extracted) notesText = extracted;
        }
        break;
      }
    }

    const slideXmlStr = slideBuf.toString('utf8');
    const hasVisualMedia = /<(?:p:pic|a:blip|p:oleObj|c:chart)\b/i.test(slideXmlStr);
    const bodyParts = [];
    let slideStatus = 'empty';
    if (slideText) {
      bodyParts.push(slideText);
      if (hasVisualMedia) {
        slideStatus = 'visual-media';
        bodyParts.push('[Visual media present — image/chart content not extracted; visual check recommended]');
        if (slideOrderUnverified) {
          hasUnverifiedVisualMedia = true;
        } else if (state) {
          if (!Array.isArray(state.visualSlides)) state.visualSlides = [];
          state.visualSlides.push(slideNum);
        }
      } else {
        slideStatus = 'ok';
      }
    } else if (hasVisualMedia) {
      slideStatus = 'image-only';
      bodyParts.push('(no extractable text — contains image/visual; visual check needed)');
      if (slideOrderUnverified) {
        hasUnverifiedImageOnly = true;
      } else if (state) {
        if (!Array.isArray(state.imageOnlySlides)) state.imageOnlySlides = [];
        state.imageOnlySlides.push(slideNum);
      }
    }
    if (notesText) {
      bodyParts.push(`[Notes]\n${notesText}`);
      if (slideStatus === 'empty') slideStatus = 'ok';
    }
    if (bodyParts.length === 0) bodyParts.push('(empty slide)');
    const heading = slideOrderUnverified
      ? `## Slide (unverified order: ${slideBase})`
      : `## Slide ${slideNum}`;
    const blockText = sanitizeExtractedText(`${heading}\n${bodyParts.join('\n\n')}`);
    sections.push({
      slide: slideOrderUnverified ? null : slideNum,
      sourceFile: slideBase,
      status: slideStatus,
      hasVisualMedia,
      hasText: Boolean(slideText),
      hasNotes: Boolean(notesText),
      text: blockText,
    });
  }
  if (slideOrderUnverified && state) {
    state.truncated = true;
    state.slideOrderUnverified = true;
    state.unverifiedSlideFiles = sections.map((s) => s.sourceFile).filter(Boolean);
    state.warnings.push('pptx-slide-order-unverified');
    if (hasUnverifiedImageOnly) state.warnings.push('pptx-image-only-slides:unverified');
    if (hasUnverifiedVisualMedia) state.warnings.push('pptx-visual-media-slides:unverified');
  }
  if (state && Array.isArray(state.failedSlides) && state.failedSlides.length > 0) {
    state.warnings.push(`pptx-failed-slides:slides=${state.failedSlides.join(',')}`);
  }
  if (state && Array.isArray(state.imageOnlySlides) && state.imageOnlySlides.length > 0) {
    state.warnings.push(`pptx-image-only-slides:slides=${state.imageOnlySlides.join(',')}`);
  }
  if (state && Array.isArray(state.visualSlides) && state.visualSlides.length > 0) {
    state.warnings.push(`pptx-visual-media-slides:slides=${state.visualSlides.join(',')}`);
  }
  if (state) {
    if (slideOrderUnverified) {
      // Never emit guessed integer slide numbers as confirmed citations when presentation order is unverified
      state.slideLineRanges = [];
      state.pptxSlides = [];
    } else {
      const slideLineRanges = [];
      let curLine = 1;
      for (let i = 0; i < sections.length; i++) {
        const lineCount = sections[i].text.split('\n').length;
        slideLineRanges.push({ slide: sections[i].slide, startLine: curLine, endLine: curLine + lineCount - 1 });
        curLine += lineCount + 1; // +1 for the blank separator line from '\n\n'
      }
      state.slideLineRanges = slideLineRanges;
      state.pptxSlides = sections.map((s) => ({
        slide: s.slide,
        status: s.status,
        reason: s.reason || undefined,
        hasVisualMedia: s.hasVisualMedia,
        hasText: s.hasText,
        hasNotes: s.hasNotes,
        text: s.text,
      }));
    }
  }
  return sections.map((s) => s.text).join('\n\n').trim();
}

function xlsxColLettersToIndex(colLetters) {
  let idx = 0;
  const up = String(colLetters || '').toUpperCase();
  for (let i = 0; i < up.length; i++) {
    const code = up.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    idx = idx * 26 + (code - 64);
  }
  return idx - 1;
}

function xlsxIndexToColLetters(colIdx) {
  if (!Number.isInteger(colIdx) || colIdx < 0) return '';
  let n = colIdx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function classifyXlsxTemporalFormatCode(formatCode) {
  if (!formatCode) return null;
  const decoded = decodeXmlEntities(String(formatCode));
  // Take only the positive format section (split on `;` outside quotes)
  let posSection = '';
  let inQuotes = false;
  for (let i = 0; i < decoded.length; i++) {
    const ch = decoded[i];
    if (ch === '\\' && i + 1 < decoded.length) {
      i += 1; // skip escaped literal char
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes) {
      if (ch === ';') break;
      posSection += ch;
    }
  }
  posSection = posSection.replace(/_./g, '');

  // Check elapsed duration tokens BEFORE stripping brackets: [h], [m], [s]
  if (/\[\s*h+\s*\]/i.test(posSection)) {
    const noBr = posSection.replace(/\[[^\]]*\]/g, '');
    return /s/i.test(noBr) ? 'duration-hms' : 'duration-hm';
  }
  if (/\[\s*m+\s*\]/i.test(posSection)) {
    return 'duration-ms';
  }
  if (/\[\s*s+\s*\]/i.test(posSection)) {
    return 'duration-s';
  }

  const cleaned = posSection.replace(/\[[^\]]*\]/g, '');
  if (/[#?]/.test(cleaned)) return null;
  const hasHour = /h/i.test(cleaned);
  const hasSec = /s/i.test(cleaned);
  const hasTime = hasHour || hasSec;
  const hasYearOrDay = /[yd]/i.test(cleaned);
  const hasMonthOnly = !hasTime && !hasYearOrDay && /m/i.test(cleaned);
  if (hasYearOrDay && hasTime) return 'datetime';
  if (hasYearOrDay || hasMonthOnly) return 'date';
  if (!hasHour && /m/i.test(cleaned) && hasSec) {
    return /s+\.0+/i.test(cleaned) ? 'time-ms-tenth' : 'time-ms';
  }
  if (hasTime) return 'time';
  return null;
}

function getXlsxBuiltinTemporalKind(numFmtId) {
  if (numFmtId === 46) return 'duration-hms'; // [h]:mm:ss
  if (numFmtId === 45) return 'time-ms'; // mm:ss (clock minutes:seconds, wraps at 60m)
  if (numFmtId === 47) return 'time-ms-tenth'; // mmss.0 (clock minutes:seconds.tenths)
  if (numFmtId >= 18 && numFmtId <= 21) return 'time'; // h:mm / h:mm:ss
  if (numFmtId === 22) return 'datetime'; // m/d/yy h:mm
  if ((numFmtId >= 14 && numFmtId <= 17) || (numFmtId >= 27 && numFmtId <= 36) || (numFmtId >= 50 && numFmtId <= 58)) {
    return 'date';
  }
  return null;
}

function parseXlsxTemporalStyles(stylesBuf) {
  const styleMap = new Map();
  if (!stylesBuf) return styleMap;
  const xml = stylesBuf.toString('utf8');

  const customFmtMap = new Map();
  const numFmtRe = /<numFmt\b([^>]+?)\/?\s*>/gi;
  let m;
  while ((m = numFmtRe.exec(xml)) !== null) {
    const attrs = parseXmlAttrs(m[1]);
    const id = Number(attrs.numFmtId);
    if (Number.isInteger(id) && attrs.formatCode !== undefined) {
      customFmtMap.set(id, attrs.formatCode);
    }
  }

  const cellXfsM = xml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/i);
  if (!cellXfsM) return styleMap;
  const xfRe = /<xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/xf>)/gi;
  let xfIdx = 0;
  while ((m = xfRe.exec(cellXfsM[1])) !== null) {
    const attrs = parseXmlAttrs(m[1]);
    const numFmtId = Number(attrs.numFmtId);
    if (Number.isInteger(numFmtId)) {
      const kind = customFmtMap.has(numFmtId)
        ? classifyXlsxTemporalFormatCode(customFmtMap.get(numFmtId))
        : getXlsxBuiltinTemporalKind(numFmtId);
      if (kind) styleMap.set(xfIdx, kind);
    }
    xfIdx += 1;
  }
  return styleMap;
}

function formatXlsxTemporalValue(serial, kind, is1904) {
  const num = Number(serial);
  if (!Number.isFinite(num)) return null;

  if (kind === 'duration-hms') {
    const sign = num < 0 ? '-' : '';
    const totalSec = Math.round(Math.abs(num) * 86400);
    const hours = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    return `${sign}${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  if (kind === 'duration-hm') {
    const sign = num < 0 ? '-' : '';
    const totalMin = Math.round(Math.abs(num) * 1440);
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return `${sign}${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
  }
  if (kind === 'duration-ms') {
    const sign = num < 0 ? '-' : '';
    const totalSec = Math.round(Math.abs(num) * 86400);
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${sign}${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  if (kind === 'duration-s') {
    const sign = num < 0 ? '-' : '';
    return `${sign}${Math.round(Math.abs(num) * 86400)}s`;
  }
  if (kind === 'time-ms') {
    const frac = ((num % 1) + 1) % 1;
    const totalSec = Math.round(frac * 86400) % 3600;
    const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const ss = String(totalSec % 60).padStart(2, '0');
    return `${mm}:${ss}`;
  }
  if (kind === 'time-ms-tenth') {
    const frac = ((num % 1) + 1) % 1;
    const totalTenths = Math.round(frac * 864000) % 36000;
    const mm = String(Math.floor(totalTenths / 600)).padStart(2, '0');
    const ss = String(Math.floor((totalTenths % 600) / 10)).padStart(2, '0');
    const tenth = totalTenths % 10;
    return `${mm}:${ss}.${tenth}`;
  }
  if (kind === 'time') {
    const frac = ((num % 1) + 1) % 1;
    const totalSec = Math.round(frac * 86400) % 86400;
    const hh = String(Math.floor(totalSec / 3600)).padStart(2, '0');
    const mm = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
    const ss = String(totalSec % 60).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  // Calendar date or datetime
  if (num < 0 || num > 2958466) return null;
  const intDays = Math.floor(num);
  const frac = num - intDays;
  const totalSec = Math.round(frac * 86400);
  const carryDay = totalSec >= 86400 ? 1 : 0;
  const secOfDay = totalSec % 86400;
  const hh = String(Math.floor(secOfDay / 3600)).padStart(2, '0');
  const mm = String(Math.floor((secOfDay % 3600) / 60)).padStart(2, '0');
  const ss = String(secOfDay % 60).padStart(2, '0');

  if (intDays === 0 && !is1904 && carryDay === 0) {
    return `${hh}:${mm}:${ss}`;
  }
  // Standard 1900 Excel date system includes Lotus 1-2-3 leap-year bug (serial 60 = 1900-02-29)
  const effectiveDays = intDays + carryDay;
  if (!is1904 && effectiveDays === 60) {
    if (kind === 'datetime' || secOfDay > 0) {
      return `1900-02-29 ${hh}:${mm}:${ss}`;
    }
    return '1900-02-29';
  }
  const epochOffset = is1904 ? 24107 : (effectiveDays > 60 ? 25569 : 25568);
  const utcMs = (effectiveDays - epochOffset) * 86400000;
  const d = new Date(utcMs);
  if (Number.isNaN(d.getTime())) return null;
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  if (kind === 'datetime' || secOfDay > 0) {
    return `${yyyy}-${mo}-${dd} ${hh}:${mm}:${ss}`;
  }
  return `${yyyy}-${mo}-${dd}`;
}

function extractXlsxRichText(fragment) {
  // Strip phonetic furigana runs (<rPh>...</rPh>) so CJK cells aren't polluted
  const noPhonetic = String(fragment || '').replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/gi, '');
  const parts = [];
  const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
  let m;
  while ((m = tRe.exec(noPhonetic)) !== null) {
    parts.push(decodeXmlEntities(m[1]));
  }
  return parts.join('');
}

/**
 * Pure Node.js Excel (.xlsx) extractor:
 * - Resolves exact workbook sheet names & order from xl/workbook.xml + _rels
 * - Formats Excel date serials via xl/styles.xml (1900 & 1904 date systems)
 * - Parses sharedStrings.xml (stripping <rPh> phonetic runs), inlineStr, formula strings,
 *   booleans, errors, numbers, and unevaluated formulas
 * - Preserves exact original row & cell addresses (e.g. `[R10] B10=72000\tC10=2026-12-23`)
 *   and attaches per-line cell metadata for `Sheet!Cell` citations in search results
 */
function extractXlsxText(buf, state) {
  if (isOle2Container(buf)) {
    if (state) {
      state.truncated = true;
      state.warnings.push('encrypted-office-document');
    }
    return '';
  }
  const entries = readZipEntries(buf, state);
  const getEntry = buildZipLookup(entries);

  // 1. Parse sharedStrings.xml & styles.xml date formats
  const sharedStrings = [];
  const ssBuf = getEntry('xl/sharedStrings.xml');
  if (ssBuf) {
    const ssXml = ssBuf.toString('utf8');
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
    let m;
    while ((m = siRe.exec(ssXml)) !== null) {
      sharedStrings.push(extractXlsxRichText(m[1]));
    }
  }
  const temporalStyles = parseXlsxTemporalStyles(getEntry('xl/styles.xml'));

  // 2. Resolve sheet list, names, and 1904 date flag in workbook order
  const sheets = [];
  const seenSheets = new Set();
  const wbBuf = getEntry('xl/workbook.xml');
  const wbXml = wbBuf ? wbBuf.toString('utf8') : '';
  const is1904DateSystem = /<workbookPr\b[^>]*\bdate1904\s*=\s*(?:"(?:1|true)"|'(?:1|true)')/i.test(wbXml);
  const wbRels = parseOoxmlRels(getEntry('xl/_rels/workbook.xml.rels'));
  if (wbXml && wbRels.size > 0) {
    const sheetRe = /<sheet\b([^>]+?)\/?\s*>/gi;
    let m;
    while ((m = sheetRe.exec(wbXml)) !== null) {
      const attrs = parseXmlAttrs(m[1]);
      const rId = attrs['r:id'] || attrs.id;
      const rel = rId ? wbRels.get(rId) : null;
      if (!rel || String(rel.targetMode).toLowerCase() === 'external') continue;
      if (rel.type && /chartsheet|dialogsheet/i.test(rel.type)) continue;
      const resolved = resolveZipRelTarget('xl', rel.target);
      const normKey = resolved.toLowerCase();
      if (resolved && !seenSheets.has(normKey) && getEntry(resolved)) {
        seenSheets.add(normKey);
        const name = attrs.name ? decodeXmlEntities(attrs.name) : `Sheet ${sheets.length + 1}`;
        sheets.push({ name, path: resolved });
      }
    }
  }
  if (sheets.length === 0) {
    const fallback = [...entries.keys()]
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (let i = 0; i < fallback.length; i++) {
      sheets.push({ name: `Sheet ${i + 1}`, path: fallback[i] });
    }
  }

  const MAX_ROWS_PER_SHEET = (state && Number.isInteger(state.maxRowsPerSheet) && state.maxRowsPerSheet > 0)
    ? state.maxRowsPerSheet
    : 50000;
  const sections = [];
  const xlsxSheets = [];

  for (const sheet of sheets) {
    const sheetBuf = getEntry(sheet.path);
    if (!sheetBuf) continue;
    const sheetXml = sheetBuf.toString('utf8');
    const rowEntries = [];
    let rowCount = 0;
    let lastRowNum = 0;
    let maxParsedRowNum = 0;
    let maxParsedColIdx = -1;
    let rowLimitReached = false;

    const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/gi;
    let rowM;
    while ((rowM = rowRe.exec(sheetXml)) !== null) {
      rowCount += 1;
      if (rowCount > MAX_ROWS_PER_SHEET) {
        rowLimitReached = true;
        if (state) {
          state.truncated = true;
          if (!state.warnings.includes('xlsx-row-limit')) state.warnings.push('xlsx-row-limit');
        }
        break;
      }

      const rowAttrs = parseXmlAttrs(rowM[1]);
      const parsedRowNum = Number(rowAttrs.r);
      const rowNum = Number.isInteger(parsedRowNum) && parsedRowNum > 0 ? parsedRowNum : lastRowNum + 1;
      lastRowNum = rowNum;
      if (rowNum > maxParsedRowNum) maxParsedRowNum = rowNum;

      const cellPairs = [];
      let nextColIdx = 0;
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi;
      let cellM;
      while ((cellM = cellRe.exec(rowM[2])) !== null) {
        const attrs = parseXmlAttrs(cellM[1]);
        const body = cellM[2] || '';
        const rawRef = attrs.r || '';
        const refMatch = rawRef.match(/^([A-Za-z]+)(\d+)?$/);
        const colIdx = refMatch ? xlsxColLettersToIndex(refMatch[1]) : nextColIdx;
        if (colIdx >= 0) nextColIdx = colIdx + 1;
        const cellRef = refMatch
          ? `${refMatch[1].toUpperCase()}${refMatch[2] || rowNum}`
          : `${xlsxIndexToColLetters(colIdx)}${rowNum}`;

        const cellType = attrs.t || '';
        const styleIdx = attrs.s !== undefined ? Number(attrs.s) : -1;
        let val = '';
        if (cellType === 's') {
          const vm = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
          if (vm) {
            const ssIdx = Number(vm[1].trim());
            val = Number.isInteger(ssIdx) && ssIdx >= 0 && ssIdx < sharedStrings.length
              ? sharedStrings[ssIdx]
              : '';
          }
        } else if (cellType === 'inlineStr') {
          const ism = body.match(/<is\b[^>]*>([\s\S]*?)<\/is>/i);
          val = ism ? extractXlsxRichText(ism[1]) : extractXlsxRichText(body);
        } else if (cellType === 'b') {
          const vm = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
          if (vm) val = vm[1].trim() === '1' ? 'TRUE' : 'FALSE';
        } else if (cellType === 'str' || cellType === 'e' || cellType === 'd') {
          const vm = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
          if (vm) val = decodeXmlEntities(vm[1].trim());
        } else {
          const vm = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
          if (vm && vm[1].trim() !== '') {
            const rawNumStr = decodeXmlEntities(vm[1].trim());
            const temporalKind = temporalStyles.get(styleIdx);
            if (temporalKind) {
              const formattedTemporal = formatXlsxTemporalValue(rawNumStr, temporalKind, is1904DateSystem);
              val = formattedTemporal || rawNumStr;
            } else {
              val = rawNumStr;
            }
          } else {
            const fm = body.match(/<f\b[^>]*>([\s\S]*?)<\/f>/i);
            if (fm && fm[1].trim() !== '') {
              val = `=${decodeXmlEntities(fm[1].trim())}`;
            }
          }
        }

        const cleanVal = sanitizeExtractedText(String(val)).replace(/\r?\n/g, ' ').replace(/\t/g, ' ').trim();
        if (cleanVal === '') continue;
        if (colIdx > maxParsedColIdx) maxParsedColIdx = colIdx;
        cellPairs.push({ ref: cellRef, colIdx, val: cleanVal });
      }

      if (cellPairs.length > 0) {
        const lineText = `[R${rowNum}] ${cellPairs.map((c) => `${c.ref}=${c.val}`).join('\t')}`;
        rowEntries.push({ row: rowNum, cells: cellPairs, text: lineText });
      }
    }

    const headerLine = sanitizeExtractedText(`## Sheet: ${sheet.name}`);
    const bodyLines = rowEntries.length > 0 ? rowEntries : [{ row: null, cells: [], text: '(empty sheet)' }];
    sections.push({ sheet: sheet.name, headerLine, rows: bodyLines });
    xlsxSheets.push({
      name: sheet.name,
      rowCount: rowEntries.length,
      maxRow: maxParsedRowNum,
      maxCol: maxParsedColIdx,
      rowLimitReached,
      rows: rowEntries,
    });
  }

  const outBlocks = [];
  const lineMeta = {};
  let curLine = 1;
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    const blockLines = [sec.headerLine];
    lineMeta[curLine] = { sheet: sec.sheet, row: null, cells: [] };
    curLine += 1;
    for (const r of sec.rows) {
      blockLines.push(r.text);
      if (r.row !== null) {
        lineMeta[curLine] = { sheet: sec.sheet, row: r.row, cells: r.cells };
      }
      curLine += 1;
    }
    outBlocks.push(blockLines.join('\n'));
    curLine += 1; // blank separator line between sheets
  }
  if (state) {
    state.xlsxLineMeta = lineMeta;
    state.xlsxSheets = xlsxSheets;
  }
  return outBlocks.join('\n\n').trim();
}

function extractDocxText(buf) {
  const entries = readZipEntries(buf);
  const xmlBuf = entries.get('word/document.xml');
  if (!xmlBuf) return '';
  const xml = xmlBuf.toString('utf8');
  const text = xml
    .replace(/<w:tab\b[^>]*\/>/gi, '\t')
    .replace(/<w:br\b[^>]*\/>/gi, '\n')
    .replace(/<\/w:p>/gi, '\n')
    .replace(/<\/w:tr>/gi, '\n')
    .replace(/<\/w:tc>/gi, '\t')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(text).replace(/\n{3,}/g, '\n\n').trim();
}

function extractHwpxText(buf) {
  const entries = readZipEntries(buf);
  const sectionNames = [...entries.keys()]
    .filter((k) => /^Contents\/section\d+\.xml$/i.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const parts = [];
  for (const name of sectionNames) {
    const xml = entries.get(name).toString('utf8');
    const text = xml
      .replace(/<\/hp:p>/gi, '\n')
      .replace(/<\/hp:tr>/gi, '\n')
      .replace(/<\/hp:tc>/gi, '\t')
      .replace(/<[^>]+>/g, '');
    const cleaned = decodeXmlEntities(text).replace(/\n{3,}/g, '\n\n').trim();
    if (cleaned) parts.push(cleaned);
  }
  return parts.join('\n\n').trim();
}

/**
 * Pure Node.js OLE2 Compound Binary File reader for Hancom HWP 5.x (.hwp).
 * Extracts BodyText/Section* (HWPTAG_PARA_TEXT) or falls back to PrvText.
 */
function readOle2Streams(buf) {
  const streams = new Map();
  if (!Buffer.isBuffer(buf) || buf.length < 512) return streams;
  // OLE2 magic: D0 CF 11 E0 A1 B1 1A E1
  if (
    buf[0] !== 0xD0 || buf[1] !== 0xCF || buf[2] !== 0x11 || buf[3] !== 0xE0 ||
    buf[4] !== 0xA1 || buf[5] !== 0xB1 || buf[6] !== 0x1A || buf[7] !== 0xE1
  ) {
    return streams;
  }

  const sectorShift = buf.readUInt16LE(30);
  const miniSectorShift = buf.readUInt16LE(32);
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  const dirFirstSector = buf.readUInt32LE(48);
  const miniCutoff = buf.readUInt32LE(56);
  const miniFatFirstSector = buf.readUInt32LE(60);
  const difatFirstSector = buf.readUInt32LE(68);

  const sectorOffset = (sec) => (sec + 1) * sectorSize;
  const readSector = (sec) => {
    const off = sectorOffset(sec);
    if (off < 0 || off + sectorSize > buf.length) return null;
    return buf.subarray(off, off + sectorSize);
  };

  // Build FAT from DIFAT
  const fatSectors = [];
  for (let i = 0; i < 109; i++) {
    const s = buf.readUInt32LE(76 + i * 4);
    if (s >= 0xFFFFFFFC) break;
    fatSectors.push(s);
  }
  let difatSec = difatFirstSector;
  let guard = 0;
  while (difatSec < 0xFFFFFFFC && guard++ < 128) {
    const secBuf = readSector(difatSec);
    if (!secBuf) break;
    const perSec = sectorSize / 4 - 1;
    for (let i = 0; i < perSec; i++) {
      const s = secBuf.readUInt32LE(i * 4);
      if (s < 0xFFFFFFFC) fatSectors.push(s);
    }
    difatSec = secBuf.readUInt32LE(perSec * 4);
  }

  const fat = [];
  for (const fsSec of fatSectors) {
    const secBuf = readSector(fsSec);
    if (!secBuf) continue;
    for (let i = 0; i < sectorSize; i += 4) {
      fat.push(secBuf.readUInt32LE(i));
    }
  }

  const readChain = (startSec, maxBytes = 8 * 1024 * 1024) => {
    const chunks = [];
    let sec = startSec;
    let total = 0;
    const seen = new Set();
    while (sec < 0xFFFFFFFC && !seen.has(sec) && total < maxBytes) {
      seen.add(sec);
      const sb = readSector(sec);
      if (!sb) break;
      chunks.push(sb);
      total += sb.length;
      sec = fat[sec] !== undefined ? fat[sec] : 0xFFFFFFFE;
    }
    return Buffer.concat(chunks);
  };

  // Read directory entries
  const dirBuf = readChain(dirFirstSector);
  const entries = [];
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const nameLen = dirBuf.readUInt16LE(off + 64);
    const objType = dirBuf[off + 66];
    if (objType === 0 || nameLen < 2 || nameLen > 64) continue;
    const name = dirBuf.subarray(off, off + nameLen - 2).toString('utf16le');
    const startSec = dirBuf.readUInt32LE(off + 116);
    const size = dirBuf.readUInt32LE(off + 120);
    entries.push({ name, objType, startSec, size });
  }

  // MiniFAT & Root mini-stream
  const rootEntry = entries.find((e) => e.objType === 5);
  const miniStream = rootEntry ? readChain(rootEntry.startSec) : Buffer.alloc(0);
  const miniFatBuf = miniFatFirstSector < 0xFFFFFFFC ? readChain(miniFatFirstSector) : Buffer.alloc(0);
  const miniFat = [];
  for (let i = 0; i + 4 <= miniFatBuf.length; i += 4) {
    miniFat.push(miniFatBuf.readUInt32LE(i));
  }

  const readMiniChain = (startSec, size) => {
    const chunks = [];
    let sec = startSec;
    let total = 0;
    const seen = new Set();
    while (sec < 0xFFFFFFFC && !seen.has(sec) && total < size) {
      seen.add(sec);
      const off = sec * miniSectorSize;
      if (off + miniSectorSize > miniStream.length) break;
      chunks.push(miniStream.subarray(off, off + miniSectorSize));
      total += miniSectorSize;
      sec = miniFat[sec] !== undefined ? miniFat[sec] : 0xFFFFFFFE;
    }
    return Buffer.concat(chunks).subarray(0, size);
  };

  for (const e of entries) {
    if (e.objType !== 2 || e.size === 0) continue;
    try {
      const data = e.size < miniCutoff && miniStream.length > 0
        ? readMiniChain(e.startSec, e.size)
        : readChain(e.startSec, e.size).subarray(0, e.size);
      streams.set(e.name, data);
    } catch {
      // Skip unreadable stream
    }
  }
  return streams;
}

function parseHwpSectionRecords(rawBuf) {
  let data = rawBuf;
  try {
    data = zlib.inflateRawSync(rawBuf, { maxOutputLength: MAX_INFLATE_BYTES });
  } catch {
    try {
      data = zlib.inflateSync(rawBuf, { maxOutputLength: MAX_INFLATE_BYTES });
    } catch {
      // Might be uncompressed
    }
  }
  const out = [];
  let pos = 0;
  while (pos + 4 <= data.length) {
    const header = data.readUInt32LE(pos);
    pos += 4;
    const tagId = header & 0x3FF;
    let size = (header >>> 20) & 0xFFF;
    if (size === 0xFFF) {
      if (pos + 4 > data.length) break;
      size = data.readUInt32LE(pos);
      pos += 4;
    }
    if (pos + size > data.length) break;
    if (tagId === 67) {
      // HWPTAG_PARA_TEXT: UTF-16LE with HWP control codes
      const chars = [];
      let i = pos;
      const end = pos + size;
      while (i + 2 <= end) {
        const code = data.readUInt16LE(i);
        i += 2;
        if (code === 0) break;
        if (code === 13 || code === 10) {
          chars.push('\n');
        } else if (code === 9) {
          chars.push('\t');
        } else if (
          (code >= 1 && code <= 3) ||
          (code >= 11 && code <= 12) ||
          (code >= 14 && code <= 23)
        ) {
          // Extended control character: 12 extra bytes (6 uint16) + 2-byte closing code
          i += 14;
        } else if ((code >= 4 && code <= 8)) {
          // Inline control character: 12 extra bytes + 2-byte closing code
          i += 14;
        } else if (code >= 24 && code <= 31) {
          if (code === 30 || code === 31) chars.push(' ');
        } else {
          chars.push(String.fromCharCode(code));
        }
      }
      const line = chars.join('').trim();
      if (line) out.push(line);
    }
    pos += size;
  }
  return out.join('\n');
}

function extractHwpText(buf) {
  const streams = readOle2Streams(buf);
  const sectionKeys = [...streams.keys()]
    .filter((k) => /^Section\d+$/i.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const sections = [];
  for (const k of sectionKeys) {
    const parsed = parseHwpSectionRecords(streams.get(k));
    if (parsed) sections.push(parsed);
  }
  if (sections.length > 0) {
    return sections.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  const prv = streams.get('PrvText');
  if (prv) {
    return prv.toString('utf16le').replace(/\u0000/g, '').trim();
  }
  return '';
}

function decodePdfLiteralBytes(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length) {
      const next = str[i + 1];
      if (next >= '0' && next <= '7') {
        const oct = str.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
        bytes.push(parseInt(oct, 8) & 0xFF);
        i += oct.length;
        continue;
      }
      const escMap = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
      if (next in escMap) {
        bytes.push(escMap[next]);
        i += 1;
        continue;
      }
      if (next === '\r' || next === '\n') {
        if (next === '\r' && str[i + 2] === '\n') i += 2;
        else i += 1;
        continue;
      }
      bytes.push(str.charCodeAt(i + 1) & 0xFF);
      i += 1;
      continue;
    }
    bytes.push(str.charCodeAt(i) & 0xFF);
  }
  return Buffer.from(bytes);
}

const AGL_GLYPH_MAP = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%',
  ampersand: '&', quotesingle: "'", parenleft: '(', parenright: ')', asterisk: '*',
  plus: '+', comma: ',', hyphen: '-', minus: '-', period: '.', slash: '/',
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>', question: '?', at: '@',
  bracketleft: '[', backslash: '\\', bracketright: ']', asciicircum: '^', underscore: '_', grave: '`',
  braceleft: '{', bar: '|', braceright: '}', asciitilde: '~',
  nbspace: ' ', nonbreakingspace: ' ',
  // Standard WinAnsi / Latin-1 / Adobe Glyph List names
  Euro: '\u20AC', quotesinglbase: '\u201A', florin: '\u0192', quotedblbase: '\u201E',
  ellipsis: '\u2026', dagger: '\u2020', daggerdbl: '\u2021', circumflex: '\u02C6',
  perthousand: '\u2030', Scaron: '\u0160', guilsinglleft: '\u2039', OE: '\u0152', Zcaron: '\u017D',
  quoteleft: '\u2018', quoteright: '\u2019', quotedblleft: '\u201C', quotedblright: '\u201D',
  bullet: '\u2022', endash: '\u2013', emdash: '\u2014', tilde: '\u02DC', trademark: '\u2122',
  scaron: '\u0161', guilsinglright: '\u203A', oe: '\u0153', zcaron: '\u017E', Ydieresis: '\u0178',
  exclamdown: '\u00A1', cent: '\u00A2', sterling: '\u00A3', currency: '\u00A4', yen: '\u00A5',
  brokenbar: '\u00A6', section: '\u00A7', dieresis: '\u00A8', copyright: '\u00A9', ordfeminine: '\u00AA',
  guillemotleft: '\u00AB', logicalnot: '\u00AC', registered: '\u00AE', macron: '\u00AF',
  degree: '\u00B0', plusminus: '\u00B1', twosuperior: '\u00B2', threesuperior: '\u00B3',
  acute: '\u00B4', mu: '\u00B5', paragraph: '\u00B6', periodcentered: '\u00B7', cedilla: '\u00B8',
  onesuperior: '\u00B9', ordmasculine: '\u00BA', guillemotright: '\u00BB',
  onequarter: '\u00BC', onehalf: '\u00BD', threequarters: '\u00BE', questiondown: '\u00BF',
  Agrave: '\u00C0', Aacute: '\u00C1', Acircumflex: '\u00C2', Atilde: '\u00C3', Adieresis: '\u00C4',
  Aring: '\u00C5', AE: '\u00C6', Ccedilla: '\u00C7', Egrave: '\u00C8', Eacute: '\u00C9',
  Ecircumflex: '\u00CA', Edieresis: '\u00CB', Igrave: '\u00CC', Iacute: '\u00CD', Icircumflex: '\u00CE',
  Idieresis: '\u00CF', Eth: '\u00D0', Ntilde: '\u00D1', Ograve: '\u00D2', Oacute: '\u00D3',
  Ocircumflex: '\u00D4', Otilde: '\u00D5', Odieresis: '\u00D6', multiply: '\u00D7', Oslash: '\u00D8',
  Ugrave: '\u00D9', Uacute: '\u00DA', Ucircumflex: '\u00DB', Udieresis: '\u00DC', Yacute: '\u00DD',
  Thorn: '\u00DE', germandbls: '\u00DF',
  agrave: '\u00E0', aacute: '\u00E1', acircumflex: '\u00E2', atilde: '\u00E3', adieresis: '\u00E4',
  aring: '\u00E5', ae: '\u00E6', ccedilla: '\u00E7', egrave: '\u00E8', eacute: '\u00E9',
  ecircumflex: '\u00EA', edieresis: '\u00EB', igrave: '\u00EC', iacute: '\u00ED', icircumflex: '\u00EE',
  idieresis: '\u00EF', eth: '\u00F0', ntilde: '\u00F1', ograve: '\u00F2', oacute: '\u00F3',
  ocircumflex: '\u00F4', otilde: '\u00F5', odieresis: '\u00F6', divide: '\u00F7', oslash: '\u00F8',
  ugrave: '\u00F9', uacute: '\u00FA', ucircumflex: '\u00FB', udieresis: '\u00FC', yacute: '\u00FD',
  thorn: '\u00FE', ydieresis: '\u00FF',
  fi: 'fi', fl: 'fl', ff: 'ff', ffi: 'ffi', ffl: 'ffl',
};

function glyphNameToChar(name) {
  if (!name || name === '.notdef') return null;
  if (name.length === 1) return name;
  if (Object.prototype.hasOwnProperty.call(AGL_GLYPH_MAP, name)) return AGL_GLYPH_MAP[name];
  const uni = name.match(/^uni([0-9A-Fa-f]{4})$/);
  if (uni) return String.fromCharCode(parseInt(uni[1], 16));
  const uHex = name.match(/^u([0-9A-Fa-f]{4,6})$/);
  if (uHex) {
    const cp = parseInt(uHex[1], 16);
    if (cp > 0 && cp <= 0x10FFFF) return String.fromCodePoint(cp);
  }
  return null;
}

function parseEncodingDifferences(dictText) {
  const m = String(dictText || '').match(/\/Differences\s*\[([\s\S]*?)\]/);
  if (!m) return null;
  const map = new Map();
  const tokenRe = /(\d+)|\/([A-Za-z0-9_.-]+)/g;
  let curCode = null;
  let tm;
  while ((tm = tokenRe.exec(m[1])) !== null) {
    if (tm[1] !== undefined) {
      curCode = parseInt(tm[1], 10);
    } else if (tm[2] !== undefined && curCode !== null) {
      const ch = glyphNameToChar(tm[2]);
      // Explicitly map unknown overridden glyphs to visible placeholder instead of falling back to wrong ASCII
      map.set(curCode, ch !== null ? ch : '\u25A1');
      curCode += 1;
    }
  }
  return map.size > 0 ? map : null;
}

// PDF WinAnsiEncoding (Windows-1252) 0x80..0x9F mappings
const WINANSI_80_9F = {
  0x80: '\u20AC', 0x82: '\u201A', 0x83: '\u0192', 0x84: '\u201E', 0x85: '\u2026',
  0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02C6', 0x89: '\u2030', 0x8A: '\u0160',
  0x8B: '\u2039', 0x8C: '\u0152', 0x8E: '\u017D', 0x91: '\u2018', 0x92: '\u2019',
  0x93: '\u201C', 0x94: '\u201D', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
  0x98: '\u02DC', 0x99: '\u2122', 0x9A: '\u0161', 0x9B: '\u203A', 0x9C: '\u0153',
  0x9E: '\u017E', 0x9F: '\u0178',
};

// Complete PDF 1.7 Annex D.2 MacRomanEncoding table for 0x80..0xFF (all 128 code points)
const MACROMAN_80_FF = [
  '\u00C4','\u00C5','\u00C7','\u00C9','\u00D1','\u00D6','\u00DC','\u00E1','\u00E0','\u00E2','\u00E4','\u00E3','\u00E5','\u00E7','\u00E9','\u00E8',
  '\u00EA','\u00EB','\u00ED','\u00EC','\u00EE','\u00EF','\u00F1','\u00F3','\u00F2','\u00F4','\u00F6','\u00F5','\u00FA','\u00F9','\u00FB','\u00FC',
  '\u2020','\u00B0','\u00A2','\u00A3','\u00A7','\u2022','\u00B6','\u00DF','\u00AE','\u00A9','\u2122','\u00B4','\u00A8','\u2260','\u00C6','\u00D8',
  '\u221E','\u00B1','\u2264','\u2265','\u00A5','\u00B5','\u2202','\u2211','\u220F','\u03C0','\u222B','\u00AA','\u00BA','\u03A9','\u00E6','\u00F8',
  '\u00BF','\u00A1','\u00AC','\u221A','\u0192','\u2248','\u2206','\u00AB','\u00BB','\u2026',' ',     '\u00C0','\u00C3','\u00D5','\u0152','\u0153',
  '\u2013','\u2014','\u201C','\u201D','\u2018','\u2019','\u00F7','\u25CA','\u00FF','\u0178','\u2044','\u00A4','\u2039','\u203A','fi',    'fl',
  '\u2021','\u00B7','\u201A','\u201E','\u2030','\u00C2','\u00CA','\u00C1','\u00CB','\u00C8','\u00CD','\u00CE','\u00CF','\u00CC','\u00D3','\u00D4',
  '\uF8FF','\u00D2','\u00DA','\u00DB','\u00D9','\u0131','\u02C6','\u02DC','\u00AF','\u02D8','\u02D9','\u02DA','\u00B8','\u02DD','\u02DB','\u02C7',
];

// Complete PDF 1.7 Annex D.5 Symbol font encoding
const SYMBOL_ENCODING = (() => {
  const m = new Map();
  const upper = 'ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ';
  const lower = 'αβχδεφγηιϕκλμνοπθρστυϖωξψζ';
  for (let i = 0; i < 26; i++) {
    m.set(0x41 + i, upper[i]);
    m.set(0x61 + i, lower[i]);
  }
  const extras = {
    0x22: '\u2200', 0x24: '\u2203', 0x27: '\u220B', 0x2A: '\u2217', 0x2D: '\u2212', 0x40: '\u2245',
    0x5C: '\u2234', 0x5E: '\u22A5', 0x60: '\u203E', 0x7E: '\u223C',
    0xA0: '\u20AC', 0xA1: '\u03D2', 0xA2: '\u2032', 0xA3: '\u2264', 0xA4: '\u2044', 0xA5: '\u221E',
    0xA6: '\u0192', 0xA7: '\u2663', 0xA8: '\u2666', 0xA9: '\u2665', 0xAA: '\u2660', 0xAB: '\u2194',
    0xAC: '\u2190', 0xAD: '\u2191', 0xAE: '\u2192', 0xAF: '\u2193',
    0xB0: '\u00B0', 0xB1: '\u00B1', 0xB2: '\u2033', 0xB3: '\u2265', 0xB4: '\u00D7', 0xB5: '\u221D',
    0xB6: '\u2202', 0xB7: '\u2022', 0xB8: '\u00F7', 0xB9: '\u2260', 0xBA: '\u2261', 0xBB: '\u2248',
    0xBC: '\u2026', 0xBD: '\u23D0', 0xBE: '\u23AF', 0xBF: '\u21B5',
    0xC0: '\u2135', 0xC1: '\u2111', 0xC2: '\u211C', 0xC3: '\u2118', 0xC4: '\u2297', 0xC5: '\u2295',
    0xC6: '\u2205', 0xC7: '\u2229', 0xC8: '\u222A', 0xC9: '\u2283', 0xCA: '\u2287', 0xCB: '\u2284',
    0xCC: '\u2282', 0xCD: '\u2286', 0xCE: '\u2208', 0xCF: '\u2209',
    0xD0: '\u2220', 0xD1: '\u2207', 0xD2: '\u00AE', 0xD3: '\u00A9', 0xD4: '\u2122', 0xD5: '\u220F',
    0xD6: '\u221A', 0xD7: '\u22C5', 0xD8: '\u00AC', 0xD9: '\u2227', 0xDA: '\u2228', 0xDB: '\u21D4',
    0xDC: '\u21D0', 0xDD: '\u21D1', 0xDE: '\u21D2', 0xDF: '\u21D3',
    0xE0: '\u25CA', 0xE1: '\u2329', 0xE2: '\u00AE', 0xE3: '\u00A9', 0xE4: '\u2122', 0xE5: '\u2211',
    0xE6: '\u239B', 0xE7: '\u239C', 0xE8: '\u239D', 0xE9: '\u23A1', 0xEA: '\u23A2', 0xEB: '\u23A3',
    0xEC: '\u23A7', 0xED: '\u23A8', 0xEE: '\u23A9', 0xEF: '\u23AA',
    0xF1: '\u232A', 0xF2: '\u222B', 0xF3: '\u2320', 0xF4: '\u23AE', 0xF5: '\u2321', 0xF6: '\u239E',
    0xF7: '\u239F', 0xF8: '\u23A0', 0xF9: '\u23A4', 0xFA: '\u23A5', 0xFB: '\u23A6', 0xFC: '\u23AB',
    0xFD: '\u23AC', 0xFE: '\u23AD',
  };
  for (const [k, v] of Object.entries(extras)) m.set(Number(k), v);
  return m;
})();

// Complete PDF 1.7 Annex D.6 ZapfDingbats font encoding (0x20..0xFE)
const ZAPFDINGBATS_ENCODING = (() => {
  const m = new Map([[0x20, ' ']]);
  const lowExceptions = {
    0x25: 0x260E, 0x2A: 0x261B, 0x2B: 0x261E, 0x48: 0x2605,
    0x6C: 0x25CF, 0x6E: 0x25A0, 0x73: 0x25B2, 0x74: 0x25BC, 0x75: 0x25C6, 0x77: 0x25D7,
  };
  for (let c = 0x21; c <= 0x7E; c++) {
    m.set(c, String.fromCharCode(lowExceptions[c] || (c + 0x26E0)));
  }
  for (let c = 0x80; c <= 0x8D; c++) {
    m.set(c, String.fromCharCode(c + 0x26E8));
  }
  const highExceptions = {
    0xA8: 0x2663, 0xA9: 0x2666, 0xAA: 0x2665, 0xAB: 0x2660,
    0xD5: 0x2192, 0xD6: 0x2194, 0xD7: 0x2195,
  };
  for (let c = 0xA1; c <= 0xFE; c++) {
    if (c === 0xF0) continue;
    if (c >= 0xAC && c <= 0xB5) {
      m.set(c, String.fromCharCode(0x2460 + (c - 0xAC)));
    } else {
      m.set(c, String.fromCharCode(highExceptions[c] || (c + 0x26C0)));
    }
  }
  return m;
})();

// Complete official Adobe AFM glyph widths for ZapfDingbats (all 202 codes)
const ZAPFDINGBATS_WIDTHS = {
  32:278,33:974,34:961,35:974,36:980,37:719,38:789,39:790,40:791,41:690,42:960,43:939,44:549,45:855,46:911,47:933,
  48:911,49:945,50:974,51:755,52:846,53:762,54:761,55:571,56:677,57:763,58:760,59:759,60:754,61:494,62:552,63:537,
  64:577,65:692,66:786,67:788,68:788,69:790,70:793,71:794,72:816,73:823,74:789,75:841,76:823,77:833,78:816,79:831,
  80:923,81:744,82:723,83:749,84:790,85:792,86:695,87:776,88:768,89:792,90:759,91:707,92:708,93:682,94:701,95:826,
  96:815,97:789,98:789,99:707,100:687,101:696,102:689,103:786,104:787,105:713,106:791,107:785,108:791,109:873,110:761,111:762,
  112:762,113:759,114:759,115:892,116:892,117:788,118:784,119:438,120:138,121:277,122:415,123:392,124:392,125:668,126:668,
  128:390,129:390,130:317,131:317,132:276,133:276,134:509,135:509,136:410,137:410,138:234,139:234,140:334,141:334,
  161:732,162:544,163:544,164:910,165:667,166:760,167:760,168:776,169:595,170:694,171:626,
  172:788,173:788,174:788,175:788,176:788,177:788,178:788,179:788,180:788,181:788,182:788,183:788,184:788,185:788,186:788,187:788,
  188:788,189:788,190:788,191:788,192:788,193:788,194:788,195:788,196:788,197:788,198:788,199:788,200:788,201:788,202:788,203:788,
  204:788,205:788,206:788,207:788,208:788,209:788,210:788,211:788,212:894,213:838,214:1016,215:458,216:748,217:924,218:748,219:918,
  220:927,221:928,222:928,223:834,224:873,225:828,226:924,227:924,228:917,229:930,230:931,231:463,232:883,233:836,234:836,235:867,
  236:867,237:696,238:696,239:874,241:874,242:760,243:946,244:771,245:865,246:771,247:888,248:967,249:888,250:831,251:873,252:927,
  253:970,254:918,
};

// Complete official Adobe AFM glyph widths for Symbol (all 189 codes)
const SYMBOL_WIDTHS = {
  32:250,33:333,34:713,35:500,36:549,37:833,38:778,39:439,40:333,41:333,42:500,43:549,44:250,45:549,46:250,47:278,
  48:500,49:500,50:500,51:500,52:500,53:500,54:500,55:500,56:500,57:500,58:278,59:278,60:549,61:549,62:549,63:444,
  64:549,65:722,66:667,67:722,68:612,69:611,70:763,71:603,72:722,73:333,74:631,75:722,76:686,77:889,78:722,79:722,
  80:768,81:741,82:556,83:592,84:611,85:690,86:439,87:768,88:645,89:795,90:611,91:333,92:863,93:333,94:658,95:500,
  96:500,97:631,98:549,99:549,100:494,101:439,102:521,103:411,104:603,105:329,106:603,107:549,108:549,109:576,110:521,111:549,
  112:549,113:521,114:549,115:603,116:439,117:576,118:713,119:686,120:493,121:686,122:494,123:480,124:200,125:480,126:549,
  160:750,161:620,162:247,163:549,164:167,165:713,166:500,167:753,168:753,169:753,170:753,171:1042,172:987,173:603,174:987,175:603,
  176:400,177:549,178:411,179:549,180:549,181:713,182:494,183:460,184:549,185:549,186:549,187:549,188:1000,189:603,190:1000,191:658,
  192:823,193:686,194:795,195:987,196:768,197:768,198:823,199:768,200:768,201:713,202:713,203:713,204:713,205:713,206:713,207:713,
  208:768,209:713,210:790,211:790,212:890,213:823,214:549,215:250,216:713,217:603,218:603,219:1042,220:987,221:603,222:987,223:603,
  224:494,225:329,226:790,227:790,228:786,229:713,230:384,231:384,232:384,233:384,234:384,235:384,236:494,237:494,238:494,239:494,
  241:329,242:274,243:686,244:686,245:686,246:384,247:384,248:384,249:384,250:384,251:384,252:494,253:494,254:494,
};

// PDF 1.7 Annex D.2 StandardEncoding mappings for 0x80..0xFF
const STANDARD_80_FF = {
  0xA1: '\u00A1', 0xA2: '\u00A2', 0xA3: '\u00A3', 0xA4: '\u2044', 0xA5: '\u00A5', 0xA6: '\u0192', 0xA7: '\u00A7', 0xA8: '\u00A4',
  0xA9: "'",      0xAA: '\u201C', 0xAB: '\u00AB', 0xAC: '\u2039', 0xAD: '\u203A', 0xAE: 'fi',     0xAF: 'fl',
  0xB1: '\u2013', 0xB2: '\u2020', 0xB3: '\u2021', 0xB4: '\u00B7', 0xB6: '\u00B6', 0xB7: '\u2022', 0xB8: '\u201A', 0xB9: '\u201E',
  0xBA: '\u201D', 0xBB: '\u00BB', 0xBC: '\u2026', 0xBD: '\u2030', 0xBF: '\u00BF',
  0xC1: '`',      0xC2: '\u00B4', 0xC3: '\u02C6', 0xC4: '\u02DC', 0xC5: '\u00AF', 0xC6: '\u02D8', 0xC7: '\u02D9', 0xC8: '\u00A8',
  0xCA: '\u02DA', 0xCB: '\u00B8', 0xCD: '\u02DD', 0xCE: '\u02DB', 0xCF: '\u02C7',
  0xD0: '\u2014',
  0xE1: '\u00C6', 0xE3: '\u00AA', 0xE8: '\u0141', 0xE9: '\u00D8', 0xEA: '\u0152', 0xEB: '\u00BA',
  0xF1: '\u00E6', 0xF5: '\u0131', 0xF8: '\u0142', 0xF9: '\u00F8', 0xFA: '\u0153', 0xFB: '\u00DF',
};

function decodeSingleByteByEncoding(code, baseEncoding) {
  if (baseEncoding === 'symbol') {
    if (SYMBOL_ENCODING.has(code)) return SYMBOL_ENCODING.get(code);
    if (code >= 0x20 && code <= 0x7E) return String.fromCharCode(code);
    return '';
  }
  if (baseEncoding === 'zapfdingbats') {
    if (ZAPFDINGBATS_ENCODING.has(code)) return ZAPFDINGBATS_ENCODING.get(code);
    return '';
  }
  if (baseEncoding === 'macroman') {
    if (code >= 0x80 && code <= 0xFF) return MACROMAN_80_FF[code - 0x80];
    return String.fromCharCode(code);
  }
  if (baseEncoding === 'standard') {
    if (code === 0x27) return '\u2019';
    if (code === 0x60) return '\u2018';
    if (Object.prototype.hasOwnProperty.call(STANDARD_80_FF, code)) return STANDARD_80_FF[code];
    if (code >= 0x20 && code <= 0x7E) return String.fromCharCode(code);
    return '';
  }
  // Default / WinAnsiEncoding (Windows-1252)
  if (Object.prototype.hasOwnProperty.call(WINANSI_80_9F, code)) return WINANSI_80_9F[code];
  return String.fromCharCode(code);
}

function decodeUnmappedGlyphHex(keyHex, encodingDiffs = null, baseEncoding = 'standard') {
  const code = parseInt(keyHex, 16);
  if (!Number.isFinite(code) || code === 0) return '';
  if (encodingDiffs && encodingDiffs.has(code)) {
    return encodingDiffs.get(code);
  }
  if (code <= 0xFF) {
    const ch = decodeSingleByteByEncoding(code, baseEncoding);
    if (ch) return ch;
  }
  // Printable ASCII / Latin-1 fallback
  if ((code >= 0x20 && code <= 0x7E) || code === 0x09 || code === 0x0A) {
    return String.fromCharCode(code);
  }
  return '\u25A1';
}

function decodeHexWithCMap(cleanHex, cmap, cmapKeyLens, encodingDiffs = null, baseEncoding = 'standard') {
  if (!cleanHex) return null;
  const hasCmap = Boolean(cmap && cmap.size > 0);
  const hasDiffs = Boolean(encodingDiffs && encodingDiffs.size > 0);
  const hasSpecialBase = baseEncoding === 'symbol' || baseEncoding === 'zapfdingbats' || baseEncoding === 'macroman' || baseEncoding === 'winansi' || baseEncoding === 'standard';
  if (!hasCmap && !hasDiffs && !hasSpecialBase) return null;

  const lens = hasCmap
    ? (cmapKeyLens && cmapKeyLens.length > 0 ? cmapKeyLens : [4, 2])
    : [2];

  for (const step of lens) {
    if (cleanHex.length % step !== 0) continue;
    const decoded = [];
    let hits = 0;
    for (let i = 0; i < cleanHex.length; i += step) {
      const key = cleanHex.slice(i, i + step);
      const mapped = hasCmap ? cmap.get(key) : undefined;
      if (mapped !== undefined) {
        decoded.push(mapped);
        hits += 1;
      } else {
        const code = parseInt(key, 16);
        if (hasDiffs && encodingDiffs.has(code)) hits += 1;
        else if (!hasCmap && step === 2) hits += 1;
        decoded.push(decodeUnmappedGlyphHex(key, encodingDiffs, baseEncoding));
      }
    }
    if (hits > 0) {
      return decoded.join('');
    }
  }
  return null;
}

function decodePdfLiteral(str, cmap = null, cmapKeyLens = null, encodingDiffs = null, baseEncoding = 'standard') {
  const rawBytes = decodePdfLiteralBytes(str);
  if (rawBytes.length > 0) {
    const hex = rawBytes.toString('hex').toUpperCase();
    const mapped = decodeHexWithCMap(hex, cmap, cmapKeyLens, encodingDiffs, baseEncoding);
    if (mapped !== null) return mapped;
  }
  return rawBytes.toString('latin1');
}

function decodeTextBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return { text: '', encoding: 'utf-8' };
  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf-8' };
  }
  // UTF-16LE BOM
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf-16le' };
  }
  // UTF-16BE BOM
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    return { text: swapped.toString('utf16le'), encoding: 'utf-16be' };
  }
  // Try strict UTF-8 first
  try {
    const strictUtf8 = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { text: strictUtf8, encoding: 'utf-8' };
  } catch {
    // Fallback to EUC-KR / CP949 (common on Windows Korean .txt/.csv/.log files)
    try {
      const eucKr = new TextDecoder('euc-kr').decode(buf);
      return { text: eucKr, encoding: 'euc-kr' };
    } catch {
      return { text: buf.toString('utf8'), encoding: 'utf-8' };
    }
  }
}

function decodeHexToUnicode(hex) {
  const clean = String(hex || '').replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? clean + '0' : clean;
  const bytes = Buffer.from(padded, 'hex');
  if (bytes.length >= 2 && bytes.length % 2 === 0) {
    const chars = [];
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i] << 8) | bytes[i + 1];
      if (code !== 0) chars.push(String.fromCharCode(code));
    }
    return chars.join('');
  }
  return bytes.toString('latin1');
}

/**
 * Parse PDF ToUnicode CMap streams (beginbfchar / beginbfrange) for Korean/CJK CIDFonts.
 */
function parseToUnicodeCMap(cmapText, targetMap, keyLens) {
  const text = String(cmapText || '');

  // 1. beginbfchar ... endbfchar
  const bfCharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m;
  while ((m = bfCharRe.exec(text)) !== null) {
    const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let pm;
    while ((pm = pairRe.exec(m[1])) !== null) {
      const src = pm[1].toUpperCase();
      const dst = decodeHexToUnicode(pm[2]);
      if (dst) {
        targetMap.set(src, dst);
        keyLens.add(src.length);
      }
    }
  }

  // 2. beginbfrange ... endbfrange
  const bfRangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfRangeRe.exec(text)) !== null) {
    const body = m[1];
    const lineRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]+)\])/g;
    let lm;
    while ((lm = lineRe.exec(body)) !== null) {
      const startHex = lm[1].toUpperCase();
      const endHex = lm[2].toUpperCase();
      const width = startHex.length;
      const startCode = parseInt(startHex, 16);
      const endCode = parseInt(endHex, 16);
      if (!Number.isFinite(startCode) || !Number.isFinite(endCode) || endCode < startCode) continue;
      // Guard against malformed massive ranges
      const span = Math.min(endCode - startCode, 4096);
      keyLens.add(width);

      if (lm[3] !== undefined) {
        const baseDst = parseInt(lm[3], 16);
        if (!Number.isFinite(baseDst)) continue;
        for (let off = 0; off <= span; off++) {
          const srcKey = (startCode + off).toString(16).toUpperCase().padStart(width, '0');
          const codePoint = baseDst + off;
          if (codePoint > 0 && codePoint <= 0xFFFF) {
            targetMap.set(srcKey, String.fromCharCode(codePoint));
          }
        }
      } else if (lm[4] !== undefined) {
        const arrHexes = [...lm[4].matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => x[1]);
        for (let off = 0; off <= span && off < arrHexes.length; off++) {
          const srcKey = (startCode + off).toString(16).toUpperCase().padStart(width, '0');
          const dst = decodeHexToUnicode(arrHexes[off]);
          if (dst) targetMap.set(srcKey, dst);
        }
      }
    }
  }
}

function decodePdfHex(hex, cmap = null, cmapKeyLens = null, encodingDiffs = null, baseEncoding = 'standard') {
  const clean = String(hex || '').replace(/\s+/g, '').toUpperCase();
  if (!clean) return '';

  // UTF-16BE BOM takes priority when no CMap is active
  if ((!cmap || cmap.size === 0) && clean.startsWith('FEFF') && clean.length >= 4) {
    const bytes = Buffer.from(clean.length % 2 === 1 ? clean + '0' : clean, 'hex');
    const chars = [];
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      chars.push(String.fromCharCode((bytes[i] << 8) | bytes[i + 1]));
    }
    return chars.join('');
  }

  // Try ToUnicode CMap + font /Encoding (WinAnsi/MacRoman/Symbol/Differences)
  const mapped = decodeHexWithCMap(clean, cmap, cmapKeyLens, encodingDiffs, baseEncoding);
  if (mapped !== null) return mapped;

  const bytes = Buffer.from(clean.length % 2 === 1 ? clean + '0' : clean, 'hex');
  return bytes.toString('latin1');
}

function isInflateLimitError(err) {
  if (!err) return false;
  return err.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|Cannot create a Buffer larger/i.test(String(err.message || ''));
}

function decodeAsciiHexBuffer(rawBuf, onLimit = null, maxBytes = MAX_INFLATE_BYTES) {
  const bytes = [];
  let hi = -1;
  for (let i = 0; i < rawBuf.length; i++) {
    const c = rawBuf[i];
    if (c === 0x3E) break; // '>' EOD
    if (c <= 0x20) continue;
    let nibble = -1;
    if (c >= 0x30 && c <= 0x39) nibble = c - 0x30;
    else if (c >= 0x41 && c <= 0x46) nibble = c - 0x41 + 10;
    else if (c >= 0x61 && c <= 0x66) nibble = c - 0x61 + 10;
    else continue;
    if (hi < 0) {
      hi = nibble;
    } else {
      bytes.push((hi << 4) | nibble);
      hi = -1;
      if (bytes.length > maxBytes) {
        if (typeof onLimit === 'function') onLimit('pdf-stream-inflate-limit');
        return null;
      }
    }
  }
  if (hi >= 0) bytes.push(hi << 4);
  return Buffer.from(bytes);
}

function decodeAscii85Buffer(rawBuf, onLimit = null, maxBytes = MAX_INFLATE_BYTES) {
  const out = [];
  const group = [];
  let i = 0;
  // Skip optional leading '<~'
  while (i < rawBuf.length && rawBuf[i] <= 0x20) i += 1;
  if (i + 1 < rawBuf.length && rawBuf[i] === 0x3C && rawBuf[i + 1] === 0x7E) i += 2;

  for (; i < rawBuf.length; i++) {
    const c = rawBuf[i];
    if (c <= 0x20) continue;
    if (c === 0x7E) {
      // '~>' EOD
      if (i + 1 < rawBuf.length && rawBuf[i + 1] === 0x3E) break;
      break;
    }
    if (c === 0x7A && group.length === 0) {
      // 'z' shorthand for four zero bytes
      out.push(0, 0, 0, 0);
      if (out.length > maxBytes) {
        if (typeof onLimit === 'function') onLimit('pdf-stream-inflate-limit');
        return null;
      }
      continue;
    }
    if (c < 0x21 || c > 0x75) continue;
    group.push(c - 0x21);
    if (group.length === 5) {
      const val = (((group[0] * 85 + group[1]) * 85 + group[2]) * 85 + group[3]) * 85 + group[4];
      out.push((val >>> 24) & 0xFF, (val >>> 16) & 0xFF, (val >>> 8) & 0xFF, val & 0xFF);
      group.length = 0;
      if (out.length > maxBytes) {
        if (typeof onLimit === 'function') onLimit('pdf-stream-inflate-limit');
        return null;
      }
    }
  }
  if (group.length >= 2) {
    const count = group.length;
    while (group.length < 5) group.push(84);
    const val = (((group[0] * 85 + group[1]) * 85 + group[2]) * 85 + group[3]) * 85 + group[4];
    const tail = [(val >>> 24) & 0xFF, (val >>> 16) & 0xFF, (val >>> 8) & 0xFF, val & 0xFF];
    for (let k = 0; k < count - 1; k++) out.push(tail[k]);
    if (out.length > maxBytes) {
      if (typeof onLimit === 'function') onLimit('pdf-stream-inflate-limit');
      return null;
    }
  }
  return Buffer.from(out);
}

function decodeRunLengthBuffer(rawBuf, onLimit = null, maxBytes = MAX_INFLATE_BYTES) {
  const out = [];
  let i = 0;
  while (i < rawBuf.length) {
    const len = rawBuf[i++];
    if (len === 128) break;
    if (len < 128) {
      const count = len + 1;
      for (let k = 0; k < count && i < rawBuf.length; k++) out.push(rawBuf[i++]);
    } else if (i < rawBuf.length) {
      const count = 257 - len;
      const b = rawBuf[i++];
      for (let k = 0; k < count; k++) out.push(b);
    }
    if (out.length > maxBytes) {
      if (typeof onLimit === 'function') onLimit('pdf-stream-inflate-limit');
      return null;
    }
  }
  return Buffer.from(out);
}

function decodeFlateBuffer(rawBuf, onLimit = null, maxInflateBytes = MAX_INFLATE_BYTES) {
  try {
    return zlib.inflateSync(rawBuf, { maxOutputLength: maxInflateBytes });
  } catch (err1) {
    if (isInflateLimitError(err1)) {
      if (typeof onLimit === 'function') onLimit('pdf-stream-inflate-limit');
      return null;
    }
    try {
      return zlib.inflateRawSync(rawBuf, { maxOutputLength: maxInflateBytes });
    } catch (err2) {
      if (isInflateLimitError(err2)) {
        if (typeof onLimit === 'function') onLimit('pdf-stream-inflate-limit');
        return null;
      }
      return null;
    }
  }
}

function parsePdfStreamFilters(dictPart, objects = null) {
  const s = String(dictPart || '');
  const arrMatch = s.match(/\/Filter\s*\[([\s\S]*?)\]/);
  if (arrMatch) {
    return [...arrMatch[1].matchAll(/\/([A-Za-z0-9]+)/g)].map((m) => m[1]);
  }
  const singleMatch = s.match(/\/Filter\s*\/([A-Za-z0-9]+)/);
  if (singleMatch) return [singleMatch[1]];
  if (objects) {
    const refMatch = s.match(/\/Filter\s+(\d+)\s+\d+\s+R/);
    if (refMatch) {
      const refBody = objects.get(Number(refMatch[1])) || '';
      const refArr = refBody.match(/\[([\s\S]*?)\]/);
      if (refArr) return [...refArr[1].matchAll(/\/([A-Za-z0-9]+)/g)].map((m) => m[1]);
      const refSingle = refBody.match(/\/([A-Za-z0-9]+)/);
      if (refSingle) return [refSingle[1]];
    }
  }
  return [];
}

function decodePdfStreamWithFilters(rawStr, filters, onLimit = null, maxInflateBytes = MAX_INFLATE_BYTES) {
  let cur = Buffer.from(rawStr, 'latin1');
  if (!filters || filters.length === 0) {
    return cur.toString('latin1');
  }
  for (const rawName of filters) {
    const f = String(rawName || '');
    if (f === 'ASCIIHexDecode' || f === 'AHx') {
      cur = decodeAsciiHexBuffer(cur, onLimit, maxInflateBytes);
      if (!cur) return '';
    } else if (f === 'ASCII85Decode' || f === 'A85') {
      cur = decodeAscii85Buffer(cur, onLimit, maxInflateBytes);
      if (!cur) return '';
    } else if (f === 'RunLengthDecode' || f === 'RL') {
      cur = decodeRunLengthBuffer(cur, onLimit, maxInflateBytes);
      if (!cur) return '';
    } else if (f === 'FlateDecode' || f === 'Fl') {
      let limitHit = false;
      const trackLimit = (reason) => {
        limitHit = true;
        if (typeof onLimit === 'function') onLimit(reason);
      };
      const inflated = decodeFlateBuffer(cur, trackLimit, maxInflateBytes);
      if (!inflated) {
        if (!limitHit && typeof onLimit === 'function') onLimit('pdf-stream-decode-error');
        return '';
      }
      cur = inflated;
    } else {
      if (typeof onLimit === 'function') onLimit(`pdf-unsupported-filter:${f}`);
      return '';
    }
  }
  return cur.toString('latin1');
}

function inflatePdfStream(rawStr, onLimit = null, maxInflateBytes = MAX_INFLATE_BYTES) {
  const raw = Buffer.from(rawStr, 'latin1');
  try {
    return zlib.inflateSync(raw, { maxOutputLength: maxInflateBytes }).toString('latin1');
  } catch (err1) {
    if (isInflateLimitError(err1)) {
      if (typeof onLimit === 'function') onLimit('pdf-stream-inflate-limit');
      return '';
    }
    try {
      return zlib.inflateRawSync(raw, { maxOutputLength: maxInflateBytes }).toString('latin1');
    } catch (err2) {
      if (isInflateLimitError(err2)) {
        if (typeof onLimit === 'function') onLimit('pdf-stream-inflate-limit');
        return '';
      }
      return rawStr;
    }
  }
}

function decodePdfName(name) {
  return String(name || '').replace(/#([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * Strip PDF comments (% ... EOL) outside literal (...) and hex <...> strings,
 * properly consuming << and >> dictionary delimiters so dictionaries never trigger hex-string mode.
 */
function stripPdfComments(content) {
  const s = String(content || '');
  let out = '';
  let parenDepth = 0;
  let inHex = false;
  let escaped = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (parenDepth > 0) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '(') parenDepth += 1;
      else if (ch === ')') parenDepth -= 1;
      continue;
    }
    if (inHex) {
      out += ch;
      if (ch === '>') inHex = false;
      continue;
    }
    if (ch === '(') {
      parenDepth = 1;
      out += ch;
      continue;
    }
    if (ch === '<') {
      if (s[i + 1] === '<') {
        out += '<<';
        i += 1;
        continue;
      }
      inHex = true;
      out += ch;
      continue;
    }
    if (ch === '>' && s[i + 1] === '>') {
      out += '>>';
      i += 1;
      continue;
    }
    if (ch === '%') {
      while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i += 1;
      if (i < s.length) out += s[i];
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * String- and dictionary-aware PDF content stream tokenizer.
 * Prevents substrings inside literals (e.g. "ET" inside "(MARKET report)") or
 * dictionary entries from ever being misread as PDF operators.
 */
function tokenizePdfContent(cleaned) {
  const tokens = [];
  const s = String(cleaned || '');
  const n = s.length;
  const isDelim = (c) =>
    c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\0' ||
    c === '(' || c === ')' || c === '<' || c === '>' || c === '[' || c === ']' ||
    c === '{' || c === '}' || c === '/' || c === '%';

  let i = 0;
  while (i < n) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\0') {
      i += 1;
      continue;
    }
    // Literal string (...) with nested parens and backslash escapes
    if (ch === '(') {
      let depth = 1;
      let escaped = false;
      let j = i + 1;
      while (j < n && depth > 0) {
        const c = s[j];
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        j += 1;
      }
      tokens.push({ type: 'literal', value: s.slice(i + 1, Math.max(i + 1, j - 1)) });
      i = j;
      continue;
    }
    // Dictionary << ... >> (skip nested dictionary as a single dict token)
    if (ch === '<' && s[i + 1] === '<') {
      let depth = 1;
      let j = i + 2;
      let pDepth = 0;
      let esc = false;
      while (j < n && depth > 0) {
        if (pDepth > 0) {
          if (esc) esc = false;
          else if (s[j] === '\\') esc = true;
          else if (s[j] === '(') pDepth += 1;
          else if (s[j] === ')') pDepth -= 1;
          j += 1;
          continue;
        }
        if (s[j] === '(') { pDepth = 1; j += 1; continue; }
        if (s[j] === '<' && s[j + 1] === '<') { depth += 1; j += 2; continue; }
        if (s[j] === '>' && s[j + 1] === '>') { depth -= 1; j += 2; continue; }
        j += 1;
      }
      tokens.push({ type: 'dict', value: s.slice(i, j) });
      i = j;
      continue;
    }
    // Hex string <...>
    if (ch === '<') {
      const end = s.indexOf('>', i + 1);
      if (end < 0) break;
      tokens.push({ type: 'hex', value: s.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    // Array [...]
    if (ch === '[' || ch === ']') {
      tokens.push({ type: 'punct', value: ch });
      i += 1;
      continue;
    }
    // Name /Foo#31
    if (ch === '/') {
      let j = i + 1;
      while (j < n && !isDelim(s[j])) j += 1;
      tokens.push({ type: 'name', value: decodePdfName(s.slice(i + 1, j)) });
      i = j;
      continue;
    }
    // Word / number / operator
    let j = i;
    while (j < n && !isDelim(s[j])) j += 1;
    if (j === i) {
      i += 1;
      continue;
    }
    tokens.push({ type: 'word', value: s.slice(i, j) });
    i = j;
  }
  return tokens;
}

const MONOSPACE_FONT_RE = /(?:courier|mono|consolas|menlo|monaco|fixed|typewriter|d2coding)/i;

// Exact Adobe AFM Standard-14 glyph widths for ASCII 32..126 (1/1000 em units)
const STD14_WIDTHS = {
  helvetica: [
    278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,
    556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,
    1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,
    667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,
    333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,
    556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,
  ],
  helveticaBold: [
    278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,
    556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,
    975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,
    667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,
    333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,
    611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,
  ],
  timesRoman: [
    250,333,408,500,500,833,778,180,333,333,500,564,250,333,250,278,
    500,500,500,500,500,500,500,500,500,500,278,278,564,564,564,444,
    921,722,667,667,722,611,556,722,722,333,389,722,611,889,722,722,
    556,722,667,556,611,722,722,944,722,722,611,333,278,333,469,500,
    333,444,500,444,500,444,333,500,500,278,278,500,278,778,500,500,
    500,500,333,389,278,500,500,722,500,500,444,480,200,480,541,
  ],
  timesBold: [
    250,333,555,500,500,1000,833,278,333,333,500,570,250,333,250,278,
    500,500,500,500,500,500,500,500,500,500,333,333,570,570,570,500,
    930,722,667,722,722,667,611,778,778,389,500,778,667,944,722,778,
    611,778,722,556,667,722,722,1000,722,722,667,333,278,333,581,500,
    333,500,556,444,556,444,333,500,556,278,333,556,278,833,556,500,
    556,556,444,389,333,556,500,722,500,500,444,394,220,394,520,
  ],
  timesItalic: [
    250,333,420,500,500,833,778,214,333,333,500,675,250,333,250,278,
    500,500,500,500,500,500,500,500,500,500,333,333,675,675,675,500,
    920,611,611,667,722,611,611,722,722,333,444,667,556,833,667,722,
    611,722,611,500,556,722,611,833,611,556,556,389,278,389,422,500,
    333,500,500,444,500,444,278,500,500,278,278,444,278,722,500,500,
    500,500,389,389,278,500,444,667,444,444,389,400,275,400,541,
  ],
  timesBoldItalic: [
    250,389,555,500,500,833,778,278,333,333,500,570,250,333,250,278,
    500,500,500,500,500,500,500,500,500,500,333,333,570,570,570,500,
    832,667,667,667,722,667,667,722,778,389,500,667,611,889,722,722,
    611,722,667,556,611,722,667,889,667,611,611,333,278,333,570,500,
    333,500,500,444,500,444,333,500,556,278,278,500,278,778,556,500,
    500,500,389,389,278,556,444,667,500,444,389,348,220,348,570,
  ],
};

// Complete per-family Adobe AFM extended glyph widths (1/1000 em) for ALL non-decomposable Latin-1 / WinAnsi / MacRoman glyphs
const STD14_EXT_WIDTHS = {
  helvetica: {
    '\u00C6': 1000, '\u00E6': 889, '\u0152': 1000, '\u0153': 944, '\u00DF': 611, '\u0131': 278,
    '\u00D8': 778, '\u00F8': 611, '\u00D0': 722, '\u00F0': 556, '\u00DE': 667, '\u00FE': 556,
    '\u0141': 556, '\u0142': 222, '\u00EC': 278, '\u00ED': 278, '\u00EE': 278, '\u00EF': 278,
    '\u20AC': 556, '\u00A1': 333, '\u00A2': 556, '\u00A3': 556, '\u00A4': 556, '\u00A5': 556,
    '\u00A6': 260, '\u00A7': 556, '\u00A8': 333, '\u00A9': 737, '\u00AA': 370, '\u00AB': 556,
    '\u00AC': 584, '\u00AE': 737, '\u00AF': 333, '\u00B0': 400, '\u00B1': 584, '\u00B2': 333,
    '\u00B3': 333, '\u00B4': 333, '\u00B5': 556, '\u00B6': 537, '\u00B7': 278, '\u00B8': 333,
    '\u00B9': 333, '\u00BA': 365, '\u00BB': 556, '\u00BC': 834, '\u00BD': 834, '\u00BE': 834,
    '\u00BF': 611, '\u00D7': 584, '\u00F7': 584, '\u2013': 556, '\u2014': 1000, '\u2018': 222,
    '\u2019': 222, '\u201A': 222, '\u201C': 333, '\u201D': 333, '\u201E': 333, '\u2020': 556,
    '\u2021': 556, '\u2022': 350, '\u2026': 1000, '\u2030': 1000, '\u2039': 333, '\u203A': 333,
    '\u2044': 167, '\u2122': 1000, '\u0192': 556, '\u02C6': 333, '\u02DC': 333, '\u25CA': 471,
    fi: 500, fl: 500, ffi: 778, ffl: 778,
  },
  helveticaBold: {
    '\u00C6': 1000, '\u00E6': 889, '\u0152': 1000, '\u0153': 944, '\u00DF': 611, '\u0131': 278,
    '\u00D8': 778, '\u00F8': 611, '\u00D0': 722, '\u00F0': 611, '\u00DE': 667, '\u00FE': 611,
    '\u0141': 611, '\u0142': 278, '\u00EC': 278, '\u00ED': 278, '\u00EE': 278, '\u00EF': 278,
    '\u20AC': 556, '\u00A1': 333, '\u00A2': 556, '\u00A3': 556, '\u00A4': 556, '\u00A5': 556,
    '\u00A6': 280, '\u00A7': 556, '\u00A8': 333, '\u00A9': 737, '\u00AA': 370, '\u00AB': 556,
    '\u00AC': 584, '\u00AE': 737, '\u00AF': 333, '\u00B0': 400, '\u00B1': 584, '\u00B2': 333,
    '\u00B3': 333, '\u00B4': 333, '\u00B5': 611, '\u00B6': 556, '\u00B7': 278, '\u00B8': 333,
    '\u00B9': 333, '\u00BA': 365, '\u00BB': 556, '\u00BC': 834, '\u00BD': 834, '\u00BE': 834,
    '\u00BF': 611, '\u00D7': 584, '\u00F7': 584, '\u2013': 556, '\u2014': 1000, '\u2018': 278,
    '\u2019': 278, '\u201A': 278, '\u201C': 500, '\u201D': 500, '\u201E': 500, '\u2020': 556,
    '\u2021': 556, '\u2022': 350, '\u2026': 1000, '\u2030': 1000, '\u2039': 333, '\u203A': 333,
    '\u2044': 167, '\u2122': 1000, '\u0192': 556, '\u02C6': 333, '\u02DC': 333, '\u25CA': 471,
    fi: 611, fl: 611, ffi: 889, ffl: 889,
  },
  timesRoman: {
    '\u00C6': 889, '\u00E6': 667, '\u0152': 889, '\u0153': 722, '\u00DF': 500, '\u0131': 278,
    '\u00D8': 722, '\u00F8': 500, '\u00D0': 722, '\u00F0': 500, '\u00DE': 556, '\u00FE': 500,
    '\u0141': 611, '\u0142': 278, '\u00EC': 278, '\u00ED': 278, '\u00EE': 278, '\u00EF': 278,
    '\u20AC': 500, '\u00A1': 333, '\u00A2': 500, '\u00A3': 500, '\u00A4': 500, '\u00A5': 500,
    '\u00A6': 200, '\u00A7': 500, '\u00A8': 333, '\u00A9': 760, '\u00AA': 276, '\u00AB': 500,
    '\u00AC': 564, '\u00AE': 760, '\u00AF': 333, '\u00B0': 400, '\u00B1': 549, '\u00B2': 300,
    '\u00B3': 300, '\u00B4': 333, '\u00B5': 576, '\u00B6': 453, '\u00B7': 250, '\u00B8': 333,
    '\u00B9': 300, '\u00BA': 310, '\u00BB': 500, '\u00BC': 750, '\u00BD': 750, '\u00BE': 750,
    '\u00BF': 444, '\u00D7': 564, '\u00F7': 549, '\u2013': 500, '\u2014': 1000, '\u2018': 333,
    '\u2019': 333, '\u201A': 333, '\u201C': 444, '\u201D': 444, '\u201E': 444, '\u2020': 500,
    '\u2021': 500, '\u2022': 350, '\u2026': 1000, '\u2030': 1000, '\u2039': 333, '\u203A': 333,
    '\u2044': 167, '\u2122': 980, '\u0192': 500, '\u02C6': 333, '\u02DC': 333, '\u25CA': 471,
    fi: 556, fl: 556, ffi: 833, ffl: 833,
  },
  timesBold: {
    '\u00C6': 1000, '\u00E6': 722, '\u0152': 1000, '\u0153': 722, '\u00DF': 556, '\u0131': 278,
    '\u00D8': 778, '\u00F8': 500, '\u00D0': 722, '\u00F0': 500, '\u00DE': 611, '\u00FE': 556,
    '\u0141': 667, '\u0142': 278, '\u00EC': 278, '\u00ED': 278, '\u00EE': 278, '\u00EF': 278,
    '\u20AC': 500, '\u00A1': 333, '\u00A2': 500, '\u00A3': 500, '\u00A4': 500, '\u00A5': 500,
    '\u00A6': 220, '\u00A7': 500, '\u00A8': 333, '\u00A9': 747, '\u00AA': 300, '\u00AB': 500,
    '\u00AC': 570, '\u00AE': 747, '\u00AF': 333, '\u00B0': 400, '\u00B1': 570, '\u00B2': 300,
    '\u00B3': 300, '\u00B4': 333, '\u00B5': 556, '\u00B6': 540, '\u00B7': 250, '\u00B8': 333,
    '\u00B9': 300, '\u00BA': 330, '\u00BB': 500, '\u00BC': 750, '\u00BD': 750, '\u00BE': 750,
    '\u00BF': 500, '\u00D7': 570, '\u00F7': 570, '\u2013': 500, '\u2014': 1000, '\u2018': 333,
    '\u2019': 333, '\u201A': 333, '\u201C': 500, '\u201D': 500, '\u201E': 500, '\u2020': 500,
    '\u2021': 500, '\u2022': 350, '\u2026': 1000, '\u2030': 1000, '\u2039': 333, '\u203A': 333,
    '\u2044': 167, '\u2122': 1000, '\u0192': 500, '\u02C6': 333, '\u02DC': 333, '\u25CA': 471,
    fi: 556, fl: 556, ffi: 833, ffl: 833,
  },
  timesItalic: {
    '\u00C6': 889, '\u00E6': 667, '\u0152': 944, '\u0153': 667, '\u00DF': 500, '\u0131': 278,
    '\u00D8': 722, '\u00F8': 500, '\u00D0': 722, '\u00F0': 500, '\u00DE': 611, '\u00FE': 500,
    '\u0141': 556, '\u0142': 278, '\u00EC': 278, '\u00ED': 278, '\u00EE': 278, '\u00EF': 278,
    '\u20AC': 500, '\u00A1': 389, '\u00A2': 500, '\u00A3': 500, '\u00A4': 500, '\u00A5': 500,
    '\u00A6': 275, '\u00A7': 500, '\u00A8': 333, '\u00A9': 760, '\u00AA': 276, '\u00AB': 500,
    '\u00AC': 675, '\u00AE': 760, '\u00AF': 333, '\u00B0': 400, '\u00B1': 675, '\u00B2': 300,
    '\u00B3': 300, '\u00B4': 333, '\u00B5': 500, '\u00B6': 523, '\u00B7': 250, '\u00B8': 333,
    '\u00B9': 300, '\u00BA': 310, '\u00BB': 500, '\u00BC': 750, '\u00BD': 750, '\u00BE': 750,
    '\u00BF': 500, '\u00D7': 675, '\u00F7': 675, '\u2013': 500, '\u2014': 889, '\u2018': 333,
    '\u2019': 333, '\u201A': 333, '\u201C': 556, '\u201D': 556, '\u201E': 556, '\u2020': 500,
    '\u2021': 500, '\u2022': 350, '\u2026': 889, '\u2030': 1000, '\u2039': 333, '\u203A': 333,
    '\u2044': 167, '\u2122': 980, '\u0192': 500, '\u02C6': 333, '\u02DC': 333, '\u25CA': 471,
    fi: 500, fl: 500, ffi: 778, ffl: 778,
  },
  timesBoldItalic: {
    '\u00C6': 944, '\u00E6': 722, '\u0152': 944, '\u0153': 722, '\u00DF': 500, '\u0131': 278,
    '\u00D8': 722, '\u00F8': 500, '\u00D0': 722, '\u00F0': 500, '\u00DE': 611, '\u00FE': 500,
    '\u0141': 611, '\u0142': 278, '\u00EC': 278, '\u00ED': 278, '\u00EE': 278, '\u00EF': 278,
    '\u20AC': 500, '\u00A1': 389, '\u00A2': 500, '\u00A3': 500, '\u00A4': 500, '\u00A5': 500,
    '\u00A6': 220, '\u00A7': 500, '\u00A8': 333, '\u00A9': 747, '\u00AA': 266, '\u00AB': 500,
    '\u00AC': 606, '\u00AE': 747, '\u00AF': 333, '\u00B0': 400, '\u00B1': 570, '\u00B2': 300,
    '\u00B3': 300, '\u00B4': 333, '\u00B5': 556, '\u00B6': 500, '\u00B7': 250, '\u00B8': 333,
    '\u00B9': 300, '\u00BA': 300, '\u00BB': 500, '\u00BC': 750, '\u00BD': 750, '\u00BE': 750,
    '\u00BF': 500, '\u00D7': 570, '\u00F7': 570, '\u2013': 500, '\u2014': 1000, '\u2018': 333,
    '\u2019': 333, '\u201A': 333, '\u201C': 556, '\u201D': 556, '\u201E': 500, '\u2020': 500,
    '\u2021': 500, '\u2022': 350, '\u2026': 1000, '\u2030': 1000, '\u2039': 333, '\u203A': 333,
    '\u2044': 167, '\u2122': 1000, '\u0192': 500, '\u02C6': 333, '\u02DC': 333, '\u25CA': 471,
    fi: 556, fl: 556, ffi: 833, ffl: 833,
  },
};

function selectStd14Family(baseFont) {
  const f = String(baseFont || '').replace(/^[A-Z]{6}\+/, '').toLowerCase();
  if (/times/.test(f)) {
    const bold = /bold/.test(f);
    const italic = /italic|oblique/.test(f);
    if (bold && italic) return 'timesBoldItalic';
    if (bold) return 'timesBold';
    if (italic) return 'timesItalic';
    return 'timesRoman';
  }
  if (/helvetica|arial|nimbus.*sans/.test(f)) {
    if (/bold/.test(f)) return 'helveticaBold';
    return 'helvetica';
  }
  return null;
}

function parseFontWidths(fontBody, objects) {
  const baseFontMatch = fontBody.match(/\/BaseFont\s*\/([^\s/<>\[\]()%{}]+)/);
  const baseFont = baseFontMatch ? decodePdfName(baseFontMatch[1]) : '';
  let isMonospace = MONOSPACE_FONT_RE.test(baseFont);
  const std14Family = selectStd14Family(baseFont);
  const std14Widths = std14Family ? STD14_WIDTHS[std14Family] : null;
  const std14ExtWidths = std14Family ? STD14_EXT_WIDTHS[std14Family] : null;

  let firstChar = 0;
  const fcMatch = fontBody.match(/\/FirstChar\s+(\d+)/);
  if (fcMatch) firstChar = parseInt(fcMatch[1], 10);

  let defaultWidth = isMonospace ? 600 : null;
  const dwMatch = fontBody.match(/\/DW\s+(\d+(?:\.\d+)?)/);
  if (dwMatch) defaultWidth = Number(dwMatch[1]);

  // Check Type0 /DescendantFonts for /DW and /BaseFont
  const descMatch = fontBody.match(/\/DescendantFonts\s*\[\s*(\d+)\s+\d+\s+R/);
  if (descMatch) {
    const descBody = objects.get(Number(descMatch[1])) || '';
    const descDw = descBody.match(/\/DW\s+(\d+(?:\.\d+)?)/);
    if (descDw && defaultWidth === null) defaultWidth = Number(descDw[1]);
    const descBf = descBody.match(/\/BaseFont\s*\/([^\s/<>\[\]()%{}]+)/);
    if (descBf && MONOSPACE_FONT_RE.test(decodePdfName(descBf[1]))) isMonospace = true;
  }

  // Check /FontDescriptor for /Flags (bit 1 = FixedPitch) and /MissingWidth
  const fdRef = fontBody.match(/\/FontDescriptor\s+(\d+)\s+\d+\s+R/);
  if (fdRef) {
    const fdBody = objects.get(Number(fdRef[1])) || '';
    const flagsM = fdBody.match(/\/Flags\s+(\d+)/);
    if (flagsM && (parseInt(flagsM[1], 10) & 1) === 1) isMonospace = true;
    const mwM = fdBody.match(/\/MissingWidth\s+(\d+(?:\.\d+)?)/);
    if (mwM && Number(mwM[1]) > 0 && defaultWidth === null) defaultWidth = Number(mwM[1]);
  }

  let widthsArrText = null;
  const inlineW = fontBody.match(/\/Widths\s*\[([\s\S]*?)\]/);
  if (inlineW) {
    widthsArrText = inlineW[1];
  } else {
    const refW = fontBody.match(/\/Widths\s+(\d+)\s+\d+\s+R/);
    if (refW) {
      const refBody = objects.get(Number(refW[1])) || '';
      const arrM = refBody.match(/\[([\s\S]*?)\]/);
      if (arrM) widthsArrText = arrM[1];
    }
  }

  let widthsMap = null;
  if (widthsArrText) {
    const nums = widthsArrText.match(/[+-]?(?:\d+\.?\d*|\.\d+)/g);
    if (nums && nums.length > 0) {
      widthsMap = new Map();
      for (let i = 0; i < nums.length; i++) {
        const w = Number(nums[i]);
        if (Number.isFinite(w)) widthsMap.set(firstChar + i, w);
      }
    }
  }

  return { baseFont, isMonospace, std14Widths, std14ExtWidths, widthsMap, defaultWidth };
}

function extractTextFromPdfContent(content, fontCmaps = null, fallbackCmap = null, xobjCtx = null) {
  const cleanedContent = stripPdfComments(content);
  const tokens = tokenizePdfContent(cleanedContent);
  const pieces = [];
  let activeFontName = null;
  let activeFontSize = 12;
  let horizScale = 100; // Tz (percentage, default 100)
  let charSpacing = 0;  // Tc (unscaled text-space units)
  let wordSpacing = 0;  // Tw (unscaled text-space units, added on 0x20)
  let textLeading = 0;  // TL (unscaled text-space units)
  const gsStack = [];
  let inText = false;
  let lineX = 0;
  let lineY = 0;
  let textX = null;
  let textY = null;
  let textScaleX = 1;
  let textScaleY = 1;
  let pendingTjAdjust = 0;
  let inArray = false;
  let arrayItems = [];
  let lineParts = [];
  const operands = [];

  const hasExplicitFontTable = Boolean(fontCmaps && fontCmaps.size > 0);
  const resolveActiveFont = () => {
    if (hasExplicitFontTable) {
      if (activeFontName && fontCmaps.has(activeFontName)) {
        return fontCmaps.get(activeFontName);
      }
      return null;
    }
    return fallbackCmap;
  };

  const flushTextBlock = () => {
    if (lineParts.length === 0) return;
    const joined = lineParts.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (joined) pieces.push(joined);
    lineParts = [];
  };

  const lastPartEndsWithSpace = () => {
    if (lineParts.length === 0) return true;
    const last = lineParts[lineParts.length - 1];
    return !last || /\s$/.test(last);
  };

  const widthForDecodedChar = (ch, stdTable, extTable) => {
    if (!ch) return 556;
    if (ch === '\u00A0') return stdTable[0];
    if (ch === '\u00AD') return stdTable[45 - 32];
    if (ch === '\u02D8' || ch === '\u02D9' || ch === '\u02DA' || ch === '\u02DD' || ch === '\u02DB' || ch === '\u02C7') return 333;
    if (extTable && Object.prototype.hasOwnProperty.call(extTable, ch)) return extTable[ch];
    if (Object.prototype.hasOwnProperty.call(STD14_EXT_WIDTHS.helvetica, ch)) return STD14_EXT_WIDTHS.helvetica[ch];
    const cp = ch.charCodeAt(0);
    if (cp >= 32 && cp <= 126) return stdTable[cp - 32];
    if (cp >= 0x1100) return 1000;
    const base = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (base && base.length >= 1) {
      const bc = base.charCodeAt(0);
      if (bc >= 32 && bc <= 126) return stdTable[bc - 32];
    }
    return 556;
  };

  const getGlyphWidth1000 = (rawCode, fontInfo) => {
    if (fontInfo && fontInfo.widthsMap && fontInfo.widthsMap.has(rawCode)) {
      return fontInfo.widthsMap.get(rawCode);
    }
    if (fontInfo && fontInfo.isMonospace) {
      return fontInfo.defaultWidth || 600;
    }
    const stdTable = (fontInfo && fontInfo.std14Widths) || STD14_WIDTHS.helvetica;
    const extTable = (fontInfo && fontInfo.std14ExtWidths) || STD14_EXT_WIDTHS.helvetica;
    if (fontInfo && fontInfo.encodingDiffs && fontInfo.encodingDiffs.has(rawCode)) {
      return widthForDecodedChar(fontInfo.encodingDiffs.get(rawCode), stdTable, extTable);
    }
    if (fontInfo && fontInfo.map && fontInfo.keyLens && fontInfo.keyLens.length > 0) {
      const key = rawCode.toString(16).toUpperCase().padStart(fontInfo.keyLens[0], '0');
      const mapped = fontInfo.map.get(key);
      if (mapped) return widthForDecodedChar(mapped, stdTable, extTable);
    }
    const baseEnc = (fontInfo && fontInfo.baseEncoding) || 'standard';
    if (baseEnc === 'zapfdingbats') {
      if (Object.prototype.hasOwnProperty.call(ZAPFDINGBATS_WIDTHS, rawCode)) return ZAPFDINGBATS_WIDTHS[rawCode];
      return 788;
    }
    if (baseEnc === 'symbol') {
      if (Object.prototype.hasOwnProperty.call(SYMBOL_WIDTHS, rawCode)) return SYMBOL_WIDTHS[rawCode];
      return 556;
    }
    if (baseEnc === 'standard' && (rawCode === 0x27 || rawCode === 0x60)) {
      const decodedCh = decodeSingleByteByEncoding(rawCode, baseEnc);
      if (decodedCh) return widthForDecodedChar(decodedCh, stdTable, extTable);
    }
    if (rawCode >= 32 && rawCode <= 126) {
      return stdTable[rawCode - 32];
    }
    if (rawCode >= 0x80 && rawCode <= 0xFF) {
      const decodedCh = decodeSingleByteByEncoding(rawCode, baseEnc);
      if (decodedCh) return widthForDecodedChar(decodedCh, stdTable, extTable);
    }
    if (fontInfo && fontInfo.defaultWidth) return fontInfo.defaultWidth;
    return rawCode > 0xFF ? 1000 : 556;
  };

  // Advance cursor strictly per RAW GLYPH CODE (not decoded Unicode length) so ligatures (fi/fl/ffi) never double-count width
  const computeGlyphAdvance = (rawCodes, fontInfo) => {
    if (!rawCodes || rawCodes.length === 0) return 0;
    const th = horizScale / 100;
    const sx = textScaleX;
    let total = 0;
    for (let i = 0; i < rawCodes.length; i++) {
      const code = rawCodes[i];
      const w0 = getGlyphWidth1000(code, fontInfo);
      const tw = code === 0x20 ? wordSpacing : 0;
      total += ((w0 / 1000) * activeFontSize + charSpacing + tw) * th * sx;
    }
    return total;
  };

  const emitTokenString = (tok) => {
    const fontInfo = resolveActiveFont();
    let decoded = '';
    let rawCodes = null;
    if (tok.type === 'literal') {
      const rawBytes = decodePdfLiteralBytes(tok.value);
      const byteStep = fontInfo && fontInfo.keyLens && fontInfo.keyLens.length > 0 ? Math.max(1, fontInfo.keyLens[0] / 2) : 1;
      if (byteStep === 2 && rawBytes.length % 2 === 0) {
        rawCodes = [];
        for (let i = 0; i < rawBytes.length; i += 2) {
          rawCodes.push((rawBytes[i] << 8) | rawBytes[i + 1]);
        }
      } else {
        rawCodes = [...rawBytes];
      }
      const baseEnc = (fontInfo && fontInfo.baseEncoding) || 'standard';
      decoded = decodePdfLiteral(
        tok.value,
        fontInfo ? fontInfo.map : null,
        fontInfo ? fontInfo.keyLens : null,
        fontInfo ? fontInfo.encodingDiffs : null,
        baseEnc
      );
    } else if (tok.type === 'hex') {
      const cleanHex = String(tok.value || '').replace(/\s+/g, '');
      const step = fontInfo && fontInfo.keyLens && fontInfo.keyLens.length > 0 ? fontInfo.keyLens[0] : 2;
      if (cleanHex.length > 0 && cleanHex.length % step === 0) {
        rawCodes = [];
        for (let i = 0; i < cleanHex.length; i += step) {
          rawCodes.push(parseInt(cleanHex.slice(i, i + step), 16));
        }
      }
      const baseEnc = (fontInfo && fontInfo.baseEncoding) || 'standard';
      decoded = decodePdfHex(
        tok.value,
        fontInfo ? fontInfo.map : null,
        fontInfo ? fontInfo.keyLens : null,
        fontInfo ? fontInfo.encodingDiffs : null,
        baseEnc
      );
    }
    if (!decoded) return;

    const th = horizScale / 100;
    if (pendingTjAdjust <= -180 && !lastPartEndsWithSpace() && !/^\s/.test(decoded)) {
      lineParts.push(' ');
    }
    if (textX === null) textX = lineX;
    textX += (-pendingTjAdjust / 1000) * activeFontSize * th * textScaleX + computeGlyphAdvance(rawCodes, fontInfo);
    pendingTjAdjust = 0;
    lineParts.push(decoded);
  };

  for (const tok of tokens) {
    if (tok.type === 'punct' && tok.value === '[') {
      inArray = true;
      arrayItems = [];
      continue;
    }
    if (tok.type === 'punct' && tok.value === ']') {
      if (inArray) {
        operands.push({ type: 'array', value: arrayItems });
        inArray = false;
        arrayItems = [];
      }
      continue;
    }
    if (inArray) {
      if (tok.type === 'literal' || tok.type === 'hex') {
        arrayItems.push(tok);
      } else if (tok.type === 'word' && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok.value)) {
        arrayItems.push({ type: 'number', value: Number(tok.value) });
      }
      continue;
    }
    if (tok.type !== 'word') {
      operands.push(tok);
      if (operands.length > 8) operands.shift();
      continue;
    }

    const op = tok.value;
    if (op === 'q') {
      gsStack.push({
        font: activeFontName,
        fontSize: activeFontSize,
        horizScale,
        charSpacing,
        wordSpacing,
        textLeading,
      });
      operands.length = 0;
    } else if (op === 'Q') {
      if (gsStack.length > 0) {
        const prev = gsStack.pop();
        activeFontName = prev.font;
        activeFontSize = prev.fontSize;
        horizScale = prev.horizScale;
        charSpacing = prev.charSpacing;
        wordSpacing = prev.wordSpacing;
        textLeading = prev.textLeading;
      }
      operands.length = 0;
    } else if (op === 'Tz') {
      const v = operands.length >= 1 ? Number(operands[operands.length - 1].value) : NaN;
      if (Number.isFinite(v) && v > 0) horizScale = v;
      operands.length = 0;
    } else if (op === 'Tc') {
      const v = operands.length >= 1 ? Number(operands[operands.length - 1].value) : NaN;
      if (Number.isFinite(v)) charSpacing = v;
      operands.length = 0;
    } else if (op === 'Tw') {
      const v = operands.length >= 1 ? Number(operands[operands.length - 1].value) : NaN;
      if (Number.isFinite(v)) wordSpacing = v;
      operands.length = 0;
    } else if (op === 'TL') {
      const v = operands.length >= 1 ? Number(operands[operands.length - 1].value) : NaN;
      if (Number.isFinite(v)) textLeading = v;
      operands.length = 0;
    } else if (op === 'BT') {
      inText = true;
      lineX = 0;
      lineY = 0;
      textX = null;
      textY = null;
      textScaleX = 1;
      textScaleY = 1;
      pendingTjAdjust = 0;
      lineParts = [];
      operands.length = 0;
    } else if (op === 'ET') {
      flushTextBlock();
      inText = false;
      textX = null;
      textY = null;
      pendingTjAdjust = 0;
      operands.length = 0;
    } else if (op === 'Do') {
      const nameTok = operands[operands.length - 1];
      if (nameTok && nameTok.type === 'name' && xobjCtx && typeof xobjCtx.invoke === 'function') {
        const formText = xobjCtx.invoke(nameTok.value, fontCmaps);
        if (formText) {
          if (inText) lineParts.push(formText);
          else pieces.push(formText);
        }
      }
      operands.length = 0;
    } else if (op === 'Tf') {
      const sizeTok = operands[operands.length - 1];
      if (sizeTok && sizeTok.type === 'number') {
        const sz = Number(sizeTok.value);
        if (Number.isFinite(sz) && sz > 0) activeFontSize = sz;
      }
      const nameTok = operands.length >= 2 && operands[operands.length - 2].type === 'name'
        ? operands[operands.length - 2]
        : operands.findLast ? operands.findLast((t) => t.type === 'name') : null;
      if (nameTok) activeFontName = nameTok.value;
      operands.length = 0;
    } else if (inText && (op === 'Tj' || op === "'" || op === '"')) {
      if (op === '"' && operands.length >= 3) {
        const aw = Number(operands[operands.length - 3].value);
        const ac = Number(operands[operands.length - 2].value);
        if (Number.isFinite(aw)) wordSpacing = aw;
        if (Number.isFinite(ac)) charSpacing = ac;
      }
      if ((op === "'" || op === '"') && lineParts.length > 0) {
        lineParts.push('\n');
        lineY -= textLeading * textScaleY;
        textX = lineX;
        textY = lineY;
        pendingTjAdjust = 0;
      }
      const strTok = operands[operands.length - 1];
      if (strTok && (strTok.type === 'literal' || strTok.type === 'hex')) {
        emitTokenString(strTok);
      }
      operands.length = 0;
    } else if (inText && op === 'TJ') {
      const arrTok = operands[operands.length - 1];
      if (arrTok && arrTok.type === 'array') {
        for (const item of arrTok.value) {
          if (item.type === 'number') {
            pendingTjAdjust += item.value;
          } else {
            emitTokenString(item);
          }
        }
      }
      operands.length = 0;
    } else if (inText && op === 'Tm') {
      if (operands.length >= 6) {
        const a = Number(operands[operands.length - 6].value);
        const b = Number(operands[operands.length - 5].value);
        const c = Number(operands[operands.length - 4].value);
        const d = Number(operands[operands.length - 3].value);
        const newX = Number(operands[operands.length - 2].value);
        const newY = Number(operands[operands.length - 1].value);
        const sx = Number.isFinite(a) && Number.isFinite(b) ? (Math.hypot(a, b) || 1) : 1;
        const sy = Number.isFinite(c) && Number.isFinite(d) ? (Math.hypot(c, d) || 1) : 1;
        const effFontY = activeFontSize * sy;
        const effFontX = activeFontSize * (horizScale / 100) * sx;
        // 0.25 em vertical threshold: splits 5pt lines at 12pt font AND 1.4pt lines at 1pt font
        const lineBreakThreshold = Math.max(0.2, effFontY * 0.25);
        // 0.22 em horizontal gap threshold using exact font widths & Tz scale
        const wordGapThreshold = Math.max(0.15, effFontX * 0.22);

        if (Number.isFinite(newY)) {
          if (textY !== null && Math.abs(newY - textY) > lineBreakThreshold && lineParts.length > 0) {
            lineParts.push('\n');
          } else if (
            textY !== null &&
            textX !== null &&
            Number.isFinite(newX) &&
            (newX - textX) >= wordGapThreshold &&
            !lastPartEndsWithSpace()
          ) {
            lineParts.push(' ');
          }
          lineY = newY;
          textY = newY;
        }
        if (Number.isFinite(newX)) {
          lineX = newX;
          textX = newX;
        }
        textScaleX = sx;
        textScaleY = sy;
        pendingTjAdjust = 0;
      }
      operands.length = 0;
    } else if (inText && (op === 'Td' || op === 'TD')) {
      const tx = operands.length >= 2 ? Number(operands[operands.length - 2].value) : NaN;
      const ty = operands.length >= 1 ? Number(operands[operands.length - 1].value) : NaN;
      if (op === 'TD' && Number.isFinite(ty)) textLeading = -ty;
      const effFontY = activeFontSize * textScaleY;
      const effFontX = activeFontSize * (horizScale / 100) * textScaleX;
      const lineBreakThreshold = Math.max(0.2, effFontY * 0.25);
      const wordGapThreshold = Math.max(0.15, effFontX * 0.22);

      const newLineX = lineX + (Number.isFinite(tx) ? tx * textScaleX : 0);
      const newLineY = lineY + (Number.isFinite(ty) ? ty * textScaleY : 0);

      if (Number.isFinite(ty) && Math.abs(ty * textScaleY) > lineBreakThreshold) {
        if (lineParts.length > 0) lineParts.push('\n');
      } else if (textX !== null && (newLineX - textX) >= wordGapThreshold && !lastPartEndsWithSpace()) {
        lineParts.push(' ');
      }
      lineX = newLineX;
      lineY = newLineY;
      textX = newLineX;
      textY = newLineY;
      pendingTjAdjust = 0;
      operands.length = 0;
    } else if (inText && op === 'T*') {
      if (lineParts.length > 0) lineParts.push('\n');
      lineY -= textLeading * textScaleY;
      textX = lineX;
      textY = lineY;
      pendingTjAdjust = 0;
      operands.length = 0;
    } else if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(op)) {
      operands.push({ type: 'number', value: op });
      if (operands.length > 8) operands.shift();
    } else {
      operands.length = 0;
    }
  }
  flushTextBlock();
  return pieces.join('\n');
}

/**
 * Extract a PDF object's stream dictionary and exact binary payload per ISO 32000-1 §7.3.8.1:
 * - Accepts \r\n, \n, or \r after `stream`
 * - Uses `/Length` (direct integer or indirect object ref) first so Ghostscript-style streams
 *   where `endstream` immediately follows compressed bytes with no preceding EOL are sliced losslessly
 * - Falls back to `endstream` scan with optional single trailing EOL stripping when `/Length` is absent
 */
function extractPdfObjectStream(body, objects = null) {
  if (!body) return null;
  const startMatch = body.match(/\bstream(?:\r\n|\n|\r)/);
  if (!startMatch) return null;
  const dictPart = body.slice(0, startMatch.index);
  const dataStart = startMatch.index + startMatch[0].length;

  let declaredLen = null;
  const directLen = dictPart.match(/\/Length\s+(\d+)(?!\s+\d+\s+R\b)/);
  if (directLen) {
    declaredLen = parseInt(directLen[1], 10);
  } else if (objects) {
    const indirectLen = dictPart.match(/\/Length\s+(\d+)\s+\d+\s+R\b/);
    if (indirectLen) {
      const refBody = objects.get(Number(indirectLen[1]));
      const numM = refBody && refBody.match(/^\s*(\d+)\s*$/);
      if (numM) declaredLen = parseInt(numM[1], 10);
    }
  }

  if (declaredLen !== null && Number.isFinite(declaredLen) && declaredLen >= 0 && dataStart + declaredLen <= body.length) {
    const afterSlice = body.slice(dataStart + declaredLen, dataStart + declaredLen + 32);
    if (/^(?:\r\n|\n|\r)?\s*endstream\b/.test(afterSlice)) {
      return { dictPart, rawStream: body.slice(dataStart, dataStart + declaredLen) };
    }
  }

  const endIdx = body.lastIndexOf('endstream');
  if (endIdx < dataStart) return null;
  let dataEnd = endIdx;
  if (dataEnd >= dataStart + 2 && body[dataEnd - 2] === '\r' && body[dataEnd - 1] === '\n') {
    dataEnd -= 2;
  } else if (dataEnd >= dataStart + 1 && (body[dataEnd - 1] === '\n' || body[dataEnd - 1] === '\r')) {
    dataEnd -= 1;
  }
  return { dictPart, rawStream: body.slice(dataStart, dataEnd) };
}

function parsePdfObjects(latin, meta = null) {
  const objects = new Map();
  const objByteRanges = meta ? new Map() : null;
  const objRegex = /(\d+)\s+\d+\s+obj\b([\s\S]*?)endobj/g;
  let m;
  while ((m = objRegex.exec(latin)) !== null) {
    const id = Number(m[1]);
    objects.set(id, m[2]);
    if (objByteRanges) objByteRanges.set(id, [m.index, m.index + m[0].length]);
  }
  if (meta) meta.objByteRanges = objByteRanges;

  const topLevelIds = new Set(objects.keys());
  // Unpack PDF 1.5+ compressed object streams (/Type /ObjStm) so Page Trees, Pages, Fonts, and Resources
  // stored inside ObjStm are visible to both the builtin engine and the Poppler page-status inspector.
  const objStmEntries = [];
  for (const [objId, body] of objects.entries()) {
    const extracted = extractPdfObjectStream(body, objects);
    if (!extracted) continue;
    if (/\/Type\s*\/ObjStm\b/.test(extracted.dictPart)) {
      objStmEntries.push({ objId, dictPart: extracted.dictPart, rawStream: extracted.rawStream });
    }
  }

  if (meta) {
    meta.hasObjStm = objStmEntries.length > 0;
    meta.objStmFailed = false;
    meta.objStmError = null;
  }

  for (const entry of objStmEntries) {
    const nMatch = entry.dictPart.match(/\/N\s+(\d+)/);
    const firstMatch = entry.dictPart.match(/\/First\s+(\d+)/);
    const count = nMatch ? parseInt(nMatch[1], 10) : 0;
    const first = firstMatch ? parseInt(firstMatch[1], 10) : -1;
    const predMatch = entry.dictPart.match(/\/Predictor\s+(\d+)/);
    if (predMatch && Number(predMatch[1]) > 1) {
      if (meta) {
        meta.objStmFailed = true;
        meta.objStmError = `pdf-compressed-objstm:Predictor-${predMatch[1]}`;
      }
      continue;
    }
    let decodeErr = null;
    const filters = parsePdfStreamFilters(entry.dictPart, objects);
    const decoded = filters.length > 0
      ? decodePdfStreamWithFilters(entry.rawStream, filters, (r) => { if (!decodeErr) decodeErr = r; }, MAX_INFLATE_BYTES)
      : entry.rawStream;
    if (!decoded || decodeErr || count <= 0 || first < 0 || first > decoded.length) {
      if (meta) {
        meta.objStmFailed = true;
        meta.objStmError = decodeErr || 'pdf-compressed-objstm';
      }
      continue;
    }
    const headerNums = decoded.slice(0, first).match(/\d+/g);
    if (!headerNums || headerNums.length < count * 2) {
      if (meta) {
        meta.objStmFailed = true;
        meta.objStmError = 'pdf-compressed-objstm';
      }
      continue;
    }
    for (let k = 0; k < count; k++) {
      const objNum = parseInt(headerNums[2 * k], 10);
      const relOff = parseInt(headerNums[2 * k + 1], 10);
      const nextRelOff = k + 1 < count ? parseInt(headerNums[2 * (k + 1) + 1], 10) : (decoded.length - first);
      const start = first + relOff;
      const end = first + nextRelOff;
      if (Number.isFinite(objNum) && start >= first && end >= start && end <= decoded.length) {
        if (!topLevelIds.has(objNum)) {
          objects.set(objNum, decoded.slice(start, end));
        }
      }
    }
  }
  return objects;
}

function extractPdfText(buf, state = null) {
  if (!Buffer.isBuffer(buf) || !buf.subarray(0, 8).toString('latin1').includes('%PDF')) {
    return '';
  }
  const maxPageStreams = (state && Number.isFinite(state.maxPageStreams) && state.maxPageStreams > 0)
    ? state.maxPageStreams
    : 100000;
  const maxPageBytes = (state && Number.isFinite(state.maxPageBytes) && state.maxPageBytes > 0)
    ? state.maxPageBytes
    : MAX_TOTAL_ZIP_BYTES;
  const maxInflateBytes = (state && Number.isFinite(state.maxInflateBytes) && state.maxInflateBytes > 0)
    ? state.maxInflateBytes
    : MAX_INFLATE_BYTES;
  const markTruncated = (reason) => {
    if (!state) return;
    state.truncated = true;
    if (reason && Array.isArray(state.warnings) && !state.warnings.includes(reason)) {
      state.warnings.push(reason);
    }
  };
  const latin = buf.toString('latin1');
  const objMeta = { hasObjStm: false, objStmFailed: false, objStmError: null };
  const objects = parsePdfObjects(latin, objMeta);

  // 1. Parse each ToUnicode CMap object individually by object ID so different fonts never collide
  const cmapByObjId = new Map();
  const mergedMap = new Map();
  const mergedKeyLens = new Set();
  const allDecodedStreams = new Map();
  const decodedContentStreams = [];
  let totalInflated = 0;
  const imageObjIds = new Set();
  const streamErrors = new Map();
  let hasObjStm = objMeta.hasObjStm;
  const hasEncrypt = /\/Encrypt\b/.test(latin);
  if (objMeta.objStmFailed) {
    markTruncated(objMeta.objStmError || 'pdf-compressed-objstm');
  }

  for (const [objId, body] of objects.entries()) {
    const extracted = extractPdfObjectStream(body, objects);
    if (!extracted) continue;
    const { dictPart, rawStream } = extracted;
    // Skip embedded raster Image and XRef streams before decoding so large images never trigger false warnings
    if (/\/Subtype\s*\/Image\b/.test(dictPart)) {
      imageObjIds.add(objId);
      continue;
    }
    if (/\/Type\s*\/XRef\b/.test(dictPart)) continue;
    if (/\/Type\s*\/ObjStm\b/.test(dictPart)) {
      hasObjStm = true;
      continue;
    }
    if (totalInflated >= MAX_TOTAL_ZIP_BYTES) {
      markTruncated('pdf-inflate-limit');
      streamErrors.set(objId, 'pdf-inflate-limit');
      continue;
    }
    const filters = parsePdfStreamFilters(dictPart, objects);
    const predMatch = dictPart.match(/\/Predictor\s+(\d+)/);
    if (predMatch && Number(predMatch[1]) > 1) {
      const reason = `pdf-unsupported-filter:Predictor-${predMatch[1]}`;
      markTruncated(reason);
      streamErrors.set(objId, reason);
      continue;
    }
    let streamFailed = false;
    const onStreamErr = (reason) => {
      streamFailed = true;
      markTruncated(reason);
      if (!streamErrors.has(objId)) streamErrors.set(objId, reason);
    };
    const decoded = filters.length > 0
      ? decodePdfStreamWithFilters(rawStream, filters, onStreamErr, maxInflateBytes)
      : rawStream;
    if (streamFailed) continue;
    totalInflated += decoded.length;

    // Identify true CMap streams (begincmap + bfchar/bfrange), while ALWAYS keeping non-Image streams
    // (including valid 0-length streams) in allDecodedStreams so normal blank pages stay 'empty', not 'failed'.
    const isRealCmap = /\bbegincmap\b/.test(decoded) && (decoded.includes('beginbfchar') || decoded.includes('beginbfrange'));
    if (isRealCmap) {
      const map = new Map();
      const lens = new Set();
      parseToUnicodeCMap(decoded, map, lens);
      const keyLens = [...lens].sort((a, b) => b - a);
      cmapByObjId.set(objId, { map, keyLens });
      for (const [k, v] of map.entries()) mergedMap.set(k, v);
      for (const l of lens) mergedKeyLens.add(l);
    }
    if (!/\/Subtype\s*\/Image\b/.test(dictPart)) {
      allDecodedStreams.set(objId, { objId, text: decoded });
    }
    if (!isRealCmap && (decoded.includes('BT') || /\bDo\b/.test(decoded))) {
      decodedContentStreams.push({ objId, text: decoded });
    }
  }

  // 2. Map Font object ID -> { map, keyLens, encodingDiffs, baseFont, isMonospace, widthsMap, defaultWidth }
  const fontObjToInfo = new Map();
  for (const [objId, body] of objects.entries()) {
    const isFontObj = /\/Type\s*\/Font\b/.test(body) || /\/ToUnicode\b/.test(body) || /\/BaseFont\b/.test(body);
    if (!isFontObj) continue;

    const tu = body.match(/\/ToUnicode\s+(\d+)\s+\d+\s+R/);
    const cmapObj = tu ? cmapByObjId.get(Number(tu[1])) || null : null;

    let encodingDiffs = parseEncodingDifferences(body);
    let encTextForBase = body;
    if (!encodingDiffs) {
      const encRef = body.match(/\/Encoding\s+(\d+)\s+\d+\s+R/);
      if (encRef) {
        const encBody = objects.get(Number(encRef[1]));
        if (encBody) {
          encodingDiffs = parseEncodingDifferences(encBody);
          encTextForBase = encBody;
        }
      }
    }

    const metrics = parseFontWidths(body, objects);
    let baseEncoding = /\/Subtype\s*\/TrueType\b/.test(body) ? 'winansi' : 'standard';
    if (/\/(?:BaseEncoding|Encoding)\s*\/MacRomanEncoding\b/.test(encTextForBase)) {
      baseEncoding = 'macroman';
    } else if (/\/(?:BaseEncoding|Encoding)\s*\/WinAnsiEncoding\b/.test(encTextForBase)) {
      baseEncoding = 'winansi';
    } else if (/\/(?:BaseEncoding|Encoding)\s*\/StandardEncoding\b/.test(encTextForBase)) {
      baseEncoding = 'standard';
    } else if (/(?:^|\+)symbol$/i.test(metrics.baseFont)) {
      baseEncoding = 'symbol';
    } else if (/(?:^|\+)zapfdingbats$/i.test(metrics.baseFont)) {
      baseEncoding = 'zapfdingbats';
    }

    fontObjToInfo.set(objId, {
      map: cmapObj ? cmapObj.map : null,
      keyLens: cmapObj ? cmapObj.keyLens : null,
      encodingDiffs: encodingDiffs || null,
      baseEncoding,
      ...metrics,
    });
  }

  // 3. Map Resource Font aliases (/F1, ...) and XObject aliases (/Fm1 -> objId) per Page / Form XObject
  const globalFontAliasToCmap = new Map();
  const globalXObjAliasToId = new Map();
  const objFontMaps = new Map();
  const objXObjMaps = new Map();

  const extractFontDictBindings = (dictStr, targetMap) => {
    const pairRe = /\/([^\s/<>\[\]()%{}]+)\s+(\d+)\s+\d+\s+R/g;
    let pm;
    while ((pm = pairRe.exec(dictStr)) !== null) {
      const fontObjId = Number(pm[2]);
      const fontInfo = fontObjToInfo.get(fontObjId) || null;
      targetMap.set(decodePdfName(pm[1]), fontInfo);
    }
  };
  const extractXObjDictBindings = (dictStr, targetMap) => {
    const pairRe = /\/([^\s/<>\[\]()%{}]+)\s+(\d+)\s+\d+\s+R/g;
    let pm;
    while ((pm = pairRe.exec(dictStr)) !== null) {
      targetMap.set(decodePdfName(pm[1]), Number(pm[2]));
    }
  };
  const collectResourcesFromBody = (bodyStr, fontTarget, xobjTarget) => {
    const inspectDict = (str) => {
      const inlineFont = str.match(/\/Font\s*<<([\s\S]*?)>>/);
      if (inlineFont) extractFontDictBindings(inlineFont[1], fontTarget);
      const indirectFont = str.match(/\/Font\s+(\d+)\s+\d+\s+R/);
      if (indirectFont) {
        const refBody = objects.get(Number(indirectFont[1]));
        if (refBody) extractFontDictBindings(refBody, fontTarget);
      }
      const inlineXObj = str.match(/\/XObject\s*<<([\s\S]*?)>>/);
      if (inlineXObj) extractXObjDictBindings(inlineXObj[1], xobjTarget);
      const indirectXObj = str.match(/\/XObject\s+(\d+)\s+\d+\s+R/);
      if (indirectXObj) {
        const refBody = objects.get(Number(indirectXObj[1]));
        if (refBody) extractXObjDictBindings(refBody, xobjTarget);
      }
    };
    inspectDict(bodyStr);
    const indirectRes = bodyStr.match(/\/Resources\s+(\d+)\s+\d+\s+R/);
    if (indirectRes) {
      const resBody = objects.get(Number(indirectRes[1]));
      if (resBody) inspectDict(resBody);
    }
  };

  const streamByObjId = allDecodedStreams;

  // Resolve /Contents whether it is a direct stream ref, inline array, or indirect array object.
  // Use an active ancestor stack (not a global seen set) so a page can legitimately reuse the same stream
  // multiple times in order while still breaking indirect array cycles.
  const resolveContentsStreamIds = (bodyStr) => {
    const ids = [];
    const activeStack = new Set();
    let resolveErr = null;
    const noteErr = (r) => {
      if (!resolveErr) resolveErr = r;
      markTruncated(r);
    };
    const expandRef = (refId, depth = 0) => {
      if (!Number.isFinite(refId) || activeStack.has(refId)) return;
      if (depth > 16) {
        noteErr('pdf-contents-depth-limit');
        return;
      }
      if (ids.length >= maxPageStreams) {
        noteErr('pdf-contents-stream-limit');
        return;
      }
      if (streamByObjId.has(refId) || streamErrors.has(refId)) {
        ids.push(refId);
        return;
      }
      const refBody = objects.get(refId);
      if (!refBody) {
        noteErr('pdf-contents-uninspectable');
        return;
      }
      const arrMatch = refBody.match(/^\s*\[([\s\S]*?)\]\s*$/);
      if (arrMatch) {
        // Valid indirect array (even if empty `[]`) is not an error
        activeStack.add(refId);
        try {
          for (const rm of arrMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
            if (ids.length >= maxPageStreams) {
              noteErr('pdf-contents-stream-limit');
              break;
            }
            expandRef(Number(rm[1]), depth + 1);
          }
        } finally {
          activeStack.delete(refId);
        }
        return;
      }
      if (!/^\s*null\s*$/.test(refBody)) {
        noteErr('pdf-contents-uninspectable');
      }
    };
    const arr = bodyStr.match(/\/Contents\s*\[([^\]]*)\]/);
    if (arr) {
      for (const rm of arr[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
        if (ids.length >= maxPageStreams) {
          noteErr('pdf-contents-stream-limit');
          break;
        }
        expandRef(Number(rm[1]), 0);
      }
      return { ids, error: resolveErr };
    }
    const single = bodyStr.match(/\/Contents\s+(\d+)\s+\d+\s+R/);
    if (single) {
      expandRef(Number(single[1]), 0);
    }
    return { ids, error: resolveErr };
  };

  for (const [objId, body] of objects.entries()) {
    const fMap = new Map();
    const xMap = new Map();
    collectResourcesFromBody(body, fMap, xMap);
    for (const [k, v] of fMap.entries()) globalFontAliasToCmap.set(k, v);
    for (const [k, v] of xMap.entries()) globalXObjAliasToId.set(k, v);
    if (fMap.size > 0) objFontMaps.set(objId, fMap);
    if (xMap.size > 0) objXObjMaps.set(objId, xMap);
  }

  // Fallback for streams outside standard obj wrappers
  if (decodedContentStreams.length === 0) {
    const streamRegex = /\bstream(?:\r\n|\n|\r)([\s\S]*?)(?:\r\n|\n|\r)?endstream/g;
    let m;
    while ((m = streamRegex.exec(latin)) !== null) {
      if (totalInflated >= MAX_TOTAL_ZIP_BYTES) {
        markTruncated('pdf-inflate-limit');
        break;
      }
      const decoded = inflatePdfStream(m[1], markTruncated, maxInflateBytes);
      if (!decoded) continue;
      totalInflated += decoded.length;
      if (decoded.includes('beginbfchar') || decoded.includes('beginbfrange')) {
        parseToUnicodeCMap(decoded, mergedMap, mergedKeyLens);
      }
      if (decoded.includes('BT') || /\bDo\b/.test(decoded)) decodedContentStreams.push({ objId: -1, text: decoded });
    }
  }

  // 4. Order pages by PDF Page Tree (/Catalog -> /Pages -> /Kids)
  //    Preserve every page's own /Contents list (do NOT deduplicate shared streams across pages)
  //    and inherit parent /Resources when needed.
  let rootPagesId = null;
  for (const [, body] of objects.entries()) {
    if (/\/Type\s*\/Catalog\b/.test(body)) {
      const pm = body.match(/\/Pages\s+(\d+)\s+\d+\s+R/);
      if (pm) {
        rootPagesId = Number(pm[1]);
        break;
      }
    }
  }
  if (rootPagesId === null) {
    for (const [objId, body] of objects.entries()) {
      if (/\/Type\s*\/Pages\b/.test(body) && !/\/Parent\b/.test(body)) {
        rootPagesId = objId;
        break;
      }
    }
  }

  const orderedPageEntries = [];
  const visitedNodes = new Set();
  let pageNodesFound = 0;
  const defaultBox = { x1: 0, y1: 0, x2: 612, y2: 792, area: 612 * 792 };
  const walkPageTree = (nodeId, inheritedFonts, inheritedXObjs, inheritedBox = defaultBox) => {
    if (!Number.isFinite(nodeId) || visitedNodes.has(nodeId)) return;
    visitedNodes.add(nodeId);
    const body = objects.get(nodeId);
    if (!body) return;

    const mergedFonts = new Map(inheritedFonts);
    const ownFonts = objFontMaps.get(nodeId);
    if (ownFonts) for (const [k, v] of ownFonts.entries()) mergedFonts.set(k, v);

    const mergedXObjs = new Map(inheritedXObjs);
    const ownXObjs = objXObjMaps.get(nodeId);
    if (ownXObjs) for (const [k, v] of ownXObjs.entries()) mergedXObjs.set(k, v);

    const pageBox = parsePdfMediaBox(body, inheritedBox);

    const kidsMatch = body.match(/\/Kids\s*\[([\s\S]*?)\]/);
    if (kidsMatch && /\/Type\s*\/Pages\b/.test(body)) {
      for (const km of kidsMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
        walkPageTree(Number(km[1]), mergedFonts, mergedXObjs, pageBox);
      }
      return;
    }
    if (/\/Type\s*\/Page\b/.test(body) || /\/Contents\b/.test(body)) {
      pageNodesFound += 1;
      const resolved = resolveContentsStreamIds(body);
      orderedPageEntries.push({
        streamIds: resolved.ids,
        resolveError: resolved.error,
        fonts: mergedFonts.size > 0 ? mergedFonts : globalFontAliasToCmap,
        xobjs: mergedXObjs.size > 0 ? mergedXObjs : globalXObjAliasToId,
        pageBox,
      });
    }
  };
  if (rootPagesId !== null) walkPageTree(rootPagesId, new Map(), new Map(), defaultBox);

  const fallbackCmap = mergedMap.size > 0
    ? { map: mergedMap, keyLens: [...mergedKeyLens].sort((a, b) => b - a), encodingDiffs: null }
    : null;

  // Build recursive Form XObject invoker for `/Name Do` operators
  const makeXObjContext = (xobjMap, activeStack = new Set(), onPageErr = null) => ({
    invoke(name, callerFonts) {
      if (activeStack.size >= 16) {
        markTruncated('pdf-xobject-depth-limit');
        if (typeof onPageErr === 'function') onPageErr('pdf-xobject-depth-limit');
        return '';
      }
      const targetId = xobjMap && xobjMap.has(name) ? xobjMap.get(name) : null;
      if (targetId === null || activeStack.has(targetId)) return '';
      if (streamErrors.has(targetId)) {
        if (typeof onPageErr === 'function') onPageErr(streamErrors.get(targetId));
        return '';
      }
      const targetStream = streamByObjId.get(targetId);
      if (!targetStream) return '';
      const targetBody = objects.get(targetId) || '';
      if (/\/Subtype\s*\/Image\b/.test(targetBody)) return '';

      const nextStack = new Set(activeStack);
      nextStack.add(targetId);
      const formFonts = new Map(callerFonts || globalFontAliasToCmap);
      const ownFormFonts = objFontMaps.get(targetId);
      if (ownFormFonts) for (const [k, v] of ownFormFonts.entries()) formFonts.set(k, v);

      const formXObjs = new Map(xobjMap || globalXObjAliasToId);
      const ownFormXObjs = objXObjMaps.get(targetId);
      if (ownFormXObjs) for (const [k, v] of ownFormXObjs.entries()) formXObjs.set(k, v);

      return extractTextFromPdfContent(targetStream.text, formFonts, fallbackCmap, makeXObjContext(formXObjs, nextStack, onPageErr));
    },
  });

  const getStreamTextById = (id) => {
    const s = streamByObjId.get(id);
    return s && s.text ? s.text : '';
  };

  const chunks = [];
  const pageRecords = [];
  if (pageNodesFound > 0) {
    // Valid Page Tree exists: concatenate each page's /Contents streams into ONE continuous operator stream
    // so BT...ET pairs spanning multiple streams work identically to standard PDF viewers.
    for (let pageIdx = 0; pageIdx < orderedPageEntries.length; pageIdx++) {
      const page = orderedPageEntries[pageIdx];
      const rawParts = [];
      let pageBytes = 0;
      let pageErrorReason = page.resolveError || null;
      const notePageError = (r) => {
        if (!pageErrorReason && r) pageErrorReason = r;
      };
      for (const sid of page.streamIds) {
        if (streamErrors.has(sid)) {
          notePageError(streamErrors.get(sid));
          continue;
        }
        const s = streamByObjId.get(sid);
        if (!s || !s.text) continue;
        if (pageBytes + s.text.length > maxPageBytes) {
          markTruncated('pdf-page-byte-limit');
          notePageError('pdf-page-byte-limit');
          break;
        }
        rawParts.push(s.text);
        pageBytes += s.text.length;
      }
      const combinedPageStream = rawParts.join('\n');
      const txt = combinedPageStream
        ? extractTextFromPdfContent(combinedPageStream, page.fonts, fallbackCmap, makeXObjContext(page.xobjs, new Set(), notePageError))
        : '';
      const imgInfo = analyzeDrawnImagesInContent(
        combinedPageStream,
        page.xobjs,
        imageObjIds,
        getStreamTextById,
        objXObjMaps,
        objects,
        page.pageBox
      );
      if (objMeta.objStmFailed && !pageErrorReason && !txt) {
        pageErrorReason = objMeta.objStmError || 'pdf-compressed-objstm';
      }
      const classified = classifyPdfPage({
        text: txt,
        imgInfo,
        pageHadError: Boolean(pageErrorReason),
        pageErrorReason,
      });
      if (classified.text) chunks.push(classified.text);
      const rec = { page: pageIdx + 1, text: classified.text, status: classified.status };
      if (classified.reason) rec.reason = classified.reason;
      pageRecords.push(rec);
    }
  } else {
    // Synthetic minimal PDF without /Pages tree: process decoded content streams (and raw fallback if none)
    for (const s of decodedContentStreams) {
      const txt = extractTextFromPdfContent(s.text, globalFontAliasToCmap, fallbackCmap, makeXObjContext(globalXObjAliasToId));
      if (txt) chunks.push(txt);
    }
    if (chunks.length === 0 && latin.includes('BT')) {
      const direct = extractTextFromPdfContent(latin, globalFontAliasToCmap, fallbackCmap, makeXObjContext(globalXObjAliasToId));
      if (direct) chunks.push(direct);
    }
    const syntheticText = chunks.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    const syntheticStream = decodedContentStreams.map((s) => s.text).join('\n');
    const imgInfo = analyzeDrawnImagesInContent(
      syntheticStream,
      globalXObjAliasToId,
      imageObjIds,
      getStreamTextById,
      objXObjMaps,
      objects,
      defaultBox
    );
    const firstStreamErr = streamErrors.size > 0
      ? streamErrors.values().next().value
      : (objMeta.objStmFailed ? (objMeta.objStmError || 'pdf-compressed-objstm') : null);
    const classified = classifyPdfPage({
      text: syntheticText,
      imgInfo,
      pageHadError: Boolean(firstStreamErr),
      pageErrorReason: firstStreamErr,
    });
    const rec = { page: 1, text: classified.text, status: classified.status };
    if (classified.reason) rec.reason = classified.reason;
    pageRecords.push(rec);
  }

  const outText = chunks.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (state) {
    state.engine = 'builtin';
    if (!outText && !state.truncated) {
      if (hasEncrypt) {
        markTruncated('pdf-encrypted');
        for (const rec of pageRecords) {
          if (rec.status === 'empty') { rec.status = 'failed'; rec.reason = 'pdf-encrypted'; }
        }
      } else if (hasObjStm && pageNodesFound === 0) {
        markTruncated('pdf-compressed-objstm');
        for (const rec of pageRecords) {
          if (rec.status === 'empty') { rec.status = 'failed'; rec.reason = 'pdf-compressed-objstm'; }
        }
      }
    }
    applyPageStatusSummaryToState(state, pageRecords);
  }
  return outText;
}

function parsePdfMediaBox(bodyStr, fallbackBox = { x1: 0, y1: 0, x2: 612, y2: 792, area: 612 * 792 }) {
  const m = String(bodyStr || '').match(/\/MediaBox\s*\[\s*([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s*\]/);
  if (!m) return fallbackBox;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  const x1 = Math.min(a, c);
  const x2 = Math.max(a, c);
  const y1 = Math.min(b, d);
  const y2 = Math.max(b, d);
  const area = (x2 - x1) * (y2 - y1);
  return Number.isFinite(area) && area > 0 ? { x1, y1, x2, y2, area } : fallbackBox;
}

/**
 * Exact 2D union area of axis-aligned rectangles [[x0, y0, x1, y1], ...] via x-coordinate sweep.
 * Non-overlapping scan tiles add up accurately while duplicate/overlapping logos are never double-counted.
 */
function computeRectUnionArea(rects) {
  if (!rects || rects.length === 0) return 0;
  if (rects.length === 1) return Math.max(0, rects[0][2] - rects[0][0]) * Math.max(0, rects[0][3] - rects[0][1]);
  const xsSet = new Set();
  for (const r of rects) {
    xsSet.add(r[0]);
    xsSet.add(r[2]);
  }
  const xs = [...xsSet].sort((a, b) => a - b);
  let total = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    const sx0 = xs[i];
    const sx1 = xs[i + 1];
    const dx = sx1 - sx0;
    if (dx <= 0) continue;
    const ys = [];
    for (const r of rects) {
      if (r[0] <= sx0 && r[2] >= sx1 && r[3] > r[1]) {
        ys.push([r[1], r[3]]);
      }
    }
    if (ys.length === 0) continue;
    ys.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let curStart = ys[0][0];
    let curEnd = ys[0][1];
    let coveredY = 0;
    for (let k = 1; k < ys.length; k++) {
      if (ys[k][0] <= curEnd) {
        if (ys[k][1] > curEnd) curEnd = ys[k][1];
      } else {
        coveredY += curEnd - curStart;
        curStart = ys[k][0];
        curEnd = ys[k][1];
      }
    }
    coveredY += curEnd - curStart;
    total += dx * coveredY;
  }
  return total;
}

function multiplyPdfMatrix(mNew, ctm) {
  const [a2, b2, c2, d2, e2, f2] = mNew;
  const [a1, b1, c1, d1, e1, f1] = ctm;
  return [
    a2 * a1 + b2 * c1,
    a2 * b1 + b2 * d1,
    c2 * a1 + d2 * c1,
    c2 * b1 + d2 * d1,
    e2 * a1 + f2 * c1 + e1,
    e2 * b1 + f2 * d1 + f1,
  ];
}

/**
 * Inspect only ACTUALLY DRAWN images on a page (via `Do` targeting `/Subtype /Image`, Form XObject recursion,
 * or inline `BI ... ID ... EI`), tracking CTM scale & 2D bounding rectangles to compute exact union coverage
 * against the page MediaBox. Unused image resources declared in `/Resources` without being drawn are ignored.
 */
function analyzeDrawnImagesInContent(
  contentStr,
  xobjMap,
  imageObjIds,
  getStreamTextById,
  objXObjMaps,
  objects,
  pageBox = { x1: 0, y1: 0, x2: 612, y2: 792, area: 612 * 792 },
  initialCtm = [1, 0, 0, 1, 0, 0],
  seenForms = new Set()
) {
  const box = typeof pageBox === 'number'
    ? { x1: 0, y1: 0, x2: 612, y2: pageBox / 612, area: pageBox }
    : (pageBox || { x1: 0, y1: 0, x2: 612, y2: 792, area: 612 * 792 });
  const pageArea = box.area || 612 * 792;
  const info = { drawnCount: 0, maxCoverage: null, unionCoverage: null, rects: [] };
  if (!contentStr) return info;

  const cleaned = stripPdfComments(contentStr);
  const tokens = tokenizePdfContent(cleaned);
  let ctm = [...initialCtm];
  const ctmStack = [];
  const operands = [];

  const recordDrawnFromCtm = (curCtm) => {
    info.drawnCount += 1;
    const [a, b, c, d, e, f] = curCtm;
    const area = Math.abs(a * d - b * c);
    // Identity CTM (area <= 1.01) means unscaled synthetic draw; leave coverage unknown (null) unless scaled draws exist
    if (area > 1.01 && pageArea > 0) {
      const xs = [e, a + e, c + e, a + c + e];
      const ys = [f, b + f, d + f, b + d + f];
      const rx0 = Math.max(box.x1, Math.min(...xs));
      const rx1 = Math.min(box.x2, Math.max(...xs));
      const ry0 = Math.max(box.y1, Math.min(...ys));
      const ry1 = Math.min(box.y2, Math.max(...ys));
      if (rx1 > rx0 && ry1 > ry0) {
        info.rects.push([rx0, ry0, rx1, ry1]);
        const clampedArea = (rx1 - rx0) * (ry1 - ry0);
        const cov = Math.min(1, clampedArea / pageArea);
        info.maxCoverage = info.maxCoverage === null ? cov : Math.max(info.maxCoverage, cov);
      } else {
        const cov = Math.min(1, area / pageArea);
        info.maxCoverage = info.maxCoverage === null ? cov : Math.max(info.maxCoverage, cov);
      }
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === 'word') {
      const op = tok.value;
      if (op === 'q') {
        ctmStack.push([...ctm]);
        operands.length = 0;
        continue;
      }
      if (op === 'Q') {
        if (ctmStack.length > 0) ctm = ctmStack.pop();
        operands.length = 0;
        continue;
      }
      if (op === 'cm' && operands.length >= 6) {
        const nums = operands.slice(-6).map((o) => Number(o.value));
        if (nums.every(Number.isFinite)) {
          ctm = multiplyPdfMatrix(nums, ctm);
        }
        operands.length = 0;
        continue;
      }
      if (op === 'BI') {
        // Inline image BI ... ID ... EI
        let foundEnd = false;
        for (let k = i + 1; k < tokens.length; k++) {
          if (tokens[k].type === 'word' && tokens[k].value === 'EI') {
            i = k;
            foundEnd = true;
            break;
          }
        }
        if (foundEnd || /\bID\b/.test(cleaned)) {
          recordDrawnFromCtm(ctm);
        }
        operands.length = 0;
        continue;
      }
      if (op === 'Do') {
        const nameTok = operands[operands.length - 1];
        if (nameTok && nameTok.type === 'name') {
          const targetId = xobjMap && xobjMap.has(nameTok.value) ? xobjMap.get(nameTok.value) : null;
          if (targetId !== null) {
            if (imageObjIds.has(targetId)) {
              recordDrawnFromCtm(ctm);
            } else if (!seenForms.has(targetId) && seenForms.size < 16) {
              const formText = getStreamTextById(targetId);
              if (formText) {
                const nextSeen = new Set(seenForms);
                nextSeen.add(targetId);
                let formCtm = [...ctm];
                const formBody = objects ? (objects.get(targetId) || '') : '';
                const matM = formBody.match(/\/Matrix\s*\[\s*([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s*\]/);
                if (matM) {
                  const fm = matM.slice(1, 7).map(Number);
                  if (fm.every(Number.isFinite)) formCtm = multiplyPdfMatrix(fm, formCtm);
                }
                const formX = new Map(xobjMap);
                const own = objXObjMaps ? objXObjMaps.get(targetId) : null;
                if (own) for (const [k, v] of own.entries()) formX.set(k, v);
                const sub = analyzeDrawnImagesInContent(
                  formText, formX, imageObjIds, getStreamTextById, objXObjMaps, objects, box, formCtm, nextSeen
                );
                info.drawnCount += sub.drawnCount;
                if (sub.rects && sub.rects.length > 0) info.rects.push(...sub.rects);
                if (sub.maxCoverage !== null) {
                  info.maxCoverage = info.maxCoverage === null ? sub.maxCoverage : Math.max(info.maxCoverage, sub.maxCoverage);
                }
              }
            }
          } else if (imageObjIds.size > 0) {
            // Unbound Do name in synthetic/stripped PDF that embeds images
            recordDrawnFromCtm(ctm);
          }
        }
        operands.length = 0;
        continue;
      }
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(op)) {
        operands.push({ type: 'number', value: Number(op) });
        if (operands.length > 8) operands.shift();
      } else {
        operands.length = 0;
      }
    } else {
      operands.push(tok);
      if (operands.length > 8) operands.shift();
    }
  }
  if (info.rects.length > 0 && pageArea > 0) {
    info.unionCoverage = Math.min(1, computeRectUnionArea(info.rects) / pageArea);
  }
  return info;
}

/**
 * Classify a single physical PDF page into: 'ok' | 'empty' | 'ocr-needed' | 'partial' | 'failed'.
 * Uses exact 2D union area of all drawn images so split/tiled scans are detected accurately while
 * overlapping small logos never double-count. Preserves extracted header/footer text (e.g. "Page 2").
 */
function classifyPdfPage({ text, imgInfo, pageHadError = false, pageErrorReason = null }) {
  const cleanText = sanitizeExtractedText(text || '');
  const compact = cleanText.replace(/\s+/g, '');
  const compactLen = compact.length;

  if (pageHadError) {
    if (compactLen === 0) {
      return { text: cleanText, status: 'failed', reason: pageErrorReason || 'pdf-page-decode-failed' };
    }
    return { text: cleanText, status: 'partial', reason: pageErrorReason || 'pdf-page-partial' };
  }

  // Never falsely confirm an uninspectable page (e.g. unreadable /ObjStm) as empty or ok
  if (imgInfo && imgInfo.uninspectable) {
    return { text: cleanText, status: 'partial', reason: imgInfo.uninspectableReason || 'pdf-page-uninspectable' };
  }

  const drawnCount = imgInfo ? imgInfo.drawnCount : 0;
  const effectiveCov = imgInfo
    ? (imgInfo.unionCoverage !== null && imgInfo.unionCoverage !== undefined ? imgInfo.unionCoverage : imgInfo.maxCoverage)
    : null;

  if (drawnCount === 0) {
    return compactLen === 0
      ? { text: '', status: 'empty' }
      : { text: cleanText, status: 'ok' };
  }

  // At least one image is ACTUALLY drawn on this page
  if (compactLen === 0) {
    return { text: '', status: 'ocr-needed', reason: 'drawn-image-no-text' };
  }

  // Combined drawn image area is small (< 15% of page area, e.g. logo/icon) alongside text -> normal text page
  if (effectiveCov !== null && effectiveCov < 0.15) {
    return { text: cleanText, status: 'ok' };
  }

  const nonEmptyLines = cleanText.split('\n').map((l) => l.trim()).filter(Boolean);
  const normalizedHeader = cleanText.replace(/[-–—·|•\s]+/g, ' ').trim();
  const isPageNumberOrFooter =
    nonEmptyLines.length <= 2 &&
    compactLen <= 40 &&
    (/^(?:page|p\.?|pg\.?|쪽|페이지)?\s*\d+(?:\s*(?:\/|of)\s*\d+)?$/i.test(normalizedHeader) || compactLen <= 24);
  const isHeaderWithLargeScan =
    effectiveCov !== null && effectiveCov >= 0.30 && nonEmptyLines.length <= 2 && compactLen <= 40;

  if (isPageNumberOrFooter || isHeaderWithLargeScan) {
    // Preserve footer/header text (e.g. "Page 2" or digital header), while flagging the scanned body as OCR-needed
    return { text: cleanText, status: 'ocr-needed', reason: 'drawn-image-minimal-text' };
  }

  // Large combined drawn image area (>= 35% of page, single or tiled) with moderate text (<= 200 non-space chars) -> partial
  if (effectiveCov !== null && effectiveCov >= 0.35 && compactLen <= 200) {
    return { text: cleanText, status: 'partial', reason: 'large-drawn-image-partial-text' };
  }

  return { text: cleanText, status: 'ok' };
}

function formatCompactPageList(pageNums) {
  if (pageNums.length <= 10) return pageNums.join(',');
  return `${pageNums.slice(0, 10).join(',')},+${pageNums.length - 10}`;
}

function applyPageStatusSummaryToState(state, pageRecords) {
  if (!state) return;
  state.pages = pageRecords;
  const ocrPages = [];
  const partialPages = [];
  const failedPages = [];
  for (const p of pageRecords) {
    if (p.status === 'ocr-needed') ocrPages.push(p.page);
    else if (p.status === 'partial') partialPages.push(p.page);
    else if (p.status === 'failed') failedPages.push(p.page);
  }
  const pushWarn = (w) => {
    if (Array.isArray(state.warnings) && !state.warnings.includes(w)) state.warnings.push(w);
  };
  if (ocrPages.length > 0) {
    state.ocrNeeded = true;
    state.ocrPages = ocrPages;
    pushWarn(`pdf-no-text-layer-ocr-needed:pages=${formatCompactPageList(ocrPages)}`);
  }
  if (partialPages.length > 0) {
    state.partialPages = partialPages;
    pushWarn(`pdf-partial-pages:pages=${formatCompactPageList(partialPages)}`);
  }
  if (failedPages.length > 0) {
    state.failedPages = failedPages;
    state.truncated = true;
    pushWarn(`pdf-failed-pages:pages=${formatCompactPageList(failedPages)}`);
  }
  const unverified = [...new Set([...ocrPages, ...partialPages, ...failedPages])].sort((a, b) => a - b);
  if (unverified.length > 0) state.unverifiedPages = unverified;
}

/**
 * Per-page integrity & drawn-image inspector used by the Poppler `pdftotext` engine so both engines
 * report identical statuses (ok / empty / ocr-needed / partial / failed) for broken streams, missing
 * /Contents refs, valid empty streams/arrays, and drawn scan images.
 */
function inspectPdfPagesDrawnImages(buf, expectedPageCount) {
  const latin = buf.toString('latin1');
  const objMeta = { hasObjStm: false, objStmFailed: false, objStmError: null };
  const objects = parsePdfObjects(latin, objMeta);
  const imageObjIds = new Set();
  for (const [objId, body] of objects.entries()) {
    const sm = body.match(/\bstream(?:\r\n|\n|\r)/);
    const dictPart = sm ? body.slice(0, sm.index) : body;
    if (/\/Subtype\s*\/Image\b/.test(dictPart)) imageObjIds.add(objId);
  }

  const objXObjMaps = new Map();
  const extractXObjBindings = (dictStr, target) => {
    const pairRe = /\/([^\s/<>\[\]()%{}]+)\s+(\d+)\s+\d+\s+R/g;
    let pm;
    while ((pm = pairRe.exec(dictStr)) !== null) {
      target.set(decodePdfName(pm[1]), Number(pm[2]));
    }
  };
  for (const [objId, body] of objects.entries()) {
    const xMap = new Map();
    const inspect = (str) => {
      const inlineX = str.match(/\/XObject\s*<<([\s\S]*?)>>/);
      if (inlineX) extractXObjBindings(inlineX[1], xMap);
      const refX = str.match(/\/XObject\s+(\d+)\s+\d+\s+R/);
      if (refX) {
        const rb = objects.get(Number(refX[1]));
        if (rb) extractXObjBindings(rb, xMap);
      }
    };
    inspect(body);
    const refRes = body.match(/\/Resources\s+(\d+)\s+\d+\s+R/);
    if (refRes) {
      const rb = objects.get(Number(refRes[1]));
      if (rb) inspect(rb);
    }
    if (xMap.size > 0) objXObjMaps.set(objId, xMap);
  }

  let rootPagesId = null;
  for (const [, body] of objects.entries()) {
    if (/\/Type\s*\/Catalog\b/.test(body)) {
      const pm = body.match(/\/Pages\s+(\d+)\s+\d+\s+R/);
      if (pm) { rootPagesId = Number(pm[1]); break; }
    }
  }
  if (rootPagesId === null) {
    for (const [objId, body] of objects.entries()) {
      if (/\/Type\s*\/Pages\b/.test(body) && !/\/Parent\b/.test(body)) { rootPagesId = objId; break; }
    }
  }

  const defaultBox = { x1: 0, y1: 0, x2: 612, y2: 792, area: 612 * 792 };
  const pages = [];
  const visited = new Set();
  const walk = (nodeId, inheritedX, inheritedBox = defaultBox) => {
    if (!Number.isFinite(nodeId) || visited.has(nodeId)) return;
    visited.add(nodeId);
    const body = objects.get(nodeId);
    if (!body) return;
    const mergedX = new Map(inheritedX);
    const ownX = objXObjMaps.get(nodeId);
    if (ownX) for (const [k, v] of ownX.entries()) mergedX.set(k, v);
    const pageBox = parsePdfMediaBox(body, inheritedBox);
    const kidsM = body.match(/\/Kids\s*\[([\s\S]*?)\]/);
    if (kidsM && /\/Type\s*\/Pages\b/.test(body)) {
      for (const km of kidsM[1].matchAll(/(\d+)\s+\d+\s+R/g)) walk(Number(km[1]), mergedX, pageBox);
      return;
    }
    if (/\/Type\s*\/Page\b/.test(body) || /\/Contents\b/.test(body)) {
      pages.push({ body, mergedX, pageBox });
    }
  };
  if (rootPagesId !== null) walk(rootPagesId, new Map(), defaultBox);

  // If the Page Tree still could not be inspected (e.g. unreadable /ObjStm), NEVER confirm empty pages as 'empty'
  if (pages.length === 0) {
    return Array.from({ length: expectedPageCount }, () => ({
      drawnCount: 0,
      maxCoverage: null,
      unionCoverage: null,
      uninspectable: true,
      uninspectableReason: objMeta.objStmError || (objMeta.hasObjStm ? 'pdf-compressed-objstm' : 'pdf-page-tree-uninspectable'),
    }));
  }

  const decodedCache = new Map();
  const decodeObjStreamDetailed = (objId) => {
    if (decodedCache.has(objId)) return decodedCache.get(objId);
    const body = objects.get(objId);
    if (!body) {
      const r = { text: '', failed: true, reason: 'pdf-missing-stream-object' };
      decodedCache.set(objId, r);
      return r;
    }
    const extracted = extractPdfObjectStream(body, objects);
    if (!extracted) {
      const r = { text: '', failed: true, reason: 'pdf-stream-boundary-unreadable' };
      decodedCache.set(objId, r);
      return r;
    }
    const { dictPart, rawStream } = extracted;
    if (/\/Subtype\s*\/Image\b/.test(dictPart)) {
      const r = { text: '', failed: false, reason: null };
      decodedCache.set(objId, r);
      return r;
    }
    const predMatch = dictPart.match(/\/Predictor\s+(\d+)/);
    if (predMatch && Number(predMatch[1]) > 1) {
      const r = { text: '', failed: true, reason: `pdf-unsupported-filter:Predictor-${predMatch[1]}` };
      decodedCache.set(objId, r);
      return r;
    }
    let errReason = null;
    const filters = parsePdfStreamFilters(dictPart, objects);
    const text = filters.length > 0
      ? decodePdfStreamWithFilters(rawStream, filters, (reason) => { if (!errReason) errReason = reason; }, MAX_INFLATE_BYTES)
      : rawStream;
    const r = { text: text || '', failed: Boolean(errReason), reason: errReason };
    decodedCache.set(objId, r);
    return r;
  };
  const decodeObjStream = (objId) => decodeObjStreamDetailed(objId).text;

  const resolvePageStreamIds = (bodyStr) => {
    const out = [];
    const active = new Set();
    let resolveError = null;
    const expand = (refId, depth = 0) => {
      if (!Number.isFinite(refId) || active.has(refId)) return;
      if (depth > 16) {
        if (!resolveError) resolveError = 'pdf-contents-depth-limit';
        return;
      }
      const rb = objects.get(refId);
      if (!rb) {
        if (!resolveError) resolveError = 'pdf-contents-uninspectable';
        return;
      }
      if (/\bstream(?:\r\n|\n|\r)/.test(rb)) { out.push(refId); return; }
      const am = rb.match(/^\s*\[([\s\S]*?)\]\s*$/);
      if (am) {
        // Valid indirect array (even if empty `[]`) is not an error
        active.add(refId);
        for (const rm of am[1].matchAll(/(\d+)\s+\d+\s+R/g)) expand(Number(rm[1]), depth + 1);
        active.delete(refId);
        return;
      }
      if (!/^\s*null\s*$/.test(rb) && !resolveError) {
        resolveError = 'pdf-contents-uninspectable';
      }
    };
    const arr = bodyStr.match(/\/Contents\s*\[([^\]]*)\]/);
    if (arr) {
      for (const rm of arr[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
        expand(Number(rm[1]), 0);
      }
      return { ids: out, resolveError };
    }
    const single = bodyStr.match(/\/Contents\s+(\d+)\s+\d+\s+R/);
    if (single) {
      expand(Number(single[1]), 0);
    }
    return { ids: out, resolveError };
  };

  const POPPLER_NATIVE_FILTER_RE = /^pdf-unsupported-filter:(?:LZWDecode|LZW|DCTDecode|DCT|JPXDecode|JBIG2Decode|CCITTFaxDecode|CCF|Crypt|Predictor-\d+)$/;
  const results = [];
  for (let i = 0; i < Math.max(expectedPageCount, pages.length); i++) {
    const page = pages[i];
    if (!page) {
      results.push({
        drawnCount: 0,
        maxCoverage: null,
        unionCoverage: null,
        uninspectable: Boolean(objMeta.objStmFailed),
        uninspectableReason: objMeta.objStmError || 'pdf-compressed-objstm',
      });
      continue;
    }
    const { ids: sids, resolveError } = resolvePageStreamIds(page.body);
    let pageStreamError = resolveError || null;
    let builtinOnlyFilterReason = null;
    const decodedParts = [];
    for (const id of sids) {
      const dec = decodeObjStreamDetailed(id);
      if (dec.failed) {
        // Only standard PDF filters natively supported by Poppler (e.g. LZWDecode) are deferred to Poppler diagnostics;
        // truly unknown/invalid filters (e.g. /FooDecode) are flagged immediately as page stream errors.
        if (dec.reason && POPPLER_NATIVE_FILTER_RE.test(dec.reason)) {
          if (!builtinOnlyFilterReason) builtinOnlyFilterReason = dec.reason;
        } else if (!pageStreamError) {
          pageStreamError = dec.reason || 'pdf-stream-decode-error';
        }
      } else if (dec.text) {
        decodedParts.push(dec.text);
      }
    }
    const combined = decodedParts.join('\n');
    const needsImageAnalysis = imageObjIds.size > 0 || /\bBI\b[\s\S]*?\bID\b[\s\S]*?\bEI\b/.test(combined);
    const info = needsImageAnalysis
      ? analyzeDrawnImagesInContent(
          combined,
          page.mergedX,
          imageObjIds,
          decodeObjStream,
          objXObjMaps,
          objects,
          page.pageBox
        )
      : { drawnCount: 0, maxCoverage: null, unionCoverage: null };
    if (builtinOnlyFilterReason) info.builtinOnlyFilterReason = builtinOnlyFilterReason;
    info.streamIds = sids;
    info.objByteRanges = objMeta.objByteRanges || null;
    if (pageStreamError) {
      info.pageStreamError = pageStreamError;
    } else if ((objMeta.objStmFailed || (builtinOnlyFilterReason && imageObjIds.size > 0)) && info.drawnCount === 0) {
      info.uninspectable = true;
      info.uninspectableReason = objMeta.objStmError || 'pdf-compressed-objstm';
    }
    results.push(info);
  }
  return results;
}

const POPPLER_STREAM_ERR_RE = /(?:Unknown filter|Unimplemented filter|Bad LZW|LZW[^\n]*error|Bad Flate|Error in Flate|Bad ASCII85|Bad ASCIIHex|Bad RunLength|Invalid filter|Unknown compression|Couldn't read stream|Corrupt[^\n]*stream|Damaged[^\n]*stream)/i;

function filterReasonMatchesPopplerError(filterReason, popplerErrText) {
  if (!filterReason || !popplerErrText) return false;
  const err = String(popplerErrText).toLowerCase();
  const filterName = String(filterReason).replace(/^pdf-unsupported-filter:/, '').toLowerCase();
  if (err.includes('lzw')) return filterName === 'lzwdecode' || filterName === 'lzw';
  if (err.includes('dct')) return filterName === 'dctdecode' || filterName === 'dct';
  if (err.includes('jpx')) return filterName === 'jpxdecode';
  if (err.includes('jbig2')) return filterName === 'jbig2decode';
  if (err.includes('ccitt')) return filterName === 'ccittfaxdecode' || filterName === 'ccf';
  if (err.includes('flate') || err.includes('predictor')) return filterName.startsWith('predictor-');
  return false;
}

function extractPopplerErrorOffsets(stderrStr) {
  const offsets = [];
  for (const line of String(stderrStr || '').split(/\r?\n/)) {
    if (!POPPLER_STREAM_ERR_RE.test(line)) continue;
    const m = line.match(/\((\d+)\)\s*:/);
    if (m) offsets.push(Number(m[1]));
  }
  return offsets;
}

function resolvePdftotextCommand(customBin = null) {
  if (Array.isArray(customBin) && customBin.length > 0) {
    return { cmd: customBin[0], prefixArgs: customBin.slice(1), cacheKey: null };
  }
  const bin = customBin || process.env.TRIM_PDFTOTEXT_BIN || 'pdftotext';
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin)) {
    return { cmd: process.env.ComSpec || 'cmd.exe', prefixArgs: ['/d', '/c', bin], cacheKey: customBin ? null : bin };
  }
  return { cmd: bin, prefixArgs: [], cacheKey: customBin ? null : bin };
}

function isPdftotextAvailable(customBin = null) {
  const { cmd, prefixArgs, cacheKey } = resolvePdftotextCommand(customBin);
  if (cacheKey && cachedPdftotextByBin.has(cacheKey)) return cachedPdftotextByBin.get(cacheKey);
  const probe = spawnSync(cmd, [...prefixArgs, '-v'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  const versionText = `${probe.stdout || ''}\n${probe.stderr || ''}`;
  const ok = !probe.error && (probe.status === 0 || /pdftotext|poppler|xpdf/i.test(versionText));
  if (cacheKey) cachedPdftotextByBin.set(cacheKey, ok);
  return ok;
}

/**
 * Precision PDF extraction via Poppler `pdftotext` when installed (zero npm deps).
 * Passes a temporary binary PDF file path (not stdin `-`) so Windows MSVC text-mode stdin
 * never corrupts binary zlib streams at 0x1A / CRLF. Keeps form-feed (\f) page boundaries internally
 * to produce per-page text + status records, then strips \f cleanly.
 * Surfaces Poppler stderr stream/filter errors as partial/failed page statuses even when Poppler exits 0.
 * Returns extracted text string, or `null` to signal fallback to the builtin JS parser.
 */
function extractPdfWithPdftotext(buf, state = null) {
  if (!Buffer.isBuffer(buf) || !buf.subarray(0, 8).toString('latin1').includes('%PDF')) {
    return '';
  }
  const customBin = (state && state.pdftotextBin) || null;
  if (!isPdftotextAvailable(customBin)) return null;

  const { cmd, prefixArgs } = resolvePdftotextCommand(customBin);
  const maxBuf = (state && Number.isFinite(state.maxPageBytes) && state.maxPageBytes > 0)
    ? state.maxPageBytes
    : MAX_TOTAL_ZIP_BYTES;
  let tmpDir = null;
  let tmpPdfPath = null;
  let res;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-pdf-'));
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpDir, 0o700);
    }
    tmpPdfPath = path.join(tmpDir, `doc-${++tmpPdfSeq}.pdf`);
    fs.writeFileSync(tmpPdfPath, buf, { mode: 0o600 });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPdfPath, 0o600);
    }
    res = spawnSync(cmd, [...prefixArgs, '-enc', 'UTF-8', tmpPdfPath, '-'], {
      maxBuffer: maxBuf,
      timeout: 15000,
      windowsHide: true,
    });
  } catch {
    return null;
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  if (res.error) {
    if (res.error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || res.error.code === 'ENOBUFS') {
      const partialOut = res.stdout ? res.stdout.toString('utf8').replace(/\f/g, '\n') : '';
      if (state) {
        state.engine = 'pdftotext';
        state.truncated = true;
        if (Array.isArray(state.warnings) && !state.warnings.includes('pdf-pdftotext-buffer-limit')) {
          state.warnings.push('pdf-pdftotext-buffer-limit');
        }
        state.pages = [{ page: 1, text: sanitizeExtractedText(partialOut), status: 'partial', reason: 'pdf-pdftotext-buffer-limit' }];
      }
      return partialOut;
    }
    return null;
  }

  const stderrStr = res.stderr ? res.stderr.toString('utf8') : '';
  if (res.status !== 0) {
    if (/Incorrect password|encrypted/i.test(stderrStr)) {
      if (state) {
        state.engine = 'pdftotext';
        state.truncated = true;
        if (Array.isArray(state.warnings) && !state.warnings.includes('pdf-encrypted')) {
          state.warnings.push('pdf-encrypted');
        }
        state.pages = [{ page: 1, text: '', status: 'failed', reason: 'pdf-encrypted' }];
      }
      return '';
    }
    return null;
  }

  const rawStdout = res.stdout ? res.stdout.toString('utf8').replace(/\r\n/g, '\n') : '';
  const rawPages = rawStdout.split('\f');
  const pageTexts = rawStdout.includes('\f') ? rawPages.slice(0, -1) : rawPages;
  const cleanedPages = pageTexts.map((p) => p.replace(/[ \t]+\n/g, '\n').trim());
  const outText = cleanedPages.filter(Boolean).join('\n').trim();

  const popplerErrMatch = stderrStr.match(POPPLER_STREAM_ERR_RE);
  const popplerStreamError = popplerErrMatch
    ? `pdf-pdftotext-stream-error:${popplerErrMatch[0].trim().replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}`
    : null;

  // Synthetic minimal PDFs without MediaBox or broken shims may cause pdftotext to emit 0 bytes (not even \f) -> fall back to builtin
  if (!outText && !popplerStreamError && (rawStdout.length === 0 || /Syntax Error|Missing or invalid MediaBox/i.test(stderrStr))) {
    return null;
  }

  if (state) {
    state.engine = 'pdftotext';
    const imgInfos = inspectPdfPagesDrawnImages(buf, cleanedPages.length);
    const pageRecords = [];

    // Pinpoint exact page(s) for Poppler stderr stream errors whenever possible:
    // 1) Already-detected pageStreamError (e.g. Unknown filter, corrupt Flate, missing /Contents)
    // 2) Byte offset `(N)` in Poppler stderr matched against each page's stream object byte ranges
    // 3) Unambiguous single candidate page whose deferred Poppler-native filter matches the stderr error type
    // If the error location cannot be narrowed down unambiguously, keep healthy page statuses untouched
    // and report it as a document-level warning + truncated=true.
    const attributedPages = new Set();
    let anyDirectPageError = false;
    for (let i = 0; i < cleanedPages.length; i++) {
      const pi = imgInfos[i];
      if (pi && pi.pageStreamError) anyDirectPageError = true;
    }

    if (popplerStreamError) {
      const errOffsets = extractPopplerErrorOffsets(stderrStr);
      if (errOffsets.length > 0) {
        for (let i = 0; i < cleanedPages.length; i++) {
          const pi = imgInfos[i];
          if (!pi || !Array.isArray(pi.streamIds) || !pi.objByteRanges) continue;
          for (const sid of pi.streamIds) {
            const range = pi.objByteRanges.get(sid);
            if (!range) continue;
            if (errOffsets.some((off) => off >= range[0] && off <= range[1])) {
              attributedPages.add(i);
              break;
            }
          }
        }
      }
      if (attributedPages.size === 0 && !anyDirectPageError) {
        const filterCandidates = [];
        for (let i = 0; i < cleanedPages.length; i++) {
          const pi = imgInfos[i];
          if (pi && pi.builtinOnlyFilterReason && filterReasonMatchesPopplerError(pi.builtinOnlyFilterReason, popplerErrMatch[0])) {
            filterCandidates.push(i);
          }
        }
        if (filterCandidates.length === 1) {
          attributedPages.add(filterCandidates[0]);
        }
      }
    }

    let anyPageFlaggedForStreamErr = anyDirectPageError || attributedPages.size > 0;
    for (let i = 0; i < cleanedPages.length; i++) {
      const pageInfo = imgInfos[i] || { drawnCount: 0, maxCoverage: null, unionCoverage: null };
      let pageErr = pageInfo.pageStreamError || null;
      if (!pageErr && attributedPages.has(i)) {
        pageErr = popplerStreamError;
      }
      const classified = classifyPdfPage({
        text: cleanedPages[i],
        imgInfo: pageInfo,
        pageHadError: Boolean(pageErr),
        pageErrorReason: pageErr,
      });
      const rec = { page: i + 1, text: classified.text, status: classified.status };
      if (classified.reason) rec.reason = classified.reason;
      pageRecords.push(rec);
    }

    if (popplerStreamError) {
      if (!anyPageFlaggedForStreamErr) {
        // Location could not be pinned to a specific page -> keep individual page statuses untouched,
        // and surface a clear document-level (unlocated) warning + truncated flag.
        if (Array.isArray(state.warnings) && !state.warnings.includes(popplerStreamError)) {
          state.warnings.push(popplerStreamError);
        }
        state.truncated = true;
      } else if (attributedPages.size > 0) {
        // Page-scoped Poppler diagnostic so healthy sibling pages do not inherit this warning on page reads
        const pageScopedWarn = `${popplerStreamError}:pages=${formatCompactPageList([...attributedPages].map((idx) => idx + 1).sort((a, b) => a - b))}`;
        if (Array.isArray(state.warnings) && !state.warnings.includes(pageScopedWarn)) {
          state.warnings.push(pageScopedWarn);
        }
      }
    }
    applyPageStatusSummaryToState(state, pageRecords);
  }
  return outText;
}

function sanitizeExtractedText(str) {
  return String(str || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\uFFFD/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isReadablePdfText(str) {
  const compact = String(str || '').replace(/\s+/g, '');
  if (compact.length < 1) return false;
  // Accept any valid Unicode Letter, Mark, Number, Punctuation, or Symbol (all scripts: Latin, Hangul, Hiragana/Katakana, CJK, Cyrillic, Arabic, Dingbats, etc.)
  // while rejecting control characters, surrogates, unassigned code points, and Private Use Area garbage.
  const chars = [...compact];
  let readable = 0;
  for (const ch of chars) {
    if (/^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(ch)) readable += 1;
  }
  return readable / chars.length >= 0.72;
}

/**
 * Extract readable text from a buffer based on filename extension.
 * Pass { maxChars: 0 } or a higher limit when the caller performs its own excerpting.
 */
function extractDocumentText(buf, fileName = '', options = {}) {
  const ext = normalizeExt(fileName);
  let text = '';
  let format = ext.replace(/^\./, '') || 'text';
  let parserTruncated = false;
  let parserWarnings = [];

  if (TEXT_EXTENSIONS.has(ext)) {
    text = decodeTextBuffer(buf).text;
  } else if (ext === '.docx') {
    const docState = { truncated: false, warnings: [] };
    if (isOle2Container(buf)) {
      docState.truncated = true;
      docState.warnings.push('encrypted-office-document');
      text = '';
    } else {
      text = extractDocxText(buf);
    }
    parserTruncated = docState.truncated;
    parserWarnings = docState.warnings;
  } else if (ext === '.hwpx') {
    text = extractHwpxText(buf);
  } else if (ext === '.hwp') {
    text = extractHwpText(buf);
  } else if (ext === '.pptx') {
    const pptState = { truncated: false, warnings: [] };
    text = extractPptxText(buf, pptState);
    parserTruncated = pptState.truncated;
    parserWarnings = pptState.warnings;
    var pptxSlideLineRanges = Array.isArray(pptState.slideLineRanges) ? pptState.slideLineRanges : [];
    var pptxImageOnlySlides = Array.isArray(pptState.imageOnlySlides) ? pptState.imageOnlySlides : [];
    var pptxVisualSlides = Array.isArray(pptState.visualSlides) ? pptState.visualSlides : [];
    var pptxFailedSlides = Array.isArray(pptState.failedSlides) ? pptState.failedSlides : [];
    var pptxSlides = Array.isArray(pptState.pptxSlides) ? pptState.pptxSlides : [];
    var pptxSlideOrderUnverified = Boolean(pptState.slideOrderUnverified);
    var pptxUnverifiedSlideFiles = Array.isArray(pptState.unverifiedSlideFiles) ? pptState.unverifiedSlideFiles : [];
  } else if (ext === '.xlsx') {
    const xlsState = {
      truncated: false,
      warnings: [],
      maxRowsPerSheet: options && options.maxXlsxRowsPerSheet,
    };
    text = extractXlsxText(buf, xlsState);
    parserTruncated = xlsState.truncated;
    parserWarnings = xlsState.warnings;
    var xlsxLineMeta = xlsState.xlsxLineMeta || null;
    var xlsxSheets = Array.isArray(xlsState.xlsxSheets) ? xlsState.xlsxSheets : [];
  } else if (ext === '.pdf') {
    const requestedEngine = String((options && options.pdfEngine) || process.env.TRIM_PDF_ENGINE || 'auto').toLowerCase();
    const hasBuiltinTestLimits = Boolean(
      options && (options.maxPageStreams !== undefined || options.maxInflateBytes !== undefined)
    );
    const pdfState = {
      engine: null,
      truncated: false,
      ocrNeeded: false,
      warnings: [],
      maxPageStreams: options && options.maxPageStreams,
      maxPageBytes: options && options.maxPageBytes,
      maxInflateBytes: options && options.maxInflateBytes,
      pdftotextBin: options && options.pdftotextBin,
    };
    let rawExtracted = null;
    if (requestedEngine === 'pdftotext') {
      rawExtracted = extractPdfWithPdftotext(buf, pdfState);
      if (rawExtracted === null) {
        pdfState.truncated = true;
        pdfState.warnings.push('pdf-engine-unavailable:pdftotext');
        rawExtracted = '';
      }
    } else if (requestedEngine === 'auto' && !hasBuiltinTestLimits) {
      rawExtracted = extractPdfWithPdftotext(buf, pdfState);
    }
    if (rawExtracted === null) {
      rawExtracted = extractPdfText(buf, pdfState);
    }
    const rawPdfText = sanitizeExtractedText(rawExtracted);
    text = isReadablePdfText(rawPdfText) ? rawPdfText : '';
    parserTruncated = pdfState.truncated;
    parserWarnings = pdfState.warnings;
    var pdfEngineUsed = pdfState.engine;
    var pdfOcrNeeded = pdfState.ocrNeeded;
    var pdfOcrPages = pdfState.ocrPages || [];
    var pdfPartialPages = pdfState.partialPages || [];
    var pdfFailedPages = pdfState.failedPages || [];
    var pdfUnverifiedPages = pdfState.unverifiedPages || [];
    var pdfPages = Array.isArray(pdfState.pages) ? pdfState.pages : [];
    // Build exact 1-based line ranges matching the joined PDF text so search hits map back to physical PDF page numbers
    var pdfPageLineRanges = [];
    let curLine = 1;
    for (const p of pdfPages) {
      const pt = p.text ? sanitizeExtractedText(p.text) : '';
      if (pt) {
        const lineCount = pt.split('\n').length;
        pdfPageLineRanges.push({ page: p.page, startLine: curLine, endLine: curLine + lineCount - 1, status: p.status });
        curLine += lineCount;
      } else {
        pdfPageLineRanges.push({ page: p.page, startLine: null, endLine: null, status: p.status });
      }
    }
  } else {
    throw new Error(`지원하지 않는 파일 형식입니다: ${ext || '(확장자 없음)'}`);
  }

  text = sanitizeExtractedText(text);
  const rawMax = options && options.maxChars !== undefined ? Number(options.maxChars) : MAX_EXTRACTED_CHARS;
  const maxChars = Number.isFinite(rawMax) ? rawMax : MAX_EXTRACTED_CHARS;
  const charTruncated = maxChars > 0 && text.length > maxChars;
  const truncated = charTruncated || parserTruncated;
  let finalText = text;
  if (charTruncated) {
    finalText = text.slice(0, maxChars) + '\n... (내용이 길어 일부 생략됨)';
  } else if (parserTruncated) {
    const notice = ext === '.pdf'
      ? '... (PDF 처리 상한 도달로 일부 내용이 생략됨)'
      : '... (문서 처리 상한 또는 암호화/손상으로 일부 내용을 추출하지 못함)';
    finalText = text ? `${text}\n${notice}` : notice;
  }
  const result = {
    format,
    text: finalText,
    charCount: text.length,
    truncated,
  };
  if (parserWarnings.length > 0) result.warning = parserWarnings.join('; ');
  if (ext === '.pptx') {
    if (pptxSlideLineRanges.length > 0) result.slideLineRanges = pptxSlideLineRanges;
    if (pptxImageOnlySlides.length > 0) result.imageOnlySlides = pptxImageOnlySlides;
    if (pptxVisualSlides.length > 0) result.visualSlides = pptxVisualSlides;
    if (pptxFailedSlides.length > 0) result.failedSlides = pptxFailedSlides;
    if (pptxSlides.length > 0) result.pptxSlides = pptxSlides;
    if (pptxSlideOrderUnverified) {
      result.slideOrderUnverified = true;
      if (pptxUnverifiedSlideFiles.length > 0) result.unverifiedSlideFiles = pptxUnverifiedSlideFiles;
    }
  }
  if (ext === '.xlsx') {
    if (xlsxLineMeta) result.xlsxLineMeta = xlsxLineMeta;
    if (xlsxSheets.length > 0) result.xlsxSheets = xlsxSheets;
  }
  if (ext === '.pdf') {
    if (pdfEngineUsed) result.engine = pdfEngineUsed;
    if (pdfPages.length > 0) {
      result.pages = pdfPages;
      result.pageLineRanges = pdfPageLineRanges;
    }
    if (pdfOcrNeeded) {
      result.ocrNeeded = true;
      if (pdfOcrPages.length > 0) result.ocrPages = pdfOcrPages;
    }
    if (pdfPartialPages.length > 0) result.partialPages = pdfPartialPages;
    if (pdfFailedPages.length > 0) result.failedPages = pdfFailedPages;
    if (pdfUnverifiedPages.length > 0) result.unverifiedPages = pdfUnverifiedPages;
  }
  return result;
}

module.exports = {
  TEXT_EXTENSIONS,
  DOC_EXTENSIONS,
  normalizeExt,
  isSupportedDocumentExt,
  isBinaryDocumentExt,
  decodeTextBuffer,
  parseToUnicodeCMap,
  extractDocumentText,
  extractDocxText,
  extractHwpxText,
  extractHwpText,
  extractPptxText,
  extractXlsxText,
  xlsxColLettersToIndex,
  xlsxIndexToColLetters,
  extractPdfText,
  extractPdfWithPdftotext,
  decodePdfStreamWithFilters,
  readZipEntries,
};
