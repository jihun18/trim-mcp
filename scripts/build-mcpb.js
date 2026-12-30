#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency MCPB (.mcpb / Claude Desktop Extension) bundler for trim-mcp.
 * Produces a standard ZIP archive with IEEE 802.3 CRC-32 checksums and an
 * Anthropic MCPB v0.3 compliant manifest.json (no external npm dependencies).
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const REPO_DIR = path.resolve(__dirname, '..');

// Precompute standard IEEE 802.3 CRC-32 table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function toDosTimeDate(date = new Date()) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosTime =
    ((date.getUTCHours() & 0x1F) << 11) |
    ((date.getUTCMinutes() & 0x3F) << 5) |
    ((date.getUTCSeconds() >> 1) & 0x1F);
  const dosDate =
    (((year - 1980) & 0x7F) << 9) |
    (((date.getUTCMonth() + 1) & 0x0F) << 5) |
    (date.getUTCDate() & 0x1F);
  return { dosTime, dosDate };
}

function buildStandardZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { dosTime, dosDate } = toDosTimeDate();

  for (const { name, data } of entries) {
    const cleanName = String(name).replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const crc = crc32(rawBuf);
    const deflated = zlib.deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = deflated.length < rawBuf.length;
    const compBuf = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;
    const utf8Flag = 0x0800; // EFS: UTF-8 filename

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(utf8Flag, 6);
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(dosTime, 10);
    localHdr.writeUInt16LE(dosDate, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);
    localParts.push(localHdr, nameBuf, compBuf);

    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(0x0314, 4); // Unix, ZIP 2.0
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(utf8Flag, 8);
    cdHdr.writeUInt16LE(method, 10);
    cdHdr.writeUInt16LE(dosTime, 12);
    cdHdr.writeUInt16LE(dosDate, 14);
    cdHdr.writeUInt32LE(crc, 16);
    cdHdr.writeUInt32LE(compBuf.length, 20);
    cdHdr.writeUInt32LE(rawBuf.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt16LE(0, 30);
    cdHdr.writeUInt16LE(0, 32);
    cdHdr.writeUInt16LE(0, 34);
    cdHdr.writeUInt16LE(0, 36);
    cdHdr.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cdHdr.writeUInt32LE(offset, 42);
    centralParts.push(cdHdr, nameBuf);

    offset += 30 + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildMcpbManifest(pkg = null) {
  const packageJson = pkg || JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'));
  return {
    $schema: 'https://raw.githubusercontent.com/anthropics/mcpb/main/schemas/mcpb-manifest-v0.3.schema.json',
    manifest_version: '0.3',
    name: packageJson.name || 'trim-mcp',
    display_name: 'TRIM Token Saver',
    version: packageJson.version,
    description: 'Zero-dependency local document (PDF/PPTX/XLSX/DOCX/HWP), code, and log reader with exact citations and interactive savings dashboard.',
    long_description:
      'Search mixed local folders (PDF, PPTX, XLSX, DOCX, HWP/HWPX, code), jump directly to exact coordinates (PDF page, PPTX slide, XLSX sheet/cellRange, JS/TS symbol), compress local logs server-side with verbatim refId raw recovery, and view savings in the built-in interactive dashboard — zero dependencies, 6 model-visible tools.',
    author: {
      name: 'jihun18',
      url: 'https://github.com/jihun18',
    },
    repository: {
      type: 'git',
      url: 'https://github.com/jihun18/trim-mcp.git',
    },
    homepage: 'https://github.com/jihun18/trim-mcp',
    documentation: 'https://github.com/jihun18/trim-mcp#readme',
    support: 'https://github.com/jihun18/trim-mcp/issues',
    icon: 'icon.png',
    license: packageJson.license || 'MIT',
    keywords: [
      'mcp',
      'token-saver',
      'pdf',
      'pptx',
      'xlsx',
      'hwp',
      'korean',
      'log-compression',
      'dashboard',
    ],
    compatibility: {
      claude_desktop: '>=0.10.0',
      platforms: ['darwin', 'win32', 'linux'],
      runtimes: {
        node: '>=22.0.0',
      },
    },
    server: {
      type: 'node',
      entry_point: 'server/mcp-server.js',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/server/mcp-server.js', '--profile', 'claude'],
      },
    },
    tools: [
      {
        name: 'trim_read_excerpt',
        description: 'Read exact PDF page, PPTX slide, XLSX sheet/cellRange, JS/TS symbol, or BM25/outline/range slices.',
      },
      {
        name: 'trim_search_files',
        description: 'Search local folders across code and binary documents (PDF/PPTX/XLSX/DOCX/HWPX/HWP) with exact coordinate citations.',
      },
      {
        name: 'trim_compress_log',
        description: 'Compress local log files server-side (filePath) or inline text and recover verbatim raw lines via refId.',
      },
      {
        name: 'trim_budget_check',
        description: 'Classify task complexity and return token budget and 5-minute prompt cache advice.',
      },
      {
        name: 'trim_checkpoint',
        description: 'Save and load ~100-token cross-chat task handoff checkpoints locally.',
      },
      {
        name: 'trim_dashboard',
        description: 'Open the interactive TRIM Token Saver dashboard and optional project instruction-file token audit.',
      },
    ],
    prompts: [
      {
        name: 'trim-dashboard',
        description: 'Open the live TRIM Token Saver dashboard.',
        text: 'Call trim_dashboard to show my live token savings and checkpoints.',
      },
      {
        name: 'trim-handoff',
        description: 'Save a compact handoff checkpoint before starting a fresh chat.',
        text: 'Save our current goal, key decisions, touched files, and immediate next steps via trim_checkpoint(action="save") so I can continue cleanly in a fresh chat.',
      },
    ],
  };
}

function buildMcpbBundle(outPath = path.join(REPO_DIR, 'dist', 'trim-mcp.mcpb')) {
  const manifest = buildMcpbManifest();
  const entries = [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8') },
    { name: 'icon.png', data: fs.readFileSync(path.join(REPO_DIR, 'assets', 'trim-mcp-icon.png')) },
    { name: 'LICENSE', data: fs.readFileSync(path.join(REPO_DIR, 'LICENSE')) },
    { name: 'README.md', data: fs.readFileSync(path.join(REPO_DIR, 'README.md')) },
    { name: 'server/mcp-server.js', data: fs.readFileSync(path.join(REPO_DIR, 'mcp-server.js')) },
    { name: 'server/trim-core.js', data: fs.readFileSync(path.join(REPO_DIR, 'trim-core.js')) },
    { name: 'server/doc-parser.js', data: fs.readFileSync(path.join(REPO_DIR, 'doc-parser.js')) },
    { name: 'server/profiles.js', data: fs.readFileSync(path.join(REPO_DIR, 'profiles.js')) },
    { name: 'server/ui/dashboard.html', data: fs.readFileSync(path.join(REPO_DIR, 'ui', 'dashboard.html')) },
  ];

  const zipBuf = buildStandardZip(entries);
  const absOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, zipBuf);
  return {
    outPath: absOut,
    version: manifest.version,
    bytes: zipBuf.length,
    files: entries.map((e) => e.name),
    manifest,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let outPath = path.join(REPO_DIR, 'dist', 'trim-mcp.mcpb');
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out' && args[i + 1]) outPath = args[++i];
    else if (args[i].startsWith('--out=')) outPath = args[i].slice('--out='.length);
  }
  const res = buildMcpbBundle(outPath);
  console.log(`Built ${path.basename(res.outPath)} v${res.version} (${(res.bytes / 1024).toFixed(1)} KB, ${res.files.length} files) -> ${res.outPath}`);
}

module.exports = { crc32, buildStandardZip, buildMcpbManifest, buildMcpbBundle };
