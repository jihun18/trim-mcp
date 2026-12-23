'use strict';

const path = require('path');
const zlib = require('zlib');

const MAX_EXTRACTED_CHARS = 12000;

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.xml', '.yaml', '.yml', '.toml', '.ini', '.log',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.cs', '.c', '.cpp', '.h', '.hpp',
  '.go', '.rs', '.rb', '.php', '.swift', '.kt', '.sql', '.html', '.htm', '.css', '.scss', '.sh', '.bash', '.bat', '.ps1',
]);

const DOC_EXTENSIONS = new Set(['.pdf', '.docx', '.hwp', '.hwpx']);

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
function readZipEntries(buf) {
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

  for (let i = 0; i < cdCount && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) continue;

    const raw = buf.subarray(dataStart, dataEnd);
    try {
      if (method === 0) {
        entries.set(name, raw);
      } else if (method === 8) {
        entries.set(name, zlib.inflateRawSync(raw));
      }
    } catch {
      // Skip corrupted entry
    }
  }
  return entries;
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
    data = zlib.inflateRawSync(rawBuf);
  } catch {
    try {
      data = zlib.inflateSync(rawBuf);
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

function decodePdfLiteral(str) {
  return str
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\')
    .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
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

function decodePdfHex(hex, cmap = null, cmapKeyLens = null) {
  const clean = String(hex || '').replace(/\s+/g, '').toUpperCase();
  if (!clean) return '';

  // Try ToUnicode CMap decoding first (handles Korean/CJK Identity-H CIDFonts)
  if (cmap && cmap.size > 0) {
    const lens = cmapKeyLens && cmapKeyLens.length > 0 ? cmapKeyLens : [4, 2];
    for (const step of lens) {
      if (clean.length % step !== 0) continue;
      const decoded = [];
      let hits = 0;
      const total = clean.length / step;
      for (let i = 0; i < clean.length; i += step) {
        const key = clean.slice(i, i + step);
        const mapped = cmap.get(key);
        if (mapped !== undefined) {
          decoded.push(mapped);
          hits += 1;
        }
      }
      if (hits > 0 && hits / total >= 0.5) {
        return decoded.join('');
      }
    }
  }

  const bytes = Buffer.from(clean.length % 2 === 1 ? clean + '0' : clean, 'hex');
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    // UTF-16BE
    const chars = [];
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      chars.push(String.fromCharCode((bytes[i] << 8) | bytes[i + 1]));
    }
    return chars.join('');
  }
  return bytes.toString('latin1');
}

function extractTextFromPdfContent(content, cmap = null, cmapKeyLens = null) {
  const pieces = [];
  const btRegex = /BT([\s\S]*?)ET/g;
  let m;
  while ((m = btRegex.exec(content)) !== null) {
    const block = m[1];
    // Match TJ arrays [...] TJ, single (...) Tj, <hex> Tj, or T* line breaks
    const opRegex = /\[((?:[^\]\\]|\\.)*)\]\s*TJ|\(((?:[^)\\]|\\.)*)\)\s*(?:Tj|'|")|<([0-9A-Fa-f\s]+)>\s*(?:Tj|'|")|(\bT\*|\b-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+T[dD]\b)/g;
    let om;
    const lineParts = [];
    while ((om = opRegex.exec(block)) !== null) {
      if (om[1] !== undefined) {
        const arrRegex = /\(((?:[^)\\]|\\.)*)\)|<([0-9A-Fa-f\s]+)>/g;
        let am;
        while ((am = arrRegex.exec(om[1])) !== null) {
          if (am[1] !== undefined) lineParts.push(decodePdfLiteral(am[1]));
          else if (am[2] !== undefined) lineParts.push(decodePdfHex(am[2], cmap, cmapKeyLens));
        }
      } else if (om[2] !== undefined) {
        lineParts.push(decodePdfLiteral(om[2]));
      } else if (om[3] !== undefined) {
        lineParts.push(decodePdfHex(om[3], cmap, cmapKeyLens));
      } else if (om[4] !== undefined && lineParts.length > 0) {
        lineParts.push('\n');
      }
    }
    const joined = lineParts.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (joined) pieces.push(joined);
  }
  return pieces.join('\n');
}

function extractPdfText(buf) {
  if (!Buffer.isBuffer(buf) || !buf.subarray(0, 8).toString('latin1').includes('%PDF')) {
    return '';
  }
  const latin = buf.toString('latin1');
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  const decodedStreams = [];
  const cmap = new Map();
  const keyLenSet = new Set();

  let m;
  while ((m = streamRegex.exec(latin)) !== null) {
    const raw = Buffer.from(m[1], 'latin1');
    let decoded = null;
    try {
      decoded = zlib.inflateSync(raw).toString('latin1');
    } catch {
      try {
        decoded = zlib.inflateRawSync(raw).toString('latin1');
      } catch {
        decoded = m[1];
      }
    }
    if (!decoded) continue;
    if (decoded.includes('beginbfchar') || decoded.includes('beginbfrange')) {
      parseToUnicodeCMap(decoded, cmap, keyLenSet);
    }
    if (decoded.includes('BT')) {
      decodedStreams.push(decoded);
    }
  }

  // Prefer longer key widths first (4-hex-char CIDFont before 2-hex-char)
  const cmapKeyLens = [...keyLenSet].sort((a, b) => b - a);

  const chunks = [];
  for (const s of decodedStreams) {
    const txt = extractTextFromPdfContent(s, cmap, cmapKeyLens);
    if (txt) chunks.push(txt);
  }
  if (chunks.length === 0 && latin.includes('BT')) {
    const direct = extractTextFromPdfContent(latin, cmap, cmapKeyLens);
    if (direct) chunks.push(direct);
  }
  return chunks.join('\n').replace(/\n{3,}/g, '\n\n').trim();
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
  if (compact.length < 4) return false;
  // Count standard printable ASCII, Korean Hangul, CJK, and common punctuation
  const readable = (compact.match(/[A-Za-z0-9\uAC00-\uD7A3\u3131-\u318E\u4E00-\u9FFF.,!?;:()[\]{}'"`~@#$%^&*+=_\-/<>\\|]/g) || []).length;
  return readable / compact.length >= 0.72;
}

/**
 * Extract readable text from a buffer based on filename extension.
 * Pass { maxChars: 0 } or a higher limit when the caller performs its own excerpting.
 */
function extractDocumentText(buf, fileName = '', options = {}) {
  const ext = normalizeExt(fileName);
  let text = '';
  let format = ext.replace(/^\./, '') || 'text';

  if (TEXT_EXTENSIONS.has(ext)) {
    text = decodeTextBuffer(buf).text;
  } else if (ext === '.docx') {
    text = extractDocxText(buf);
  } else if (ext === '.hwpx') {
    text = extractHwpxText(buf);
  } else if (ext === '.hwp') {
    text = extractHwpText(buf);
  } else if (ext === '.pdf') {
    const rawPdfText = sanitizeExtractedText(extractPdfText(buf));
    text = isReadablePdfText(rawPdfText) ? rawPdfText : '';
  } else {
    throw new Error(`지원하지 않는 파일 형식입니다: ${ext || '(확장자 없음)'}`);
  }

  text = sanitizeExtractedText(text);
  const rawMax = options && options.maxChars !== undefined ? Number(options.maxChars) : MAX_EXTRACTED_CHARS;
  const maxChars = Number.isFinite(rawMax) ? rawMax : MAX_EXTRACTED_CHARS;
  const truncated = maxChars > 0 && text.length > maxChars;
  const finalText = truncated ? text.slice(0, maxChars) + '\n... (내용이 길어 일부 생략됨)' : text;
  return {
    format,
    text: finalText,
    charCount: text.length,
    truncated,
  };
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
  extractPdfText,
  readZipEntries,
};
