'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const {
  tokenizeText,
  selectRelevantExcerpt,
  readFileExcerpt,
  extractJsTsSymbolDeclarations,
  searchFiles,
  compressLogText,
  readCachedLogRange,
  clearLogCache,
  getLogCacheStats,
  evaluateBudget,
  manageCheckpoint,
  recordTrimStat,
  getTrimStats,
  auditInstructionFiles,
  clearTrimStats,
  clearFileCache,
} = require('./trim-core');
const { getProfile, detectProfileFromClientInfo } = require('./profiles');
const { runInstaller, getPlatformPaths } = require('./install');

/**
 * Helper: Build a minimal valid ZIP archive (stored method 0) in pure Node.js
 * for testing real .docx and .hwpx extraction end-to-end.
 */
function buildMiniZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildMiniPdf(text) {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamData = zlib.deflateSync(Buffer.from(`BT /F1 12 Tf (${escaped}) Tj ET`, 'latin1'));
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length ' + streamData.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'),
    streamData,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
}

function buildKoreanCMapPdf() {
  // Maps CIDs via both beginbfchar and beginbfrange to Korean "한글토큰절감" + "가나다"
  const cmapBody = [
    '/CIDInit /ProcSet findresource begin',
    'begincmap',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    '4 beginbfchar',
    '<0101> <D55C>', // 한
    '<0102> <AE00>', // 글
    '<0103> <D1A0>', // 토
    '<0104> <D070>', // 큰
    'endbfchar',
    '2 beginbfrange',
    '<0200> <0201> [<C808> <AC10>]', // 절, 감
    '<0300> <0302> <AC00>', // 가(AC00), 각(AC01), 갂(AC02)
    'endbfrange',
    'endcmap',
  ].join('\n');
  const cmapStream = zlib.deflateSync(Buffer.from(cmapBody, 'latin1'));
  const contentStream = zlib.deflateSync(
    Buffer.from('BT /F1 12 Tf <0101010201030104> Tj 0 -16 Td [<0200> -20 <0201>] TJ T* <03000301> Tj ET', 'latin1')
  );
  return Buffer.concat([
    Buffer.from('%PDF-1.5\n1 0 obj\n<< /Length ' + cmapStream.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'),
    cmapStream,
    Buffer.from('\nendstream\nendobj\n2 0 obj\n<< /Length ' + contentStream.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'),
    contentStream,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
}

test('selectRelevantExcerpt returns full text when within maxChars', () => {
  const shortText = 'Hello world\nThis is a short document.';
  const res = selectRelevantExcerpt(shortText, 'hello', 800);
  assert.equal(res.sliced, false);
  assert.equal(res.text, shortText);
  assert.equal(res.savedPct, 0);
});

test('BM25 + Korean stemming + camelCase tokenizer matches semantic variants accurately', () => {
  const { exact } = tokenizeText('토큰을 refreshAuthToken 방식으로 절감합니다');
  assert.ok(exact.includes('토큰'), 'should stem Korean particle 토큰을 -> 토큰');
  assert.ok(exact.includes('refresh'), 'should split camelCase');
  assert.ok(exact.includes('auth'), 'should split camelCase');
  assert.ok(exact.includes('token'), 'should split camelCase');

  const filler = Array.from({ length: 35 }, (_, i) => `문단 ${i}: 일반적인 날씨와 스포츠 기사 내용입니다.`).join('\n\n');
  const target = '핵심 인증 버그: refreshAuthToken 함수가 만료 60초 전 토큰 갱신에 실패합니다.';
  const fullText = `${filler}\n\n${target}\n\n${filler}`;

  const res = selectRelevantExcerpt(fullText, 'auth token 갱신을 실패하는 버그', 1500);
  assert.equal(res.sliced, true);
  assert.ok(res.text.includes('refreshAuthToken'), 'BM25 + camelCase + Korean stemming should find target chunk');
  assert.ok(res.savedPct > 40, 'should significantly reduce size');
});

test('readFileExcerpt parses large DOCX, HWPX, and PDF beyond 12,000 chars without truncation bug', () => {
  clearFileCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-doc-test-'));
  try {
    // 1. Large DOCX (> 20,000 chars) with target near the very end
    const fillerParas = Array.from(
      { length: 220 },
      (_, i) => `<w:p><w:r><w:t>Filler paragraph ${i}: routine meeting schedule and office logistics.</w:t></w:r></w:p>`
    ).join('');
    const targetPara = '<w:p><w:r><w:t>SPECIAL CLAUSE 99: Patent royalty rate is 3.5 percent for APAC territory.</w:t></w:r></w:p>';
    const docxPath = path.join(tmpDir, 'contract.docx');
    fs.writeFileSync(docxPath, buildMiniZip({ 'word/document.xml': `<w:document><w:body>${fillerParas}${targetPara}</w:body></w:document>` }));

    const docxRes = readFileExcerpt(docxPath, 'patent royalty rate APAC', 1600);
    assert.equal(docxRes.format, 'docx');
    assert.equal(docxRes.cached, false);
    assert.ok(docxRes.originalChars > 15000, 'should extract full >15k chars instead of pre-truncating at 12k');
    assert.ok(docxRes.text.includes('Patent royalty rate is 3.5 percent'), 'should locate clause past 12k chars');

    // Second read should hit mtime cache
    const docxRes2 = readFileExcerpt(docxPath, 'patent royalty rate APAC', 1600);
    assert.equal(docxRes2.cached, true);

    // 2. HWPX parsing
    const hwpxPath = path.join(tmpDir, 'spec.hwpx');
    const hwpxXml =
      '<hs:sec>' +
      '<hp:p><hp:run><hp:t>제1조 목적: 본 문서는 테스트용 명세서입니다.</hp:t></hp:run></hp:p>' +
      '<hp:p><hp:run><hp:t>제2조 청구항: 인공지능 기반 토큰 압축 장치에 관한 핵심 구성요소.</hp:t></hp:run></hp:p>' +
      '</hs:sec>';
    fs.writeFileSync(hwpxPath, buildMiniZip({ 'Contents/section0.xml': hwpxXml }));
    const hwpxRes = readFileExcerpt(hwpxPath, '토큰 압축 청구항', 1200);
    assert.equal(hwpxRes.format, 'hwpx');
    assert.ok(hwpxRes.text.includes('토큰 압축 장치'));

    // 3. PDF parsing
    const pdfPath = path.join(tmpDir, 'brief.pdf');
    fs.writeFileSync(pdfPath, buildMiniPdf('Quarterly Revenue Report: Net margin improved to 24 percent.'));
    const pdfRes = readFileExcerpt(pdfPath, 'net margin revenue', 1200);
    assert.equal(pdfRes.format, 'pdf');
    assert.ok(pdfRes.text.includes('Net margin improved to 24 percent'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('code-aware chunking, outline mode, and lossless range mode work accurately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-code-test-'));
  const codePath = path.join(tmpDir, 'service.js');
  try {
    const funcs = [];
    for (let i = 1; i <= 25; i++) {
      funcs.push(
        `function helperTask${i}(input) {\n` +
        `  const stepA = input + ${i};\n` +
        `  const stepB = stepA * 2;\n` +
        `  const stepC = stepB - 1;\n` +
        `  const stepD = String(stepC);\n` +
        `  return stepD;\n` +
        `}`
      );
    }
    funcs.push(
      `async function rotateSessionJwt(userId, secretKey) {\n` +
      `  const expiresAt = Date.now() + 3600_000;\n` +
      `  return { userId, token: secretKey + ':' + expiresAt, expiresAt };\n` +
      `}`
    );
    fs.writeFileSync(codePath, funcs.join('\n\n'), 'utf8');

    const outline = readFileExcerpt(codePath, '', 2000, { mode: 'outline' });
    assert.equal(outline.mode, 'outline');
    assert.ok(outline.text.includes('rotateSessionJwt'), 'outline should list symbol name');
    assert.ok(outline.savedPct > 60, 'outline should save >60% chars');

    const excerpt = readFileExcerpt(codePath, 'rotate session jwt secret', 1400, { mode: 'excerpt' });
    assert.ok(excerpt.text.includes('rotateSessionJwt'), 'excerpt should find matching function');
    assert.match(excerpt.text, /\[L\d+-L\d+/, 'code excerpt should annotate line ranges');

    // Find line of rotateSessionJwt from outline and read losslessly with range mode
    const m = outline.text.match(/L(\d+):.*rotateSessionJwt/);
    assert.ok(m, 'outline should report exact line number');
    const lineNum = Number(m[1]);
    const range = readFileExcerpt(codePath, '', 2000, { mode: 'range', startLine: lineNum, endLine: lineNum + 4 });
    assert.equal(range.mode, 'range');
    assert.ok(range.text.includes(`${lineNum}: async function rotateSessionJwt`));
    assert.ok(range.text.includes('expiresAt = Date.now() + 3600_000;'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('searchFiles searches project directory, skips node_modules, and supports tree mode', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-search-test-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'));
    fs.mkdirSync(path.join(tmpDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'billing.js'), 'function calculateDiscount(price) {\n  return price * 0.85;\n}\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'readme.md'), '# Project Docs\nBilling discount rules.\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'node_modules', 'pkg', 'ignored.js'), 'function calculateDiscount() {}\n', 'utf8');

    const tree = searchFiles(tmpDir, '', { mode: 'tree' });
    assert.equal(tree.mode, 'tree');
    assert.ok(tree.text.includes('src/billing.js'));
    assert.ok(!tree.text.includes('node_modules'), 'must ignore node_modules');

    const found = searchFiles(tmpDir, 'calculateDiscount price', { mode: 'search' });
    assert.equal(found.mode, 'search');
    assert.ok(found.text.includes('src/billing.js'));
    assert.ok(found.text.includes('L1: function calculateDiscount'));
    assert.ok(!found.text.includes('node_modules'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('compressLogText strips ANSI, folds node_modules frames, keeps summaries, and losslessly compacts JSON arrays', () => {
  // 1. Verbose log with ANSI codes + node_modules stack frames + test summary
  const lines = [
    '\x1b[32mStarting test suite...\x1b[0m',
    ...Array.from({ length: 30 }, () => '\x1b[90mINFO downloading dependency package-xyz\x1b[0m'),
    '\x1b[31mERROR: Cannot find module "./missing-file"\x1b[0m',
    '    at Object.<anonymous> (/app/index.js:12:5)',
    '    at Module._compile (node:internal/modules/cjs/loader:1358:14)',
    '    at Function.Module._load (/app/node_modules/pkg/index.js:42:9)',
    '    at Module.require (node:internal/modules/cjs/loader:1143:19)',
    ...Array.from({ length: 40 }, (_, i) => `DEBUG trace line ${i}`),
    'Tests: 14 passed, 1 failed, 15 total',
    'Build failed with exit code 1',
  ];
  const res = compressLogText(lines.join('\n'), 30);
  assert.equal(res.mode, 'log');
  assert.ok(!res.text.includes('\x1b['), 'ANSI escape codes must be stripped');
  assert.ok(res.text.includes('ERROR: Cannot find module'), 'error must be preserved');
  assert.ok(res.text.includes('/app/index.js:12:5'), 'user stack frame must be preserved');
  assert.ok(res.text.includes('internal/node_modules stack frames folded'), 'internal frames should be folded');
  assert.ok(res.text.includes('14 passed, 1 failed'), 'test summary must be preserved');

  // 2. Lossless JSON array compaction
  const records = Array.from({ length: 20 }, (_, i) => ({
    transaction_id: `tx_${i}`,
    customer_email: `user${i}@example.com`,
    subscription_plan: i % 2 === 0 ? 'free' : 'pro',
    monthly_token_quota: i * 1000,
  }));
  const rawJson = JSON.stringify(records, null, 2);
  const jsonRes = compressLogText(rawJson);
  assert.equal(jsonRes.mode, 'lossless-json');
  assert.ok(jsonRes.savedPct > 40, 'columnar JSON compaction should save >40% chars');

  // Verify 100% lossless round-trip reconstruction
  const compacted = JSON.parse(jsonRes.text);
  const reconstructed = compacted._rows.map((row) =>
    Object.fromEntries(compacted._schema.map((k, idx) => [k, row[idx]]))
  );
  assert.deepEqual(reconstructed, records);

  // 3. Git diff compression: collapses lockfiles & trims long context, keeps 100% of real code hunks
  const lockfileNoise = Array.from({ length: 60 }, (_, i) => `+    "dep-${i}": "^1.0.${i}",`).join('\n');
  const unchangedCtx = Array.from({ length: 15 }, (_, i) => ` const ctx${i} = ${i};`).join('\n');
  const sampleDiff = [
    'diff --git a/package-lock.json b/package-lock.json',
    'index 1111111..2222222 100644',
    '--- a/package-lock.json',
    '+++ b/package-lock.json',
    '@@ -1,3 +1,63 @@',
    lockfileNoise,
    'diff --git a/src/auth.js b/src/auth.js',
    'index 3333333..4444444 100644',
    '--- a/src/auth.js',
    '+++ b/src/auth.js',
    '@@ -10,18 +10,19 @@ function verifyToken(tok) {',
    unchangedCtx,
    '-  if (!tok) return false;',
    '+  if (!tok || tok.length < 16) return false;',
    unchangedCtx,
  ].join('\n');
  const diffRes = compressLogText(sampleDiff, 25);
  assert.equal(diffRes.mode, 'git-diff');
  assert.equal(diffRes.lockfilesCollapsed, 1);
  assert.ok(diffRes.savedPct > 50, 'git diff compressor should save >50%');
  assert.ok(diffRes.text.includes('lockfile/generated file collapsed'), 'lockfile should be collapsed to 1-line summary');
  assert.ok(diffRes.text.includes('+  if (!tok || tok.length < 16) return false;'), 'real code change must be 100% preserved');
  assert.ok(diffRes.text.includes('unchanged context lines omitted'), 'long unchanged context should be trimmed');
});

test('evaluateBudget classifies tiers and includes quality guardrail + token estimate', () => {
  const lite = evaluateBudget('영어로 번역해줘: 안녕하세요', true);
  assert.equal(lite.recommendedTier, 'lite');
  assert.equal(lite.recommendedEffort, 'low');
  assert.ok(lite.estimatedInputTokens > 0);
  assert.ok(lite.qualityGuardrail.includes('preserve reasoning depth'));

  const pro = evaluateBudget(
    'Design a distributed multi-region architecture for our payment service, fix the deadlock, and refactor the migration plan step by step with failure recovery. ' + 'x'.repeat(250)
  );
  assert.equal(pro.recommendedTier, 'pro');
  assert.equal(pro.recommendedEffort, 'high');
  assert.ok(pro.guidance.includes('Plan-and-Budget'));
});

test('Korean CIDFont PDF ToUnicode CMap and Windows EUC-KR/CP949 text files decode cleanly', () => {
  clearFileCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-ko-test-'));
  try {
    // 1. Korean PDF with ToUnicode CMap (beginbfchar + beginbfrange)
    const koPdfPath = path.join(tmpDir, 'korean_cid.pdf');
    fs.writeFileSync(koPdfPath, buildKoreanCMapPdf());
    const pdfRes = readFileExcerpt(koPdfPath, '토큰 절감', 1200);
    assert.equal(pdfRes.format, 'pdf');
    assert.ok(pdfRes.text.includes('한글토큰'), `expected 한글토큰 in "${pdfRes.text}"`);
    assert.ok(pdfRes.text.includes('절감'), `expected 절감 in "${pdfRes.text}"`);
    assert.ok(pdfRes.text.includes('가각'), `expected 가각 from bfrange in "${pdfRes.text}"`);

    // 2. EUC-KR / CP949 legacy Korean text file ("한글 로그 테스트")
    // EUC-KR bytes: 한(C7 D1) 글(B1 DB) ' '(20) 로(B7 CE) 그(B1 D7) ' '(20) 테(C5 D7) 스(BD BA) 트(C6 AE)
    const eucKrBuf = Buffer.from([
      0xC7, 0xD1, 0xB1, 0xDB, 0x20,
      0xB7, 0xCE, 0xB1, 0xD7, 0x20,
      0xC5, 0xD7, 0xBD, 0xBA, 0xC6, 0xAE,
    ]);
    const eucPath = path.join(tmpDir, 'legacy_euckr.txt');
    fs.writeFileSync(eucPath, eucKrBuf);
    const eucRes = readFileExcerpt(eucPath, '로그', 1200);
    assert.equal(eucRes.encoding, 'euc-kr');
    assert.equal(eucRes.text, '한글 로그 테스트');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('manageCheckpoint saves, lists, loads, and deletes compact handoff state', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-cp-test-'));
  const storePath = path.join(tmpDir, 'checkpoints.json');
  try {
    const saved = manageCheckpoint({
      action: 'save',
      id: 'claude-free',
      goal: 'Upgrade trim-mcp without losing quality',
      decisions: ['Use BM25 + CMap parser', 'Keep schema to 5 lean tools'],
      files: ['doc-parser.js', 'trim-core.js'],
      next: ['Connect Claude Desktop config'],
      notes: 'Zero npm dependencies required',
      storePath,
    });
    assert.equal(saved.action, 'save');
    assert.ok(saved.estimatedTokens > 0 && saved.estimatedTokens < 250);

    const listed = manageCheckpoint({ action: 'list', storePath });
    assert.equal(listed.count, 1);
    assert.ok(listed.text.includes('claude-free'));

    const loaded = manageCheckpoint({ action: 'load', id: 'claude-free', storePath });
    assert.equal(loaded.found, true);
    assert.ok(loaded.text.includes('Goal: Upgrade trim-mcp without losing quality'));
    assert.ok(loaded.text.includes('Use BM25 + CMap parser'));
    assert.ok(loaded.text.includes('Connect Claude Desktop config'));

    const deleted = manageCheckpoint({ action: 'delete', id: 'claude-free', storePath });
    assert.equal(deleted.deleted, true);
    const afterDelete = manageCheckpoint({ action: 'load', id: 'claude-free', storePath });
    assert.equal(afterDelete.found, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP stdio server handles all tools, auto-instructions, MCP App UI resource, prompts, and UTF-8 framing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-mcp-e2e-'));
  const tmpFile = path.join(tmpDir, 'sample.js');
  const cpFile = path.join(tmpDir, 'cp.json');
  const statsFile = path.join(tmpDir, 'stats.jsonl');
  const filler = Array.from({ length: 40 }, (_, i) => `function filler${i}() { return ${i}; }\n`).join('\n');
  fs.writeFileSync(tmpFile, `${filler}\nfunction verifyKoreanToken() {\n  return '한글_검증_성공_ok';\n}\n`, 'utf8');

  const serverPath = path.join(__dirname, 'mcp-server.js');
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
  });

  const responses = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  const waitForId = (id, timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      const start = Date.now();
      const timer = setInterval(() => {
        const found = responses.find((r) => r.id === id);
        if (found) {
          clearInterval(timer);
          resolve(found);
        } else if (Date.now() - start > timeoutMs) {
          clearInterval(timer);
          reject(new Error(`Timeout waiting for response id=${id}`));
        }
      }, 20);
    });

  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '2.0' } },
    });
    const initRes = await waitForId(1);
    assert.equal(initRes.result.serverInfo.name, 'trim-mcp');
    assert.equal(initRes.result.serverInfo.version, '2.14.6');
    assert.ok(initRes.result.instructions.includes('AUTOMATIC TOKEN SAVING'), 'initialize must return automatic instructions');
    assert.ok(initRes.result.capabilities.resources, 'must advertise resources capability for MCP App');
    assert.ok(initRes.result.capabilities.prompts, 'must advertise prompts capability');

    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listRes = await waitForId(2);
    const modelTools = listRes.result.tools
      .filter((t) => !(t._meta && t._meta.ui && Array.isArray(t._meta.ui.visibility) && !t._meta.ui.visibility.includes('model')))
      .map((t) => t.name)
      .sort();
    assert.deepEqual(modelTools, [
      'trim_budget_check',
      'trim_checkpoint',
      'trim_compress_log',
      'trim_dashboard',
      'trim_read_excerpt',
      'trim_search_files',
    ]);
    const dashTool = listRes.result.tools.find((t) => t.name === 'trim_dashboard');
    assert.equal(dashTool._meta.ui.resourceUri, 'ui://trim/dashboard.html');
    assert.equal(dashTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);

    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'trim_read_excerpt',
        arguments: { path: tmpFile, mode: 'outline' },
      },
    });
    const outlineRes = await waitForId(3);
    assert.ok(outlineRes.result.content[0].text.includes('verifyKoreanToken'));

    send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'trim_search_files',
        arguments: { dir: tmpDir, query: '한글_검증_성공' },
      },
    });
    const searchRes = await waitForId(4);
    assert.ok(searchRes.result.content[0].text.includes('sample.js'));

    send({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'trim_compress_log',
        arguments: { text: 'INFO ok\n'.repeat(50) + 'ERROR boom\n', maxLines: 30 },
      },
    });
    const logRes = await waitForId(5);
    assert.ok(logRes.result.content[0].text.includes('ERROR boom'));

    send({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'trim_budget_check',
        arguments: { prompt: '영어로 번역해줘: 안녕', concise: true },
      },
    });
    const budgetRes = await waitForId(6);
    assert.ok(budgetRes.result.content[0].text.includes('"recommendedTier": "lite"'));

    send({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'trim_checkpoint',
        arguments: { action: 'save', id: 'e2e', goal: '새 채팅 핸드오프 검증', next: ['다음 단계 실행'] },
      },
    });
    const cpSaveRes = await waitForId(7);
    assert.ok(cpSaveRes.result.content[0].text.includes('Saved checkpoint "e2e"'));

    send({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'trim_checkpoint', arguments: { action: 'load', id: 'e2e' } },
    });
    const cpLoadRes = await waitForId(8);
    assert.ok(cpLoadRes.result.content[0].text.includes('새 채팅 핸드오프 검증'));

    // Verify MCP App UI resource & dashboard structuredContent & live recorded stats
    send({ jsonrpc: '2.0', id: 9, method: 'resources/read', params: { uri: 'ui://trim/dashboard.html' } });
    const uiRes = await waitForId(9);
    assert.equal(uiRes.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(uiRes.result.contents[0].text.includes('TRIM Token Saver'));

    send({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'trim_dashboard', arguments: {} } });
    const dashRes = await waitForId(10);
    assert.ok(dashRes.result.structuredContent.totalCalls >= 3, 'dashboard should reflect recorded tool calls');
    assert.ok(dashRes.result.structuredContent.totalSavedTokens > 0, 'dashboard should track saved tokens');
    assert.equal(dashRes.result.structuredContent.promptCache.likelyWarm, true);

    send({ jsonrpc: '2.0', id: 11, method: 'prompts/list', params: {} });
    const promptsRes = await waitForId(11);
    assert.ok(promptsRes.result.prompts.some((p) => p.name === 'trim-dashboard'));
  } finally {
    child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Also test byte-accurate Content-Length framing with Korean multibyte characters
  const child2 = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    const framedReply = await new Promise((resolve, reject) => {
      let outBuf = Buffer.alloc(0);
      const timer = setTimeout(() => reject(new Error('Content-Length framing timeout')), 5000);
      child2.stdout.on('data', (chunk) => {
        outBuf = Buffer.concat([outBuf, chunk]);
        const idx = outBuf.indexOf(Buffer.from('\r\n\r\n'));
        if (idx !== -1) {
          const header = outBuf.subarray(0, idx).toString('ascii');
          const m = header.match(/Content-Length:\s*(\d+)/i);
          if (m) {
            const len = parseInt(m[1], 10);
            if (outBuf.length >= idx + 4 + len) {
              clearTimeout(timer);
              resolve(JSON.parse(outBuf.subarray(idx + 4, idx + 4 + len).toString('utf8')));
            }
          }
        }
      });
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'trim_budget_check', arguments: { prompt: '한글 멀티바이트 프레이밍 테스트', concise: true } },
      });
      const byteLen = Buffer.byteLength(payload, 'utf8');
      child2.stdin.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`);
    });
    assert.equal(framedReply.id, 99);
    assert.ok(framedReply.result.content[0].text.includes('"recommendedTier"'));
  } finally {
    child2.kill();
  }
});

test('platform profiles auto-detect clientInfo and optimize schema & XML/Markdown framing', async () => {
  assert.equal(detectProfileFromClientInfo({ name: 'claude-ai' }), 'claude');
  assert.equal(detectProfileFromClientInfo({ name: 'antigravity-host' }), 'antigravity');
  assert.equal(detectProfileFromClientInfo({ name: 'gemini-cli' }), 'gemini');
  assert.equal(detectProfileFromClientInfo({ name: 'codex-cli' }), 'chatgpt');

  // Verify antigravity profile has smaller schema descriptions than claude/chatgpt
  const agyDescLen = Object.values(getProfile('antigravity').toolDescriptions).join('').length;
  const claudeDescLen = Object.values(getProfile('claude').toolDescriptions).join('').length;
  assert.ok(agyDescLen < claudeDescLen, 'antigravity profile should keep ultra-lean descriptions');

  // Auto-detect claude-ai over stdio -> should switch to XML output and profile="claude"
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-profile-stdio-'));
  const serverPath = path.join(__dirname, 'mcp-server.js');
  const child = spawn(process.execPath, [serverPath, '--profile', 'auto'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      TRIM_CHECKPOINT_FILE: path.join(tmpDir, 'cp.json'),
      TRIM_STATS_FILE: path.join(tmpDir, 'stats.jsonl'),
    },
  });
  const responses = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });
  const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
  const wait = (id) =>
    new Promise((resolve, reject) => {
      const start = Date.now();
      const t = setInterval(() => {
        const hit = responses.find((r) => r.id === id);
        if (hit) { clearInterval(t); resolve(hit); }
        else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
      }, 20);
    });

  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1.0' } },
    });
    const init = await wait(1);
    assert.equal(init.result.serverInfo.profile, 'claude');

    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: 'INFO a\n'.repeat(40) + 'ERROR x\n' } } });
    const logOut = await wait(2);
    assert.ok(logOut.result.content[0].text.startsWith('<trim_log '), 'claude profile should wrap output in XML tags');
  } finally {
    child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('install.js safely installs, preserves indented TOML & .orig.bak, works cross-platform, and uninstalls', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-install-home-'));
  const fakeAppData = path.join(fakeHome, 'AppData', 'Roaming');
  try {
    const platPaths = getPlatformPaths({ homeDir: fakeHome, appDataDir: fakeAppData });
    const claudeCfg = platPaths['claude-desktop'].configPath;
    fs.mkdirSync(path.dirname(claudeCfg), { recursive: true });
    const origClaudeJson = JSON.stringify({ mcpServers: { existing: { command: 'echo', args: ['hi'] } } });
    fs.writeFileSync(claudeCfg, origClaudeJson, 'utf8');

    // Seed Codex config.toml WITH [mcp_servers.trim] followed by an INDENTED server section (P1 regression!)
    const codexDir = path.join(fakeHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexCfg = path.join(codexDir, 'config.toml');
    const origCodexToml = [
      'model = "gpt-5"',
      '',
      '[mcp_servers.trim]',
      'command = "node"',
      'args = ["old-trim.js"]',
      '',
      '  [mcp_servers.other_server]',
      '  command = "uvx"',
      '  args = ["other-mcp"]',
      '',
    ].join('\n');
    fs.writeFileSync(codexCfg, origCodexToml, 'utf8');

    // 1. Install Claude Desktop (cross-platform path) + verify existing server preserved & .orig.bak created
    const resClaude = runInstaller(['--target', 'claude-desktop', '--home', fakeHome, '--appdata', fakeAppData], {});
    assert.equal(resClaude.ok, true);
    const parsedClaude = JSON.parse(fs.readFileSync(claudeCfg, 'utf8'));
    assert.ok(parsedClaude.mcpServers.existing, 'existing MCP server must be preserved');
    assert.deepEqual(parsedClaude.mcpServers.trim.args.slice(-2), ['--profile', 'claude']);
    assert.ok(fs.existsSync(`${claudeCfg}.orig.bak`), 'original backup file must be created');

    // 2. Install Codex TOML -> indented [mcp_servers.other_server] MUST survive intact!
    const resCodex = runInstaller(['--target', 'codex', '--home', fakeHome, '--appdata', fakeAppData], {});
    assert.equal(resCodex.ok, true);
    const tomlAfter = fs.readFileSync(codexCfg, 'utf8');
    assert.ok(tomlAfter.includes('model = "gpt-5"'), 'existing TOML settings must be preserved');
    assert.ok(tomlAfter.includes('[mcp_servers.trim]'));
    assert.ok(tomlAfter.includes('"--profile", "chatgpt"'));
    assert.ok(tomlAfter.includes('[mcp_servers.other_server]'), 'indented sibling MCP server must NOT be deleted');
    assert.ok(tomlAfter.includes('other-mcp'), 'indented sibling MCP server args must NOT be deleted');
    const agentsMd = fs.readFileSync(path.join(codexDir, 'AGENTS.md'), 'utf8');
    assert.ok(agentsMd.includes('<!-- trim-mcp:start -->'), 'codex AGENTS.md should receive auto-use rule block');

    // Verify install receipt created
    const receiptPath = path.join(fakeHome, '.trim-mcp', '.trim-install.json');
    assert.ok(fs.existsSync(receiptPath), '.trim-install.json receipt should exist');

    // 3. Auto-detect from active env var (CLAUDECODE=1)
    const resAuto = runInstaller(['--target', 'auto', '--dry-run', '--home', fakeHome, '--appdata', fakeAppData], { CLAUDECODE: '1' });
    assert.equal(resAuto.ok, true);
    assert.equal(resAuto.results[0].target, 'claude-code');
    assert.equal(resAuto.results[0].profile, 'claude');

    // 4. Uninstall Codex -> indented sibling server survives AND .orig.bak still equals original pre-trim TOML!
    fs.writeFileSync(path.join(codexDir, 'AGENTS.md'), '# My Custom Rule\n\n' + agentsMd, 'utf8');
    runInstaller(['--target', 'codex', '--uninstall', '--home', fakeHome, '--appdata', fakeAppData], {});
    const tomlAfterUn = fs.readFileSync(codexCfg, 'utf8');
    assert.ok(!tomlAfterUn.includes('[mcp_servers.trim]'), 'trim section must be removed');
    assert.ok(tomlAfterUn.includes('[mcp_servers.other_server]'), 'indented sibling server must survive uninstall');
    assert.equal(fs.readFileSync(`${codexCfg}.orig.bak`, 'utf8'), origCodexToml, '.orig.bak must never be overwritten');
    const cleanedAgents = fs.readFileSync(path.join(codexDir, 'AGENTS.md'), 'utf8');
    assert.ok(cleanedAgents.includes('# My Custom Rule'), 'user custom rules must survive uninstall');
    assert.ok(!cleanedAgents.includes('<!-- trim-mcp:start -->'), 'trim rule block must be cleanly stripped');

    // 5. Uninstall Claude Desktop cleanly -> .orig.bak preserved
    const resUn = runInstaller(['--target', 'claude-desktop', '--uninstall', '--home', fakeHome, '--appdata', fakeAppData], {});
    assert.equal(resUn.ok, true);
    const afterUn = JSON.parse(fs.readFileSync(claudeCfg, 'utf8'));
    assert.equal(afterUn.mcpServers.trim, undefined);
    assert.ok(afterUn.mcpServers.existing, 'existing server must still remain after uninstall');
    assert.equal(fs.readFileSync(`${claudeCfg}.orig.bak`, 'utf8'), origClaudeJson);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('P1 regressions: quoted Korean git diff, JSON missing-vs-null & bigints, multi-font PDF CMap & short PDF', () => {
  // 1. Git C-quoted Korean filename diff (78+ lines) must preserve ALL +/- lines
  const ctxLines = Array.from({ length: 40 }, (_, i) => ` const line${i} = ${i};`).join('\n');
  const quotedKoDiff = [
    'diff --git "a/\\355\\225\\234\\352\\270\\200.js" "b/\\355\\225\\234\\352\\270\\200.js"',
    'index 1234567..89abcde 100644',
    '--- "a/\\355\\225\\234\\352\\270\\200.js"',
    '+++ "b/\\355\\225\\234\\352\\270\\200.js"',
    '@@ -1,42 +1,42 @@',
    ctxLines,
    '-const oldKorean = "이전값";',
    '+const newKorean = "변경값";',
    ctxLines,
  ].join('\n');
  const koDiffRes = compressLogText(quotedKoDiff, 25);
  assert.equal(koDiffRes.mode, 'git-diff');
  assert.ok(koDiffRes.text.includes('-const oldKorean = "이전값";'), 'deleted line must be preserved');
  assert.ok(koDiffRes.text.includes('+const newKorean = "변경값";'), 'added line must be preserved');

  // 2. JSON with missing vs explicit null AND unsafe 64-bit integer must NOT be altered
  const rawMixedJson = JSON.stringify([
    { id: 1, opt: null, label: 'alpha-record-padding-text' },
    { id: 2, label: 'beta-record-padding-text-missing-opt' },
    { id: 3, opt: 'yes', label: 'gamma-record-padding-text' },
    { id: 4, opt: null, label: 'delta-record-padding-text' },
    { id: 5, opt: 'no', label: 'epsilon-record-padding-text' },
  ], null, 2);
  const mixedRes = compressLogText(rawMixedJson);
  assert.equal(mixedRes.mode, 'json-unmodified', 'non-uniform missing vs null must stay unmodified');
  assert.equal(mixedRes.text, rawMixedJson);

  const rawBigIntJson = '[\n' +
    '  {"big_id": 9007199254740993, "name": "item-one-padding-data-here"},\n' +
    '  {"big_id": 9007199254740995, "name": "item-two-padding-data-here"},\n' +
    '  {"big_id": 9007199254740997, "name": "item-three-padding-data-here"},\n' +
    '  {"big_id": 9007199254740999, "name": "item-four-padding-data-here"},\n' +
    '  {"big_id": 9007199254741001, "name": "item-five-padding-data-here"}\n' +
    ']';
  const bigRes = compressLogText(rawBigIntJson);
  assert.equal(bigRes.mode, 'json-unmodified', 'unsafe 64-bit integer JSON must stay unmodified');
  assert.ok(bigRes.text.includes('9007199254740993'), 'exact 64-bit integer literal must not be rounded');

  // 3. Multi-font Korean PDF: /F1 maps <0001> -> 가, /F2 maps <0001> -> 나 (same glyph code!)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-p1-pdf-'));
  try {
    const cmap1 = zlib.deflateSync(Buffer.from('begincmap\n1 beginbfchar\n<0001> <AC00>\nendbfchar\nendcmap', 'latin1'));
    const cmap2 = zlib.deflateSync(Buffer.from('begincmap\n1 beginbfchar\n<0001> <B098>\nendbfchar\nendcmap', 'latin1'));
    const pageStream = zlib.deflateSync(
      Buffer.from('BT /F1 12 Tf <0001000100010001> Tj 0 -16 Td /F2 12 Tf <0001000100010001> Tj ET', 'latin1')
    );
    const multiFontPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Page /Resources << /Font << /F1 2 0 R /F2 3 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Font /ToUnicode 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Font /ToUnicode 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${cmap1.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      cmap1,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${cmap2.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      cmap2,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`6 0 obj\n<< /Length ${pageStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      pageStream,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const mfPath = path.join(tmpDir, 'multifont.pdf');
    fs.writeFileSync(mfPath, multiFontPdf);
    const mfRes = readFileExcerpt(mfPath, '가가가가', 1200);
    assert.ok(mfRes.text.includes('가가가가'), `expected 가가가가 in "${mfRes.text}"`);
    assert.ok(mfRes.text.includes('나나나나'), `expected 나나나나 in "${mfRes.text}"`);

    // 4. Short 2-char "OK" PDF must NOT be dropped
    const okPath = path.join(tmpDir, 'ok.pdf');
    fs.writeFileSync(okPath, buildMiniPdf('OK'));
    const okRes = readFileExcerpt(okPath, '', 1200);
    assert.equal(okRes.text, 'OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2 regressions: exact line numbers with leading blanks, range validation/cap, 251-file pagination, root guard, protocol negotiation, and storePath block', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-p2-test-'));
  try {
    // 1. Leading blank lines must NOT shift excerpt line numbers
    const lines = ['', '', ...Array.from({ length: 20 }, (_, i) => `const pad${i} = "${'x'.repeat(50)}";`), 'function exactLine23Target() {', '  return "needle_at_23";', '}', ...Array.from({ length: 20 }, (_, i) => `const tail${i} = "${'y'.repeat(50)}";`)];
    const leadFile = path.join(tmpDir, 'leading.js');
    fs.writeFileSync(leadFile, lines.join('\n'), 'utf8');
    const ex = readFileExcerpt(leadFile, 'exactLine23Target needle_at_23', 1000);
    const m = ex.text.match(/\[L(\d+)-L(\d+)[^\]]*exactLine23Target\]/);
    assert.ok(m, `expected line range header for exactLine23Target in:\n${ex.text}`);
    assert.equal(Number(m[1]), 23, 'line number must match exact 1-based original line 23');

    // 2. range fractional validation + single ultra-long line maxChars enforcement
    assert.throws(() => readFileExcerpt(leadFile, '', 1000, { mode: 'range', startLine: 1.5, endLine: 5 }), /positive integer/);
    const longLineFile = path.join(tmpDir, 'longline.txt');
    fs.writeFileSync(longLineFile, 'A'.repeat(30045), 'utf8');
    const rng = readFileExcerpt(longLineFile, '', 600, { mode: 'range', startLine: 1, endLine: 1 });
    assert.ok(rng.outputChars <= 600, `single long line must respect maxChars=600 (got ${rng.outputChars})`);

    // 3. 251-file directory reports PARTIAL SCAN and finds file #251 with offset=250
    const bigDir = path.join(tmpDir, 'many');
    fs.mkdirSync(bigDir);
    for (let i = 1; i <= 250; i++) {
      fs.writeFileSync(path.join(bigDir, `f_${String(i).padStart(3, '0')}.txt`), 'ordinary content\n', 'utf8');
    }
    fs.writeFileSync(path.join(bigDir, 'f_251.txt'), 'UNIQUE_251_MARKER_FOUND\n', 'utf8');
    const page1 = searchFiles(bigDir, 'UNIQUE_251_MARKER_FOUND');
    assert.equal(page1.truncated, true);
    assert.equal(page1.nextOffset, 250);
    assert.ok(page1.text.includes('PARTIAL SCAN'), 'must clearly warn about partial scan');
    const page2 = searchFiles(bigDir, 'UNIQUE_251_MARKER_FOUND', { offset: 250 });
    assert.equal(page2.truncated, false);
    assert.ok(page2.text.includes('f_251.txt'), 'offset=250 should locate file #251');

    // 4. Allowed-roots boundary blocks access outside root
    const allowedDir = path.join(tmpDir, 'allowed');
    fs.mkdirSync(allowedDir);
    assert.throws(() => readFileExcerpt(leadFile, '', 1000, { allowedRoots: [allowedDir] }), /Access denied/);

    // 5. MCP protocol negotiation + storePath injection block
    const serverPath = path.join(__dirname, 'mcp-server.js');
    const safeCp = path.join(tmpDir, 'safe-cp.json');
    const injectedCp = path.join(tmpDir, 'injected-cp.json');
    const child = spawn(process.execPath, [serverPath, '--root', allowedDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: safeCp, TRIM_STATS_FILE: path.join(tmpDir, 'stats.jsonl') },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const l = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (l) responses.push(JSON.parse(l));
      }
    });
    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    const wait = (id) =>
      new Promise((resolve, reject) => {
        const t0 = Date.now();
        const iv = setInterval(() => {
          const hit = responses.find((r) => r.id === id);
          if (hit) { clearInterval(iv); resolve(hit); }
          else if (Date.now() - t0 > 5000) { clearInterval(iv); reject(new Error(`Timeout id=${id}`)); }
        }, 20);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01', capabilities: {} } });
      const init = await wait(1);
      assert.equal(init.result.protocolVersion, '2025-03-26', 'unsupported protocol version must negotiate to supported version');

      send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'trim_checkpoint', arguments: { action: 'save', id: 'sec', goal: 'test', storePath: injectedCp } },
      });
      await wait(2);
      assert.equal(fs.existsSync(injectedCp), false, 'injected storePath argument must be ignored');
      assert.equal(fs.existsSync(safeCp), true, 'checkpoint must write only to server-controlled path');

      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: leadFile } } });
      const blocked = await wait(3);
      assert.equal(blocked.result.isError, true, '--root must reject out-of-root reads');
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('local stats telemetry tracks savings and 5-minute prompt cache warm/cold transitions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-stats-test-'));
  const statsPath = path.join(tmpDir, 'stats.jsonl');
  const cpPath = path.join(tmpDir, 'cp.json');
  try {
    const rec = recordTrimStat({ tool: 'trim_read_excerpt', profile: 'claude', target: 'spec.pdf', originalChars: 10000, outputChars: 2000, savedPct: 80, cached: true }, statsPath);
    assert.ok(rec && rec.savedChars === 8000);

    const warm = getTrimStats({ statsPath, checkpointPath: cpPath, now: rec.ts + 60_000 });
    assert.equal(warm.totalCalls, 1);
    assert.equal(warm.avgSavedPct, 80);
    assert.equal(warm.measuredSavedChars, 8000);
    assert.equal(warm.cacheHits, 1);
    assert.equal(warm.promptCache.estimated, true);
    assert.equal(warm.promptCache.likelyWarm, true);

    const cold = getTrimStats({ statsPath, checkpointPath: cpPath, now: rec.ts + 6 * 60_000 });
    assert.equal(cold.promptCache.likelyWarm, false);
    assert.ok(cold.promptCache.advice.includes('>5 min'));

    clearTrimStats(statsPath);
    const empty = getTrimStats({ statsPath, checkpointPath: cpPath });
    assert.equal(empty.totalCalls, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.1 audit round-2 regressions: quoted TOML key, comment triple-quotes, inline table guard, git diff --cc, JSON 1e400/1e-400, PDF literal CMap & font isolation, range budget, legacy stats', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r2-test-'));
  try {
    // 1a. TOML: [mcp_servers."trim.metrics"] and # """ comment inside [mcp_servers.trim] must NOT delete sibling servers
    const fakeHome = path.join(tmpDir, 'home');
    const codexDir = path.join(fakeHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexCfg = path.join(codexDir, 'config.toml');
    const complexToml = [
      'model = "gpt-5"',
      '',
      '[mcp_servers.trim]',
      '# """ triple quote inside comment must not eat following tables',
      'command = "node"',
      'args = ["old.js"]',
      '',
      '[mcp_servers."trim.metrics"]',
      'command = "node"',
      'args = ["metrics.js"]',
      '',
      '[mcp_servers.sibling]',
      'command = "uvx"',
      'args = ["sibling-mcp"]',
      '',
    ].join('\n');
    fs.writeFileSync(codexCfg, complexToml, 'utf8');

    const r1 = runInstaller(['--target', 'codex', '--home', fakeHome], {});
    assert.equal(r1.ok, true);
    const afterInstall = fs.readFileSync(codexCfg, 'utf8');
    assert.ok(afterInstall.includes('[mcp_servers."trim.metrics"]'), 'quoted dotted server key trim.metrics must survive');
    assert.ok(afterInstall.includes('metrics.js'));
    assert.ok(afterInstall.includes('[mcp_servers.sibling]'), 'server after triple-quote comment must survive');

    // 1b. TOML: inline `mcp_servers = { ... }` must refuse safely without corrupting file
    const inlineHome = path.join(tmpDir, 'inline-home');
    const inlineCodexDir = path.join(inlineHome, '.codex');
    fs.mkdirSync(inlineCodexDir, { recursive: true });
    const inlineCfg = path.join(inlineCodexDir, 'config.toml');
    const inlineRaw = 'mcp_servers = { other = { command = "echo", args = ["ok"] } }\n';
    fs.writeFileSync(inlineCfg, inlineRaw, 'utf8');
    assert.throws(
      () => runInstaller(['--target', 'codex', '--home', inlineHome], {}),
      /inline table/i
    );
    assert.equal(fs.readFileSync(inlineCfg, 'utf8'), inlineRaw, 'inline-table config.toml must remain untouched on refusal');

    // 2. Git combined conflict diff (`git diff --cc`) must preserve 100% of conflict & branch lines
    const ccBody = Array.from({ length: 40 }, (_, i) => `  unchanged line ${i}`).join('\n');
    const ccDiff = [
      'diff --cc src/conflict.js',
      'index 1111111,2222222..0000000',
      '--- a/src/conflict.js',
      '+++ b/src/conflict.js',
      '@@@ -1,42 -1,42 +1,48 @@@',
      ccBody,
      '++<<<<<<< HEAD',
      '+ const branchA = "keep-a";',
      '++=======',
      ' +const branchB = "keep-b";',
      '++>>>>>>> feature',
      ccBody,
    ].join('\n');
    const ccRes = compressLogText(ccDiff, 20);
    assert.equal(ccRes.mode, 'git-diff');
    assert.ok(ccRes.text.includes('+ const branchA = "keep-a";'), 'branch A change must be preserved');
    assert.ok(ccRes.text.includes(' +const branchB = "keep-b";'), 'branch B change must be preserved');
    assert.ok(ccRes.text.includes('++<<<<<<< HEAD'), 'conflict markers must be preserved');

    // 3. JSON with extreme exponents (1e400 -> Infinity/null, 1e-400 -> 0) must stay unmodified
    const expJson = '[\n' +
      '  {"v": 1e400, "desc": "overflow-test-padding-one-1234567890"},\n' +
      '  {"v": 1e-400, "desc": "underflow-test-padding-two-1234567890"},\n' +
      '  {"v": 42, "desc": "normal-test-padding-three-1234567890"},\n' +
      '  {"v": 43, "desc": "normal-test-padding-four-1234567890"},\n' +
      '  {"v": 44, "desc": "normal-test-padding-five-1234567890"}\n' +
      ']';
    const expRes = compressLogText(expJson);
    assert.equal(expRes.mode, 'json-unmodified', 'overflow/underflow scientific notation must not be corrupted');
    assert.ok(expRes.text.includes('1e400') && expRes.text.includes('1e-400'));

    // 4a. PDF literal string (AAAA) with CMap-mapped /F1 (<41> -> 가) and /F2 (<41> -> 나)
    const cmapA = zlib.deflateSync(Buffer.from('begincmap\n1 beginbfchar\n<41> <AC00>\nendbfchar\nendcmap', 'latin1'));
    const cmapB = zlib.deflateSync(Buffer.from('begincmap\n1 beginbfchar\n<41> <B098>\nendbfchar\nendcmap', 'latin1'));
    const litStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (AAAA) Tj 0 -16 Td /F2 12 Tf (AAAA) Tj ET', 'latin1'));
    const litPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Page /Resources << /Font << /F1 2 0 R /F2 3 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Font /ToUnicode 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Font /ToUnicode 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${cmapA.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), cmapA, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${cmapB.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), cmapB, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`6 0 obj\n<< /Length ${litStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), litStream, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const litPath = path.join(tmpDir, 'literal-cmap.pdf');
    fs.writeFileSync(litPath, litPdf);
    const litRes = readFileExcerpt(litPath, '', 1200);
    assert.ok(litRes.text.includes('가가가가'), `expected 가가가가 in "${litRes.text}"`);
    assert.ok(litRes.text.includes('나나나나'), `expected 나나나나 in "${litRes.text}"`);

    // 4b. PDF where /F1 has NO ToUnicode and /F2 HAS ToUnicode (<41> -> 나): /F1 (AAAA) must stay AAAA!
    const isoStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (AAAA) Tj 0 -16 Td /F2 12 Tf (AAAA) Tj ET', 'latin1'));
    const isoPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Page /Resources << /Font << /F1 2 0 R /F2 3 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Font /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Font /ToUnicode 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${cmapB.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), cmapB, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${isoStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), isoStream, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const isoPath = path.join(tmpDir, 'isolated-font.pdf');
    fs.writeFileSync(isoPath, isoPdf);
    const isoRes = readFileExcerpt(isoPath, '', 1200);
    assert.ok(isoRes.text.includes('AAAA'), `unmapped /F1 must stay AAAA, got "${isoRes.text}"`);
    assert.ok(isoRes.text.includes('나나나나'), `mapped /F2 must decode to 나나나나, got "${isoRes.text}"`);

    // 5. range maxChars=600 strict cap even when line 1 fills ~595 chars and line 2 triggers truncation notice
    const tightFile = path.join(tmpDir, 'tight.txt');
    fs.writeFileSync(tightFile, 'X'.repeat(590) + '\n' + 'Y'.repeat(50) + '\n', 'utf8');
    const tightRange = readFileExcerpt(tightFile, '', 600, { mode: 'range', startLine: 1, endLine: 2 });
    assert.ok(tightRange.outputChars <= 600, `range output (${tightRange.outputChars}) must never exceed maxChars=600`);

    // 6. Legacy v2.3.1 stats.jsonl row without `estimated` field for trim_search_files must count as estimated, not measured
    const legacyStatsPath = path.join(tmpDir, 'legacy-stats.jsonl');
    const legacyRow = { ts: Date.now(), tool: 'trim_search_files', profile: 'claude', target: 'repo', originalChars: 1800, outputChars: 20, savedChars: 1780, savedTokens: 623, savedPct: 99, cached: false };
    fs.writeFileSync(legacyStatsPath, JSON.stringify(legacyRow) + '\n', 'utf8');
    const legacyStats = getTrimStats({ statsPath: legacyStatsPath, checkpointPath: path.join(tmpDir, 'no-cp.json') });
    assert.equal(legacyStats.measuredSavedChars, 0, 'legacy search estimate must not be counted as measured');
    assert.equal(legacyStats.estimatedSavedChars, 1780, 'legacy search estimate must be classified as estimated');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.2 audit round-3 regressions: [mcp_servers] dotted trim & Unicode escape keys, multiline string newlines, partial PDF CMap 가B가B, range 578<=600 no-truncation, JSON -0', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r3-test-'));
  try {
    // 1a. [mcp_servers] with dotted trim.command & Unicode-escaped "\u0074rim" + multiline string with 4 consecutive newlines
    const h1 = path.join(tmpDir, 'h1');
    const c1 = path.join(h1, '.codex');
    fs.mkdirSync(c1, { recursive: true });
    const cfg1 = path.join(c1, 'config.toml');
    const multilineNote = 'note = """line1\n\n\n\nline2"""';
    const raw1 = [
      'model = "gpt-5"',
      multilineNote,
      '',
      '[mcp_servers]',
      'trim.command = "node"',
      'trim.args = ["old-dotted.js"]',
      'other.command = "uvx"',
      'other.args = ["keep-me"]',
      '',
    ].join('\n');
    fs.writeFileSync(cfg1, raw1, 'utf8');
    const res1 = runInstaller(['--target', 'codex', '--home', h1], {});
    assert.equal(res1.ok, true);
    const out1 = fs.readFileSync(cfg1, 'utf8');
    assert.ok(!out1.includes('trim.command = "node"'), 'dotted trim.command under [mcp_servers] must be removed to avoid duplicate table');
    assert.ok(out1.includes('other.command = "uvx"'), 'sibling dotted server under [mcp_servers] must be preserved');
    assert.ok(out1.includes('[mcp_servers.trim]'), 'new [mcp_servers.trim] table must be installed cleanly');
    assert.ok(out1.includes(multilineNote), '4 consecutive newlines inside unrelated multiline TOML string must remain byte-for-byte intact');

    // 1b. TOML Unicode escape key [mcp_servers."\u0074rim"]
    const h2 = path.join(tmpDir, 'h2');
    const c2 = path.join(h2, '.codex');
    fs.mkdirSync(c2, { recursive: true });
    const cfg2 = path.join(c2, 'config.toml');
    const raw2 = [
      '[mcp_servers."\\u0074rim"]',
      'command = "node"',
      'args = ["old-unicode.js"]',
      '',
      '[mcp_servers.keep]',
      'command = "echo"',
      '',
    ].join('\n');
    fs.writeFileSync(cfg2, raw2, 'utf8');
    const res2 = runInstaller(['--target', 'codex', '--home', h2], {});
    assert.equal(res2.ok, true);
    const out2 = fs.readFileSync(cfg2, 'utf8');
    assert.ok(!out2.includes('old-unicode.js'), 'Unicode-escaped trim table must be replaced');
    assert.ok(out2.includes('[mcp_servers.keep]'), 'sibling table must be preserved');
    assert.equal((out2.match(/\[mcp_servers\.trim\]/g) || []).length, 1, 'must have exactly one [mcp_servers.trim]');

    // 2. Partial ToUnicode CMap (<41> -> 가, unmapped 0x42 = B): must extract "가B가B", not "가가"
    const partialCmap = zlib.deflateSync(Buffer.from('begincmap\n1 beginbfchar\n<41> <AC00>\nendbfchar\nendcmap', 'latin1'));
    const partialStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf <41424142> Tj ET', 'latin1'));
    const partialPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Page /Resources << /Font << /F1 2 0 R >> >> /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Font /ToUnicode 3 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`3 0 obj\n<< /Length ${partialCmap.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), partialCmap, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${partialStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), partialStream, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const partialPath = path.join(tmpDir, 'partial-cmap.pdf');
    fs.writeFileSync(partialPath, partialPdf);
    const partialRes = readFileExcerpt(partialPath, '', 1200);
    assert.equal(partialRes.text, '가B가B', 'unmapped printable glyph in partial CMap must fall back per-character');

    // 3. range: two lines totaling 578 chars with maxChars=600 must NOT truncate at all
    const fitFile = path.join(tmpDir, 'fit578.txt');
    // Line 1: "1: " (3) + 560 = 563; "\n" (1); Line 2: "2: " (3) + 11 = 14 -> total = 578 <= 600
    fs.writeFileSync(fitFile, 'A'.repeat(560) + '\n' + 'B'.repeat(11), 'utf8');
    const fitRange = readFileExcerpt(fitFile, '', 600, { mode: 'range', startLine: 1, endLine: 2 });
    assert.equal(fitRange.truncated, false, '578-char range within maxChars=600 must not be truncated');
    assert.equal(fitRange.outputChars, 578);
    assert.ok(fitRange.text.includes('2: ' + 'B'.repeat(11)), 'second line must be returned intact');

    // 4. JSON -0 must be preserved unmodified
    const negZeroJson = '[\n' +
      '  {"temp": -0, "note": "negative-zero-padding-record-one-123456"},\n' +
      '  {"temp": 1, "note": "positive-one-padding-record-two-123456"},\n' +
      '  {"temp": 2, "note": "positive-two-padding-record-three-12345"},\n' +
      '  {"temp": 3, "note": "positive-three-padding-record-four-1234"},\n' +
      '  {"temp": 4, "note": "positive-four-padding-record-five-12345"}\n' +
      ']';
    const nzRes = compressLogText(negZeroJson);
    assert.equal(nzRes.mode, 'json-unmodified', '-0 JSON must stay unmodified to preserve sign');
    assert.ok(nzRes.text.includes('"temp": -0'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.3 audit round-4 regressions: multiple [[skills.config]] entries, PDF /Encoding /Differences 가C가C, PDF Page Tree ordering', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r4-test-'));
  try {
    // 1. Codex config.toml with TWO [[skills.config]] array-of-tables entries sharing `path` key
    const fakeHome = path.join(tmpDir, 'codex-skills-home');
    const codexDir = path.join(fakeHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const cfgPath = path.join(codexDir, 'config.toml');
    const skillsToml = [
      'model = "gpt-5"',
      '',
      '[[skills.config]]',
      'path = "/skills/skill-a"',
      'enabled = true',
      '',
      '[[skills.config]]',
      'path = "/skills/skill-b"',
      'enabled = false',
      '',
    ].join('\n');
    fs.writeFileSync(cfgPath, skillsToml, 'utf8');

    const res = runInstaller(['--target', 'codex', '--home', fakeHome], {});
    assert.equal(res.ok, true);
    const outToml = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(outToml.includes('path = "/skills/skill-a"'), 'first [[skills.config]] entry must survive');
    assert.ok(outToml.includes('path = "/skills/skill-b"'), 'second [[skills.config]] entry must survive');
    assert.ok(outToml.includes('[mcp_servers.trim]'), 'trim MCP server must be installed alongside [[skills.config]]');

    // 2. PDF partial ToUnicode (<41> -> 가) + /Encoding << /Differences [66 /C] >> -> must extract "가C가C"
    const cmap = zlib.deflateSync(Buffer.from('begincmap\n1 beginbfchar\n<41> <AC00>\nendbfchar\nendcmap', 'latin1'));
    const stream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf <41424142> Tj ET', 'latin1'));
    const diffPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Page /Resources << /Font << /F1 2 0 R >> >> /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Font /ToUnicode 3 0 R /Encoding << /Type /Encoding /Differences [66 /C] >> >>\nendobj\n', 'latin1'),
      Buffer.from(`3 0 obj\n<< /Length ${cmap.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), cmap, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), stream, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const diffPath = path.join(tmpDir, 'encoding-diff.pdf');
    fs.writeFileSync(diffPath, diffPdf);
    const diffRes = readFileExcerpt(diffPath, '', 1200);
    assert.equal(diffRes.text, '가C가C', 'unmapped glyph code 66 must honor /Encoding /Differences [66 /C]');

    // 3. 2-page PDF where Page Two's stream appears BEFORE Page One's stream in raw file, but /Pages /Kids orders Page One first
    const p2Stream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Page Two) Tj ET', 'latin1'));
    const p1Stream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Page One) Tj ET', 'latin1'));
    const orderedPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [5 0 R 3 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      // Page Two (obj 3) & its stream (obj 4) appear FIRST in the file
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${p2Stream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), p2Stream, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      // Page One (obj 5) & its stream (obj 6) appear SECOND in the file
      Buffer.from('5 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`6 0 obj\n<< /Length ${p1Stream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), p1Stream, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const ordPath = path.join(tmpDir, 'page-order.pdf');
    fs.writeFileSync(ordPath, orderedPdf);
    const ordRes = readFileExcerpt(ordPath, '', 1200);
    assert.ok(ordRes.text.indexOf('Page One') !== -1 && ordRes.text.indexOf('Page Two') !== -1);
    assert.ok(ordRes.text.indexOf('Page One') < ordRes.text.indexOf('Page Two'), `expected Page One before Page Two, got:\n${ordRes.text}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.4 audit round-5 regressions: indirect PDF /Contents array & orphan stream exclusion, /eacute glyph, nested TOML [[array]] + subtables', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r5-test-'));
  try {
    // 1. PDF with indirect /Contents array objects AND an unreferenced orphan stream
    const orphanStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (ORPHAN UNREFERENCED TEXT) Tj ET', 'latin1'));
    const p2Stream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Page Two Indirect) Tj ET', 'latin1'));
    const p1Stream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Page One Indirect) Tj ET', 'latin1'));
    const indirectPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [6 0 R 3 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      // Page Two (obj 3) points to indirect array obj 4 -> [5 0 R]
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n[5 0 R]\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${p2Stream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), p2Stream, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      // Page One (obj 6) points to indirect array obj 7 -> [8 0 R]
      Buffer.from('6 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('7 0 obj\n[8 0 R]\nendobj\n', 'latin1'),
      Buffer.from(`8 0 obj\n<< /Length ${p1Stream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), p1Stream, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      // Unreferenced orphan stream (obj 9) must NOT appear in output
      Buffer.from(`9 0 obj\n<< /Length ${orphanStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), orphanStream, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const indPath = path.join(tmpDir, 'indirect-contents.pdf');
    fs.writeFileSync(indPath, indirectPdf);
    const indRes = readFileExcerpt(indPath, '', 1200);
    assert.ok(indRes.text.indexOf('Page One Indirect') !== -1 && indRes.text.indexOf('Page Two Indirect') !== -1);
    assert.ok(indRes.text.indexOf('Page One Indirect') < indRes.text.indexOf('Page Two Indirect'), 'indirect /Contents array must preserve Page One -> Page Two order');
    assert.ok(!indRes.text.includes('ORPHAN UNREFERENCED TEXT'), 'unreferenced orphan stream must not leak into document text');

    // 2. PDF /Encoding /Differences [66 /eacute] -> must extract "가é가é"
    const cmap = zlib.deflateSync(Buffer.from('begincmap\n1 beginbfchar\n<41> <AC00>\nendbfchar\nendcmap', 'latin1'));
    const eStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf <41424142> Tj ET', 'latin1'));
    const ePdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Page /Resources << /Font << /F1 2 0 R >> >> /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Font /ToUnicode 3 0 R /Encoding << /Type /Encoding /Differences [66 /eacute] >> >>\nendobj\n', 'latin1'),
      Buffer.from(`3 0 obj\n<< /Length ${cmap.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), cmap, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${eStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), eStream, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const ePath = path.join(tmpDir, 'eacute.pdf');
    fs.writeFileSync(ePath, ePdf);
    const eRes = readFileExcerpt(ePath, '', 1200);
    assert.equal(eRes.text, '가é가é', '/Differences [66 /eacute] must decode to 가é가é');

    // 3. Nested TOML array-of-tables + subtables across multiple outer items
    const fakeHome = path.join(tmpDir, 'nested-toml-home');
    const codexDir = path.join(fakeHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const cfgPath = path.join(codexDir, 'config.toml');
    const nestedToml = [
      'model = "gpt-5"',
      '',
      '[[profiles]]',
      'name = "first"',
      '  [[profiles.rules]]',
      '  id = "r1"',
      '    [profiles.rules.meta]',
      '    owner = "team-a"',
      '',
      '[[profiles]]',
      'name = "second"',
      '  [[profiles.rules]]',
      '  id = "r2"',
      '    [profiles.rules.meta]',
      '    owner = "team-b"',
      '',
    ].join('\n');
    fs.writeFileSync(cfgPath, nestedToml, 'utf8');

    const res = runInstaller(['--target', 'codex', '--home', fakeHome], {});
    assert.equal(res.ok, true);
    const outToml = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(outToml.includes('owner = "team-a"') && outToml.includes('owner = "team-b"'));
    assert.ok(outToml.includes('[mcp_servers.trim]'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.5 audit round-6 regressions: PDF Form XObject Do, empty page + orphan stream, shared /Contents across 2 pages, interleaved TOML array subtables', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r6-test-'));
  try {
    // 1. PDF with Form XObject invoked via /Fm1 Do (and uninvoked /FmUnused)
    const pageStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Page Heading) Tj ET\nq /Fm1 Do Q', 'latin1'));
    const formStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Text In Form) Tj ET', 'latin1'));
    const unusedForm = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Unused Form Text) Tj ET', 'latin1'));
    const xobjPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Fm1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${pageStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), pageStream, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Type /XObject /Subtype /Form /Length ${formStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), formStream, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`6 0 obj\n<< /Type /XObject /Subtype /Form /Length ${unusedForm.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), unusedForm, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const xobjPath = path.join(tmpDir, 'form-xobj.pdf');
    fs.writeFileSync(xobjPath, xobjPdf);
    const xobjRes = readFileExcerpt(xobjPath, '', 1200);
    assert.ok(xobjRes.text.includes('Page Heading'), 'must include page heading');
    assert.ok(xobjRes.text.includes('Text In Form'), 'must include invoked Form XObject text');
    assert.ok(xobjRes.text.indexOf('Page Heading') < xobjRes.text.indexOf('Text In Form'));
    assert.ok(!xobjRes.text.includes('Unused Form Text'), 'uninvoked Form XObject must stay excluded');

    // 2. Empty PDF page + unreferenced orphan stream -> must return empty string (no Unused Stream leak)
    const emptyPageStream = zlib.deflateSync(Buffer.from('q Q', 'latin1'));
    const orphanText = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Unused Stream) Tj ET', 'latin1'));
    const emptyPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${emptyPageStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), emptyPageStream, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${orphanText.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), orphanText, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const emptyPath = path.join(tmpDir, 'empty-page.pdf');
    fs.writeFileSync(emptyPath, emptyPdf);
    const emptyRes = readFileExcerpt(emptyPath, '', 1200);
    assert.equal(emptyRes.text, '', 'empty page must not fall back to unreferenced orphan streams');

    // 3. Two pages sharing the SAME /Contents stream -> Shared Notice must appear TWICE
    const sharedStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Shared Notice) Tj ET', 'latin1'));
    const sharedPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${sharedStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), sharedStream, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const sharedPath = path.join(tmpDir, 'shared-contents.pdf');
    fs.writeFileSync(sharedPath, sharedPdf);
    const sharedRes = readFileExcerpt(sharedPath, '', 1200);
    const count = (sharedRes.text.match(/Shared Notice/g) || []).length;
    assert.equal(count, 2, `Shared Notice must appear twice (once per page), got ${count}`);

    // 4. TOML array table -> unrelated table -> array item subtable (valid TOML 1.0)
    const fakeHome = path.join(tmpDir, 'interleaved-toml-home');
    const codexDir = path.join(fakeHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const cfgPath = path.join(codexDir, 'config.toml');
    const interleavedToml = [
      '[[items]]',
      'name = "first"',
      '[other_one]',
      'x = 1',
      '[items.sub]',
      'val = "a"',
      '',
      '[[items]]',
      'name = "second"',
      '[other_two]',
      'y = 2',
      '[items.sub]',
      'val = "b"',
      '',
    ].join('\n');
    fs.writeFileSync(cfgPath, interleavedToml, 'utf8');

    const res = runInstaller(['--target', 'codex', '--home', fakeHome], {});
    assert.equal(res.ok, true);
    const outToml = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(outToml.includes('val = "a"') && outToml.includes('val = "b"'));
    assert.ok(outToml.includes('[mcp_servers.trim]'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.6 audit round-7 regressions: split BT/ET across /Contents streams, PDF % comments ignored, #XX hex-escaped PDF XObject/Font names', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r7-test-'));
  try {
    // 1. Page with BT in stream 4 and ET in stream 5
    const s1 = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Part One ) Tj', 'latin1'));
    const s2 = zlib.deflateSync(Buffer.from('(Part Two) Tj ET', 'latin1'));
    const splitPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents [4 0 R 5 0 R] >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${s1.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), s1, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${s2.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), s2, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const splitPath = path.join(tmpDir, 'split-bt-et.pdf');
    fs.writeFileSync(splitPath, splitPdf);
    const splitRes = readFileExcerpt(splitPath, '', 1200);
    assert.equal(splitRes.text, 'Part One Part Two', 'BT..ET spanning two /Contents streams must extract cleanly');

    // 2. Commented `% /Fm1 Do` must NOT invoke Form XObject, while literal `(100% ok)` stays intact
    const commentPage = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Visible 100% ok) Tj ET\n% /Fm1 Do\n', 'latin1'));
    const hiddenForm = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Text In Form) Tj ET', 'latin1'));
    const commentPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Fm1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${commentPage.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), commentPage, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Type /XObject /Subtype /Form /Length ${hiddenForm.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), hiddenForm, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const commentPath = path.join(tmpDir, 'comment-do.pdf');
    fs.writeFileSync(commentPath, commentPdf);
    const commentRes = readFileExcerpt(commentPath, '', 1200);
    assert.equal(commentRes.text, 'Visible 100% ok', 'commented % /Fm1 Do must be ignored while literal % is kept');

    // 3. Hex-escaped PDF Name `/Fm#31 Do` invoking `/Fm1` Form XObject
    const escPage = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Header) Tj ET\n/Fm#31 Do\n', 'latin1'));
    const escForm = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Text In Escaped Form) Tj ET', 'latin1'));
    const escPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Fm1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${escPage.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), escPage, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Type /XObject /Subtype /Form /Length ${escForm.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), escForm, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const escPath = path.join(tmpDir, 'escaped-xobj.pdf');
    fs.writeFileSync(escPath, escPdf);
    const escRes = readFileExcerpt(escPath, '', 1200);
    assert.ok(escRes.text.includes('Header') && escRes.text.includes('Text In Escaped Form'), '/Fm#31 Do must resolve to /Fm1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.7 audit round-8 regressions: page text containing beginbfchar, % comment inside << >> dict, literal containing ET (MARKET report)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r8-test-'));
  try {
    // 1. Normal page text containing "PDF example: beginbfchar" must NOT be dropped as a CMap stream
    const bfStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (PDF example: beginbfchar) Tj ET', 'latin1'));
    const bfPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${bfStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), bfStream, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const bfPath = path.join(tmpDir, 'beginbfchar-text.pdf');
    fs.writeFileSync(bfPath, bfPdf);
    assert.equal(readFileExcerpt(bfPath, '', 1200).text, 'PDF example: beginbfchar');

    // 2. PDF % comment inside << ... >> dictionary must NOT trigger /Fm1 Do
    const dictCommentStream = zlib.deflateSync(
      Buffer.from('/Span << % /Fm1 Do\n /MCID 0 >> BDC\nBT /F1 12 Tf (Main Body) Tj ET\nEMC\n', 'latin1')
    );
    const hiddenForm = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Text In Form) Tj ET', 'latin1'));
    const dictPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Fm1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${dictCommentStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), dictCommentStream, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Type /XObject /Subtype /Form /Length ${hiddenForm.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), hiddenForm, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const dictPath = path.join(tmpDir, 'dict-comment.pdf');
    fs.writeFileSync(dictPath, dictPdf);
    assert.equal(readFileExcerpt(dictPath, '', 1200).text, 'Main Body', '% /Fm1 Do inside << >> dict must be stripped');

    // 3. Literal string containing "ET" ("MARKET report") must NOT prematurely end BT...ET
    const mktStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (MARKET report) Tj 0 -14 Td (Nested (ET) note) Tj ET', 'latin1'));
    const mktPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${mktStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), mktStream, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const mktPath = path.join(tmpDir, 'market-et.pdf');
    fs.writeFileSync(mktPath, mktPdf);
    const mktRes = readFileExcerpt(mktPath, '', 1200);
    assert.ok(mktRes.text.includes('MARKET report'), `expected MARKET report in "${mktRes.text}"`);
    assert.ok(mktRes.text.includes('Nested (ET) note'), `expected Nested (ET) note in "${mktRes.text}"`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.8 audit round-9 regressions: PDF q/Q font state restore, Tm line breaks, and TJ word spacing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r9-test-'));
  try {
    // 1. q/Q graphics state save & restore active font: 가가가가 -> 나나나나 -> 가가가가
    const cmap1 = zlib.deflateSync(Buffer.from('begincmap\n1 beginbfchar\n<0001> <AC00>\nendbfchar\nendcmap', 'latin1'));
    const cmap2 = zlib.deflateSync(Buffer.from('begincmap\n1 beginbfchar\n<0001> <B098>\nendbfchar\nendcmap', 'latin1'));
    const qStream = zlib.deflateSync(
      Buffer.from(
        'BT /F1 12 Tf <0001000100010001> Tj ET\n' +
        'q\n' +
        'BT /F2 12 Tf <0001000100010001> Tj ET\n' +
        'Q\n' +
        'BT <0001000100010001> Tj ET\n',
        'latin1'
      )
    );
    const qPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 8 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Font /ToUnicode 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Type /Font /ToUnicode 7 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`6 0 obj\n<< /Length ${cmap1.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), cmap1, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`7 0 obj\n<< /Length ${cmap2.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), cmap2, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`8 0 obj\n<< /Length ${qStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), qStream, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const qPath = path.join(tmpDir, 'q-restore.pdf');
    fs.writeFileSync(qPath, qPdf);
    assert.equal(readFileExcerpt(qPath, '', 1200).text, '가가가가\n나나나나\n가가가가');

    // 2. Tm vertical line breaks + TJ negative kerning word spacing
    const tmTjStream = zlib.deflateSync(
      Buffer.from(
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm (First line) Tj 1 0 0 1 72 700 Tm (Second line) Tj 1 0 0 1 72 680 Tm [(First) -250 (word)] TJ ET',
        'latin1'
      )
    );
    const tmTjPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${tmTjStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), tmTjStream, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const tmPath = path.join(tmpDir, 'tm-tj.pdf');
    fs.writeFileSync(tmPath, tmTjPdf);
    assert.equal(readFileExcerpt(tmPath, '', 1200).text, 'First line\nSecond line\nFirst word');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.9 audit round-10 regressions: canceling TJ offsets, cumulative & trailing TJ offsets, same-line Tm spacing, 1pt font line break', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r10-test-'));
  const makeSinglePagePdf = (ops) => {
    const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
    return Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
  };
  try {
    // 1. Canceling TJ offsets: -400 + 400 = 0 -> NO space ("Firstword")
    const p1 = path.join(tmpDir, 'tj-cancel.pdf');
    fs.writeFileSync(p1, makeSinglePagePdf('BT /F1 12 Tf [(First) -400 400 (word)] TJ ET'));
    assert.equal(readFileExcerpt(p1, '', 1200).text, 'Firstword');

    // 2. Cumulative small TJ offsets (-100 -100 = -200) -> "First word"
    const p2 = path.join(tmpDir, 'tj-cumul.pdf');
    fs.writeFileSync(p2, makeSinglePagePdf('BT /F1 12 Tf [(First) -100 -100 (word)] TJ ET'));
    assert.equal(readFileExcerpt(p2, '', 1200).text, 'First word');

    // 3. Trailing TJ offset carried into next Tj -> "First word"
    const p3 = path.join(tmpDir, 'tj-trailing.pdf');
    fs.writeFileSync(p3, makeSinglePagePdf('BT /F1 12 Tf [(First) -250] TJ (word) Tj ET'));
    assert.equal(readFileExcerpt(p3, '', 1200).text, 'First word');

    // 4. Same-line Tm horizontal separation -> "First word"
    const p4 = path.join(tmpDir, 'tm-same-line.pdf');
    fs.writeFileSync(p4, makeSinglePagePdf('BT /F1 12 Tf 1 0 0 1 72 720 Tm (First) Tj 1 0 0 1 120 720 Tm (word) Tj ET'));
    assert.equal(readFileExcerpt(p4, '', 1200).text, 'First word');

    // 5. Small 1pt font with 1.4pt vertical gap -> "First\nSecond"
    const p5 = path.join(tmpDir, 'small-font.pdf');
    fs.writeFileSync(p5, makeSinglePagePdf('BT /F1 1 Tf 1 0 0 1 10 20 Tm (First) Tj 1 0 0 1 10 18.6 Tm (Second) Tj ET'));
    assert.equal(readFileExcerpt(p5, '', 1200).text, 'First\nSecond');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.10 audit round-11 regressions: Courier fixed-pitch iiiillll, Tz horizontal scale 12345678, explicit /Widths, 12pt 5pt tight line break, Td line-origin tracking', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r11-test-'));
  const makeFontPdf = (fontDict, ops) => {
    const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
    return Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Type /Font ${fontDict} >>\nendobj\n`, 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
  };
  try {
    // 1. 12pt Courier (600 units = 7.2pt/char): 4 chars = 28.8pt -> adjacent via Tm AND Td must stay "iiiillll"
    const p1 = path.join(tmpDir, 'courier-adjacent.pdf');
    fs.writeFileSync(
      p1,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Courier',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm (iiii) Tj 1 0 0 1 100.8 720 Tm (llll) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(p1, '', 1200).text, 'iiiillll');

    const p1b = path.join(tmpDir, 'courier-td.pdf');
    fs.writeFileSync(
      p1b,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Courier',
        'BT /F1 12 Tf 72 720 Td (iiii) Tj 28.8 0 Td (llll) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(p1b, '', 1200).text, 'iiiillll');

    // 2. Tz horizontal scaling (150%): 12pt Helvetica digits = 556/1000 * 12 * 1.5 = 10.008pt/char -> 4 digits = 40.032pt
    const p2 = path.join(tmpDir, 'tz-scale.pdf');
    fs.writeFileSync(
      p2,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Helvetica',
        'BT /F1 12 Tf 150 Tz 1 0 0 1 72 720 Tm (1234) Tj 1 0 0 1 112.032 720 Tm (5678) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(p2, '', 1200).text, '12345678');

    // 3. Explicit /FirstChar + /Widths (char 'i' = 105 has custom width 900 -> 4 * 10.8 = 43.2pt)
    const p3 = path.join(tmpDir, 'custom-widths.pdf');
    fs.writeFileSync(
      p3,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /CustomFont /FirstChar 105 /LastChar 108 /Widths [900 900 900 900]',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm (iiii) Tj 1 0 0 1 115.2 720 Tm (llll) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(p3, '', 1200).text, 'iiiillll');

    // 4. Tight 5pt baseline gap at 12pt font -> must split into "First\nSecond"
    const p4 = path.join(tmpDir, 'tight-5pt.pdf');
    fs.writeFileSync(
      p4,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Helvetica',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm (First) Tj 1 0 0 1 72 715 Tm (Second) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(p4, '', 1200).text, 'First\nSecond');

    // 5. q/Q saves & restores Tz horizontal scaling cleanly
    const p5 = path.join(tmpDir, 'q-tz-restore.pdf');
    fs.writeFileSync(
      p5,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Helvetica',
        'q 150 Tz BT /F1 12 Tf 1 0 0 1 72 720 Tm (1234) Tj 1 0 0 1 112.032 720 Tm (5678) Tj ET Q ' +
        'BT /F1 12 Tf 1 0 0 1 72 700 Tm (1234) Tj 1 0 0 1 112.032 700 Tm (5678) Tj ET'
      )
    );
    // In first line (150 Tz), 4 digits span 40.032pt so adjacent -> 12345678.
    // After Q (100 Tz restored), 4 digits span 26.688pt so 112.032 has 13.34pt gap -> 1234 5678.
    assert.equal(readFileExcerpt(p5, '', 1200).text, '12345678\n1234 5678');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.11 audit round-12 regressions: Times-Roman & Helvetica-Bold iiiiiiiillll, fi ligature glyph-code advance fifififi word', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r12-test-'));
  const makeFontPdf = (fontDict, ops, extraObjs = '') => {
    const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
    return Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Type /Font ${fontDict} >>\nendobj\n`, 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.isBuffer(extraObjs) ? extraObjs : Buffer.from(extraObjs, 'latin1'),
      Buffer.from('%%EOF\n', 'latin1'),
    ]);
  };
  try {
    // 1. Times-Roman 12pt: 'i' width = 278 -> 8 * 278/1000 * 12 = 26.688pt
    const pTimes = path.join(tmpDir, 'times-iiiillll.pdf');
    fs.writeFileSync(
      pTimes,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Times-Roman',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm (iiiiiiii) Tj 1 0 0 1 98.688 720 Tm (llll) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pTimes, '', 1200).text, 'iiiiiiiillll');

    // 2. Helvetica-Bold 12pt: 'i' width = 278 -> 8 * 278/1000 * 12 = 26.688pt
    const pHBold = path.join(tmpDir, 'hbold-iiiillll.pdf');
    fs.writeFileSync(
      pHBold,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Helvetica-Bold',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm (iiiiiiii) Tj 1 0 0 1 98.688 720 Tm (llll) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pHBold, '', 1200).text, 'iiiiiiiillll');

    // 3. Ligature glyph <01> -> "fi" (width 500 -> 4 glyphs = 24pt at 12pt), followed by "word" at x = 72 + 24 + 4 = 100
    const ligCmap = zlib.deflateSync(Buffer.from('begincmap\n1 beginbfchar\n<01> <00660069>\nendbfchar\nendcmap', 'latin1'));
    const cmapObj = Buffer.concat([
      Buffer.from(`6 0 obj\n<< /Length ${ligCmap.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      ligCmap,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
    const pLig = path.join(tmpDir, 'ligature-fi.pdf');
    fs.writeFileSync(
      pLig,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Helvetica /ToUnicode 6 0 R /FirstChar 1 /LastChar 1 /Widths [500]',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm <01010101> Tj 1 0 0 1 100 720 Tm (word) Tj ET',
        cmapObj
      )
    );
    assert.equal(readFileExcerpt(pLig, '', 1200).text, 'fifififi word');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.12 audit round-13 regressions: WinAnsi í width (íííííííí word), WinAnsi € (Total: €50.00), Symbol font (αβχδ)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r13-test-'));
  const makeFontPdf = (fontDict, ops) => {
    const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
    return Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Type /Font ${fontDict} >>\nendobj\n`, 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
  };
  try {
    // 1. Helvetica WinAnsiEncoding: 8 x í (0xED, width 278 -> 26.688pt) + ~4pt space -> "íííííííí word"
    const pIacute = path.join(tmpDir, 'winansi-iacute.pdf');
    fs.writeFileSync(
      pIacute,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm <EDEDEDEDEDEDEDED> Tj 1 0 0 1 103 720 Tm (word) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pIacute, '', 1200).text, 'íííííííí word');

    // 2. WinAnsiEncoding Euro sign 0x80 (\200) -> "Total: €50.00"
    const pEuro = path.join(tmpDir, 'winansi-euro.pdf');
    fs.writeFileSync(
      pEuro,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding',
        'BT /F1 12 Tf (Total: \\20050.00) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pEuro, '', 1200).text, 'Total: €50.00');

    // 3. Symbol font: (abcd) -> "αβχδ"
    const pSym = path.join(tmpDir, 'symbol-greek.pdf');
    fs.writeFileSync(
      pSym,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Symbol',
        'BT /F1 12 Tf (abcd) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pSym, '', 1200).text, 'αβχδ');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.13 audit round-14 regressions: Times-Roman ÆÆÆÆÆÆÆÆ word, MacRoman dotlessi ı, Symbol 25″', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r14-test-'));
  const makeFontPdf = (fontDict, ops) => {
    const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
    return Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Type /Font ${fontDict} >>\nendobj\n`, 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
  };
  try {
    // 1. Times-Roman 12pt: Æ (0xC6) width = 889 -> 8 * 889/1000 * 12 = 85.344pt, + 3.5pt space -> x = 160.844
    const pAe = path.join(tmpDir, 'times-ae.pdf');
    fs.writeFileSync(
      pAe,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm <C6C6C6C6C6C6C6C6> Tj 1 0 0 1 160.844 720 Tm (word) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pAe, '', 1200).text, 'ÆÆÆÆÆÆÆÆ word');

    // 2. MacRomanEncoding 0xF5 -> dotlessi ı (\u0131), NOT õ
    const pMac = path.join(tmpDir, 'macroman-dotlessi.pdf');
    fs.writeFileSync(
      pMac,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Helvetica /Encoding /MacRomanEncoding',
        'BT /F1 12 Tf (\\365) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pMac, '', 1200).text, '\u0131');

    // 3. Symbol font 0xB2 (\262) -> double prime ″ (25″)
    const pSec = path.join(tmpDir, 'symbol-second.pdf');
    fs.writeFileSync(
      pSec,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Symbol',
        'BT /F1 12 Tf (25\\262) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pSec, '', 1200).text, '25\u2033');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.14 audit round-15 regressions: MacRoman 0xDB currency ¤, Times-Roman øøøøøøøø word, StandardEncoding', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r15-test-'));
  const makeFontPdf = (fontDict, ops) => {
    const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
    return Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Type /Font ${fontDict} >>\nendobj\n`, 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
  };
  try {
    // 1. MacRomanEncoding 0xDB (\333) -> PDF 1.7 /currency (¤), NOT €
    const pCur = path.join(tmpDir, 'macroman-currency.pdf');
    fs.writeFileSync(
      pCur,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Helvetica /Encoding /MacRomanEncoding',
        'BT /F1 12 Tf (Amount: \\33350.00) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pCur, '', 1200).text, 'Amount: \u00A450.00');

    // 2. Times-Roman 12pt: ø (0xF8) width = 500 -> 8 * 500/1000 * 12 = 48pt, + 3.5pt space -> x = 123.5
    const pOslash = path.join(tmpDir, 'times-oslash.pdf');
    fs.writeFileSync(
      pOslash,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm <F8F8F8F8F8F8F8F8> Tj 1 0 0 1 123.5 720 Tm (word) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pOslash, '', 1200).text, 'øøøøøøøø word');

    // 3. StandardEncoding 0xA8 (\250) -> ¤, 0xF9 (\371) -> ø
    const pStd = path.join(tmpDir, 'standard-encoding.pdf');
    fs.writeFileSync(
      pStd,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Times-Roman /Encoding /StandardEncoding',
        'BT /F1 12 Tf (\\250 \\371) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pStd, '', 1200).text, '\u00A4 ø');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.15 audit round-16 regressions: omitted /Encoding defaults to StandardEncoding (Text: file) and 0x27/0x60 smart quotes (John’s note)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r16-test-'));
  const makeFontPdf = (fontDict, ops) => {
    const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
    return Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Type /Font ${fontDict} >>\nendobj\n`, 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
  };
  try {
    // 1. Helvetica with omitted /Encoding defaults to StandardEncoding: 0xAE (\256) -> fi -> "Text: file" (NOT ®le)
    const pDefaultStd = path.join(tmpDir, 'helvetica-default-standard.pdf');
    fs.writeFileSync(
      pDefaultStd,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Helvetica',
        'BT /F1 12 Tf (Text: \\256le) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pDefaultStd, '', 1200).text, 'Text: file');

    // 2. Explicit /StandardEncoding: 0x27 -> ’ (\u2019), 0x60 -> ‘ (\u2018), 0xA9 (\251) -> ASCII ', 0xC1 (\301) -> ASCII `
    const pQuotes = path.join(tmpDir, 'standard-quotes.pdf');
    fs.writeFileSync(
      pQuotes,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Helvetica /Encoding /StandardEncoding',
        "BT /F1 12 Tf (John's `note' \\251\\301) Tj ET"
      )
    );
    assert.equal(readFileExcerpt(pQuotes, '', 1200).text, "John\u2019s \u2018note\u2019 '`");

    // 3. WinAnsiEncoding keeps ASCII 0x27 (') and 0x60 (`) unchanged
    const pWinAnsi = path.join(tmpDir, 'winansi-quotes.pdf');
    fs.writeFileSync(
      pWinAnsi,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding',
        "BT /F1 12 Tf (John's `note') Tj ET"
      )
    );
    assert.equal(readFileExcerpt(pWinAnsi, '', 1200).text, "John's `note'");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.16 audit round-17 regressions: Japanese Hiragana-only PDF readability and ZapfDingbats ✓✗ decoding & widths', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r17-test-'));
  const makeFontPdf = (fontDict, ops, extraObjs = '') => {
    const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
    return Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Type /Font ${fontDict} >>\nendobj\n`, 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.isBuffer(extraObjs) ? extraObjs : Buffer.from(extraObjs, 'latin1'),
      Buffer.from('%%EOF\n', 'latin1'),
    ]);
  };
  try {
    // 1. Japanese Hiragana-only PDF with ToUnicode CMap ("こんにちは") must NOT be discarded by readability check
    const hiraCmap = zlib.deflateSync(Buffer.from(
      'begincmap\n5 beginbfchar\n<01> <3053>\n<02> <3093>\n<03> <306B>\n<04> <3061>\n<05> <306F>\nendbfchar\nendcmap',
      'latin1'
    ));
    const cmapObj = Buffer.concat([
      Buffer.from(`6 0 obj\n<< /Length ${hiraCmap.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      hiraCmap,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
    const pHira = path.join(tmpDir, 'hiragana-only.pdf');
    fs.writeFileSync(
      pHira,
      makeFontPdf(
        '/Subtype /Type0 /BaseFont /Mincho /ToUnicode 6 0 R',
        'BT /F1 12 Tf <0102030405> Tj ET',
        cmapObj
      )
    );
    assert.equal(readFileExcerpt(pHira, '', 1200).text, 'こんにちは');

    // 2. ZapfDingbats (omitted /Encoding): (37) -> "✓✗", and adjacent Tm placement using ZapfDingbats AFM width (755 -> 9.06pt at 12pt) -> "✓✗" (no false space!)
    const pZapf1 = path.join(tmpDir, 'zapf-check-x-inline.pdf');
    fs.writeFileSync(
      pZapf1,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /ZapfDingbats',
        'BT /F1 12 Tf (37) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pZapf1, '', 1200).text, '✓✗');

    const pZapf2 = path.join(tmpDir, 'zapf-check-x-tm.pdf');
    fs.writeFileSync(
      pZapf2,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /ZapfDingbats',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm (3) Tj 1 0 0 1 81.06 720 Tm (7) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pZapf2, '', 1200).text, '✓✗');

    // 3. ZapfDingbats with explicit space gap -> "✓ ✗"
    const pZapf3 = path.join(tmpDir, 'zapf-check-x-spaced.pdf');
    fs.writeFileSync(
      pZapf3,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /ZapfDingbats',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm (3) Tj 1 0 0 1 85 720 Tm (7) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pZapf3, '', 1200).text, '✓ ✗');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.17 audit round-18 regressions: full ZapfDingbats & Symbol Adobe AFM widths (❘❘❘❘ ✓ and ′′′′ α)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r18-test-'));
  const makeFontPdf = (fontDict, ops) => {
    const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
    return Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Type /Font ${fontDict} >>\nendobj\n`, 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
  };
  try {
    // 1. ZapfDingbats 12pt: 'x' (code 120, ❘) width = 138 -> 4 * 138/1000 * 12 = 6.624pt, + 3.5pt space -> x = 82.124
    const pBarCheck = path.join(tmpDir, 'zapf-bars-check.pdf');
    fs.writeFileSync(
      pBarCheck,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /ZapfDingbats',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm (xxxx) Tj 1 0 0 1 82.124 720 Tm (3) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pBarCheck, '', 1200).text, '❘❘❘❘ ✓');

    // 2. Symbol 12pt: code 162 (\242, ′) width = 247 -> 4 * 247/1000 * 12 = 11.856pt, + 3.5pt space -> x = 87.356
    const pSymPrime = path.join(tmpDir, 'symbol-primes-alpha.pdf');
    fs.writeFileSync(
      pSymPrime,
      makeFontPdf(
        '/Subtype /Type1 /BaseFont /Symbol',
        'BT /F1 12 Tf 1 0 0 1 72 720 Tm (\\242\\242\\242\\242) Tj 1 0 0 1 87.356 720 Tm (a) Tj ET'
      )
    );
    assert.equal(readFileExcerpt(pSymPrime, '', 1200).text, '′′′′ α');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.18 audit round-19 regressions: repeated /Contents stream ref on same page (Repeated row x2) and cyclic array guard', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r19-test-'));
  const makeStreamObj = (id, ops) => {
    const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
    return Buffer.concat([
      Buffer.from(`${id} 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      st,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
  };
  try {
    // 1. Same content stream (6 0 R) referenced twice in one page's /Contents array at two vertical positions
    const pRepeat = path.join(tmpDir, 'repeated-contents-stream.pdf');
    fs.writeFileSync(
      pRepeat,
      Buffer.concat([
        Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
        Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents [5 0 R 6 0 R 7 0 R 6 0 R 8 0 R] >>\nendobj\n', 'latin1'),
        Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
        makeStreamObj(5, 'BT /F1 12 Tf 1 0 0 1 72 720 Tm'),
        makeStreamObj(6, '(Repeated row) Tj'),
        makeStreamObj(7, '1 0 0 1 72 700 Tm'),
        makeStreamObj(8, 'ET'),
        Buffer.from('%%EOF\n', 'latin1'),
      ])
    );
    assert.equal(readFileExcerpt(pRepeat, '', 1200).text, 'Repeated row\nRepeated row');

    // 2. Indirect /Contents array with repeated stream + self-cycle guard (must emit both rows and never loop)
    const pIndirectCycle = path.join(tmpDir, 'repeated-indirect-cycle.pdf');
    fs.writeFileSync(
      pIndirectCycle,
      Buffer.concat([
        Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
        Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 9 0 R >>\nendobj\n', 'latin1'),
        Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
        makeStreamObj(5, 'q 1 0 0 1 0 720 cm'),
        makeStreamObj(6, 'BT /F1 12 Tf 72 0 Td (Repeated row) Tj ET'),
        makeStreamObj(7, 'Q q 1 0 0 1 0 700 cm'),
        makeStreamObj(8, 'Q'),
        Buffer.from('9 0 obj\n[5 0 R 6 0 R 7 0 R 6 0 R 8 0 R 9 0 R]\nendobj\n%%EOF\n', 'latin1'),
      ])
    );
    assert.equal(readFileExcerpt(pIndirectCycle, '', 1200).text, 'Repeated row\nRepeated row');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.19 audit round-20 regressions: >512 /Contents streams on a page extract fully and safety cap signals truncated=true', () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r20-test-'));
  try {
    // 1. Valid PDF with 600 /Contents streams on one page (text in the 600th stream) -> must extract completely with truncated=false
    const emptySt = zlib.deflateSync(Buffer.from('q Q', 'latin1'));
    const textSt = zlib.deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td (Visible in stream 600) Tj ET', 'latin1'));
    const parts = [
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
    ];
    const refs = [];
    for (let i = 0; i < 599; i++) {
      const id = 5 + i;
      refs.push(`${id} 0 R`);
      parts.push(Buffer.from(`${id} 0 obj\n<< /Length ${emptySt.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), emptySt, Buffer.from('\nendstream\nendobj\n', 'latin1'));
    }
    const lastId = 5 + 599;
    refs.push(`${lastId} 0 R`);
    parts.push(Buffer.from(`${lastId} 0 obj\n<< /Length ${textSt.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), textSt, Buffer.from('\nendstream\nendobj\n', 'latin1'));
    parts.splice(
      1,
      0,
      Buffer.from(`3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents [${refs.join(' ')}] >>\nendobj\n`, 'latin1')
    );
    parts.push(Buffer.from('%%EOF\n', 'latin1'));
    const pdfBuf = Buffer.concat(parts);
    const p600 = path.join(tmpDir, 'many-streams-600.pdf');
    fs.writeFileSync(p600, pdfBuf);

    const docRes = extractDocumentText(pdfBuf, 'many-streams-600.pdf', { maxChars: 0 });
    assert.equal(docRes.text, 'Visible in stream 600');
    assert.equal(docRes.truncated, false);
    assert.equal(readFileExcerpt(p600, '', 1200).text, 'Visible in stream 600');

    // 2. When a safety cap IS hit, extractDocumentText must NEVER silently return truncated=false
    const capped = extractDocumentText(pdfBuf, 'many-streams-600.pdf', { maxChars: 0, maxPageStreams: 100 });
    assert.equal(capped.truncated, true);
    assert.ok(capped.warning && capped.warning.includes('pdf-contents-stream-limit'));
    assert.ok(capped.text.includes('생략'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.4.20 audit round-21 regressions: 17MiB single stream inflate cap reports truncated=true and MCP trim_read_excerpt range surfaces PDF warning', async () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-r21-test-'));
  try {
    // 1. Single deflated content stream expanding to 17 MiB (> 16 MiB MAX_INFLATE_BYTES) must report truncated=true & warning
    const bigOps = Buffer.concat([
      Buffer.alloc(17 * 1024 * 1024, 0x20),
      Buffer.from('BT /F1 12 Tf 72 720 Td (After 17MiB padding) Tj ET', 'latin1'),
    ]);
    const bigSt = zlib.deflateSync(bigOps);
    const bigPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${bigSt.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      bigSt,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const bigRes = extractDocumentText(bigPdf, 'big-17mb.pdf', { maxChars: 0, pdfEngine: 'builtin' });
    assert.equal(bigRes.truncated, true);
    assert.ok(bigRes.warning && bigRes.warning.includes('pdf-stream-inflate-limit'));
    assert.ok(bigRes.text.includes('생략'));

    // 2. MCP trim_read_excerpt (mode="range", L1-L1) must still surface PDF document warning in MCP response header
    const formParts = [
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> /XObject << /Fm0 10 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
    ];
    const pageSt = zlib.deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td (Top line) Tj ET\n/Fm0 Do', 'latin1'));
    formParts.push(
      Buffer.from(`5 0 obj\n<< /Length ${pageSt.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      pageSt,
      Buffer.from('\nendstream\nendobj\n', 'latin1')
    );
    // 18 nested Form XObjects (exceeds depth 16 limit)
    for (let d = 0; d < 18; d++) {
      const id = 10 + d;
      const nextId = id + 1;
      const bodyOp = d < 17 ? `BT /F1 12 Tf (Depth ${d}) Tj ET\n/Fm${d + 1} Do` : 'BT /F1 12 Tf (Deepest) Tj ET';
      const st = zlib.deflateSync(Buffer.from(bodyOp, 'latin1'));
      const xobjRes = d < 17 ? `/XObject << /Fm${d + 1} ${nextId} 0 R >>` : '';
      formParts.push(
        Buffer.from(`${id} 0 obj\n<< /Type /XObject /Subtype /Form /Resources << /Font << /F1 4 0 R >> ${xobjRes} >> /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
        st,
        Buffer.from('\nendstream\nendobj\n', 'latin1')
      );
    }
    formParts.push(Buffer.from('%%EOF\n', 'latin1'));
    const deepPdfPath = path.join(tmpDir, 'deep-xobj.pdf');
    fs.writeFileSync(deepPdfPath, Buffer.concat(formParts));

    // Spawn MCP server and request range L1-L1
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile, TRIM_PDF_ENGINE: 'builtin' },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 20);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
      await waitForId(1);
      send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'trim_read_excerpt', arguments: { path: deepPdfPath, mode: 'range', startLine: 1, endLine: 1 } },
      });
      const rangeRes = await waitForId(2);
      const outText = rangeRes.result.content[0].text;
      assert.ok(outText.includes('Top line'), 'requested L1 content should be present');
      assert.ok(outText.includes('PARTIAL/TRUNCATED'), 'MCP range response must indicate partial/truncated PDF');
      assert.ok(outText.includes('pdf-xobject-depth-limit'), 'MCP range response must include the exact PDF warning');
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.5.0 separated PDF engine, ordered /Filter chains (ASCII85+Flate, ASCIIHex+Flate, RunLength), unsupported-filter & OCR warnings, and trim_search_files partial-doc reporting', async () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v250-test-'));

  const encodeAscii85 = (buf) => {
    let out = '';
    for (let i = 0; i < buf.length; i += 4) {
      const rem = Math.min(4, buf.length - i);
      let val = 0;
      for (let k = 0; k < 4; k++) {
        val = val * 256 + (k < rem ? buf[i + k] : 0);
      }
      if (rem === 4 && val === 0) {
        out += 'z';
        continue;
      }
      const digits = new Array(5);
      for (let d = 4; d >= 0; d--) {
        digits[d] = String.fromCharCode((val % 85) + 33);
        val = Math.floor(val / 85);
      }
      out += digits.slice(0, rem + 1).join('');
    }
    return `${out}~>`;
  };

  const makeFilterPdf = (filterSpec, streamBytes, extraObjs = '') =>
    Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${streamBytes.length} ${filterSpec} >>\nstream\n`, 'latin1'),
      streamBytes,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.isBuffer(extraObjs) ? extraObjs : Buffer.from(extraObjs, 'latin1'),
      Buffer.from('%%EOF\n', 'latin1'),
    ]);

  try {
    // 1. /Filter [/ASCII85Decode /FlateDecode] decoded cleanly in exact filter order (both builtin & auto)
    const rawOps = Buffer.from('BT /F1 12 Tf 72 720 Td (Decoded via ASCII85 plus Flate) Tj ET', 'latin1');
    const a85Flate = Buffer.from(encodeAscii85(zlib.deflateSync(rawOps)), 'latin1');
    const pA85 = makeFilterPdf('/Filter [/ASCII85Decode /FlateDecode]', a85Flate);
    const rA85Builtin = extractDocumentText(pA85, 'a85.pdf', { maxChars: 0, pdfEngine: 'builtin' });
    assert.equal(rA85Builtin.text, 'Decoded via ASCII85 plus Flate');
    assert.equal(rA85Builtin.truncated, false);
    assert.equal(rA85Builtin.engine, 'builtin');
    const rA85Auto = extractDocumentText(pA85, 'a85.pdf', { maxChars: 0, pdfEngine: 'auto' });
    assert.equal(rA85Auto.text, 'Decoded via ASCII85 plus Flate');
    assert.equal(rA85Auto.truncated, false);

    // 2. /Filter [/ASCIIHexDecode /FlateDecode]
    const hexFlate = Buffer.from(`${zlib.deflateSync(rawOps).toString('hex').toUpperCase()}>`, 'latin1');
    const pHex = makeFilterPdf('/Filter [/ASCIIHexDecode /FlateDecode]', hexFlate);
    const rHex = extractDocumentText(pHex, 'hex.pdf', { maxChars: 0, pdfEngine: 'builtin' });
    assert.equal(rHex.text, 'Decoded via ASCII85 plus Flate');
    assert.equal(rHex.truncated, false);

    // 3. Unsupported filter (/Filter /LZWDecode) in builtin mode must NEVER silently return truncated=false
    const pLzw = makeFilterPdf('/Filter /LZWDecode', Buffer.from('fake-lzw-bytes', 'latin1'));
    const rLzw = extractDocumentText(pLzw, 'lzw.pdf', { maxChars: 0, pdfEngine: 'builtin' });
    assert.equal(rLzw.truncated, true);
    assert.ok(rLzw.warning && rLzw.warning.includes('pdf-unsupported-filter:LZWDecode'));

    // 4. Image-only scanned PDF signals pdf-no-text-layer-ocr-needed
    const imgObj = '6 0 obj\n<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /Length 3 >>\nstream\n\x00\x00\x00\nendstream\nendobj\n';
    const pScan = makeFilterPdf('', Buffer.from('q 100 0 0 100 0 0 cm /Im1 Do Q', 'latin1'), imgObj);
    const rScan = extractDocumentText(pScan, 'scan.pdf', { maxChars: 0, pdfEngine: 'builtin' });
    assert.equal(rScan.ocrNeeded, true);
    assert.ok(rScan.warning && rScan.warning.includes('pdf-no-text-layer-ocr-needed'));

    // 5. trim_search_files reports partial/unreadable documents even when 0 matches are found (direct + MCP)
    const searchDir = path.join(tmpDir, 'docs');
    fs.mkdirSync(searchDir);
    fs.writeFileSync(path.join(searchDir, 'lzw-doc.pdf'), pLzw);
    fs.writeFileSync(path.join(searchDir, 'notes.txt'), 'ordinary note without target keyword');

    const directSearch = searchFiles(searchDir, 'nonexistent_needle', { pdfEngine: 'builtin' });
    assert.equal(directSearch.matchedFiles, 0);
    assert.equal(directSearch.hasDocumentWarnings, true);
    assert.equal(directSearch.partialFiles.length, 1);
    assert.equal(directSearch.partialFiles[0].rel, 'lzw-doc.pdf');
    assert.ok(directSearch.text.includes('PARTIAL/UNREADABLE DOCUMENTS'));
    assert.ok(directSearch.text.includes('lzw-doc.pdf'));
    assert.ok(directSearch.text.includes('pdf-unsupported-filter:LZWDecode'));

    // Live MCP trim_search_files verification
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile, TRIM_PDF_ENGINE: 'builtin' },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 20);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
      await waitForId(1);
      send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'trim_search_files', arguments: { dir: searchDir, query: 'nonexistent_needle' } },
      });
      const mcpSearch = await waitForId(2);
      const outText = mcpSearch.result.content[0].text;
      assert.ok(outText.includes('1 PARTIAL DOC(S)'), 'MCP search header must note partial docs');
      assert.ok(outText.includes('lzw-doc.pdf'), 'MCP search output must list partially extracted filename');
      assert.ok(outText.includes('pdf-unsupported-filter:LZWDecode'), 'MCP search output must include reason');
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.5.1 audit round-23 regressions: mixed text+scan PDF flags OCR-needed page 2 in both read and search (builtin & auto/pdftotext)', async () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v251-test-'));
  try {
    // 2-page PDF: Page 1 = text cover ("Cover Summary"), Page 2 = scanned image appendix (0 text + /Subtype /Image XObject)
    const st1 = zlib.deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td (Cover Summary) Tj ET', 'latin1'));
    const st2 = zlib.deflateSync(Buffer.from('q 500 0 0 700 50 50 cm /Im1 Do Q', 'latin1'));
    const mixedPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 8 0 R >> >> /Contents 7 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      Buffer.from(`6 0 obj\n<< /Length ${st1.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st1, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`7 0 obj\n<< /Length ${st2.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st2, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from('8 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 12 >>\nstream\n', 'latin1'),
      Buffer.alloc(12, 0x80),
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);

    const pdfDir = path.join(tmpDir, 'mixed-docs');
    fs.mkdirSync(pdfDir);
    const mixedPath = path.join(pdfDir, 'mixed-report.pdf');
    fs.writeFileSync(mixedPath, mixedPdf);

    // 1. Direct extraction: both builtin & auto detect page 2 as OCR-needed while keeping page 1 text
    for (const eng of ['builtin', 'auto']) {
      const r = extractDocumentText(mixedPdf, 'mixed-report.pdf', { maxChars: 0, pdfEngine: eng });
      assert.equal(r.text, 'Cover Summary', `engine=${eng} should extract page 1 cover`);
      assert.equal(r.ocrNeeded, true, `engine=${eng} must flag ocrNeeded=true`);
      assert.deepEqual(r.ocrPages, [2], `engine=${eng} must identify page 2 as needing OCR`);
      assert.ok(r.warning && r.warning.includes('pdf-no-text-layer-ocr-needed:pages=2'), `engine=${eng} warning=${r.warning}`);
    }

    // 2. readFileExcerpt and searchFiles both surface page 2 OCR warning even on 0-match search
    const readRes = readFileExcerpt(mixedPath, '', 1200);
    assert.equal(readRes.ocrNeeded, true);
    assert.deepEqual(readRes.ocrPages, [2]);
    assert.ok(readRes.warning && readRes.warning.includes('pages=2'));

    const searchRes = searchFiles(pdfDir, 'scanned_appendix_term');
    assert.equal(searchRes.matchedFiles, 0);
    assert.equal(searchRes.hasDocumentWarnings, true);
    assert.equal(searchRes.partialFiles.length, 1);
    assert.equal(searchRes.partialFiles[0].rel, 'mixed-report.pdf');
    assert.ok(searchRes.partialFiles[0].warning.includes('pages=2'));
    assert.ok(searchRes.text.includes('mixed-report.pdf'));
    assert.ok(searchRes.text.includes('pages=2'));

    // 3. Live MCP trim_read_excerpt + trim_search_files both report the OCR-needed page
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 20);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
      await waitForId(1);
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: mixedPath, mode: 'range', startLine: 1, endLine: 1 } } });
      const mcpRead = await waitForId(2);
      const readText = mcpRead.result.content[0].text;
      assert.ok(readText.includes('Cover Summary'));
      assert.ok(readText.includes('OCR NEEDED') && readText.includes('pages=2'), `MCP read must warn OCR needed on page 2: ${readText}`);

      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_search_files', arguments: { dir: pdfDir, query: 'scanned_appendix_term' } } });
      const mcpSearch = await waitForId(3);
      const searchText = mcpSearch.result.content[0].text;
      assert.ok(searchText.includes('1 PARTIAL DOC(S)'), `MCP search header must note partial doc: ${searchText}`);
      assert.ok(searchText.includes('mixed-report.pdf') && searchText.includes('pages=2'), `MCP search body must show page 2 OCR warning: ${searchText}`);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.6.0 per-page status model (ok/empty/ocr-needed/partial/failed), drawn-image geometry, physical PDF page citations, and E2E MCP search->page flow', async () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v260-test-'));
  const makeStream = (id, ops) => {
    const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
    return Buffer.concat([
      Buffer.from(`${id} 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      st,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
  };
  try {
    // 5-page realistic PDF:
    // p.1: Text cover + small 80x30 logo drawn via cm -> ok (no false OCR alarm)
    // p.2: Scanned appendix (500x700 drawn image) + digital "Page 2" footer -> ocr-needed (preserves "Page 2")
    // p.3: Blank page with UNUSED /Image resource registered in /Resources (never drawn) -> empty (no false OCR alarm)
    // p.4: Pure text page with target evidence ("Quarterly revenue target is 420M KRW for Q4.") -> ok
    // p.5: Large drawn table image (500x450, ~46% area) + moderate 80-char caption/header -> partial
    const pdf5 = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R 6 0 R 7 0 R] /Count 5 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 8 0 R >> /XObject << /Logo 14 0 R >> >> /Contents 9 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 8 0 R >> /XObject << /Scan 14 0 R >> >> /Contents 10 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /UnusedImg 14 0 R >> >> /Contents 11 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('6 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 8 0 R >> >> /Contents 12 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('7 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 8 0 R >> /XObject << /Tbl 14 0 R >> >> /Contents 13 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('8 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      makeStream(9, 'q 80 0 0 30 50 740 cm /Logo Do Q\nBT /F1 14 Tf 72 700 Td (Annual Financial Report 2026) Tj ET'),
      makeStream(10, 'q 500 0 0 700 56 60 cm /Scan Do Q\nBT /F1 10 Tf 280 30 Td (Page 2) Tj ET'),
      makeStream(11, 'q Q'),
      makeStream(12, 'BT /F1 12 Tf 72 720 Td (Quarterly revenue target is 420M KRW for Q4.) Tj ET'),
      makeStream(13, 'q 500 0 0 450 56 200 cm /Tbl Do Q\nBT /F1 12 Tf 72 720 Td (Appendix Table 5: Regional breakdown and margin summary across all quarterly business units.) Tj ET'),
      Buffer.from('14 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 12 >>\nstream\n', 'latin1'),
      Buffer.alloc(12, 0x80),
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);

    const workDir = path.join(tmpDir, 'reports');
    fs.mkdirSync(workDir);
    const pdfPath = path.join(workDir, 'annual-2026.pdf');
    fs.writeFileSync(pdfPath, pdf5);

    // 1. Verify exact 5-page status classification in BOTH builtin and auto engines
    for (const eng of ['builtin', 'auto']) {
      const doc = extractDocumentText(pdf5, 'annual-2026.pdf', { maxChars: 0, pdfEngine: eng });
      assert.equal(doc.pages.length, 5, `engine=${eng} must report all 5 physical pages`);
      assert.equal(doc.pages[0].status, 'ok', `engine=${eng} p.1 cover+small logo must be ok`);
      assert.equal(doc.pages[1].status, 'ocr-needed', `engine=${eng} p.2 scan+Page 2 footer must be ocr-needed`);
      assert.equal(doc.pages[1].text, 'Page 2', `engine=${eng} p.2 must preserve extracted footer text`);
      assert.equal(doc.pages[2].status, 'empty', `engine=${eng} p.3 blank page with unused image must be empty`);
      assert.equal(doc.pages[3].status, 'ok', `engine=${eng} p.4 text evidence page must be ok`);
      assert.equal(doc.pages[4].status, 'partial', `engine=${eng} p.5 large table image + caption must be partial`);
      assert.deepEqual(doc.ocrPages, [2], `engine=${eng} ocrPages`);
      assert.deepEqual(doc.partialPages, [5], `engine=${eng} partialPages`);
      assert.deepEqual(doc.unverifiedPages, [2, 5], `engine=${eng} unverifiedPages`);
    }

    // 2. Verify 'failed' status when a page fails to decode (LZWDecode on p.2, ok text on p.1)
    const failedPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      makeStream(6, 'BT /F1 12 Tf 72 720 Td (Readable page one) Tj ET'),
      Buffer.from('7 0 obj\n<< /Length 12 /Filter /LZWDecode >>\nstream\nfake-lzwdata\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const failDoc = extractDocumentText(failedPdf, 'failed-p2.pdf', { maxChars: 0, pdfEngine: 'builtin' });
    assert.equal(failDoc.pages[0].status, 'ok');
    assert.equal(failDoc.pages[1].status, 'failed');
    assert.deepEqual(failDoc.failedPages, [2]);
    assert.equal(failDoc.truncated, true);

    // 3. E2E MCP Flow: trim_search_files -> physical page citation p.4 -> trim_read_excerpt(page=4 / page=2 / page=3) + 0-hit unverified warning
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 20);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
      await waitForId(1);

      // 3a. Search finds target on physical page 4 and links p.4
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_search_files', arguments: { dir: workDir, query: '420M KRW' } } });
      const searchHit = (await waitForId(2)).result.content[0].text;
      assert.ok(searchHit.includes('annual-2026.pdf'), searchHit);
      assert.ok(searchHit.includes('(p.4):') && searchHit.includes('420M KRW'), `must cite physical page p.4: ${searchHit}`);
      assert.ok(searchHit.includes('pages=2') && searchHit.includes('pages=5'), `must also report unverified pages 2 & 5: ${searchHit}`);

      // 3b. Read physical page 4 directly via trim_read_excerpt(page: 4)
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: pdfPath, page: 4 } } });
      const page4Out = (await waitForId(3)).result.content[0].text;
      assert.ok(page4Out.includes('p.4/5') && page4Out.includes('status=ok'), page4Out);
      assert.ok(page4Out.includes('Quarterly revenue target is 420M KRW for Q4.'), page4Out);

      // 3c. Read physical page 2 (footer + scan) -> preserves "Page 2" and flags ocr-needed
      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: pdfPath, page: 2 } } });
      const page2Out = (await waitForId(4)).result.content[0].text;
      assert.ok(page2Out.includes('p.2/5') && page2Out.includes('status=ocr-needed'), page2Out);
      assert.ok(page2Out.includes('Page 2'), page2Out);
      assert.ok(page2Out.includes('OCR NEEDED'), page2Out);

      // 3d. Read physical page 3 (blank page with unused image) -> status=empty, NO OCR warning
      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: pdfPath, page: 3 } } });
      const page3Out = (await waitForId(5)).result.content[0].text;
      assert.ok(page3Out.includes('p.3/5') && page3Out.includes('status=empty'), page3Out);
      assert.ok(!page3Out.includes('OCR NEEDED'), `blank page 3 must not warn OCR needed: ${page3Out}`);

      // 3e. 0-hit search for text inside scanned page 2 still reports unverified pages 2 & 5
      send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'trim_search_files', arguments: { dir: workDir, query: 'unsearchable_scanned_clause_xyz' } } });
      const searchZero = (await waitForId(6)).result.content[0].text;
      assert.ok(searchZero.includes('0/1 files matched'), searchZero);
      assert.ok(searchZero.includes('1 PARTIAL DOC(S)'), searchZero);
      assert.ok(searchZero.includes('pages=2') && searchZero.includes('pages=5'), searchZero);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.6.1 audit round-24 regressions: /ObjStm PDF unpacking & uninspectable guard, and multi-tile split scan union area', () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v261-test-'));
  const makeStream = (id, ops) => {
    const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
    return Buffer.concat([
      Buffer.from(`${id} 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      st,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
  };
  try {
    // 1. PDF 1.5+ storing Catalog, Pages, Page 1 (cover), Page 2 (scan), and Font inside /Type /ObjStm
    const innerObjs = [
      [1, '<< /Type /Catalog /Pages 2 0 R >>'],
      [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
      [3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>'],
      [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 8 0 R >> >> /Contents 7 0 R >>'],
      [5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
    ];
    let header = '';
    let body = '';
    for (const [id, str] of innerObjs) {
      header += `${id} ${body.length} `;
      body += `${str}\n`;
    }
    const objStmRaw = Buffer.from(header + body, 'latin1');
    const objStmComp = zlib.deflateSync(objStmRaw);
    const objStmPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      makeStream(6, 'BT /F1 12 Tf 72 720 Td (ObjStm Cover Title) Tj ET'),
      makeStream(7, 'q 500 0 0 700 56 60 cm /Im1 Do Q'),
      Buffer.from('8 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 12 >>\nstream\n', 'latin1'),
      Buffer.alloc(12, 0x80),
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`9 0 obj\n<< /Type /ObjStm /N ${innerObjs.length} /First ${header.length} /Length ${objStmComp.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      objStmComp,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);

    for (const eng of ['builtin', 'auto']) {
      const doc = extractDocumentText(objStmPdf, 'objstm-mixed.pdf', { maxChars: 0, pdfEngine: eng });
      assert.equal(doc.pages.length, 2, `engine=${eng} must unpack /ObjStm to 2 pages`);
      assert.equal(doc.pages[0].status, 'ok', `engine=${eng} p.1 cover must be ok`);
      assert.equal(doc.pages[0].text, 'ObjStm Cover Title', `engine=${eng} p.1 text`);
      assert.equal(doc.pages[1].status, 'ocr-needed', `engine=${eng} p.2 scan must be ocr-needed (not empty!)`);
      assert.deepEqual(doc.ocrPages, [2]);
      assert.ok(doc.warning && doc.warning.includes('pages=2'));
    }

    // 2. Unreadable /ObjStm (unsupported /LZWDecode filter) must NEVER silently classify as empty
    const badObjStmPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from('9 0 obj\n<< /Type /ObjStm /N 2 /First 10 /Length 12 /Filter /LZWDecode >>\nstream\nfake-lzwdata\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const badDoc = extractDocumentText(badObjStmPdf, 'bad-objstm.pdf', { maxChars: 0, pdfEngine: 'builtin' });
    assert.equal(badDoc.truncated, true);
    assert.notEqual(badDoc.pages[0].status, 'empty');
    assert.ok(badDoc.warning && badDoc.warning.includes('LZWDecode'));

    // 3. Split/tiled scan: two non-overlapping 20% tiles (40% combined union area) + digital header -> NOT ok!
    //    Also p.2 has two OVERLAPPING small 80x30 logos (0.5% union area) + text -> stays ok (no double-counting!)
    //    612 * 792 = 484,704 pt^2. Each tile 500 x 194 = 97,000 pt^2 (~20.0%). Two non-overlapping tiles = 40.0%!
    const splitScanPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> /XObject << /TileA 8 0 R /TileB 8 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> /XObject << /Logo 8 0 R >> >> /Contents 7 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      makeStream(6, 'BT /F1 11 Tf 72 750 Td (Exhibit A - Scanned Document Header) Tj ET\nq 500 0 0 194 56 500 cm /TileA Do Q\nq 500 0 0 194 56 260 cm /TileB Do Q'),
      makeStream(7, 'q 80 0 0 30 50 740 cm /Logo Do Q\nq 80 0 0 30 50 740 cm /Logo Do Q\nBT /F1 12 Tf 72 680 Td (Standard text page with repeated header logo.) Tj ET'),
      Buffer.from('8 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 12 >>\nstream\n', 'latin1'),
      Buffer.alloc(12, 0x80),
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);

    for (const eng of ['builtin', 'auto']) {
      const sDoc = extractDocumentText(splitScanPdf, 'split-scan.pdf', { maxChars: 0, pdfEngine: eng });
      assert.equal(sDoc.pages.length, 2);
      assert.ok(
        sDoc.pages[0].status === 'ocr-needed' || sDoc.pages[0].status === 'partial',
        `engine=${eng} p.1 split 40% scan + digital header must not be ok (got ${sDoc.pages[0].status})`
      );
      assert.equal(sDoc.pages[0].text, 'Exhibit A - Scanned Document Header', 'header text must be preserved');
      assert.equal(sDoc.pages[1].status, 'ok', `engine=${eng} p.2 overlapping small logos must remain ok`);
      assert.deepEqual(sDoc.unverifiedPages, [1]);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.6.2 audit round-25 regressions: Ghostscript /ObjStm & content streams with no EOL before endstream, indirect /Length, and uninspectable page partial guard', () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v262-test-'));
  try {
    // 1. Ghostscript-style PDF 1.5+ /ObjStm where EVERY stream has `endstream` immediately after compressed bytes (NO preceding EOL)
    //    and content stream 7 uses an indirect `/Length 10 0 R`
    const innerObjs = [
      [1, '<< /Type /Catalog /Pages 2 0 R >>'],
      [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
      [3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>'],
      [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 8 0 R >> >> /Contents 7 0 R >>'],
      [5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
    ];
    let header = '';
    let body = '';
    for (const [id, str] of innerObjs) {
      header += `${id} ${body.length} `;
      body += `${str}\n`;
    }
    const objStmComp = zlib.deflateSync(Buffer.from(header + body, 'latin1'));
    const st1 = zlib.deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td (Ghostscript Cover Page) Tj ET', 'latin1'));
    const st2 = zlib.deflateSync(Buffer.from('q 500 0 0 700 56 60 cm /Im1 Do Q', 'latin1'));

    // Notice ZERO newline between stream payload and `endstream` (exact Ghostscript output pattern!)
    const gsPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from(`6 0 obj\n<< /Length ${st1.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st1, Buffer.from('endstream\nendobj\n', 'latin1'),
      Buffer.from('7 0 obj\n<< /Length 10 0 R /Filter /FlateDecode >>\nstream\n', 'latin1'), st2, Buffer.from('endstream\nendobj\n', 'latin1'),
      Buffer.from(`10 0 obj\n${st2.length}\nendobj\n`, 'latin1'),
      Buffer.from('8 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 12 >>\nstream\n', 'latin1'),
      Buffer.alloc(12, 0x80), Buffer.from('endstream\nendobj\n', 'latin1'),
      Buffer.from(`9 0 obj\n<< /Type /ObjStm /N ${innerObjs.length} /First ${header.length} /Length ${objStmComp.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      objStmComp, Buffer.from('endstream\nendobj\n%%EOF\n', 'latin1'),
    ]);

    for (const eng of ['builtin', 'auto']) {
      const doc = extractDocumentText(gsPdf, 'gs-objstm.pdf', { maxChars: 0, pdfEngine: eng });
      assert.equal(doc.pages.length, 2, `engine=${eng} must unpack Ghostscript /ObjStm`);
      assert.equal(doc.pages[0].status, 'ok', `engine=${eng} p.1 cover must be ok`);
      assert.equal(doc.pages[0].text, 'Ghostscript Cover Page', `engine=${eng} p.1 text`);
      assert.equal(doc.pages[1].status, 'ocr-needed', `engine=${eng} p.2 scan must be ocr-needed`);
      assert.deepEqual(doc.ocrPages, [2]);
    }

    // 2. Page whose /Contents references a missing/uninspectable stream must NOT be silently classified as empty
    const brokenRefPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 99 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      Buffer.from(`6 0 obj\n<< /Length ${st1.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st1, Buffer.from('endstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const brokenDoc = extractDocumentText(brokenRefPdf, 'broken-ref.pdf', { maxChars: 0, pdfEngine: 'builtin' });
    assert.equal(brokenDoc.pages[0].status, 'ok');
    assert.notEqual(brokenDoc.pages[1].status, 'empty', 'page with unresolved /Contents must not be silently empty');
    assert.ok(brokenDoc.unverifiedPages && brokenDoc.unverifiedPages.includes(2));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.6.3 audit round-26 regressions: valid 0-length & empty-array pages stay empty; broken ref (failed) & partial corrupt stream (partial) are consistent across both engines', () => {
  const { extractDocumentText } = require('./doc-parser');
  const stGood = zlib.deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td (Valid text line) Tj ET', 'latin1'));

  // 1. Valid blank pages: p.1 has 0-length /Contents stream, p.2 has indirect empty /Contents array `[]`, p.3 has text
  const validEmptyPdf = Buffer.concat([
    Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>\nendobj\n', 'latin1'),
    Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 8 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('5 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Contents 9 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
    Buffer.from('7 0 obj\n<< /Length 0 >>\nstream\nendstream\nendobj\n', 'latin1'),
    Buffer.from('8 0 obj\n[]\nendobj\n', 'latin1'),
    Buffer.from(`9 0 obj\n<< /Length ${stGood.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), stGood, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
  for (const eng of ['builtin', 'auto']) {
    const doc = extractDocumentText(validEmptyPdf, 'valid-empty.pdf', { maxChars: 0, pdfEngine: eng });
    assert.equal(doc.pages.length, 3, `engine=${eng}`);
    assert.equal(doc.pages[0].status, 'empty', `engine=${eng} 0-length stream must be empty`);
    assert.equal(doc.pages[1].status, 'empty', `engine=${eng} indirect [] array must be empty`);
    assert.equal(doc.pages[2].status, 'ok', `engine=${eng} p.3 text must be ok`);
    assert.equal(doc.truncated, false, `engine=${eng} valid empty pages must not set truncated`);
    assert.equal(doc.warning, undefined, `engine=${eng} valid empty pages must have no warning`);
  }

  // 2. Image-free PDF with missing /Contents ref on p.2 -> failed (both builtin and auto/pdftotext)
  const missingRefPdf = Buffer.concat([
    Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
    Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 99 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
    Buffer.from(`6 0 obj\n<< /Length ${stGood.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), stGood, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
  for (const eng of ['builtin', 'auto']) {
    const doc = extractDocumentText(missingRefPdf, 'missing-ref.pdf', { maxChars: 0, pdfEngine: eng });
    assert.equal(doc.pages[0].status, 'ok', `engine=${eng} p.1 ok`);
    assert.equal(doc.pages[1].status, 'failed', `engine=${eng} p.2 missing /Contents must be failed (not empty)`);
    assert.deepEqual(doc.failedPages, [2], `engine=${eng}`);
    assert.deepEqual(doc.unverifiedPages, [2], `engine=${eng}`);
  }

  // 3. Image-free PDF with valid text stream + corrupted FlateDecode stream on the SAME page -> partial (preserves valid text)
  const corruptFlate = Buffer.from('not-valid-zlib-compressed-bytes!!!', 'latin1');
  const mixedCorruptPdf = Buffer.concat([
    Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
    Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents [5 0 R 6 0 R] >>\nendobj\n', 'latin1'),
    Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
    Buffer.from(`5 0 obj\n<< /Length ${stGood.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), stGood, Buffer.from('\nendstream\nendobj\n', 'latin1'),
    Buffer.from(`6 0 obj\n<< /Length ${corruptFlate.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), corruptFlate, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
  for (const eng of ['builtin', 'auto']) {
    const doc = extractDocumentText(mixedCorruptPdf, 'mixed-corrupt.pdf', { maxChars: 0, pdfEngine: eng });
    assert.equal(doc.pages.length, 1, `engine=${eng}`);
    assert.equal(doc.pages[0].status, 'partial', `engine=${eng} page with valid+corrupt streams must be partial (not ok)`);
    assert.equal(doc.pages[0].text, 'Valid text line', `engine=${eng} must preserve readable text`);
    assert.deepEqual(doc.partialPages, [1], `engine=${eng}`);
    assert.deepEqual(doc.unverifiedPages, [1], `engine=${eng}`);
  }
});

test('v2.6.4 audit round-27 regressions: Poppler Unknown filter (failed) & Bad LZW stream (partial) surfaced even on exit code 0, while clean LZW stays ok', () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v264-test-'));
  const stGood = zlib.deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td (Readable text) Tj ET', 'latin1'));
  const makeMockPoppler = (name, stdoutStr, stderrStr) => {
    const p = path.join(tmpDir, `${name}.js`);
    fs.writeFileSync(
      p,
      `if (process.argv.includes('-v')) { process.stderr.write('pdftotext version 24.02.0\\n'); process.exit(0); }\n` +
      `process.stderr.write(${JSON.stringify(stderrStr)});\n` +
      `process.stdout.write(${JSON.stringify(stdoutStr)});\n` +
      `process.exit(0);\n`,
      'utf8'
    );
    return [process.execPath, p];
  };
  try {
    // 1. 2-page PDF: p.1 valid text, p.2 /Filter /FooDecode (unknown filter) -> Poppler exits 0 with stderr "Unknown filter"
    const unknownFilterPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      Buffer.from(`6 0 obj\n<< /Length ${stGood.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), stGood, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from('7 0 obj\n<< /Length 10 /Filter /FooDecode >>\nstream\n0123456789\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const mockUnknown = makeMockPoppler('mock-unknown', 'Readable text\n\f\f', "Syntax Error: Unknown filter 'FooDecode'\n");
    const rUnkPoppler = extractDocumentText(unknownFilterPdf, 'unknown-filter.pdf', { maxChars: 0, pdfEngine: 'pdftotext', pdftotextBin: mockUnknown });
    assert.equal(rUnkPoppler.engine, 'pdftotext');
    assert.equal(rUnkPoppler.pages[0].status, 'ok');
    assert.equal(rUnkPoppler.pages[1].status, 'failed', 'Unknown filter page must be failed (not empty)');
    assert.deepEqual(rUnkPoppler.failedPages, [2]);
    assert.deepEqual(rUnkPoppler.unverifiedPages, [2]);
    assert.ok(rUnkPoppler.warning && rUnkPoppler.warning.includes('pages=2'));

    // 2. 1-page PDF: valid text stream + corrupted LZWDecode stream -> Poppler exits 0 with stderr "Bad LZW stream"
    const badLzwPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents [5 0 R 6 0 R] >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      Buffer.from(`5 0 obj\n<< /Length ${stGood.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), stGood, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from('6 0 obj\n<< /Length 12 /Filter /LZWDecode >>\nstream\nbadlzwstream\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const mockBadLzw = makeMockPoppler('mock-bad-lzw', 'Readable text\n\f', 'Syntax Error (42): Bad LZW stream\n');
    const rBadLzw = extractDocumentText(badLzwPdf, 'bad-lzw.pdf', { maxChars: 0, pdfEngine: 'pdftotext', pdftotextBin: mockBadLzw });
    assert.equal(rBadLzw.engine, 'pdftotext');
    assert.equal(rBadLzw.pages[0].status, 'partial', 'Page with valid text + Bad LZW stream must be partial (not ok)');
    assert.equal(rBadLzw.pages[0].text, 'Readable text');
    assert.deepEqual(rBadLzw.partialPages, [1]);
    assert.deepEqual(rBadLzw.unverifiedPages, [1]);
    assert.ok(rBadLzw.warning && rBadLzw.warning.includes('bad-lzw'));

    // 3. Clean LZWDecode PDF where Poppler succeeds with NO stderr error -> remains ok with zero false warnings
    const mockCleanLzw = makeMockPoppler('mock-clean-lzw', 'Readable text\nClean LZW text\n\f', '');
    const rCleanLzw = extractDocumentText(badLzwPdf, 'clean-lzw.pdf', { maxChars: 0, pdfEngine: 'pdftotext', pdftotextBin: mockCleanLzw });
    assert.equal(rCleanLzw.engine, 'pdftotext');
    assert.equal(rCleanLzw.pages[0].status, 'ok');
    assert.equal(rCleanLzw.warning, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.6.5 audit round-28 regressions: Poppler error attribution never taints healthy pages (exact byte offset -> p.2 only; ambiguous -> doc-level warning only)', () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v265-test-'));
  const makeMockPoppler = (name, stdoutStr, stderrStr) => {
    const p = path.join(tmpDir, `${name}.js`);
    fs.writeFileSync(
      p,
      `if (process.argv.includes('-v')) { process.stderr.write('pdftotext version 25.03.0\\n'); process.exit(0); }\n` +
      `process.stderr.write(${JSON.stringify(stderrStr)});\n` +
      `process.stdout.write(${JSON.stringify(stdoutStr)});\n` +
      `process.exit(0);\n`,
      'utf8'
    );
    return [process.execPath, p];
  };
  try {
    // 1. p.1 = valid LZWDecode, p.2 = unknown filter /FooDecode -> p.1 MUST stay 'ok', ONLY p.2 is 'failed'
    const lzwPlusUnknownPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      Buffer.from('6 0 obj\n<< /Length 12 /Filter /LZWDecode >>\nstream\nvalidlzwdata\nendstream\nendobj\n', 'latin1'),
      Buffer.from('7 0 obj\n<< /Length 10 /Filter /FooDecode >>\nstream\n0123456789\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const mock1 = makeMockPoppler('m1', 'Healthy LZW page one\n\f\f', "Syntax Error: Unknown filter 'FooDecode'\n");
    const r1 = extractDocumentText(lzwPlusUnknownPdf, 'lzw-plus-unknown.pdf', { maxChars: 0, pdfEngine: 'pdftotext', pdftotextBin: mock1 });
    assert.equal(r1.pages[0].status, 'ok', 'healthy LZW p.1 must NOT be tainted by p.2 Unknown filter');
    assert.equal(r1.pages[1].status, 'failed');
    assert.deepEqual(r1.failedPages, [2]);
    assert.equal(r1.partialPages, undefined);

    // 2. p.1 = valid LZWDecode, p.2 = corrupt LZWDecode with Poppler byte offset pointing inside obj 7 (p.2) -> ONLY p.2 is partial/failed
    const twoLzwPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      Buffer.from('6 0 obj\n<< /Length 12 /Filter /LZWDecode >>\nstream\nvalidlzwdata\nendstream\nendobj\n', 'latin1'),
      Buffer.from('7 0 obj\n<< /Length 12 /Filter /LZWDecode >>\nstream\nbadlzwstream\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const obj7Offset = twoLzwPdf.toString('latin1').indexOf('badlzwstream');
    const mock2 = makeMockPoppler('m2', 'Clean p.1\n\fPartial p.2\n\f', `Syntax Error (${obj7Offset}): Bad LZW stream\n`);
    const r2 = extractDocumentText(twoLzwPdf, 'two-lzw-offset.pdf', { maxChars: 0, pdfEngine: 'pdftotext', pdftotextBin: mock2 });
    assert.equal(r2.pages[0].status, 'ok', 'healthy LZW p.1 must remain ok when byte offset points to p.2');
    assert.equal(r2.pages[1].status, 'partial', 'p.2 at error byte offset must be partial');
    assert.deepEqual(r2.partialPages, [2]);

    // 3. Same 2-LZW PDF when Poppler omits byte offset (ambiguous location) -> leave both pages untouched, emit doc-level warning + truncated=true
    const mock3 = makeMockPoppler('m3', 'Clean p.1\n\fPartial p.2\n\f', 'Syntax Error: Bad LZW stream\n');
    const r3 = extractDocumentText(twoLzwPdf, 'two-lzw-ambiguous.pdf', { maxChars: 0, pdfEngine: 'pdftotext', pdftotextBin: mock3 });
    assert.equal(r3.pages[0].status, 'ok', 'ambiguous error must not falsely mark healthy p.1 partial');
    assert.equal(r3.pages[1].status, 'ok');
    assert.equal(r3.truncated, true, 'ambiguous error must still flag document-level truncated=true');
    assert.ok(r3.warning && r3.warning.includes('bad-lzw'), 'ambiguous error must still emit document-level warning');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.6.6 audit round-29 regressions: unlocated document warning persists from trim_search_files to trim_read_excerpt(page) while keeping pageStatus=ok and healthy sibling pages clean', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v266-test-'));
  try {
    const twoLzwPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      Buffer.from('6 0 obj\n<< /Length 12 /Filter /LZWDecode >>\nstream\nvalidlzwdata\nendstream\nendobj\n', 'latin1'),
      Buffer.from('7 0 obj\n<< /Length 12 /Filter /LZWDecode >>\nstream\nbadlzwstream\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const pdfDir = path.join(tmpDir, 'docs');
    fs.mkdirSync(pdfDir);
    const pdfPath = path.join(pdfDir, 'ambiguous-lzw.pdf');
    fs.writeFileSync(pdfPath, twoLzwPdf);

    // Cross-platform mock pdftotext returning p.1 + p.2 text with unlocated stderr "Bad LZW stream"
    const mockScript = path.join(tmpDir, 'mock-poppler.js');
    fs.writeFileSync(
      mockScript,
      `if (process.argv.includes('-v')) { process.stderr.write('pdftotext version 25.03.0\\n'); process.exit(0); }\n` +
      `process.stderr.write('Syntax Error: Bad LZW stream\\n');\n` +
      `process.stdout.write('Intro on page one\\n\\fTarget clause on page two\\n\\f');\n` +
      `process.exit(0);\n`,
      'utf8'
    );
    const mockBin = [process.execPath, mockScript];

    // 1. Direct readFileExcerpt(page: 2) keeps pageStatus='ok' AND preserves unlocated document warning
    const searchRes = searchFiles(pdfDir, 'Target clause', { pdfEngine: 'pdftotext', pdftotextBin: mockBin });
    assert.ok(searchRes.text.includes('(p.2):'), searchRes.text);
    assert.ok(searchRes.text.includes('pdf-pdftotext-stream-error:bad-lzw'), searchRes.text);

    const page2Res = readFileExcerpt(pdfPath, '', 1200, { page: 2, pdfEngine: 'pdftotext', pdftotextBin: mockBin });
    assert.equal(page2Res.pageStatus, 'ok', 'pageStatus must stay ok when error location is unknown');
    assert.equal(page2Res.text, 'Target clause on page two');
    assert.ok(page2Res.warning && page2Res.warning.includes('pdf-pdftotext-stream-error:bad-lzw'), `page read must carry unlocated doc warning: ${page2Res.warning}`);
    assert.ok(page2Res.docWarning && page2Res.docWarning.includes('pdf-pdftotext-stream-error:bad-lzw'));

    // 2. When error IS pinpointed via byte offset to p.2, reading healthy p.1 must NOT inherit p.2's warning
    const obj7Off = twoLzwPdf.toString('latin1').indexOf('badlzwstream');
    const pinnedScript = path.join(tmpDir, 'mock-poppler-pinned.js');
    fs.writeFileSync(
      pinnedScript,
      `if (process.argv.includes('-v')) { process.stderr.write('pdftotext version 25.03.0\\n'); process.exit(0); }\n` +
      `process.stderr.write('Syntax Error (${obj7Off}): Bad LZW stream\\n');\n` +
      `process.stdout.write('Intro on page one\\n\\fTarget clause on page two\\n\\f');\n` +
      `process.exit(0);\n`,
      'utf8'
    );
    const pinnedBin = [process.execPath, pinnedScript];
    const p1Clean = readFileExcerpt(pdfPath, '', 1200, { page: 1, pdfEngine: 'pdftotext', pdftotextBin: pinnedBin });
    assert.equal(p1Clean.pageStatus, 'ok');
    assert.equal(p1Clean.warning, undefined, 'healthy p.1 must not inherit page-scoped p.2 error');
    const p2Pinned = readFileExcerpt(pdfPath, '', 1200, { page: 2, pdfEngine: 'pdftotext', pdftotextBin: pinnedBin });
    assert.equal(p2Pinned.pageStatus, 'partial');
    assert.ok(p2Pinned.warning && p2Pinned.warning.includes('bad-lzw'));

    // 3. Live MCP end-to-end verification via TRIM_PDFTOTEXT_BIN wrapper
    const isWin = process.platform === 'win32';
    const wrapperPath = path.join(tmpDir, isWin ? 'mock-pdftotext.cmd' : 'mock-pdftotext.sh');
    if (isWin) {
      fs.writeFileSync(wrapperPath, `@"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
    } else {
      fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8');
      fs.chmodSync(wrapperPath, 0o755);
    }
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile, TRIM_PDF_ENGINE: 'pdftotext', TRIM_PDFTOTEXT_BIN: wrapperPath },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 20);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
      await waitForId(1);
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: pdfPath, page: 2 } } });
      const mcpPage2 = (await waitForId(2)).result.content[0].text;
      assert.ok(mcpPage2.includes('p.2/2') && mcpPage2.includes('status=ok'), mcpPage2);
      assert.ok(mcpPage2.includes('Target clause on page two'), mcpPage2);
      assert.ok(mcpPage2.includes('WARNING (pdf-pdftotext-stream-error:bad-lzw)'), `MCP page read must preserve unlocated doc warning: ${mcpPage2}`);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.6.7 CI release-gate: concise human-readable warning notes in MCP output + real Ghostscript /ObjStm end-to-end check when gs is installed', async () => {
  const { spawnSync } = require('child_process');
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v267-test-'));
  try {
    // 1. Verify concise human-readable note appears alongside extracted text in MCP trim_read_excerpt(page)
    const st1 = zlib.deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td (Cover page text) Tj ET', 'latin1'));
    const st2 = zlib.deflateSync(Buffer.from('q 500 0 0 700 56 60 cm /Im1 Do Q\nBT /F1 10 Tf 280 30 Td (Page 2) Tj ET', 'latin1'));
    const mixedPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> /XObject << /Im1 8 0 R >> >> /Contents 7 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      Buffer.from(`6 0 obj\n<< /Length ${st1.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st1, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`7 0 obj\n<< /Length ${st2.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), st2, Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from('8 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 12 >>\nstream\n', 'latin1'),
      Buffer.alloc(12, 0x80), Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const pdfPath = path.join(tmpDir, 'mixed-hint.pdf');
    fs.writeFileSync(pdfPath, mixedPdf);

    // 2. If real Ghostscript (`gs`) is available (e.g. GitHub Actions Linux CI), repack mixed-hint.pdf as a real
    //    Ghostscript PDF 1.5 /ObjStm file and verify BOTH auto (Poppler) and builtin engines handle it identically!
    const gsProbe = spawnSync('gs', ['--version'], { stdio: 'ignore', timeout: 3000, windowsHide: true });
    if (!gsProbe.error && gsProbe.status === 0) {
      const gsOutPath = path.join(tmpDir, 'gs-repacked.pdf');
      const gsRun = spawnSync(
        'gs',
        ['-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pdfwrite', '-dCompatibilityLevel=1.5', '-dUseObjectStreams=true', `-sOutputFile=${gsOutPath}`, pdfPath],
        { timeout: 15000, windowsHide: true }
      );
      assert.equal(gsRun.status, 0, 'Ghostscript PDF 1.5 repack should succeed in CI');
      const gsBuf = fs.readFileSync(gsOutPath);
      for (const eng of ['auto', 'builtin']) {
        const gsDoc = extractDocumentText(gsBuf, 'gs-repacked.pdf', { maxChars: 0, pdfEngine: eng });
        assert.equal(gsDoc.pages.length, 2, `gs engine=${eng} must report 2 pages`);
        assert.equal(gsDoc.pages[0].status, 'ok', `gs engine=${eng} p.1 ok`);
        assert.ok(gsDoc.pages[0].text.includes('Cover page text'), `gs engine=${eng} p.1 text`);
        assert.equal(gsDoc.pages[1].status, 'ocr-needed', `gs engine=${eng} p.2 scan must be ocr-needed`);
        assert.ok(gsDoc.pages[1].text.includes('Page 2'), `gs engine=${eng} p.2 preserves footer`);
      }
    }

    // 3. Verify live MCP output delivers readable text first + short human-readable [Note: ...] hint
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 20);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
      await waitForId(1);
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: pdfPath, page: 2 } } });
      const out = (await waitForId(2)).result.content[0].text;
      assert.ok(out.indexOf('Page 2') < out.indexOf('[Note:'), 'extracted text must appear before human note');
      assert.ok(out.includes('p.2 scanned body not searched'), `must include concise human note: ${out}`);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.6.8 Windows pdftotext compatibility: passes real temp .pdf file (not stdin -), cleans up temp file, and falls back to builtin on 0-byte shim', () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v268-test-'));
  try {
    const samplePdf = Buffer.concat([
      Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf 72 720 Td (Windows PDF OK) Tj ET\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);

    // 1. Mock pdftotext verifies input arg is a real existing .pdf file in a private trim-pdf-* dir
    //    with restricted permissions (0700 dir / 0600 file on POSIX) and identical bytes
    const recordPath = path.join(tmpDir, 'recorded-arg.txt');
    const mockFileReader = path.join(tmpDir, 'mock-file-reader.js');
    fs.writeFileSync(
      mockFileReader,
      `const fs = require('fs');\n` +
      `const path = require('path');\n` +
      `if (process.argv.includes('-v')) { process.stderr.write('pdftotext version 25.03.0\\n'); process.exit(0); }\n` +
      `const args = process.argv.slice(2);\n` +
      `const inPath = args[args.length - 2];\n` +
      `const outTarget = args[args.length - 1];\n` +
      `const exists = inPath !== '-' && fs.existsSync(inPath);\n` +
      `const dirPath = exists ? path.dirname(inPath) : '';\n` +
      `const size = exists ? fs.statSync(inPath).size : -1;\n` +
      `const fileMode = exists ? (fs.statSync(inPath).mode & 0o777) : -1;\n` +
      `const dirMode = exists ? (fs.statSync(dirPath).mode & 0o777) : -1;\n` +
      `fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ inPath, dirPath, outTarget, exists, size, fileMode, dirMode }), 'utf8');\n` +
      `if (!exists) { process.exit(2); }\n` +
      `process.stdout.write('Windows PDF OK\\n\\f');\n` +
      `process.exit(0);\n`,
      'utf8'
    );
    const res1 = extractDocumentText(samplePdf, 'win-ok.pdf', {
      maxChars: 0,
      pdfEngine: 'pdftotext',
      pdftotextBin: [process.execPath, mockFileReader],
    });
    assert.equal(res1.engine, 'pdftotext');
    assert.equal(res1.text, 'Windows PDF OK');
    const rec = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    assert.equal(rec.exists, true, 'pdftotext must receive a real temp PDF file path, not stdin "-"');
    assert.ok(path.basename(rec.dirPath).startsWith('trim-pdf-'), `temp PDF must live in dedicated dir: ${rec.dirPath}`);
    assert.equal(rec.size, samplePdf.length, 'temp PDF bytes must match input buffer exactly');
    assert.equal(rec.outTarget, '-');
    if (process.platform !== 'win32') {
      assert.equal(rec.dirMode, 0o700, `temp dir mode must be 0700, got ${rec.dirMode.toString(8)}`);
      assert.equal(rec.fileMode, 0o600, `temp PDF file mode must be 0600, got ${rec.fileMode.toString(8)}`);
    }
    assert.equal(fs.existsSync(rec.inPath), false, 'temp PDF file must be deleted after pdftotext exits');
    assert.equal(fs.existsSync(rec.dirPath), false, 'temp PDF private dir must be deleted after pdftotext exits');

    // 1b. Temp PDF file and private dir are also cleaned up on pdftotext failure (non-zero exit)
    const failRecordPath = path.join(tmpDir, 'recorded-fail.txt');
    const mockFailReader = path.join(tmpDir, 'mock-fail-reader.js');
    fs.writeFileSync(
      mockFailReader,
      `const fs = require('fs');\n` +
      `const path = require('path');\n` +
      `if (process.argv.includes('-v')) { process.stderr.write('pdftotext version 25.03.0\\n'); process.exit(0); }\n` +
      `const args = process.argv.slice(2);\n` +
      `const inPath = args[args.length - 2];\n` +
      `fs.writeFileSync(${JSON.stringify(failRecordPath)}, JSON.stringify({ inPath, dirPath: path.dirname(inPath) }), 'utf8');\n` +
      `process.stderr.write('Syntax Error: Simulated failure\\n');\n` +
      `process.exit(3);\n`,
      'utf8'
    );
    const resFail = extractDocumentText(samplePdf, 'win-fail-cleanup.pdf', {
      maxChars: 0,
      pdfEngine: 'auto',
      pdftotextBin: [process.execPath, mockFailReader],
    });
    assert.equal(resFail.engine, 'builtin', 'failed pdftotext must fall back to builtin');
    const failRec = JSON.parse(fs.readFileSync(failRecordPath, 'utf8'));
    assert.equal(fs.existsSync(failRec.inPath), false, 'temp PDF file must be deleted after failure');
    assert.equal(fs.existsSync(failRec.dirPath), false, 'temp PDF private dir must be deleted after failure');

    // 2. Broken shim that exits 0 with 0-byte stdout falls back cleanly to builtin
    const mockEmptyShim = path.join(tmpDir, 'mock-empty-shim.js');
    fs.writeFileSync(
      mockEmptyShim,
      `if (process.argv.includes('-v')) { process.stderr.write('pdftotext version 25.03.0\\n'); process.exit(0); }\n` +
      `process.exit(0);\n`,
      'utf8'
    );
    const res2 = extractDocumentText(samplePdf, 'win-fallback.pdf', {
      maxChars: 0,
      pdfEngine: 'auto',
      pdftotextBin: [process.execPath, mockEmptyShim],
    });
    assert.equal(res2.engine, 'builtin', '0-byte stdout shim must fall back to builtin');
    assert.ok(res2.text.includes('Windows PDF OK'), `builtin fallback must recover text: ${res2.text}`);

    // 3. Unrelated binary whose -v exits non-zero without poppler/pdftotext banner is rejected
    const mockNonPoppler = path.join(tmpDir, 'mock-non-poppler.js');
    fs.writeFileSync(
      mockNonPoppler,
      `process.stderr.write('unknown option -v\\n'); process.exit(1);\n`,
      'utf8'
    );
    const res3 = extractDocumentText(samplePdf, 'win-non-poppler.pdf', {
      maxChars: 0,
      pdfEngine: 'auto',
      pdftotextBin: [process.execPath, mockNonPoppler],
    });
    assert.equal(res3.engine, 'builtin');
    assert.ok(res3.text.includes('Windows PDF OK'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.7.0 Phase 1: trim_compress_log session refId cache, exact raw line-range re-read, bounded LRU/TTL eviction, and live MCP E2E expiry', async () => {
  clearLogCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v270-test-'));
  try {
    // 1. Unit test: compress -> refId -> exact raw lines (preserving ANSI codes, folded node_modules frames, trailing spaces)
    const rawLines = [];
    for (let i = 1; i <= 10; i++) rawLines.push(`START step=${i} ok`);
    rawLines.push('\x1b[31mTypeError: cannot read properties of undefined\x1b[0m   '); // L11 (with ANSI + trailing spaces)
    rawLines.push('    at handler (app/server.js:42:9)'); // L12
    rawLines.push('    at Layer.handle (node_modules/express/lib/router/layer.js:95:5)'); // L13
    rawLines.push('    at next (node_modules/express/lib/router/route.js:144:13)'); // L14
    rawLines.push('    at processTicksAndRejections (node:internal/process/task_queues:95:5)'); // L15
    for (let i = 16; i <= 55; i++) rawLines.push(`2026-12-23 15:00:${String(i % 60).padStart(2, '0')} INFO heartbeat worker=${i}`); // L16-L55 repeats
    for (let i = 56; i <= 95; i++) rawLines.push(`DETAIL_RECORD_${i} payload=raw_token_${i}`); // L56-L95 unique non-error lines
    rawLines.push('FAIL tests=12 passed=11 failed=1'); // L96
    for (let i = 97; i <= 105; i++) rawLines.push(`TAIL cleanup=${i}`);
    const rawLog = rawLines.join('\n');

    const t0 = 1_700_000_000_000;
    const comp = compressLogText(rawLog, 25, { now: t0, ttlMs: 60_000 });
    assert.ok(comp.refId && comp.refId.startsWith('log-'), `expected refId, got ${comp.refId}`);
    assert.equal(comp.rawCached, true);
    assert.equal(comp.rawTotalLines, 105);
    assert.ok(comp.text.includes('repeated 9 more times, L2-L10'), `expected exact repeat span L2-L10 in:\n${comp.text}`);
    assert.ok(comp.text.includes('internal/node_modules stack frames folded, L13-L15'), `expected exact folded span L13-L15 in:\n${comp.text}`);
    assert.ok(comp.text.includes('76 non-error lines omitted, L16-L91'), `expected exact omitted span L16-L91 in:\n${comp.text}`);
    assert.ok(comp.text.includes('repeated 8 more times, L98-L105'), `expected exact tail repeat span L98-L105 in:\n${comp.text}`);

    // Re-read folded stack frames + ANSI line verbatim (exact raw slice with original EOLs, no prefix injection)
    const rawRange = readCachedLogRange(comp.refId, 11, 15, { now: t0 + 1000 });
    assert.equal(rawRange.startLine, 11);
    assert.equal(rawRange.endLine, 15);
    assert.equal(rawRange.totalLines, 105);
    assert.equal(rawRange.truncated, false);
    assert.equal(rawRange.rawText, rawLines.slice(10, 15).join('\n') + '\n', 'must preserve exact raw ANSI, trailing spaces, and line endings verbatim');
    assert.equal(rawRange.text, rawRange.rawText, 'text must be pure raw slice without injected line-number prefixes');

    // Re-read omitted middle record verbatim
    const midRange = readCachedLogRange(comp.refId, 70, 72, { now: t0 + 2000 });
    assert.equal(midRange.rawText, 'DETAIL_RECORD_70 payload=raw_token_70\nDETAIL_RECORD_71 payload=raw_token_71\nDETAIL_RECORD_72 payload=raw_token_72\n');

    // Out-of-bounds and invalid args throw clear errors
    assert.throws(() => readCachedLogRange(comp.refId, 200, 210, { now: t0 + 2000 }), /exceeds total lines/);
    assert.throws(() => readCachedLogRange(comp.refId, 20, 10, { now: t0 + 2000 }), /must be >= startLine/);
    assert.throws(() => readCachedLogRange(comp.refId, 0, 5, { now: t0 + 2000 }), /positive integer/);

    // Bounded TTL expiration (fixed lifetime from creation, even after reads)
    assert.throws(
      () => readCachedLogRange(comp.refId, 11, 15, { now: t0 + 60_000 }),
      (err) => err.code === 'LOG_REF_EXPIRED' && /expired/i.test(err.message)
    );
    assert.equal(getLogCacheStats(t0 + 60_000).entries, 0);
    assert.equal(getLogCacheStats(t0 + 60_000).totalBytes, 0);

    // 2. Unit test: bounded LRU eviction (maxEntries & maxTotalBytes) + oversize skip
    clearLogCache();
    const a = compressLogText('alpha\n'.repeat(30), 20, { now: t0, maxEntries: 2, maxEntryBytes: 512, maxTotalBytes: 1024 });
    const b = compressLogText('bravo\n'.repeat(30), 20, { now: t0 + 1, maxEntries: 2, maxEntryBytes: 512, maxTotalBytes: 1024 });
    // Touch `a` so `b` becomes LRU
    assert.equal(readCachedLogRange(a.refId, 1, 2, { now: t0 + 2 }).text, 'alpha\nalpha\n');
    const c = compressLogText('charlie\n'.repeat(30), 20, { now: t0 + 3, maxEntries: 2, maxEntryBytes: 512, maxTotalBytes: 1024 });
    assert.ok(c.refId);
    assert.equal(readCachedLogRange(a.refId, 1, 1, { now: t0 + 4 }).text, 'alpha\n', 'recently read entry must stay cached');
    assert.throws(
      () => readCachedLogRange(b.refId, 1, 1, { now: t0 + 4 }),
      (err) => err.code === 'LOG_REF_EVICTED' && /evicted/i.test(err.message)
    );
    // Entry exceeding maxEntryBytes skips caching gracefully while still compressing
    const oversize = compressLogText('oversize_line\n'.repeat(60), 20, { now: t0 + 5, maxEntryBytes: 256, maxTotalBytes: 1024 });
    assert.equal(oversize.refId, undefined);
    assert.equal(oversize.rawCached, false);
    assert.equal(oversize.rawCacheSkipReason, 'exceeds-max-entry-bytes');
    assert.ok(oversize.text.includes('oversize_line'));

    // 3. Unit test: git diff collapsed lockfile & omitted context carry exact raw line spans
    const sampleDiff = [
      'diff --git a/package-lock.json b/package-lock.json',
      '--- a/package-lock.json',
      '+++ b/package-lock.json',
      '@@ -1,2 +1,2 @@',
      '-"version": "1.0.0"',
      '+"version": "1.0.1"',
      'diff --git a/src/app.js b/src/app.js',
      '--- a/src/app.js',
      '+++ b/src/app.js',
      '@@ -1,30 +1,31 @@',
      ...Array.from({ length: 24 }, (_, idx) => ` const line${idx + 1} = ${idx + 1};`),
      '+const added = true;',
    ].join('\n');
    const diffComp = compressLogText(sampleDiff, 20, { now: t0 + 10 });
    assert.ok(diffComp.text.includes('lockfile/generated file collapsed: +1 / -1 lines, L1-L6'), diffComp.text);
    const lockRaw = readCachedLogRange(diffComp.refId, 1, 6, { now: t0 + 11 });
    assert.ok(lockRaw.rawText.includes('+"version": "1.0.1"'));

    // 4. Live MCP stdio E2E integration: compress -> refId -> exact raw range -> TTL expiry error
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        TRIM_CHECKPOINT_FILE: cpFile,
        TRIM_STATS_FILE: statsFile,
        TRIM_LOG_CACHE_TTL_MS: '180',
      },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 15);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await waitForId(1);

      // Verify model-visible tool count stays at 6 (no schema bloat)
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const listRes = await waitForId(2);
      const modelTools = listRes.result.tools.filter((t) => !(t._meta && t._meta.ui && Array.isArray(t._meta.ui.visibility) && !t._meta.ui.visibility.includes('model')));
      assert.equal(modelTools.length, 6, 'must keep exact 6 model-visible tools');

      // Compress raw log and extract refId from MCP response
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: rawLog, maxLines: 25 } } });
      const compRes = await waitForId(3);
      assert.equal(compRes.result.isError, undefined);
      const compText = compRes.result.content[0].text;
      const refMatch = compText.match(/refId=(log-\d+-[0-9a-f]+)/);
      assert.ok(refMatch, `MCP compress response must include refId: ${compText}`);
      const liveRefId = refMatch[1];

      // Immediately re-read raw lines L11-L15 verbatim via refId
      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { refId: liveRefId, startLine: 11, endLine: 15 } } });
      const rangeRes = await waitForId(4);
      assert.equal(rangeRes.result.isError, undefined);
      const rangeText = rangeRes.result.content[0].text;
      const sep = rangeText.indexOf('\n\n');
      assert.ok(sep > 0, rangeText);
      const header = rangeText.slice(0, sep);
      const body = rangeText.slice(sep + 2);
      assert.ok(header.includes(`TRIM Raw Log: refId=${liveRefId} · L11-L15/105`), header);
      assert.ok(!header.includes('TRUNCATED') && !header.includes('next:'), `short read must not emit continuation noise: ${header}`);
      assert.equal(body, rawLines.slice(10, 15).join('\n') + '\n', 'MCP refId body must match exact verbatim raw slice');

      // Guard: passing both text and refId returns isError
      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: 'hello', refId: liveRefId } } });
      const bothRes = await waitForId(5);
      assert.equal(bothRes.result.isError, true);

      // Unknown refId returns isError
      send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { refId: 'log-999-dead', startLine: 1, endLine: 2 } } });
      const unknownRes = await waitForId(6);
      assert.equal(unknownRes.result.isError, true);
      assert.ok(/not found/i.test(unknownRes.result.content[0].text), unknownRes.result.content[0].text);

      // Wait for TTL expiry (>180ms) and verify expired refId returns clear isError
      await new Promise((r) => setTimeout(r, 250));
      send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { refId: liveRefId, startLine: 11, endLine: 15 } } });
      const expiredRes = await waitForId(7);
      assert.equal(expiredRes.result.isError, true, 'expired refId must return isError=true');
      assert.ok(/expired/i.test(expiredRes.result.content[0].text), `expired refId message must explain expiry: ${expiredRes.result.content[0].text}`);
    } finally {
      child.kill();
    }
  } finally {
    clearLogCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.7.1 refId lossless fidelity: preserves mixed LF/CRLF line endings verbatim and supports charOffset continuation across >24,000-char single-line JSON via MCP', async () => {
  clearLogCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v271-test-'));
  try {
    // 1. Mixed CRLF + LF + blank line + trailing spaces + ANSI + no-final-EOL
    const mixedLog =
      'L1 CRLF line\r\n' +
      '\x1b[33mL2 LF line  \x1b[0m\n' +
      '\r\n' +
      'L4 CRLF after blank\r\n' +
      'L5 final without eol';
    const cMixed = compressLogText(mixedLog, 20);
    assert.ok(cMixed.refId);
    const fullMixed = readCachedLogRange(cMixed.refId, 1, 5);
    assert.equal(fullMixed.text, mixedLog, 'full mixed LF/CRLF range must match input bit-for-bit');
    const part1 = readCachedLogRange(cMixed.refId, 1, 2);
    const part2 = readCachedLogRange(cMixed.refId, 3, 5);
    assert.equal(part1.text, 'L1 CRLF line\r\n\x1b[33mL2 LF line  \x1b[0m\n');
    assert.equal(part2.text, '\r\nL4 CRLF after blank\r\nL5 final without eol');
    assert.equal(part1.text + part2.text, mixedLog, 'adjacent slices must concatenate back to exact original');

    // 2. Unit test: >30,000-char single-line JSON with emoji surrogate pair right at 24,000-char boundary
    const padPrefix = '{"marker":"start","blob":"' + 'x'.repeat(23973) + '😀' + 'y'.repeat(6500) + '","end":true}';
    assert.ok(padPrefix.length > 30000, `expected >30k JSON, got ${padPrefix.length}`);
    const cLong = compressLogText(padPrefix, 20);
    let reconstructed = '';
    let curLine = 1;
    let curOffset = 0;
    let hops = 0;
    while (true) {
      hops += 1;
      assert.ok(hops <= 5, 'must finish in bounded calls');
      const chunk = readCachedLogRange(cLong.refId, curLine, 1, { charOffset: curOffset, maxChars: 24000 });
      reconstructed += chunk.text;
      if (!chunk.truncated) {
        assert.equal(chunk.nextStartLine, null);
        assert.equal(chunk.nextCharOffset, null);
        break;
      }
      assert.equal(chunk.nextStartLine, 1);
      assert.ok(chunk.nextCharOffset > curOffset, 'must make strictly positive progress');
      curLine = chunk.nextStartLine;
      curOffset = chunk.nextCharOffset;
    }
    assert.equal(hops, 2, '30k JSON at 24k maxChars should reconstruct in 2 chunks');
    assert.equal(reconstructed, padPrefix, 'reconstructed 30k JSON must match input verbatim including surrogate pair');
    assert.equal(JSON.parse(reconstructed).end, true);

    // 2b. CRLF boundary at exact maxChars must not split \r and \n across chunks
    const crlfBoundary = 'A'.repeat(199) + '\r\n' + 'B'.repeat(20);
    const cBoundary = compressLogText(crlfBoundary, 20);
    const b1 = readCachedLogRange(cBoundary.refId, 1, 2, { maxChars: 200 });
    assert.equal(b1.truncated, true);
    assert.equal(b1.text, 'A'.repeat(199), 'must not leave dangling \\r at end of chunk');
    const b2 = readCachedLogRange(cBoundary.refId, b1.nextStartLine, 2, { charOffset: b1.nextCharOffset, maxChars: 200 });
    assert.equal(b2.truncated, false);
    assert.equal(b1.text + b2.text, crlfBoundary);

    // 2c. Out-of-range charOffset throws clear error
    assert.throws(() => readCachedLogRange(cBoundary.refId, 1, 2, { charOffset: 500 }), /charOffset .* out of range/);

    // 3. Live MCP stdio E2E test: mixed LF/CRLF verbatim check + 30,000-char JSON chunked reconstruction
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 15);
      });
    const parseMcpBody = (mcpText) => {
      const idx = mcpText.indexOf('\n\n');
      assert.ok(idx > 0, `expected metadata header + blank line: ${mcpText.slice(0, 120)}`);
      return { header: mcpText.slice(0, idx), body: mcpText.slice(idx + 2) };
    };
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await waitForId(1);

      // Verify exact 6 model-visible tools still unchanged
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const listRes = await waitForId(2);
      const modelTools = listRes.result.tools.filter((t) => !(t._meta && t._meta.ui && Array.isArray(t._meta.ui.visibility) && !t._meta.ui.visibility.includes('model')));
      assert.equal(modelTools.length, 6);

      // 3a. Mixed LF/CRLF over MCP
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: mixedLog } } });
      const mixedCompText = (await waitForId(3)).result.content[0].text;
      const mixedRef = mixedCompText.match(/refId=(log-\d+-[0-9a-f]+)/)[1];

      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { refId: mixedRef, startLine: 1, endLine: 5 } } });
      const mixedRead = parseMcpBody((await waitForId(4)).result.content[0].text);
      assert.ok(!mixedRead.header.includes('TRUNCATED'));
      assert.equal(mixedRead.body, mixedLog, 'MCP mixed LF/CRLF body must match input bit-for-bit');

      // 3b. 30,000+ char single-line JSON reconstructed over MCP via next: startLine/endLine/charOffset
      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: padPrefix } } });
      const longCompText = (await waitForId(5)).result.content[0].text;
      const longRef = longCompText.match(/refId=(log-\d+-[0-9a-f]+)/)[1];

      let mcpJoined = '';
      let nextArgs = { refId: longRef, startLine: 1, endLine: 1, maxChars: 24000 };
      let reqId = 10;
      let chunks = 0;
      while (true) {
        chunks += 1;
        assert.ok(chunks <= 5, 'MCP chunked read must converge quickly');
        send({ jsonrpc: '2.0', id: reqId, method: 'tools/call', params: { name: 'trim_compress_log', arguments: nextArgs } });
        const resp = await waitForId(reqId++);
        assert.equal(resp.result.isError, undefined);
        const parsed = parseMcpBody(resp.result.content[0].text);
        mcpJoined += parsed.body;
        if (!parsed.header.includes('TRUNCATED')) break;
        const m = parsed.header.match(/next: startLine=(\d+), endLine=(\d+)(?:, charOffset=(\d+))?/);
        assert.ok(m, `truncated header must expose startLine, endLine, and charOffset: ${parsed.header}`);
        nextArgs = { refId: longRef, startLine: Number(m[1]), endLine: Number(m[2]), maxChars: 24000 };
        if (m[3]) nextArgs.charOffset = Number(m[3]);
      }
      assert.equal(chunks, 2);
      assert.equal(mcpJoined, padPrefix, 'MCP chunked reconstruction of 30k JSON must match original verbatim');
      assert.equal(JSON.parse(mcpJoined).marker, 'start');

      // 3c. Bounded L2-L3 continuation in a 5-line log: following ONLY header `next:` params must stop at L3 (never spill into L4-L5)
      const fiveLineLog =
        'L1_HEAD\r\n' +
        'L2_LONG_' + 'z'.repeat(24500) + '😀_TAIL\r\n' +
        'L3_TARGET_END\n' +
        'L4_MUST_NOT_APPEAR\r\n' +
        'L5_MUST_NOT_APPEAR';
      send({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: fiveLineLog } } });
      const fiveRef = (await waitForId(20)).result.content[0].text.match(/refId=(log-\d+-[0-9a-f]+)/)[1];

      let boundedJoined = '';
      let bArgs = { refId: fiveRef, startLine: 2, endLine: 3, maxChars: 24000 };
      let bReqId = 21;
      let bHops = 0;
      while (true) {
        bHops += 1;
        assert.ok(bHops <= 4);
        send({ jsonrpc: '2.0', id: bReqId, method: 'tools/call', params: { name: 'trim_compress_log', arguments: bArgs } });
        const resp = await waitForId(bReqId++);
        assert.equal(resp.result.isError, undefined);
        const parsed = parseMcpBody(resp.result.content[0].text);
        boundedJoined += parsed.body;
        if (!parsed.header.includes('TRUNCATED')) break;
        const m = parsed.header.match(/next: startLine=(\d+), endLine=(\d+)(?:, charOffset=(\d+))?/);
        assert.ok(m, `bounded continuation header must include endLine=3: ${parsed.header}`);
        assert.equal(Number(m[2]), 3, 'header must preserve requested endLine=3');
        bArgs = { refId: fiveRef, startLine: Number(m[1]), endLine: Number(m[2]), maxChars: 24000 };
        if (m[3]) bArgs.charOffset = Number(m[3]);
      }
      assert.equal(bHops, 2);
      const expectedL2L3 = 'L2_LONG_' + 'z'.repeat(24500) + '😀_TAIL\r\n' + 'L3_TARGET_END\n';
      assert.equal(boundedJoined, expectedL2L3, 'following next: hint must reconstruct exact L2-L3 without leaking L4-L5');
      assert.ok(!boundedJoined.includes('L4_MUST_NOT_APPEAR'));
    } finally {
      child.kill();
    }
  } finally {
    clearLogCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.8.0 symbol mode: direct JS/TS function & class declaration reading, TS generics/overloads, literal safety, duplicate candidates, and live MCP E2E', async () => {
  clearFileCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v280-test-'));
  try {
    const tsCode = [
      '// function fakeInComment() { return 0; }',
      '/* class FakeInBlockComment { x = 1; } */',
      'declare function orphanSig(x: string): void;',
      'const traps = {',
      '  function: "function fakeInString() { }",',
      '  class: `class FakeInTemplate { ${1 + 2} }`,',
      '  re: /function fakeInRegex\\(\\) {}/g,',
      '};',
      'const exprFn = function notADeclaration() { return 1; };',
      '',
      'export async function fetchUser<T extends { id: string }>(',
      '  opts: { timeout?: number } = { timeout: 1000 }',
      '): Promise<{ user: T; ok: boolean }> {',
      '  const msg = `hello ${opts.timeout}`;',
      '  return { user: ({ id: msg } as unknown as T), ok: true };',
      '}',
      '',
      'function summarize(n: number): { total: number } | null {',
      '  if (n <= 0) return null;',
      '  return { total: n * 2 };',
      '}',
      '',
      'function parse(x: string): number;',
      'function parse(x: number): string;',
      'function parse(x: string | number): string | number {',
      '  return typeof x === "string" ? x.length : String(x);',
      '}',
      '',
      'export abstract class OrderService<T extends { id: string }> extends Base<{ k: number }> {',
      '  protected items: T[] = [];',
      '  add(item: T): number {',
      '    this.items.push(item);',
      '    return this.items.length;',
      '  }',
      '}',
      '',
      'function outerA() {',
      '  function helper(a: number) {',
      '    return a + 1;',
      '  }',
      '  return helper(1);',
      '}',
      '',
      'function outerB() {',
      '  function helper(b: string) {',
      '    return b.trim();',
      '  }',
      '  return helper("ok");',
      '}',
    ].join('\n');

    const tsPath = path.join(tmpDir, 'service.ts');
    const pyPath = path.join(tmpDir, 'script.py');
    fs.writeFileSync(tsPath, tsCode, 'utf8');
    fs.writeFileSync(pyPath, 'def foo():\n    return 1\n', 'utf8');

    // 1. Lexer & declaration scanner unit assertions
    const decls = extractJsTsSymbolDeclarations(tsCode);
    const names = decls.map((d) => `${d.kind}:${d.name}`);
    assert.deepEqual(names, [
      'function:fetchUser',
      'function:summarize',
      'function:parse',
      'class:OrderService',
      'function:outerA',
      'function:helper',
      'function:outerB',
      'function:helper',
    ], `unexpected declarations: ${JSON.stringify(names)}`);

    // Verify exact line bounds including TS generics, inline object return type, and contiguous overloads
    const fetchRes = readFileExcerpt(tsPath, '', 4000, { symbol: 'fetchUser' });
    assert.equal(fetchRes.mode, 'symbol');
    assert.equal(fetchRes.symbolKind, 'function');
    assert.equal(fetchRes.startLine, 11);
    assert.equal(fetchRes.endLine, 16);
    assert.ok(fetchRes.text.includes('11: export async function fetchUser<T extends { id: string }>('));
    assert.ok(fetchRes.text.includes('16: }'));

    const sumRes = readFileExcerpt(tsPath, '', 4000, { symbol: 'summarize' });
    assert.equal(sumRes.startLine, 18);
    assert.equal(sumRes.endLine, 21);
    assert.ok(sumRes.text.includes('return { total: n * 2 };'));

    const parseRes = readFileExcerpt(tsPath, '', 4000, { symbol: 'parse' });
    assert.equal(parseRes.startLine, 23, 'contiguous TS overload signatures must fold into startLine');
    assert.equal(parseRes.endLine, 27);
    assert.ok(parseRes.text.includes('23: function parse(x: string): number;'));
    assert.ok(parseRes.text.includes('25: function parse(x: string | number)'));

    const classRes = readFileExcerpt(tsPath, '', 4000, { symbol: 'OrderService' });
    assert.equal(classRes.mode, 'symbol');
    assert.equal(classRes.symbolKind, 'class');
    assert.equal(classRes.startLine, 29);
    assert.equal(classRes.endLine, 35);
    assert.ok(classRes.text.includes('29: export abstract class OrderService'));
    assert.ok(classRes.text.includes('35: }'));

    // Duplicate name returns candidates with exact line ranges and enclosing scopes
    const dupRes = readFileExcerpt(tsPath, '', 4000, { symbol: 'helper' });
    assert.equal(dupRes.mode, 'symbol-candidates');
    assert.equal(dupRes.matchedCount, 2);
    assert.equal(dupRes.candidates[0].startLine, 38);
    assert.equal(dupRes.candidates[0].endLine, 40);
    assert.equal(dupRes.candidates[0].scope, 'outerA');
    assert.equal(dupRes.candidates[1].startLine, 45);
    assert.equal(dupRes.candidates[1].endLine, 47);
    assert.equal(dupRes.candidates[1].scope, 'outerB');

    // Guard errors: missing symbol (with hint), unsupported language, and page+symbol conflict
    assert.throws(() => readFileExcerpt(tsPath, '', 4000, { symbol: 'doesNotExist' }), /not found.*Available declarations:.*fetchUser/);
    assert.throws(() => readFileExcerpt(tsPath, '', 4000, { symbol: 'fakeInComment' }), /not found/);
    assert.throws(() => readFileExcerpt(tsPath, '', 4000, { symbol: 'notADeclaration' }), /not found/);
    assert.throws(() => readFileExcerpt(pyPath, '', 4000, { symbol: 'foo' }), /JS\/TS files/);
    assert.throws(() => readFileExcerpt(tsPath, '', 4000, { page: 1, symbol: 'fetchUser' }), /not both/);

    // 2. Live MCP stdio E2E test
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 15);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await waitForId(1);

      // Verify exact 6 model-visible tools unchanged
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const listRes = await waitForId(2);
      const modelTools = listRes.result.tools.filter((t) => !(t._meta && t._meta.ui && Array.isArray(t._meta.ui.visibility) && !t._meta.ui.visibility.includes('model')));
      assert.equal(modelTools.length, 6);

      // Single class read via symbol
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: tsPath, symbol: 'OrderService' } } });
      const clsMcp = (await waitForId(3)).result.content[0].text;
      assert.ok(clsMcp.includes('TRIM Symbol: service.ts') && clsMcp.includes('class OrderService · L29-L35'), clsMcp);
      assert.ok(clsMcp.includes('32:     this.items.push(item);'), clsMcp);

      // Duplicate symbol -> candidate list -> follow-up range read of second candidate
      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: tsPath, symbol: 'helper' } } });
      const candMcp = (await waitForId(4)).result.content[0].text;
      assert.ok(candMcp.includes('TRIM Symbol Candidates: service.ts') && candMcp.includes('helper (2 matches)'), candMcp);
      assert.ok(candMcp.includes('L38-L40 (inside outerA)') && candMcp.includes('L45-L47 (inside outerB)'), candMcp);

      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: tsPath, mode: 'range', startLine: 45, endLine: 47 } } });
      const rangeMcp = (await waitForId(5)).result.content[0].text;
      assert.ok(rangeMcp.includes('46:     return b.trim();'), rangeMcp);

      // Missing symbol returns isError=true with available declarations hint
      send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: tsPath, symbol: 'missingFn' } } });
      const missMcp = await waitForId(6);
      assert.equal(missMcp.result.isError, true);
      assert.ok(missMcp.result.content[0].text.includes('OrderService'), missMcp.result.content[0].text);
    } finally {
      child.kill();
    }
  } finally {
    clearFileCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.8.1 symbol regressions: regex after control-flow parens/blocks (if/while/for/}) and TS return-typed functions with trailing semicolon via MCP', async () => {
  clearFileCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v281-test-'));
  try {
    const jsRegexCode = [
      'function checkBraces(s) {',
      '  if (true) /}/.test("}");',
      '  while (false) /}/.test(s);',
      '  for (let i = 0; i < 0; i++) /}/.test(s);',
      '  if (s) { s = s.trim(); } /}/.test(s);',
      '  const ratio = (10 + 2) / 3;',
      '  return ratio + 1;',
      '}',
    ].join('\n');

    const tsSemiCode = [
      'function first(): number {',
      '  return 42;',
      '};',
      '',
      'function second(): { ok: boolean } {',
      '  return { ok: true };',
      '};',
      '',
      'function third(x: unknown): x is { id: string } {',
      '  return typeof x === "object" && x !== null;',
      '};',
      '',
      'function fourth(): { a: number };',
      'function fourth(): { a: number } {',
      '  return { a: 1 };',
      '};',
    ].join('\n');

    const jsPath = path.join(tmpDir, 'regex-trap.js');
    const tsPath = path.join(tmpDir, 'semi-return.ts');
    fs.writeFileSync(jsPath, jsRegexCode, 'utf8');
    fs.writeFileSync(tsPath, tsSemiCode, 'utf8');

    // 1. Unit assertions
    const rJs = readFileExcerpt(jsPath, '', 4000, { symbol: 'checkBraces' });
    assert.equal(rJs.startLine, 1);
    assert.equal(rJs.endLine, 8, 'must not truncate at } inside regex after if/while/for/block');
    assert.ok(rJs.text.includes('7:   return ratio + 1;'), rJs.text);
    assert.ok(rJs.text.includes('8: }'), rJs.text);

    const rFirst = readFileExcerpt(tsPath, '', 4000, { symbol: 'first' });
    assert.equal(rFirst.startLine, 1);
    assert.equal(rFirst.endLine, 3);
    assert.ok(rFirst.text.includes('2:   return 42;'));

    const rSecond = readFileExcerpt(tsPath, '', 4000, { symbol: 'second' });
    assert.equal(rSecond.startLine, 5);
    assert.equal(rSecond.endLine, 7);
    assert.ok(rSecond.text.includes('6:   return { ok: true };'));

    const rThird = readFileExcerpt(tsPath, '', 4000, { symbol: 'third' });
    assert.equal(rThird.startLine, 9);
    assert.equal(rThird.endLine, 11);

    const rFourth = readFileExcerpt(tsPath, '', 4000, { symbol: 'fourth' });
    assert.equal(rFourth.startLine, 13, 'overload with inline object return type + ; must fold into implementation');
    assert.equal(rFourth.endLine, 16);

    // 2. Live MCP stdio E2E verification for both regressions
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 15);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await waitForId(1);

      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: jsPath, symbol: 'checkBraces' } } });
      const mcpJs = (await waitForId(2)).result;
      assert.equal(mcpJs.isError, undefined);
      const mcpJsText = mcpJs.content[0].text;
      assert.ok(mcpJsText.includes('function checkBraces · L1-L8/8'), mcpJsText);
      assert.ok(mcpJsText.includes('7:   return ratio + 1;'), mcpJsText);

      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: tsPath, symbol: 'first' } } });
      const mcpTs = (await waitForId(3)).result;
      assert.equal(mcpTs.isError, undefined);
      const mcpTsText = mcpTs.content[0].text;
      assert.ok(mcpTsText.includes('function first · L1-L3/16'), mcpTsText);
      assert.ok(mcpTsText.includes('2:   return 42;'), mcpTsText);

      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: tsPath, symbol: 'second' } } });
      const mcpTs2 = (await waitForId(4)).result;
      assert.equal(mcpTs2.isError, undefined);
      assert.ok(mcpTs2.content[0].text.includes('function second · L5-L7/16'), mcpTs2.content[0].text);
    } finally {
      child.kill();
    }
  } finally {
    clearFileCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.8.1+ symbol regressions: regex after for-await and labeled/switch blocks never truncates function bodies', () => {
  clearFileCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v282-test-'));
  try {
    const code = [
      'async function scanAsync(xs) {',
      '  for await (const x of xs) /}/.test(x);',
      '  return xs;',
      '}',
      '',
      'function scanLabeled(ok) {',
      '  lbl: { if (ok) break lbl; } /}/.test("}");',
      '  return ok;',
      '}',
      '',
      'function scanSwitchAndTernary(v, cond) {',
      '  switch (v) {',
      '    case 1: { v += 1; } /}/.test("}"); break;',
      '    default: { v += 2; } /}/.test("}"); break;',
      '  }',
      '  const x = cond ? { a: 1 } : { b: 2 };',
      '  return [v, x];',
      '}',
    ].join('\n');
    const jsPath = path.join(tmpDir, 'for-await-label.js');
    fs.writeFileSync(jsPath, code, 'utf8');

    const r1 = readFileExcerpt(jsPath, '', 4000, { symbol: 'scanAsync' });
    assert.equal(r1.startLine, 1);
    assert.equal(r1.endLine, 4, 'for await (...) /}/ must not truncate scanAsync');
    assert.ok(r1.text.includes('3:   return xs;'), r1.text);

    const r2 = readFileExcerpt(jsPath, '', 4000, { symbol: 'scanLabeled' });
    assert.equal(r2.startLine, 6);
    assert.equal(r2.endLine, 9, 'label: { ... } /}/ must not truncate scanLabeled');
    assert.ok(r2.text.includes('8:   return ok;'), r2.text);

    const r3 = readFileExcerpt(jsPath, '', 4000, { symbol: 'scanSwitchAndTernary' });
    assert.equal(r3.startLine, 11);
    assert.equal(r3.endLine, 18);
    assert.ok(r3.text.includes('17:   return [v, x];'), r3.text);
  } finally {
    clearFileCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.9.0 CLI output compression (tsc & eslint): preserves file/line/col/code-or-rule and recovers omitted frames/issues verbatim via refId over MCP', async () => {
  clearLogCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v290-test-'));
  try {
    // 1. Realistic tsc --pretty output with ANSI colors, code frames, squiggles, and 26 errors across 2 files
    const tscBlocks = [];
    for (let i = 1; i <= 26; i++) {
      const file = i <= 18 ? 'src/auth.ts' : 'src/billing.ts';
      const code = i % 3 === 0 ? 'TS2322' : 'TS2345';
      tscBlocks.push(
        `\x1b[96m${file}\x1b[0m:\x1b[93m${i * 10}\x1b[0m:\x1b[93m${i + 2}\x1b[0m - \x1b[91merror\x1b[0m \x1b[90m${code}:\x1b[0m Argument #${i} mismatch.\r\n` +
        `\r\n` +
        `\x1b[7m${i * 10}\x1b[0m   const v${i}: number = badCall(${i});\r\n` +
        `\x1b[7m   \x1b[0m \x1b[91m                    ~~~~~~~~~~\x1b[0m\r\n`
      );
    }
    const rawTsc = tscBlocks.join('\r\n') + '\r\nFound 26 errors in 2 files.\r\n\r\nErrors  Files\r\n    18  src/auth.ts:10\r\n     8  src/billing.ts:190';

    const tscRes = compressLogText(rawTsc, 20);
    assert.equal(tscRes.mode, 'cli-tsc');
    assert.equal(tscRes.errorCount, 26);
    assert.equal(tscRes.fileCount, 2);
    assert.ok(tscRes.refId);
    assert.ok(tscRes.savedPct >= 50, `expected strong tsc compression, got -${tscRes.savedPct}%`);
    assert.ok(tscRes.text.includes('src/auth.ts:'), tscRes.text);
    assert.ok(tscRes.text.includes('10:3 error TS2345: Argument #1 mismatch. [raw L1-L4]'), tscRes.text);
    assert.ok(tscRes.text.includes('more tsc diagnostics omitted'), tscRes.text);

    // Recover the omitted pretty code frame for error #1 (L1-L4) verbatim (with ANSI + CRLF!)
    const rawFrame1 = readCachedLogRange(tscRes.refId, 1, 4);
    assert.ok(rawFrame1.text.includes('\x1b[96msrc/auth.ts\x1b[0m:\x1b[93m10\x1b[0m:\x1b[93m3\x1b[0m'));
    assert.ok(rawFrame1.text.includes('~~~~~~~~~~') && rawFrame1.text.includes('\r\n'));

    // Also verify standard `file(line,col): error TSxxxx:` format
    const rawTscStd = [
      'C:\\repo\\src\\index.ts(12,7): error TS2339: Property \'foo\' does not exist on type \'Bar\'.',
      '  Did you mean \'forEach\'?',
      'C:\\repo\\src\\index.ts(45,1): warning TS6133: \'unused\' is declared but its value is never read.',
    ].join('\n');
    const tscStdRes = compressLogText(rawTscStd, 20);
    assert.equal(tscStdRes.mode, 'cli-tsc');
    assert.equal(tscStdRes.errorCount, 1);
    assert.equal(tscStdRes.warningCount, 1);
    assert.ok(tscStdRes.text.includes('12:7 error TS2339:'));
    assert.ok(tscStdRes.text.includes('45:1 warning TS6133:'));
    assert.ok(tscStdRes.text.includes('[raw L1-L2]'));

    // 2. Realistic ESLint stylish output with ANSI colors: 2 errors + 30 warnings -> errors prioritized, warnings omitted with raw span
    const eslintLines = ['\x1b[4m/workspace/src/app.ts\x1b[24m'];
    eslintLines.push('  \x1b[2m12:5\x1b[22m   \x1b[31merror\x1b[39m    \'token\' is not defined                                   \x1b[2mno-undef\x1b[22m');
    for (let w = 1; w <= 30; w++) {
      eslintLines.push(`  \x1b[2m${20 + w}:3\x1b[22m   \x1b[33mwarning\x1b[39m  Unexpected console statement #${w}                         \x1b[2mno-console\x1b[22m`);
    }
    eslintLines.push('  \x1b[2m99:1\x1b[22m   \x1b[31merror\x1b[39m    Unexpected any. Specify a different type                 \x1b[2m@typescript-eslint/no-explicit-any\x1b[22m');
    eslintLines.push('');
    eslintLines.push('\x1b[31m✖ 32 problems (2 errors, 30 warnings)\x1b[39m');
    eslintLines.push('  0 errors and 10 warnings potentially fixable with the `--fix` option.');
    const rawEslint = eslintLines.join('\n');

    const esRes = compressLogText(rawEslint, 20);
    assert.equal(esRes.mode, 'cli-eslint');
    assert.equal(esRes.errorCount, 2);
    assert.equal(esRes.warningCount, 30);
    assert.ok(esRes.refId);
    assert.ok(esRes.text.includes('/workspace/src/app.ts:'), esRes.text);
    assert.ok(esRes.text.includes('12:5 error no-undef:'), 'error #1 must be preserved');
    assert.ok(esRes.text.includes('99:1 error @typescript-eslint/no-explicit-any:'), 'error #2 must be prioritized over warnings');
    assert.ok(esRes.text.includes('more eslint issues omitted (no-console x'), esRes.text);

    // Also verify ESLint compact and unix formatters
    const rawCompact = 'src/a.js: line 5, col 9, Error - Unexpected var, use let or const instead. (no-var)\nsrc/a.js: line 8, col 1, Warning - Unexpected console statement. (no-console)';
    const compactRes = compressLogText(rawCompact, 20);
    assert.equal(compactRes.mode, 'cli-eslint');
    assert.ok(compactRes.text.includes('5:9 error no-var:') && compactRes.text.includes('8:1 warning no-console:'));

    const rawUnix = 'src/b.ts:14:2: Missing semicolon. [Error/semi]';
    const unixRes = compressLogText(rawUnix, 20);
    assert.equal(unixRes.mode, 'cli-eslint');
    assert.ok(unixRes.text.includes('14:2 error semi: Missing semicolon.'));

    // 3. Live MCP stdio E2E test: compress tsc & eslint -> parse omitted raw span -> recover verbatim via refId
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 15);
      });
    const parseMcpBody = (mcpText) => {
      const idx = mcpText.indexOf('\n\n');
      assert.ok(idx > 0);
      return { header: mcpText.slice(0, idx), body: mcpText.slice(idx + 2) };
    };
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await waitForId(1);

      // 3a. tsc over MCP -> recover omitted billing.ts diagnostics via refId
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: rawTsc, maxLines: 20 } } });
      const tscMcp = parseMcpBody((await waitForId(2)).result.content[0].text);
      assert.ok(tscMcp.header.includes('TRIM tsc: 26E'), tscMcp.header);
      const tscRef = tscMcp.header.match(/refId=(log-\d+-[0-9a-f]+)/)[1];
      const tscOmitSpan = tscMcp.body.match(/more tsc diagnostics omitted .*?, raw L(\d+)-L(\d+)/);
      assert.ok(tscOmitSpan, `expected omitted tsc raw span: ${tscMcp.body}`);

      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { refId: tscRef, startLine: Number(tscOmitSpan[1]), endLine: Number(tscOmitSpan[2]) } } });
      const tscRawRecovered = parseMcpBody((await waitForId(3)).result.content[0].text);
      assert.ok(tscRawRecovered.body.includes('src/billing.ts') && tscRawRecovered.body.includes('Argument #26 mismatch'), 'refId must recover omitted tsc diagnostics verbatim');

      // 3b. eslint over MCP -> recover omitted warnings verbatim via refId
      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: rawEslint, maxLines: 20 } } });
      const esMcp = parseMcpBody((await waitForId(4)).result.content[0].text);
      assert.ok(esMcp.header.includes('TRIM eslint: 2E/30W'), esMcp.header);
      const esRef = esMcp.header.match(/refId=(log-\d+-[0-9a-f]+)/)[1];
      const esOmitSpan = esMcp.body.match(/more eslint issues omitted .*?, raw L(\d+)-L(\d+)/);
      assert.ok(esOmitSpan, `expected omitted eslint raw span: ${esMcp.body}`);

      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { refId: esRef, startLine: Number(esOmitSpan[1]), endLine: Number(esOmitSpan[2]) } } });
      const esRawRecovered = parseMcpBody((await waitForId(5)).result.content[0].text);
      assert.ok(esRawRecovered.body.includes('\x1b[33mwarning\x1b[39m') && esRawRecovered.body.includes('Unexpected console statement #30'), 'refId must recover omitted eslint warnings with original ANSI codes verbatim');
    } finally {
      child.kill();
    }
  } finally {
    clearLogCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.9.1 CLI compression safety: mixed tsc+eslint+npm output never drops diagnostics, ruleless ESLint warnings preserved, and summary mismatch flags partial parse over MCP', async () => {
  clearLogCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v291-test-'));
  try {
    // 1. Mixed npm script output containing tsc + eslint + npm ERR!
    const mixedNpmLog = [
      '> app@1.0.0 check',
      '> tsc --noEmit && eslint .',
      '',
      'src/a.ts(5,1): error TS2322: Type \'string\' is not assignable to type \'number\'.',
      '',
      '/workspace/src/b.ts',
      '  10:3  error  \'missingVar\' is not defined  no-undef',
      '',
      '✖ 1 problem (1 error, 0 warnings)',
      'npm ERR! Lifecycle script `check` failed with error',
    ].join('\n');
    const mixedRes = compressLogText(mixedNpmLog, 25);
    assert.equal(mixedRes.mode, 'log', 'mixed tsc+eslint log must not be hijacked as single-tool tsc');
    assert.ok(mixedRes.text.includes('TS2322'), mixedRes.text);
    assert.ok(mixedRes.text.includes('/workspace/src/b.ts') && mixedRes.text.includes('no-undef'), 'ESLint error must be preserved in mixed output');
    assert.ok(mixedRes.text.includes('npm ERR!'), 'npm failure line must be preserved in mixed output');
    assert.ok(mixedRes.refId);
    assert.equal(readCachedLogRange(mixedRes.refId, 1, 10).text, mixedNpmLog);

    // 2. Pure tsc with trailing npm ERR! preserves npm ERR! explicitly (never swallowed into diagnostic frame)
    const tscWithNpmErr = [
      '> tsc --noEmit --pretty',
      'src/auth.ts:10:3 - error TS2345: Bad arg.',
      '',
      '10   bad(1);',
      '     ~~~~~~',
      '',
      'Found 1 error in 1 file.',
      'npm ERR! Exit status 2',
    ].join('\n');
    const tscErrRes = compressLogText(tscWithNpmErr, 20);
    assert.equal(tscErrRes.mode, 'cli-tsc');
    assert.ok(tscErrRes.text.includes('10:3 error TS2345: Bad arg. [raw L2-L5]'), tscErrRes.text);
    assert.ok(tscErrRes.text.includes('additional non-tsc lines (1):') && tscErrRes.text.includes('[raw L8] npm ERR! Exit status 2'), tscErrRes.text);

    // 3. ESLint stylish with ruleless file-ignored warning (0:0 warning File ignored...)
    const eslintIgnoredLog = [
      '/workspace/src/ignored.js',
      '  0:0  warning  File ignored because of a matching ignore pattern. Use "--no-ignore" to override',
      '',
      '/workspace/src/app.js',
      '  12:5  error  \'x\' is not defined  no-undef',
      '',
      '✖ 2 problems (1 error, 1 warning)',
    ].join('\n');
    const esIgnRes = compressLogText(eslintIgnoredLog, 20);
    assert.equal(esIgnRes.mode, 'cli-eslint');
    assert.equal(esIgnRes.errorCount, 1);
    assert.equal(esIgnRes.warningCount, 1, 'ruleless file-ignored warning must be counted and preserved');
    assert.equal(esIgnRes.partialParse, false);
    assert.ok(esIgnRes.text.includes('0:0 warning (no-rule): File ignored because of a matching ignore pattern'), esIgnRes.text);
    assert.ok(esIgnRes.text.includes('12:5 error no-undef:'), esIgnRes.text);

    // 4. Summary count mismatch (unrecognized diagnostic line) flags partial parse and preserves unparsed line
    const eslintMismatchLog = [
      '/workspace/src/app.js',
      '  12:5  error  \'x\' is not defined  no-undef',
      '  CUSTOM_UNPARSED_DIAGNOSTIC: fatal lint plugin crash',
      '',
      '✖ 2 problems (2 errors, 0 warnings)',
    ].join('\n');
    const esMisRes = compressLogText(eslintMismatchLog, 20);
    assert.equal(esMisRes.mode, 'cli-eslint');
    assert.equal(esMisRes.partialParse, true, 'must flag partialParse when parsed count != reported summary');
    assert.ok(esMisRes.text.includes('partial parse') && esMisRes.text.includes('parsed 1 error, 0 warnings vs reported 2 errors, 0 warnings'), esMisRes.text);
    assert.ok(esMisRes.text.includes('[raw L3] CUSTOM_UNPARSED_DIAGNOSTIC: fatal lint plugin crash'), esMisRes.text);

    // 5. Live MCP stdio E2E verification for mixed log, ruleless ESLint warning, and mismatch partial-parse header
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 15);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await waitForId(1);

      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: mixedNpmLog } } });
      const mixedMcp = (await waitForId(2)).result.content[0].text;
      assert.ok(mixedMcp.includes('TS2322') && mixedMcp.includes('no-undef') && mixedMcp.includes('npm ERR!'), mixedMcp);

      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: eslintIgnoredLog } } });
      const ignMcp = (await waitForId(3)).result.content[0].text;
      assert.ok(ignMcp.includes('TRIM eslint: 1E/1W'), ignMcp);
      assert.ok(ignMcp.includes('File ignored because of a matching ignore pattern'), ignMcp);

      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: eslintMismatchLog } } });
      const misMcp = (await waitForId(4)).result.content[0].text;
      assert.ok(misMcp.includes('partial parse: 1E/0W vs 2E/0W reported'), misMcp);
      assert.ok(misMcp.includes('CUSTOM_UNPARSED_DIAGNOSTIC'), misMcp);
    } finally {
      child.kill();
    }
  } finally {
    clearLogCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.10.0 tsc indented failure guard and pytest CLI compression (collection errors, assertion failures, traceback refId recovery over MCP)', async () => {
  clearLogCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2100-test-'));
  try {
    // 1. Indented npm ERR! right after a tsc diagnostic must NOT be folded into tsc code frame
    const tscIndentedErr = [
      'src/auth.ts(10,3): error TS2345: Argument of type \'string\' is not assignable to parameter of type \'number\'.',
      '  Type \'string\' is not assignable to type \'number\'.',
      '  npm ERR! Lifecycle script `typecheck` failed with error',
      '  npm ERR!   code ELIFECYCLE',
    ].join('\n');
    const tscIndRes = compressLogText(tscIndentedErr, 20);
    assert.equal(tscIndRes.mode, 'cli-tsc');
    assert.ok(tscIndRes.text.includes('10:3 error TS2345:') && tscIndRes.text.includes('[raw L1-L2]'), tscIndRes.text);
    assert.ok(tscIndRes.text.includes('additional non-tsc lines (2):'), tscIndRes.text);
    assert.ok(tscIndRes.text.includes('[raw L3] npm ERR! Lifecycle script `typecheck` failed with error'), tscIndRes.text);
    assert.ok(tscIndRes.text.includes('[raw L4] npm ERR!   code ELIFECYCLE'), tscIndRes.text);

    // 2. Realistic verbose pytest output mixing 40 PASSED lines, 1 collection error, and 2 assertion/exception failures
    const pytestLines = [
      '============================= test session starts ==============================',
      'platform linux -- Python 3.12.3, pytest-8.3.2, pluggy-1.5.0',
      'rootdir: /workspace',
      'collected 42 items / 1 error',
      '',
    ];
    for (let i = 1; i <= 40; i++) {
      pytestLines.push(`tests/test_ok.py::test_case_${i} \x1b[32mPASSED\x1b[0m [${String(Math.round((i / 42) * 100)).padStart(3)}%]`);
    }
    pytestLines.push(
      '',
      '==================================== ERRORS ====================================',
      '____________________ ERROR collecting tests/test_broken.py _____________________',
      'ImportError while importing test module \'/workspace/tests/test_broken.py\'.',
      'Traceback:',
      '/usr/lib/python3.12/importlib/__init__.py:90: in import_module',
      '    return _bootstrap._gcd_import(name[level:], package, level)',
      'tests/test_broken.py:2: in <module>',
      '    import nonexistent_pkg',
      '\x1b[31mE   ModuleNotFoundError: No module named \'nonexistent_pkg\'\x1b[0m',
      '=================================== FAILURES ===================================',
      '_______________________________ test_divide_zero _______________________________',
      '',
      '    def test_divide_zero():',
      '        result = divide(10, 2)',
      '>       assert result == 4',
      '\x1b[31mE       assert 5.0 == 4\x1b[0m',
      '',
      'tests/test_math.py:18: AssertionError',
      '__________________________ TestAuth.test_expired_jwt ___________________________',
      '',
      '    def test_expired_jwt(self):',
      '>       verify_token("expired")',
      '\x1b[31mE       ValueError: Token expired at 2026-01-01\x1b[0m',
      '',
      'tests/test_auth.py:44: ValueError',
      '=========================== short test summary info ============================',
      'ERROR tests/test_broken.py',
      'FAILED tests/test_math.py::test_divide_zero - assert 5.0 == 4',
      'FAILED tests/test_auth.py::TestAuth::test_expired_jwt - ValueError: Token expired at 2026-01-01',
      '=================== 2 failed, 40 passed, 1 error in 0.84s ======================'
    );
    const rawPytest = pytestLines.join('\n');

    const pyRes = compressLogText(rawPytest, 25);
    assert.equal(pyRes.mode, 'cli-pytest');
    assert.equal(pyRes.failedCount, 2);
    assert.equal(pyRes.errorCount, 1);
    assert.equal(pyRes.passedCount, 40);
    assert.equal(pyRes.partialParse, false);
    assert.ok(pyRes.savedPct >= 65, `expected strong pytest compression, got -${pyRes.savedPct}%`);
    assert.ok(pyRes.text.includes('COLLECTION / SETUP ERRORS (1):'), pyRes.text);
    assert.ok(pyRes.text.includes('[collection] tests/test_broken.py') && pyRes.text.includes('ModuleNotFoundError'), pyRes.text);
    assert.ok(pyRes.text.includes('FAILURES (2):'), pyRes.text);
    assert.ok(pyRes.text.includes('tests/test_math.py::test_divide_zero (tests/test_math.py:18): assert 5.0 == 4'), pyRes.text);
    assert.ok(pyRes.text.includes('tests/test_auth.py::TestAuth::test_expired_jwt (tests/test_auth.py:44): ValueError: Token expired at 2026-01-01'), pyRes.text);

    // 3. Collection-only SyntaxError with Interrupted banner
    const syntaxCollectLog = [
      '============================= test session starts ==============================',
      'collected 0 items / 1 error',
      '==================================== ERRORS ====================================',
      '____________________ ERROR collecting tests/test_syntax.py _____________________',
      'E     File "/workspace/tests/test_syntax.py", line 3',
      'E       def broken( :',
      'E                   ^',
      'E   SyntaxError: invalid syntax',
      '!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!',
      '=============================== 1 error in 0.11s ===============================',
    ].join('\n');
    const synRes = compressLogText(syntaxCollectLog, 20);
    assert.equal(synRes.mode, 'cli-pytest');
    assert.equal(synRes.errorCount, 1);
    assert.equal(synRes.failedCount, 0);
    assert.ok(synRes.text.includes('SyntaxError: invalid syntax'), synRes.text);
    assert.ok(synRes.text.includes('Interrupted: 1 error during collection'), synRes.text);

    // 4. All-passing verbose run compresses cleanly to 1 summary line
    const allPassLog = [
      '============================= test session starts ==============================',
      ...Array.from({ length: 30 }, (_, idx) => `tests/test_ok.py::test_${idx + 1} PASSED`),
      '============================== 30 passed in 0.25s ==============================',
    ].join('\n');
    const passRes = compressLogText(allPassLog, 20);
    assert.equal(passRes.mode, 'cli-pytest');
    assert.equal(passRes.outputLines, 1);
    assert.equal(passRes.text, 'pytest: 0 failed, 30 passed (0.25s)');

    // 5. Truncated pytest run whose summary disagrees with parsed failure count flags partialParse
    const truncPytest = [
      '============================= test session starts ==============================',
      '=================================== FAILURES ===================================',
      '_______________________________ test_one _______________________________',
      'E   AssertionError: boom',
      'tests/test_a.py:5: AssertionError',
      '=================== 3 failed, 10 passed in 0.40s ======================',
    ].join('\n');
    const truncRes = compressLogText(truncPytest, 20);
    assert.equal(truncRes.mode, 'cli-pytest');
    assert.equal(truncRes.partialParse, true);
    assert.ok(truncRes.text.includes('partial parse') && truncRes.text.includes('parsed 1 failed, 0 errors vs reported 3 failed, 0 errors'), truncRes.text);

    // 6. Live MCP stdio E2E: compress pytest -> follow traceback raw spans via refId -> verify verbatim ANSI traceback + indented npm ERR! in tsc
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 15);
      });
    const parseMcpBody = (mcpText) => {
      const idx = mcpText.indexOf('\n\n');
      assert.ok(idx > 0);
      return { header: mcpText.slice(0, idx), body: mcpText.slice(idx + 2) };
    };
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await waitForId(1);

      // 6a. Indented npm ERR! in tsc preserved over MCP
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: tscIndentedErr } } });
      const tscMcp = (await waitForId(2)).result.content[0].text;
      assert.ok(tscMcp.includes('TS2345') && tscMcp.includes('npm ERR! Lifecycle script'), tscMcp);

      // 6b. pytest over MCP -> recover BOTH collection error traceback and assertion failure traceback verbatim via refId
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: rawPytest, maxLines: 25 } } });
      const pyMcp = parseMcpBody((await waitForId(3)).result.content[0].text);
      assert.ok(pyMcp.header.includes('TRIM pytest: 2F/1E/40P'), pyMcp.header);
      const pyRef = pyMcp.header.match(/refId=(log-\d+-[0-9a-f]+)/)[1];

      const errSpan = pyMcp.body.match(/\[collection\] tests\/test_broken\.py.*?\[traceback raw L(\d+)-L(\d+)\]/);
      assert.ok(errSpan, `expected collection error traceback span: ${pyMcp.body}`);
      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { refId: pyRef, startLine: Number(errSpan[1]), endLine: Number(errSpan[2]) } } });
      const rawErrTb = parseMcpBody((await waitForId(4)).result.content[0].text);
      assert.ok(rawErrTb.body.includes('import nonexistent_pkg') && rawErrTb.body.includes('\x1b[31mE   ModuleNotFoundError'), rawErrTb.body);

      const failSpan = pyMcp.body.match(/test_divide_zero.*?\[traceback raw L(\d+)-L(\d+)\]/);
      assert.ok(failSpan, `expected failure traceback span: ${pyMcp.body}`);
      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { refId: pyRef, startLine: Number(failSpan[1]), endLine: Number(failSpan[2]) } } });
      const rawFailTb = parseMcpBody((await waitForId(5)).result.content[0].text);
      assert.ok(rawFailTb.body.includes('>       assert result == 4') && rawFailTb.body.includes('\x1b[31mE       assert 5.0 == 4\x1b[0m'), rawFailTb.body);

      // 6c. Partial parse header surfaced over MCP
      send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: truncPytest } } });
      const truncMcp = (await waitForId(6)).result.content[0].text;
      assert.ok(truncMcp.includes('partial parse: 1F/0E vs 3F/0E reported'), truncMcp);
    } finally {
      child.kill();
    }
  } finally {
    clearLogCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.10.1 pytest xpassed/xfailed preservation and concise page/symbol/refId guidance & README sync', async () => {
  clearLogCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2101-test-'));
  try {
    // 1. Unit: 1 xpassed (0 failed) must preserve xpassed status and nodeId in summary & XPASSED section
    const xpassLog = [
      '============================= test session starts ==============================',
      'collected 1 item',
      '',
      'tests/test_xfail.py::test_unexpected_pass XPASS [100%]',
      '=========================== short test summary info ============================',
      'XPASS tests/test_xfail.py::test_unexpected_pass - reason: known bug fixed',
      '============================== 1 xpassed in 0.05s ==============================',
    ].join('\n');
    const xpRes = compressLogText(xpassLog, 20);
    assert.equal(xpRes.mode, 'cli-pytest');
    assert.equal(xpRes.failedCount, 0);
    assert.equal(xpRes.xpassedCount, 1);
    assert.ok(xpRes.text.includes('pytest: 0 failed, 1 xpassed (0.05s)'), xpRes.text);
    assert.ok(xpRes.text.includes('XPASSED (1):') && xpRes.text.includes('tests/test_xfail.py::test_unexpected_pass'), xpRes.text);

    // 1b. Mixed passed + xpassed + xfailed preserves all counts
    const mixedXpLog = [
      '============================= test session starts ==============================',
      'tests/test_mix.py .xX [100%]',
      '=================== 1 passed, 1 xfailed, 1 xpassed in 0.12s ====================',
    ].join('\n');
    const mixXpRes = compressLogText(mixedXpLog, 20);
    assert.equal(mixXpRes.xpassedCount, 1);
    assert.equal(mixXpRes.xfailedCount, 1);
    assert.ok(mixXpRes.text.includes('1 passed, 1 xpassed, 1 xfailed'), mixXpRes.text);

    // 2. Concise direct-jump guidance check across all profiles, rules, skill, and README
    for (const profName of ['claude', 'antigravity', 'gemini', 'chatgpt']) {
      const p = getProfile(profName);
      assert.ok(p.autoInstructions.includes('page'), `${profName} autoInstructions must mention page`);
      assert.ok(p.autoInstructions.includes('symbol'), `${profName} autoInstructions must mention symbol`);
      assert.ok(p.autoInstructions.includes('refId'), `${profName} autoInstructions must mention refId`);
      assert.ok(p.autoInstructions.length <= 650, `${profName} autoInstructions must stay concise (${p.autoInstructions.length} chars)`);
    }
    for (const rel of ['README.md', 'rules/AGENTS.md', 'skills/trim-token-saver/SKILL.md', 'install.js']) {
      const content = fs.readFileSync(path.join(__dirname, rel), 'utf8');
      assert.ok(content.includes('page') && content.includes('symbol') && content.includes('refId'), `${rel} must document page, symbol, and refId`);
    }

    // 3. Live MCP stdio check for xpassed header (`1XP`) + concise initialize instructions
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 15);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      const initRes = await waitForId(1);
      assert.ok(initRes.result.instructions.includes('page') && initRes.result.instructions.includes('symbol') && initRes.result.instructions.includes('refId'));

      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: xpassLog } } });
      const xpMcp = (await waitForId(2)).result.content[0].text;
      assert.ok(xpMcp.includes('TRIM pytest: 0F/0P/1XP'), xpMcp);
      assert.ok(xpMcp.includes('1 xpassed') && xpMcp.includes('test_unexpected_pass'), xpMcp);
    } finally {
      child.kill();
    }
  } finally {
    clearLogCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.11.0 dashboard instruction-file audit: lists discovered project rule files sorted by estTokens with discovered-only total and enforces --root guard over MCP', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2110-test-'));
  try {
    const projDir = path.join(tmpDir, 'my-project');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(path.join(projDir, 'packages', 'api'), { recursive: true });
    fs.mkdirSync(path.join(projDir, '.cursor', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(projDir, '.github'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'node_modules', 'dep'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'docs'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(projDir, 'CLAUDE.md'), '# Project Rules\n' + 'Always follow strict type safety and write unit tests.\n'.repeat(40), 'utf8');
    fs.writeFileSync(path.join(projDir, 'packages', 'api', 'AGENTS.md'), '# API Agent\nKeep endpoints idempotent.\n'.repeat(10), 'utf8');
    fs.writeFileSync(path.join(projDir, '.cursor', 'rules', 'style.mdc'), 'Use 2-space indent.\n', 'utf8');
    fs.writeFileSync(path.join(projDir, '.github', 'copilot-instructions.md'), 'Prefer pure functions.\n', 'utf8');
    fs.writeFileSync(path.join(projDir, 'node_modules', 'dep', 'CLAUDE.md'), 'Must be ignored\n'.repeat(100), 'utf8');
    fs.writeFileSync(path.join(projDir, 'docs', 'guide.md'), 'Regular docs must not be treated as instruction file\n'.repeat(50), 'utf8');

    // 1. Unit audit assertions
    const audit = auditInstructionFiles(projDir);
    assert.equal(audit.basis, 'discovered-files');
    assert.equal(audit.fileCount, 4);
    assert.deepEqual(audit.files.map((f) => f.path), [
      'CLAUDE.md',
      'packages/api/AGENTS.md',
      '.cursor/rules/style.mdc',
      '.github/copilot-instructions.md',
    ]);
    assert.ok(audit.files[0].estTokens > audit.files[1].estTokens, 'must be sorted largest estTokens first');
    const sumTokens = audit.files.reduce((a, f) => a + f.estTokens, 0);
    assert.equal(audit.totalEstTokens, sumTokens);
    assert.throws(() => auditInstructionFiles(outsideDir, { allowedRoots: [projDir] }), /outside allowed roots/i);

    // 2. Live MCP stdio E2E with --root boundary
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js'), '--root', projDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 15);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await waitForId(1);

      // Exact 6 model-visible tools still unchanged
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const listRes = await waitForId(2);
      const modelTools = listRes.result.tools.filter((t) => !(t._meta && t._meta.ui && Array.isArray(t._meta.ui.visibility) && !t._meta.ui.visibility.includes('model')));
      assert.equal(modelTools.length, 6);

      // Without dir -> no instructionAudit attached
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_dashboard', arguments: {} } });
      const noDirRes = (await waitForId(3)).result;
      assert.equal(noDirRes.structuredContent.instructionAudit, undefined);

      // With dir -> lists discovered instruction files & discovered-only sum in both text and structuredContent
      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_dashboard', arguments: { dir: projDir } } });
      const withDirRes = (await waitForId(4)).result;
      assert.equal(withDirRes.isError, undefined);
      assert.equal(withDirRes.structuredContent.instructionAudit.fileCount, 4);
      assert.equal(withDirRes.structuredContent.instructionAudit.basis, 'discovered-files');
      const summaryText = withDirRes.content[0].text;
      assert.ok(summaryText.includes('sum of discovered files only'), summaryText);
      assert.ok(summaryText.includes('CLAUDE.md') && summaryText.includes('packages/api/AGENTS.md'), summaryText);

      // App refresh preserves audited dir cleanly
      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'trim_app_refresh', arguments: {} } });
      const refreshRes = (await waitForId(5)).result;
      assert.equal(refreshRes.structuredContent.instructionAudit.fileCount, 4);

      // Outside --root is blocked cleanly
      send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'trim_dashboard', arguments: { dir: outsideDir } } });
      const blockedRes = (await waitForId(6)).result;
      assert.equal(blockedRes.isError, true);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.11.1 dashboard audit scan limits: depth limit (>maxDepth) and >2 MiB CLAUDE.md flag truncated=true with reasons in MCP summary and dashboard UI', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2111-test-'));
  try {
    // 1. Nested AGENTS.md beyond default maxDepth=4 triggers truncated=true + depth-limit
    const deepProj = path.join(tmpDir, 'deep-proj');
    const nestedDir = path.join(deepProj, 'a', 'b', 'c', 'd', 'e');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(deepProj, 'CLAUDE.md'), '# Root rules\n', 'utf8');
    fs.writeFileSync(path.join(nestedDir, 'AGENTS.md'), '# Deep nested rules\n', 'utf8');

    const deepAudit = auditInstructionFiles(deepProj);
    assert.equal(deepAudit.fileCount, 1);
    assert.equal(deepAudit.truncated, true, 'must flag truncated=true when subdirectories exceed maxDepth');
    assert.ok(deepAudit.truncationReasons.includes('depth-limit'), JSON.stringify(deepAudit.truncationReasons));

    // 2. Oversize CLAUDE.md (>2 MiB) triggers truncated=true + size-limit + skippedOversize entry
    const bigProj = path.join(tmpDir, 'big-proj');
    fs.mkdirSync(bigProj, { recursive: true });
    fs.writeFileSync(path.join(bigProj, 'CLAUDE.md'), 'A'.repeat(2 * 1024 * 1024 + 512), 'utf8');
    fs.writeFileSync(path.join(bigProj, 'AGENTS.md'), '# Small agent rules\n', 'utf8');

    const bigAudit = auditInstructionFiles(bigProj);
    assert.equal(bigAudit.fileCount, 1);
    assert.equal(bigAudit.truncated, true, 'must flag truncated=true when >2 MiB CLAUDE.md is skipped');
    assert.ok(bigAudit.truncationReasons.includes('size-limit'), JSON.stringify(bigAudit.truncationReasons));
    assert.equal(bigAudit.skippedOversize.length, 1);
    assert.equal(bigAudit.skippedOversize[0].path, 'CLAUDE.md');

    // 3. Entry-limit truncation also flags entry-limit
    const entryProj = path.join(tmpDir, 'entry-proj');
    fs.mkdirSync(entryProj, { recursive: true });
    for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(entryProj, `file-${i}.txt`), 'x', 'utf8');
    const entryAudit = auditInstructionFiles(entryProj, { maxEntries: 50 });
    assert.equal(entryAudit.truncated, true);
    assert.ok(entryAudit.truncationReasons.includes('entry-limit'));

    // 3b. Unreadable subdirectory (EACCES on POSIX non-root) flags truncated=true + unreadable
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const eaccesProj = path.join(tmpDir, 'eacces-proj');
      const lockedSub = path.join(eaccesProj, 'secret-sub');
      fs.mkdirSync(lockedSub, { recursive: true });
      fs.writeFileSync(path.join(lockedSub, 'AGENTS.md'), '# Hidden rules\n', 'utf8');
      fs.chmodSync(lockedSub, 0o000);
      try {
        const lockedAudit = auditInstructionFiles(eaccesProj);
        assert.equal(lockedAudit.truncated, true, 'unreadable subdirectory must flag truncated=true');
        assert.ok(lockedAudit.unreadableCount >= 1, `expected unreadableCount >= 1, got ${lockedAudit.unreadableCount}`);
        assert.ok(lockedAudit.truncationReasons.includes('unreadable'), JSON.stringify(lockedAudit.truncationReasons));
      } finally {
        fs.chmodSync(lockedSub, 0o700);
      }
    }

    // 4. Verify dashboard HTML renders partial-count notice & oversize rows
    const html = fs.readFileSync(path.join(__dirname, 'ui', 'dashboard.html'), 'utf8');
    assert.ok(html.includes('some files not counted'), 'dashboard UI must display partial-count notice');
    assert.ok(html.includes('skippedOversize'), 'dashboard UI must display skipped oversize instruction files');

    // 5. Live MCP stdio E2E check for both depth-limit and >2 MiB size-limit in text & structuredContent
    const cpFile = path.join(tmpDir, 'cp.json');
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 15);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await waitForId(1);

      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_dashboard', arguments: { dir: deepProj } } });
      const deepMcp = (await waitForId(2)).result;
      assert.equal(deepMcp.structuredContent.instructionAudit.truncated, true);
      assert.ok(deepMcp.content[0].text.includes('some files not counted (depth-limit)'), deepMcp.content[0].text);

      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_dashboard', arguments: { dir: bigProj } } });
      const bigMcp = (await waitForId(3)).result;
      assert.equal(bigMcp.structuredContent.instructionAudit.truncated, true);
      assert.ok(bigMcp.content[0].text.includes('some files not counted (size-limit)'), bigMcp.content[0].text);
      assert.ok(bigMcp.content[0].text.includes('CLAUDE.md: skipped (exceeds size limit'), bigMcp.content[0].text);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.11.3 pytest multi-frame underscore dividers (_ _ _ _) are not counted as separate failures/errors and preserve full traceback refId span', async () => {
  const { compressLogText, readCachedLogRange, clearLogCache } = require('./trim-core');
  clearLogCache();

  const pytestMultiFrame = [
    '============================= test session starts =============================',
    'platform win32 -- Python 3.12.4, pytest-8.4.2, pluggy-1.5.0',
    'rootdir: C:\\work\\demo',
    'collected 12 items / 1 error',
    '',
    '=================================== ERRORS ====================================',
    '______________ ERROR collecting tests/test_broken_loader.py ___________________',
    'tests/test_broken_loader.py:4: in <module>',
    '    load_inventory_defaults()',
    '_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _',
    'tests/loader_helper.py:9: in load_inventory_defaults',
    '    import missing_inventory_driver',
    'E   ModuleNotFoundError: No module named \'missing_inventory_driver\'',
    '================================== FAILURES ===================================',
    '_______________________________ test_inventory ________________________________',
    '',
    '    def test_inventory():',
    '>       assert total_inventory([{"quantity": 2}, {"qty": 3}]) == 5',
    '',
    'test_trim_inventory_demo.py:8: ',
    '_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _',
    '_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ total_inventory _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _',
    '',
    'items = [{\'quantity\': 2}, {\'qty\': 3}]',
    '',
    '    def total_inventory(items):',
    '>       return sum(item["quantity"] for item in items)',
    'E       KeyError: \'quantity\'',
    '',
    'test_trim_inventory_demo.py:2: KeyError',
    '=========================== short test summary info ===========================',
    'ERROR tests/test_broken_loader.py',
    'FAILED test_trim_inventory_demo.py::test_inventory - KeyError: \'quantity\'',
    '==================== 1 failed, 11 passed, 1 error in 0.42s ====================',
  ].join('\n');

  const res = compressLogText(pytestMultiFrame, 80);
  assert.equal(res.mode, 'cli-pytest');
  assert.equal(res.failedCount, 1, `must count 1 failure, not underscore dividers: ${res.text}`);
  assert.equal(res.errorCount, 1, `must count 1 collection error, not underscore dividers: ${res.text}`);
  assert.equal(res.partialParse, false, `partialParse must be false when counts match: ${res.text}`);
  assert.ok(res.refId, 'must attach refId for raw recovery');
  assert.ok(res.text.includes('KeyError: \'quantity\''), res.text);
  assert.ok(res.text.includes('ModuleNotFoundError'), res.text);
  assert.ok(res.text.includes('test_trim_inventory_demo.py:2'), res.text);

  // Extract raw traceback span for the failure and verify it spans BOTH frames including `_ _ _ _` dividers
  const failSpanMatch = res.text.match(/test_inventory[^\n]*\[traceback raw L(\d+)-L(\d+)\]/);
  assert.ok(failSpanMatch, `expected traceback raw span for test_inventory in:\n${res.text}`);
  const failStart = Number(failSpanMatch[1]);
  const failEnd = Number(failSpanMatch[2]);
  const rawFail = readCachedLogRange(res.refId, failStart, failEnd);
  assert.ok(rawFail.text.includes('test_trim_inventory_demo.py:8:'), 'raw span must include caller frame');
  assert.ok(rawFail.text.includes('_ _ _ _ _ _ _ _'), 'raw span must preserve underscore frame divider');
  assert.ok(rawFail.text.includes('total_inventory'), 'raw span must preserve named frame divider');
  assert.ok(rawFail.text.includes('test_trim_inventory_demo.py:2: KeyError'), 'raw span must include callee frame and exception');

  // Extract raw traceback span for the collection error and verify both frames are included
  const errSpanMatch = res.text.match(/test_broken_loader\.py[^\n]*\[traceback raw L(\d+)-L(\d+)\]/);
  assert.ok(errSpanMatch, `expected traceback raw span for test_broken_loader.py in:\n${res.text}`);
  const rawErr = readCachedLogRange(res.refId, Number(errSpanMatch[1]), Number(errSpanMatch[2]));
  assert.ok(rawErr.text.includes('load_inventory_defaults()'), 'error span must include outer frame');
  assert.ok(rawErr.text.includes('missing_inventory_driver'), 'error span must include inner frame');

  // Live MCP E2E verification
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2113-test-'));
  try {
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: path.join(tmpDir, 'cp.json'), TRIM_STATS_FILE: path.join(tmpDir, 'stats.jsonl') },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 15);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await waitForId(1);
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: pytestMultiFrame } } });
      const mcpComp = (await waitForId(2)).result.content[0].text;
      assert.ok(mcpComp.includes('TRIM pytest: 1F/1E/11P'), `MCP header must show exact 1F/1E/11P without partial parse:\n${mcpComp}`);
      assert.ok(!mcpComp.includes('partial parse'), `MCP header must not flag partial parse:\n${mcpComp}`);

      const refM = mcpComp.match(/refId=([a-z0-9-]+)/);
      assert.ok(refM, `expected refId in:\n${mcpComp}`);
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { refId: refM[1], startLine: failStart, endLine: failEnd } } });
      const mcpRaw = (await waitForId(3)).result.content[0].text;
      assert.ok(mcpRaw.includes('test_trim_inventory_demo.py:8:') && mcpRaw.includes('test_trim_inventory_demo.py:2: KeyError'), mcpRaw);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.12.0 trim_compress_log(filePath): server-side log reading, --root & size limits, UTF-16LE/CRLF fidelity, mutual exclusivity, and 6-tool discipline over MCP', async () => {
  const { compressLogFile, readCachedLogRange, clearLogCache } = require('./trim-core');
  clearLogCache();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2120-test-'));
  try {
    const allowedDir = path.join(tmpDir, 'allowed');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // 1. Realistic pytest log with CRLF endings on disk
    const pytestLines = [
      '============================= test session starts =============================',
      'collected 81 items',
      ...Array.from({ length: 80 }, (_, idx) => `tests/test_ok.py::test_case_${idx + 1} PASSED`),
      '================================== FAILURES ===================================',
      '_______________________________ test_billing __________________________________',
      '    def test_billing():',
      '>       assert calc_fee(100) == 250',
      'E       assert 200 == 250',
      'tests/test_billing.py:14: AssertionError',
      '=========================== short test summary info ===========================',
      'FAILED tests/test_billing.py::test_billing - assert 200 == 250',
      '======================== 1 failed, 80 passed in 0.88s =========================',
    ];
    const crlfLog = pytestLines.join('\r\n');
    const logPath = path.join(allowedDir, 'pytest-run.log');
    fs.writeFileSync(logPath, crlfLog, 'utf8');

    const outsideLog = path.join(outsideDir, 'secret.log');
    fs.writeFileSync(outsideLog, crlfLog, 'utf8');

    // UTF-16LE BOM log (Windows PowerShell > redirection)
    const utf16LogPath = path.join(allowedDir, 'ps-output.log');
    const utf16Buf = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(pytestLines.join('\n'), 'utf16le')]);
    fs.writeFileSync(utf16LogPath, utf16Buf);

    // Binary / PDF / oversized guards
    const binPath = path.join(allowedDir, 'raw.bin');
    fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00, 0x00, 0x01, 0x02]));
    const fakePdfPath = path.join(allowedDir, 'doc.pdf');
    fs.writeFileSync(fakePdfPath, '%PDF-1.4\n%%EOF\n', 'latin1');

    // Direct compressLogFile unit checks
    const fileRes = compressLogFile(logPath, 80, { allowedRoots: [allowedDir] });
    assert.equal(fileRes.mode, 'cli-pytest');
    assert.equal(fileRes.file, 'pytest-run.log');
    assert.equal(fileRes.failedCount, 1);
    assert.equal(fileRes.passedCount, 80);
    assert.equal(fileRes.partialParse, false);
    assert.ok(fileRes.refId, 'compressLogFile must return session refId');
    const spanM = fileRes.text.match(/\[traceback raw L(\d+)-L(\d+)\]/);
    assert.ok(spanM, fileRes.text);
    const rawSlice = readCachedLogRange(fileRes.refId, Number(spanM[1]), Number(spanM[2]));
    assert.ok(rawSlice.text.includes('assert calc_fee(100) == 250\r\n'), 'CRLF must be preserved verbatim via filePath -> refId');

    // UTF-16LE BOM log
    const utf16Res = compressLogFile(utf16LogPath, 80, { allowedRoots: [allowedDir] });
    assert.equal(utf16Res.mode, 'cli-pytest');
    assert.equal(utf16Res.encoding, 'utf-16le');
    assert.equal(utf16Res.failedCount, 1);

    // Root guard, size limit, binary/dir rejections
    assert.throws(() => compressLogFile(outsideLog, 80, { allowedRoots: [allowedDir] }), /Access denied/);
    assert.throws(() => compressLogFile(logPath, 80, { allowedRoots: [allowedDir], maxBytes: 128 }), /exceeds maximum allowed size/);
    assert.throws(() => compressLogFile(allowedDir, 80, { allowedRoots: [allowedDir] }), /Not a file/);
    assert.throws(() => compressLogFile(fakePdfPath, 80, { allowedRoots: [allowedDir] }), /trim_read_excerpt/);
    assert.throws(() => compressLogFile(binPath, 80, { allowedRoots: [allowedDir] }), /Binary file/);

    // Symlink escape check (skip gracefully if OS denies symlink creation without admin)
    const escapeLink = path.join(allowedDir, 'escape.log');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideLog, escapeLink);
      symlinkCreated = true;
    } catch {}
    if (symlinkCreated) {
      assert.throws(() => compressLogFile(escapeLink, 80, { allowedRoots: [allowedDir] }), /Access denied/);
    }

    // 2. Live MCP stdio E2E with --root allowedDir and TRIM_MAX_LOG_FILE_BYTES check
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js'), '--root', allowedDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        TRIM_CHECKPOINT_FILE: path.join(tmpDir, 'cp.json'),
        TRIM_STATS_FILE: path.join(tmpDir, 'stats.jsonl'),
      },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = (id) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          const found = responses.find((r) => r.id === id);
          if (found) { clearInterval(t); resolve(found); }
          else if (Date.now() - start > 5000) { clearInterval(t); reject(new Error(`Timeout id=${id}`)); }
        }, 15);
      });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      const initMsg = await waitForId(1);
      assert.ok(initMsg.result.instructions.includes('filePath'), `instructions must guide filePath: ${initMsg.result.instructions}`);

      // Verify model-visible tool count remains strictly 6 and schema includes filePath
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const listRes = await waitForId(2);
      const modelTools = listRes.result.tools.filter((t) => !(t._meta && t._meta.ui && Array.isArray(t._meta.ui.visibility) && t._meta.ui.visibility.includes('app')));
      assert.equal(modelTools.length, 6, `model-visible tools must remain 6, got ${modelTools.length}`);
      const logTool = modelTools.find((t) => t.name === 'trim_compress_log');
      assert.ok(logTool.inputSchema.properties.filePath, 'trim_compress_log schema must expose filePath');

      // Compress via filePath over MCP -> recover raw traceback via refId
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { filePath: logPath } } });
      const mcpComp = await waitForId(3);
      assert.ok(!mcpComp.result.isError, JSON.stringify(mcpComp.result));
      const compText = mcpComp.result.content[0].text;
      assert.ok(compText.includes('TRIM pytest: 1F/80P · pytest-run.log'), compText);
      const refM = compText.match(/refId=([a-z0-9-]+)/);
      const mcpSpanM = compText.match(/\[traceback raw L(\d+)-L(\d+)\]/);
      assert.ok(refM && mcpSpanM, compText);

      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { refId: refM[1], startLine: Number(mcpSpanM[1]), endLine: Number(mcpSpanM[2]) } } });
      const mcpRaw = await waitForId(4);
      assert.ok(!mcpRaw.result.isError);
      assert.ok(mcpRaw.result.content[0].text.includes('assert calc_fee(100) == 250\r\n'), mcpRaw.result.content[0].text);

      // Root boundary enforced over MCP
      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { filePath: outsideLog } } });
      const outsideRes = await waitForId(5);
      assert.equal(outsideRes.result.isError, true);
      assert.ok(outsideRes.result.content[0].text.includes('Access denied'), outsideRes.result.content[0].text);

      // Mutual exclusivity checks over MCP: text+filePath, filePath+refId, text+refId, none
      const invalidCases = [
        { id: 6, args: { text: 'abc', filePath: logPath } },
        { id: 7, args: { filePath: logPath, refId: refM[1] } },
        { id: 8, args: { text: 'abc', refId: refM[1] } },
        { id: 9, args: {} },
      ];
      for (const c of invalidCases) {
        send({ jsonrpc: '2.0', id: c.id, method: 'tools/call', params: { name: 'trim_compress_log', arguments: c.args } });
        const errRes = await waitForId(c.id);
        assert.equal(errRes.result.isError, true, `case ${c.id} must error`);
        assert.ok(errRes.result.content[0].text.includes('Provide exactly one of'), errRes.result.content[0].text);
      }
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.12.1 dashboard UI includes valid Korean/English i18n toggle without altering MCP tool schemas', () => {
  const html = fs.readFileSync(path.join(__dirname, 'ui', 'dashboard.html'), 'utf8');
  assert.ok(html.includes('id="langBtn"'), 'dashboard must expose language toggle button');
  assert.ok(html.includes('일부 파일 미집계'), 'Korean i18n must include partial-count label');
  assert.ok(html.includes('some files not counted'), 'English i18n must preserve partial-count label');
  assert.ok(html.includes('도구 호출') && html.includes('Tool Calls'), 'bilingual Tool Calls KPI label');
  assert.ok(html.includes('TRIM 응답 본문 문자 수') && html.includes('TRIM Response Body Chars'), 'bilingual TRIM Response Body Chars KPI label');
  assert.ok(html.includes('원문 재조회') && html.includes('Raw Re-reads'), 'bilingual Raw Re-reads KPI label');
  assert.ok(html.includes('경고 전달') && html.includes('Warnings Surfaced'), 'bilingual Warnings Surfaced KPI label');
  assert.ok(html.includes('도구별 기록') && html.includes('Activity by Tool'), 'bilingual tool breakdown heading');
  assert.ok(html.includes('원본 / 추출 텍스트 전체 (작업당 1회)') && html.includes('Original / Extracted Text (1×/op)'), 'bilingual measured original/extracted text comparison bars');
  assert.ok(html.includes('추출 텍스트 전체 ') && html.includes('Full extracted text '), 'bilingual PDF/Office extracted text label');
  assert.ok(html.includes('확인된 읽기 · 경고 기록') && html.includes('Verified Reads & Warnings'), 'bilingual verified reads & warnings panel');
  assert.ok(html.includes('원문 범위 읽기') && html.includes('기록된 경고 없음'), 'honest Korean quality labels');
  assert.ok(html.includes('통계 초기화') && html.includes('Reset Stats') && html.includes('confirmResetBtn'), 'two-step stats reset confirmation');
  assert.ok(html.includes('trim_dashboard_lang'), 'dashboard must persist user language selection when storage is available');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'dashboard must contain inline script');
  // Parse-check inline script syntax strictly
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'dashboard inline script must have valid JavaScript syntax');
});

test('v2.12.4 qualityGuardrail telemetry tracks verbatim reads, refId recoveries, lossless compaction, and surfaced scan/partial warnings', () => {
  const { recordTrimStat, getTrimStats } = require('./trim-core');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2124-qg-'));
  try {
    const statsFile = path.join(tmpDir, 'stats.jsonl');
    const cpFile = path.join(tmpDir, 'cp.json');

    // Legacy rows without explicit fidelity field (must infer accurately)
    recordTrimStat({ tool: 'trim_read_excerpt', target: 'policy.pdf (page)', originalChars: 50000, outputChars: 1500, savedPct: 97 }, statsFile);
    recordTrimStat({ tool: 'trim_read_excerpt', target: 'billing.ts (symbol)', originalChars: 11000, outputChars: 800, savedPct: 93 }, statsFile);
    recordTrimStat({ tool: 'trim_compress_log', target: 'raw:log-1-abcd', originalChars: 7000, outputChars: 700, savedPct: 90, cached: true }, statsFile);
    recordTrimStat({ tool: 'trim_compress_log', target: 'git-diff (200L)', originalChars: 9000, outputChars: 1800, savedPct: 80 }, statsFile);

    // Explicit v2.12.4 rows with surfaced scan/partial warnings
    recordTrimStat({
      tool: 'trim_read_excerpt',
      target: 'policy.pdf (page)',
      originalChars: 50000,
      outputChars: 20,
      savedPct: 100,
      fidelity: 'verbatim',
      warningFlagged: true,
      warningDetail: 'pdf-no-text-layer-ocr-needed:pages=30',
    }, statsFile);
    recordTrimStat({
      tool: 'trim_compress_log',
      target: 'pytest-run.log (pytest (1F/0E))',
      originalChars: 8000,
      outputChars: 400,
      savedPct: 95,
      fidelity: 'recoverable',
      warningFlagged: true,
      warningDetail: 'cli-pytest: partial parse',
    }, statsFile);

    const stats = getTrimStats({ statsPath: statsFile, checkpointPath: cpFile });
    assert.ok(stats.qualityGuardrail, 'getTrimStats must include qualityGuardrail');
    assert.equal(stats.qualityGuardrail.verbatimReads, 2, 'must count only verified non-warning verbatim reads (exclude ocr-needed page)');
    assert.equal(stats.qualityGuardrail.rawRecoveries, 1, 'must count refId raw recoveries');
    assert.equal(stats.qualityGuardrail.losslessStructured, 1, 'must count lossless git-diff/JSON');
    assert.equal(stats.qualityGuardrail.warningsSurfaced, 2, 'must count surfaced warnings');
    assert.equal(stats.qualityGuardrail.recentWarnings.length, 2);
    assert.equal(stats.qualityGuardrail.recentWarnings[0].detail, 'cli-pytest: partial parse');
    assert.equal(stats.qualityGuardrail.recentWarnings[1].detail, 'pdf-no-text-layer-ocr-needed:pages=30');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.12.5 per-operation net savings (no double-counting on refId re-reads), ocr-needed excluded from verbatimReads, and 2-step stats reset UI', async () => {
  const { recordTrimStat, getTrimStats } = require('./trim-core');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2125-net-'));
  try {
    // 1. Direct stats test: 3,828-char log compressed (339 chars) + full refId re-read (3,504 chars) => net 0% savings, original counted ONCE
    const statsA = path.join(tmpDir, 'stats-a.jsonl');
    const cpA = path.join(tmpDir, 'cp-a.json');
    recordTrimStat({
      tool: 'trim_compress_log',
      target: 'build.log (120 lines)',
      opId: 'log:log-1-aaaa',
      originalChars: 3828,
      outputChars: 339,
      savedPct: 91,
      fidelity: 'recoverable',
    }, statsA);
    recordTrimStat({
      tool: 'trim_compress_log',
      target: 'raw:log-1-aaaa',
      opId: 'log:log-1-aaaa',
      followUp: true,
      originalChars: 3828,
      outputChars: 3504,
      savedPct: 0,
      cached: true,
      fidelity: 'raw-recovery',
    }, statsA);
    const resA = getTrimStats({ statsPath: statsA, checkpointPath: cpA });
    assert.equal(resA.totalCalls, 2);
    assert.equal(resA.totalOps, 1, 'compress + refId re-read must merge into 1 logical operation');
    assert.equal(resA.totalOriginalChars, 3828, 'originalChars must NOT be double-counted to 7,656');
    assert.equal(resA.totalOutputChars, 3843, 'outputChars must sum both responses (339 + 3,504)');
    assert.equal(resA.totalSavedChars, 0, 'net saved chars must be 0 when total output exceeds original');
    assert.equal(resA.avgSavedPct, 0, 'net reduction must be 0%, never 2.0x');

    // 2. Selective refId re-read (7,008 -> 339 + 765 = 1,104 chars => 84% net savings)
    const statsB = path.join(tmpDir, 'stats-b.jsonl');
    recordTrimStat({
      tool: 'trim_compress_log',
      target: 'pytest-failure.log (pytest (1F/1E))',
      opId: 'log:log-2-bbbb',
      originalChars: 7008,
      outputChars: 339,
      savedPct: 95,
      fidelity: 'recoverable',
    }, statsB);
    recordTrimStat({
      tool: 'trim_compress_log',
      target: 'raw:log-2-bbbb',
      opId: 'log:log-2-bbbb',
      followUp: true,
      originalChars: 7008,
      outputChars: 765,
      savedPct: 0,
      cached: true,
      fidelity: 'raw-recovery',
    }, statsB);
    const resB = getTrimStats({ statsPath: statsB, checkpointPath: cpA });
    assert.equal(resB.totalOriginalChars, 7008);
    assert.equal(resB.totalOutputChars, 1104);
    assert.equal(resB.totalSavedChars, 5904);
    assert.equal(resB.avgSavedPct, 84);

    // 3. Live MCP E2E: scanned PDF page (Page 2 footer + ocr-needed) must NOT increment verbatimReads, and MUST increment warningsSurfaced
    const makeStream = (id, ops) => {
      const st = zlib.deflateSync(Buffer.from(ops, 'latin1'));
      return Buffer.concat([
        Buffer.from(`${id} 0 obj\n<< /Length ${st.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
        st,
        Buffer.from('\nendstream\nendobj\n', 'latin1'),
      ]);
    };
    const scanPdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> /XObject << /Scan 8 0 R >> >> /Contents 7 0 R >>\nendobj\n', 'latin1'),
      Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
      makeStream(6, 'BT /F1 12 Tf 72 720 Td (Cover page text with plenty of normal readable content.) Tj ET'),
      makeStream(7, 'q 500 0 0 700 56 60 cm /Scan Do Q\nBT /F1 10 Tf 280 30 Td (Page 2) Tj ET'),
      Buffer.from('8 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 12 >>\nstream\n', 'latin1'),
      Buffer.alloc(12, 0x80),
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const pdfPath = path.join(tmpDir, 'scan-footer.pdf');
    fs.writeFileSync(pdfPath, scanPdf);

    const mcpStats = path.join(tmpDir, 'mcp-stats.jsonl');
    const mcpCp = path.join(tmpDir, 'mcp-cp.json');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: mcpCp, TRIM_STATS_FILE: mcpStats },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const wait = (id) => new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const hit = responses.find((r) => r.id === id);
        if (hit) { clearInterval(iv); resolve(hit); }
        else if (Date.now() - t0 > 5000) { clearInterval(iv); reject(new Error(`Timeout id=${id}`)); }
      }, 15);
    });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await wait(1);

      // Read p.2 (ocr-needed scan with Page 2 footer) -> warning surfaced, verbatimReads stays 0
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: pdfPath, page: 2 } } });
      await wait(2);

      // Compress log + full refId re-read over MCP
      const rawLog = Array.from({ length: 120 }, (_, i) => `2026-12-24 10:00:${String(i % 60).padStart(2, '0')} INFO step ${i} payload=abcdef0123456789`).join('\n');
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { text: rawLog } } });
      const compRes = await wait(3);
      const refM = compRes.result.content[0].text.match(/refId=([a-z0-9-]+)/);
      assert.ok(refM, compRes.result.content[0].text);
      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_compress_log', arguments: { refId: refM[1], startLine: 1, endLine: 120 } } });
      await wait(4);

      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'trim_dashboard', arguments: {} } });
      const dash = (await wait(5)).result.structuredContent;
      assert.equal(dash.qualityGuardrail.verbatimReads, 0, 'ocr-needed scan page must NOT count as verbatimReads');
      assert.equal(dash.qualityGuardrail.warningsSurfaced, 1, 'ocr-needed scan page must increment warningsSurfaced');
      assert.equal(dash.qualityGuardrail.rawRecoveries, 1, 'refId re-read must increment rawRecoveries');
      assert.equal(dash.byTool.trim_compress_log.originalChars, rawLog.length, 'log originalChars must be counted once across compress + refId re-read');
      assert.equal(dash.byTool.trim_compress_log.savedChars, 0, 'full refId re-read must yield 0 net saved chars');
    } finally {
      child.kill();
    }

    // 4. Verify resetBtn does NOT call trim_app_clear_stats directly (requires confirmResetBtn)
    const html = fs.readFileSync(path.join(__dirname, 'ui', 'dashboard.html'), 'utf8');
    const resetHandlerMatch = html.match(/getElementById\('resetBtn'\)\.addEventListener\('click',([\s\S]*?)\}\);/);
    assert.ok(resetHandlerMatch, 'resetBtn click handler must exist');
    assert.ok(!resetHandlerMatch[1].includes('trim_app_clear_stats'), 'resetBtn must open confirmation bar instead of calling trim_app_clear_stats directly');
    const confirmHandlerMatch = html.match(/getElementById\('confirmResetBtn'\)\.addEventListener\('click',([\s\S]*?)\}\);/);
    assert.ok(confirmHandlerMatch && confirmHandlerMatch[1].includes('trim_app_clear_stats'), 'confirmResetBtn must invoke trim_app_clear_stats');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.12.6 distinct same-name/same-length files stay separate ops and net savings sums signed deltas across all ops before clamping', async () => {
  const { recordTrimStat, getTrimStats } = require('./trim-core');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2126-agg-'));
  try {
    // 1. Signed net savings across ops: Op1 (1,000 -> 100, +900) + Op2 (1,000 -> 3,000, -2,000)
    // Total original = 2,000, total output = 3,100 => net saved = 0 (0%), NOT 900 (45%)!
    const statsLoss = path.join(tmpDir, 'stats-loss.jsonl');
    const cpPath = path.join(tmpDir, 'cp.json');
    recordTrimStat({
      tool: 'trim_compress_log',
      target: 'ok.log (50 lines)',
      opId: 'log:log-1-1111',
      originalChars: 1000,
      outputChars: 100,
      savedPct: 90,
    }, statsLoss);
    recordTrimStat({
      tool: 'trim_compress_log',
      target: 'expanded.log (50 lines)',
      opId: 'log:log-2-2222',
      originalChars: 1000,
      outputChars: 3000,
      savedPct: 0,
    }, statsLoss);
    const resLoss = getTrimStats({ statsPath: statsLoss, checkpointPath: cpPath });
    assert.equal(resLoss.totalOps, 2);
    assert.equal(resLoss.totalOriginalChars, 2000);
    assert.equal(resLoss.totalOutputChars, 3100);
    assert.equal(resLoss.totalSavedChars, 0, 'net saved chars must be 0 when total output exceeds total original');
    assert.equal(resLoss.totalSavedTokens, 0);
    assert.equal(resLoss.avgSavedPct, 0, 'avgSavedPct must be 0%, never 45%');
    assert.equal(resLoss.measuredSavedChars, 0);
    assert.equal(resLoss.byTool.trim_compress_log.savedChars, 0);

    // Partial offset: Op1 (1,000 -> 100, +900) + Op2 (1,000 -> 1,300, -300) => net +600 (30%)
    const statsPartial = path.join(tmpDir, 'stats-partial.jsonl');
    recordTrimStat({ tool: 'trim_compress_log', target: 'a.log', opId: 'log:log-3-aaaa', originalChars: 1000, outputChars: 100, savedPct: 90 }, statsPartial);
    recordTrimStat({ tool: 'trim_compress_log', target: 'b.log', opId: 'log:log-4-bbbb', originalChars: 1000, outputChars: 1300, savedPct: 0 }, statsPartial);
    const resPartial = getTrimStats({ statsPath: statsPartial, checkpointPath: cpPath });
    assert.equal(resPartial.totalOriginalChars, 2000);
    assert.equal(resPartial.totalOutputChars, 1400);
    assert.equal(resPartial.totalSavedChars, 600);
    assert.equal(resPartial.avgSavedPct, 30);

    // 2. Live MCP E2E: two distinct README.md files in different subfolders with IDENTICAL byte length (929 chars)
    // must be counted as 2 separate operations totaling 1,858 originalChars (NOT merged into 929)
    const dirA = path.join(tmpDir, 'pkg-a');
    const dirB = path.join(tmpDir, 'pkg-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const contentA = ('# Package Alpha\n' + 'alpha-line-0123456789\n'.repeat(42)).slice(0, 929);
    const contentB = ('# Package Bravo\n' + 'bravo-line-0123456789\n'.repeat(42)).slice(0, 929);
    assert.equal(contentA.length, 929);
    assert.equal(contentB.length, 929);
    const readmeA = path.join(dirA, 'README.md');
    const readmeB = path.join(dirB, 'README.md');
    fs.writeFileSync(readmeA, contentA, 'utf8');
    fs.writeFileSync(readmeB, contentB, 'utf8');

    const mcpStats = path.join(tmpDir, 'mcp-readme-stats.jsonl');
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: cpPath, TRIM_STATS_FILE: mcpStats },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const wait = (id) => new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const hit = responses.find((r) => r.id === id);
        if (hit) { clearInterval(iv); resolve(hit); }
        else if (Date.now() - t0 > 5000) { clearInterval(iv); reject(new Error(`Timeout id=${id}`)); }
      }, 15);
    });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await wait(1);

      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: readmeA, mode: 'range', startLine: 1, endLine: 5 } } });
      await wait(2);
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: readmeB, mode: 'range', startLine: 1, endLine: 5 } } });
      await wait(3);
      // Re-reading readmeA again SHOULD still merge into readmeA's existing op (totalOps stays 2, totalOriginalChars stays 1,858)
      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: readmeA, mode: 'range', startLine: 6, endLine: 10 } } });
      await wait(4);

      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'trim_dashboard', arguments: {} } });
      const dash = (await wait(5)).result.structuredContent;
      assert.equal(dash.totalCalls, 3);
      assert.equal(dash.totalOps, 2, 'two distinct README.md files must be 2 separate ops (and second read of pkg-a merges into op 1)');
      assert.equal(dash.totalOriginalChars, 1858, 'two distinct 929-char README.md files must sum to 1,858 originalChars');
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.12.7 byProfile per-AI-app net savings isolates operations by host app and renders bilingual Savings by AI App panel', () => {
  const { recordTrimStat, getTrimStats } = require('./trim-core');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2127-app-'));
  try {
    const statsPath = path.join(tmpDir, 'stats.jsonl');
    const cpPath = path.join(tmpDir, 'cp.json');

    // Same file opId read in Codex (chatgpt) AND Antigravity must stay separated per app
    recordTrimStat({
      tool: 'trim_read_excerpt',
      profile: 'chatgpt',
      target: 'manual.pdf (page)',
      opId: 'file:abc123def456:10000',
      originalChars: 10000,
      outputChars: 1000,
      savedPct: 90,
    }, statsPath);
    recordTrimStat({
      tool: 'trim_read_excerpt',
      profile: 'antigravity',
      target: 'manual.pdf (page)',
      opId: 'file:abc123def456:10000',
      originalChars: 10000,
      outputChars: 2000,
      savedPct: 80,
    }, statsPath);
    // Expanding op inside chatgpt offsets chatgpt's gain without distorting antigravity
    recordTrimStat({
      tool: 'trim_compress_log',
      profile: 'chatgpt',
      target: 'verbose.log',
      opId: 'log:log-9-zzzz',
      originalChars: 1000,
      outputChars: 2000,
      savedPct: 0,
    }, statsPath);

    const stats = getTrimStats({ statsPath, checkpointPath: cpPath });
    assert.ok(stats.byProfile && stats.byProfile.chatgpt && stats.byProfile.antigravity);
    assert.equal(stats.totalOps, 3, 'same file across two apps + log op must be 3 distinct ops');
    // chatgpt: orig 11,000, out 3,000 => net saved 8,000 (73%)
    assert.equal(stats.byProfile.chatgpt.calls, 2);
    assert.equal(stats.byProfile.chatgpt.ops, 2);
    assert.equal(stats.byProfile.chatgpt.originalChars, 11000);
    assert.equal(stats.byProfile.chatgpt.outputChars, 3000);
    assert.equal(stats.byProfile.chatgpt.savedChars, 8000);
    assert.equal(stats.byProfile.chatgpt.savedPct, 73);
    // antigravity: orig 10,000, out 2,000 => net saved 8,000 (80%)
    assert.equal(stats.byProfile.antigravity.calls, 1);
    assert.equal(stats.byProfile.antigravity.ops, 1);
    assert.equal(stats.byProfile.antigravity.originalChars, 10000);
    assert.equal(stats.byProfile.antigravity.outputChars, 2000);
    assert.equal(stats.byProfile.antigravity.savedChars, 8000);
    assert.equal(stats.byProfile.antigravity.savedPct, 80);

    const html = fs.readFileSync(path.join(__dirname, 'ui', 'dashboard.html'), 'utf8');
    assert.ok(html.includes('앱별 기록') && html.includes('Activity by AI App'), 'dashboard must include bilingual per-app section');
    assert.ok(html.includes('data.byProfile'), 'dashboard must render byProfile data');
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch);
    assert.doesNotThrow(() => new Function(scriptMatch[1]));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.13.0 native PPTX (slide order, tables, speaker notes) & XLSX (sheets, shared/inline strings, rPh strip, sparse cols, formulas) + encrypted Office guard over MCP', async () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2130-office-'));

  // Minimal valid ZIP builder (store + deflate entries)
  const buildZip = (fileMap) => {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const [name, content] of Object.entries(fileMap)) {
      const nameBuf = Buffer.from(name, 'utf8');
      const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
      const compBuf = zlib.deflateRawSync(rawBuf);
      const localHdr = Buffer.alloc(30);
      localHdr.writeUInt32LE(0x04034b50, 0);
      localHdr.writeUInt16LE(20, 4);
      localHdr.writeUInt16LE(8, 8); // deflate
      localHdr.writeUInt32LE(compBuf.length, 18);
      localHdr.writeUInt32LE(rawBuf.length, 22);
      localHdr.writeUInt16LE(nameBuf.length, 26);
      localParts.push(localHdr, nameBuf, compBuf);

      const cdHdr = Buffer.alloc(46);
      cdHdr.writeUInt32LE(0x02014b50, 0);
      cdHdr.writeUInt16LE(20, 4);
      cdHdr.writeUInt16LE(20, 6);
      cdHdr.writeUInt16LE(8, 10); // deflate
      cdHdr.writeUInt32LE(compBuf.length, 20);
      cdHdr.writeUInt32LE(rawBuf.length, 24);
      cdHdr.writeUInt16LE(nameBuf.length, 28);
      cdHdr.writeUInt32LE(offset, 42);
      centralParts.push(cdHdr, nameBuf);

      offset += 30 + nameBuf.length + compBuf.length;
    }
    const cdBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(Object.keys(fileMap).length, 8);
    eocd.writeUInt16LE(Object.keys(fileMap).length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...localParts, cdBuf, eocd]);
  };

  try {
    // 1. Build PPTX where presentation.xml puts slide2.xml FIRST and slide1.xml SECOND
    const pptxBuf = buildZip({
      'ppt/presentation.xml': `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="/ppt/slides/slide2.xml"/></Relationships>`,
      'ppt/slides/slide2.xml': `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>2026 로드맵 &amp; 핵심 목표</a:t></a:r></a:p><a:p><a:r><a:t>첫 번째 슬라이드 본문</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      'ppt/slides/slide1.xml': `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>분기별 매출 표</a:t></a:r></a:p></p:txBody></p:sp><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>분기</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>매출(억)</a:t></a:r></a:p></a:txBody></a:tc></a:tr><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Q4</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>420</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></p:spTree></p:cSld></p:sld>`,
      'ppt/slides/_rels/slide1.xml.rels': `<Relationships><Relationship Id="rIdN1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
      'ppt/notesSlides/notesSlide1.xml': `<p:notes><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>2</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:t>발표자 메모: Q4 목표는 420억 원 강조</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
    });

    // 2. Build XLSX with 2 sheets, sharedStrings (+ <rPh> furigana), inlineStr, str, boolean, error, sparse cols, unevaluated formula
    const xlsxBuf = buildZip({
      'xl/workbook.xml': `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="매출 &amp; 손익" sheetId="1" r:id="rIdS2"/><sheet name="Budget 2026" sheetId="2" r:id="rIdS1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rIdS1" Target="worksheets/sheet1.xml"/><Relationship Id="rIdS2" Target="/xl/worksheets/sheet2.xml"/></Relationships>`,
      'xl/sharedStrings.xml': `<sst><si><t>항목</t></si><si><t>漢</t><t>字</t><rPh sb="0" eb="2"><t>かんじ</t></rPh></si><si><t>클라우드 인프라</t></si></sst>`,
      'xl/worksheets/sheet2.xml': `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>비고</t></is></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>12500</v></c><c r="C2" t="b"><v>1</v></c></row><row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3"><f>SUM(B2:B2)</f></c><c r="C3" t="e"><v>#DIV/0!</v></c></row></sheetData></worksheet>`,
      'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1"><c r="A1" t="str"><v>HSM Rotation Budget</v></c><c r="B1"><v>72000</v></c></row></sheetData></worksheet>`,
    });

    // 3. Encrypted OLE2-wrapped XLSX must report warning instead of silent empty
    const encryptedXlsx = Buffer.concat([Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]), Buffer.alloc(64)]);

    const docsDir = path.join(tmpDir, 'office');
    fs.mkdirSync(docsDir, { recursive: true });
    const pptxPath = path.join(docsDir, 'roadmap.pptx');
    const xlsxPath = path.join(docsDir, 'finance.xlsx');
    const encPath = path.join(docsDir, 'locked.xlsx');
    fs.writeFileSync(pptxPath, pptxBuf);
    fs.writeFileSync(xlsxPath, xlsxBuf);
    fs.writeFileSync(encPath, encryptedXlsx);

    // Direct parser checks
    const pptRes = extractDocumentText(pptxBuf, 'roadmap.pptx', { maxChars: 0 });
    assert.equal(pptRes.format, 'pptx');
    assert.ok(pptRes.text.indexOf('## Slide 1\n2026 로드맵 & 핵심 목표') !== -1, `Slide 1 must follow presentation.xml order (slide2.xml first):\n${pptRes.text}`);
    assert.ok(pptRes.text.indexOf('## Slide 2\n분기별 매출 표') > pptRes.text.indexOf('## Slide 1'), pptRes.text);
    assert.ok(pptRes.text.includes('분기\t매출(억)') && pptRes.text.includes('Q4\t420'), `PPTX table must extract as TSV:\n${pptRes.text}`);
    assert.ok(pptRes.text.includes('[Notes]\n발표자 메모: Q4 목표는 420억 원 강조'), `Speaker notes must be included:\n${pptRes.text}`);
    assert.ok(!pptRes.text.includes('[Notes]\n2\n'), 'sldNum placeholder must be stripped from notes');

    const xlsRes = extractDocumentText(xlsxBuf, 'finance.xlsx', { maxChars: 0 });
    assert.equal(xlsRes.format, 'xlsx');
    assert.ok(xlsRes.text.indexOf('## Sheet: 매출 & 손익') !== -1 && xlsRes.text.indexOf('## Sheet: 매출 & 손익') < xlsRes.text.indexOf('## Sheet: Budget 2026'), xlsRes.text);
    assert.ok(xlsRes.text.includes('[R1] A1=항목\tC1=비고'), `Sparse column A1..C1 must preserve exact cell addresses:\n${xlsRes.text}`);
    assert.ok(xlsRes.text.includes('[R2] A2=漢字\tB2=12500\tC2=TRUE') && !xlsRes.text.includes('かんじ'), `rPh phonetic run must be stripped:\n${xlsRes.text}`);
    assert.ok(xlsRes.text.includes('[R3] A3=클라우드 인프라\tB3==SUM(B2:B2)\tC3=#DIV/0!'), `Unevaluated formula & error cell must be preserved:\n${xlsRes.text}`);
    assert.ok(xlsRes.text.includes('[R1] A1=HSM Rotation Budget\tB1=72000'), xlsRes.text);

    const encRes = extractDocumentText(encryptedXlsx, 'locked.xlsx', { maxChars: 0 });
    assert.equal(encRes.truncated, true);
    assert.ok(encRes.warning && encRes.warning.includes('encrypted-office-document'), encRes.warning);

    // Outline & searchFiles & live MCP stdio E2E
    const pptOutline = readFileExcerpt(pptxPath, '', 2000, { mode: 'outline' });
    assert.ok(pptOutline.text.includes('Slide 1') && pptOutline.text.includes('Slide 2'), pptOutline.text);
    const xlsOutline = readFileExcerpt(xlsxPath, '', 2000, { mode: 'outline' });
    assert.ok(xlsOutline.text.includes('Sheet: 매출 & 손익') && xlsOutline.text.includes('Sheet: Budget 2026'), xlsOutline.text);

    const searchBoth = searchFiles(docsDir, 'Q4 목표');
    assert.equal(searchBoth.matchedFiles, 1);
    assert.ok(searchBoth.text.includes('roadmap.pptx'), searchBoth.text);
    const searchXls = searchFiles(docsDir, 'HSM Rotation Budget');
    assert.equal(searchXls.matchedFiles, 1);
    assert.ok(searchXls.text.includes('finance.xlsx'), searchXls.text);
    assert.ok(searchXls.hasDocumentWarnings && searchXls.partialFiles.some((p) => p.rel === 'locked.xlsx'), 'encrypted xlsx must surface warning in folder search');

    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: path.join(tmpDir, 'cp.json'), TRIM_STATS_FILE: path.join(tmpDir, 'stats.jsonl') },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const wait = (id) => new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const hit = responses.find((r) => r.id === id);
        if (hit) { clearInterval(iv); resolve(hit); }
        else if (Date.now() - t0 > 5000) { clearInterval(iv); reject(new Error(`Timeout id=${id}`)); }
      }, 15);
    });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await wait(1);
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: pptxPath, mode: 'outline' } } });
      const mcpPpt = (await wait(2)).result.content[0].text;
      assert.ok(mcpPpt.includes('(PPTX)') && mcpPpt.includes('Slide 1') && mcpPpt.includes('Slide 2'), mcpPpt);

      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: xlsxPath, query: 'HSM Rotation Budget' } } });
      const mcpXls = (await wait(3)).result.content[0].text;
      assert.ok(mcpXls.includes('(XLSX)') && mcpXls.includes('A1=HSM Rotation Budget\tB1=72000'), mcpXls);

      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: encPath } } });
      const mcpEnc = (await wait(4)).result.content[0].text;
      assert.ok(mcpEnc.includes('encrypted-office-document') && mcpEnc.includes('Document appears encrypted'), mcpEnc);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.13.1 Office audit fixes: PPTX notes before sldNum preserved, image-only slides flagged (not empty), XLSX Sheet!Cell citations & Excel date serial formatting', async () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2131-office-'));

  const buildZip = (fileMap) => {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const [name, content] of Object.entries(fileMap)) {
      const nameBuf = Buffer.from(name, 'utf8');
      const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
      const compBuf = zlib.deflateRawSync(rawBuf);
      const localHdr = Buffer.alloc(30);
      localHdr.writeUInt32LE(0x04034b50, 0);
      localHdr.writeUInt16LE(20, 4);
      localHdr.writeUInt16LE(8, 8);
      localHdr.writeUInt32LE(compBuf.length, 18);
      localHdr.writeUInt32LE(rawBuf.length, 22);
      localHdr.writeUInt16LE(nameBuf.length, 26);
      localParts.push(localHdr, nameBuf, compBuf);

      const cdHdr = Buffer.alloc(46);
      cdHdr.writeUInt32LE(0x02014b50, 0);
      cdHdr.writeUInt16LE(20, 4);
      cdHdr.writeUInt16LE(20, 6);
      cdHdr.writeUInt16LE(8, 10);
      cdHdr.writeUInt32LE(compBuf.length, 20);
      cdHdr.writeUInt32LE(rawBuf.length, 24);
      cdHdr.writeUInt16LE(nameBuf.length, 28);
      cdHdr.writeUInt32LE(offset, 42);
      centralParts.push(cdHdr, nameBuf);

      offset += 30 + nameBuf.length + compBuf.length;
    }
    const cdBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(Object.keys(fileMap).length, 8);
    eocd.writeUInt16LE(Object.keys(fileMap).length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...localParts, cdBuf, eocd]);
  };

  try {
    // 1. PPTX: Slide 1 has speaker notes shape BEFORE sldNum shape; Slide 2 is image-only (<p:pic>/<a:blip>); Slide 3 is truly blank
    const pptxBuf = buildZip({
      'ppt/presentation.xml': `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/><p:sldId id="258" r:id="rId3"/></p:sldIdLst></p:presentation>`,
      'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/><Relationship Id="rId3" Target="slides/slide3.xml"/></Relationships>`,
      'ppt/slides/slide1.xml': `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>보안 아키텍처 개요</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      'ppt/slides/_rels/slide1.xml.rels': `<Relationships><Relationship Id="rIdN1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
      // Notes body comes FIRST, sldNum comes SECOND (the exact ordering that triggered greedy regex deletion!)
      'ppt/notesSlides/notesSlide1.xml': `<p:notes><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>중요 발표자 단서: 키 순환 유예 72시간 유지</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
      'ppt/slides/slide2.xml': `<p:sld><p:cSld><p:spTree><p:pic><p:blipFill><a:blip r:embed="rIdImg1"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>`,
      'ppt/slides/slide3.xml': `<p:sld><p:cSld><p:spTree/></p:cSld></p:sld>`,
    });

    // 2. XLSX: Sheet "매출" with row 10: B10=72000 (numeric), C10=46379 (built-in date numFmtId=14 -> 2026-12-23), D10=46379.5 (custom Korean date/time -> 2026-12-23 12:00:00)
    const xlsxBuf = buildZip({
      'xl/workbook.xml': `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="매출" sheetId="1" r:id="rIdS1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rIdS1" Target="worksheets/sheet1.xml"/></Relationships>`,
      'xl/styles.xml': `<styleSheet><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy&quot;년&quot; mm&quot;월&quot; dd&quot;일&quot; hh:mm"/><numFmt numFmtId="165" formatCode="&quot;items&quot; #,##0"/></numFmts><cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>`,
      'xl/sharedStrings.xml': `<sst><si><t>항목</t></si><si><t>금액</t></si><si><t>일자</t></si><si><t>엔터프라이즈 라이선스</t></si></sst>`,
      'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row><row r="10"><c r="A10" t="s"><v>3</v></c><c r="B10" s="3"><v>72000</v></c><c r="C10" s="1"><v>46379</v></c><c r="D10" s="2"><v>46379.5</v></c></row></sheetData></worksheet>`,
    });

    const dir = path.join(tmpDir, 'docs');
    fs.mkdirSync(dir, { recursive: true });
    const pptxPath = path.join(dir, 'security-deck.pptx');
    const xlsxPath = path.join(dir, 'sales.xlsx');
    fs.writeFileSync(pptxPath, pptxBuf);
    fs.writeFileSync(xlsxPath, xlsxBuf);

    // Direct extraction checks
    const pptRes = extractDocumentText(pptxBuf, 'security-deck.pptx', { maxChars: 0 });
    assert.ok(pptRes.text.includes('중요 발표자 단서: 키 순환 유예 72시간 유지'), `Notes before sldNum must be preserved:\n${pptRes.text}`);
    assert.ok(!pptRes.text.includes('[Notes]\n중요 발표자 단서: 키 순환 유예 72시간 유지\n1'), `sldNum must still be removed:\n${pptRes.text}`);
    assert.ok(pptRes.text.includes('## Slide 2\n(no extractable text — contains image/visual; visual check needed)'), `Image-only slide must NOT say (empty slide):\n${pptRes.text}`);
    assert.ok(pptRes.text.includes('## Slide 3\n(empty slide)'), `Truly blank slide stays (empty slide):\n${pptRes.text}`);
    assert.ok(pptRes.warning && pptRes.warning.includes('pptx-image-only-slides:slides=2'), pptRes.warning);

    const xlsRes = extractDocumentText(xlsxBuf, 'sales.xlsx', { maxChars: 0 });
    assert.ok(xlsRes.text.includes('[R10] A10=엔터프라이즈 라이선스\tB10=72000\tC10=2026-12-23\tD10=2026-12-23 12:00:00'), `XLSX must keep exact cell refs, format dates, and keep quoted-text numeric format as 72000:\n${xlsRes.text}`);
    assert.ok(!xlsRes.text.includes('46379'), `Date serial 46379 must be formatted as ISO date:\n${xlsRes.text}`);

    // Search checks: XLSX returns 매출!B10 and 매출!C10, PPTX returns Slide 1 & image-only Slide 2 warning
    const searchAmt = searchFiles(dir, '72000');
    assert.equal(searchAmt.matchedFiles, 1);
    assert.ok(searchAmt.text.includes('매출!B10'), `XLSX search must cite 매출!B10:\n${searchAmt.text}`);
    assert.ok(searchAmt.hasDocumentWarnings && searchAmt.text.includes('pptx-image-only-slides:slides=2'), `Search must surface image-only slide warning:\n${searchAmt.text}`);

    const searchDate = searchFiles(dir, '2026-12-23');
    assert.equal(searchDate.matchedFiles, 1);
    assert.ok(searchDate.text.includes('매출!C10'), `XLSX date search must cite 매출!C10:\n${searchDate.text}`);

    const searchNote = searchFiles(dir, '키 순환 유예');
    assert.equal(searchNote.matchedFiles, 1);
    assert.ok(searchNote.text.includes('(Slide 1)'), `PPTX note search must cite Slide 1:\n${searchNote.text}`);

    // Live MCP E2E check
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: path.join(tmpDir, 'cp.json'), TRIM_STATS_FILE: path.join(tmpDir, 'stats.jsonl') },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const wait = (id) => new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const hit = responses.find((r) => r.id === id);
        if (hit) { clearInterval(iv); resolve(hit); }
        else if (Date.now() - t0 > 5000) { clearInterval(iv); reject(new Error(`Timeout id=${id}`)); }
      }, 15);
    });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await wait(1);

      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: pptxPath, mode: 'range', startLine: 1, endLine: 10 } } });
      const mcpPpt = (await wait(2)).result.content[0].text;
      assert.ok(mcpPpt.includes('중요 발표자 단서: 키 순환 유예 72시간 유지'), mcpPpt);
      assert.ok(mcpPpt.includes('Slide 2 has no extractable text'), mcpPpt);

      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_search_files', arguments: { dir, query: '72000' } } });
      const mcpSearch = (await wait(3)).result.content[0].text;
      assert.ok(mcpSearch.includes('매출!B10') && mcpSearch.includes('2026-12-23'), mcpSearch);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.13.2 Office edge fixes: Excel elapsed durations ([h]:mm:ss -> 36:00:00, [m]:ss, time-of-day) and PPTX title+image slide visual-media warning', async () => {
  const { extractDocumentText } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2132-office-'));

  const buildZip = (fileMap) => {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const [name, content] of Object.entries(fileMap)) {
      const nameBuf = Buffer.from(name, 'utf8');
      const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
      const compBuf = zlib.deflateRawSync(rawBuf);
      const localHdr = Buffer.alloc(30);
      localHdr.writeUInt32LE(0x04034b50, 0);
      localHdr.writeUInt16LE(20, 4);
      localHdr.writeUInt16LE(8, 8);
      localHdr.writeUInt32LE(compBuf.length, 18);
      localHdr.writeUInt32LE(rawBuf.length, 22);
      localHdr.writeUInt16LE(nameBuf.length, 26);
      localParts.push(localHdr, nameBuf, compBuf);

      const cdHdr = Buffer.alloc(46);
      cdHdr.writeUInt32LE(0x02014b50, 0);
      cdHdr.writeUInt16LE(20, 4);
      cdHdr.writeUInt16LE(20, 6);
      cdHdr.writeUInt16LE(8, 10);
      cdHdr.writeUInt32LE(compBuf.length, 20);
      cdHdr.writeUInt32LE(rawBuf.length, 24);
      cdHdr.writeUInt16LE(nameBuf.length, 28);
      cdHdr.writeUInt32LE(offset, 42);
      centralParts.push(cdHdr, nameBuf);

      offset += 30 + nameBuf.length + compBuf.length;
    }
    const cdBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(Object.keys(fileMap).length, 8);
    eocd.writeUInt16LE(Object.keys(fileMap).length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...localParts, cdBuf, eocd]);
  };

  try {
    // 1. XLSX: built-in numFmtId=46 ([h]:mm:ss), custom [h]:mm:ss, custom [m]:ss, time-of-day numFmtId=21 (h:mm:ss), calendar date numFmtId=14,
    //    plus built-in numFmtId=45 (mm:ss -> 30:00), built-in numFmtId=47 (mmss.0 -> 30:00.0), and custom mm:ss (-> 30:00) on the SAME 0.0625 value
    const xlsxBuf = buildZip({
      'xl/workbook.xml': `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="작업시간" sheetId="1" r:id="rIdS1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rIdS1" Target="worksheets/sheet1.xml"/></Relationships>`,
      'xl/styles.xml': `<styleSheet><numFmts count="3"><numFmt numFmtId="164" formatCode="[h]:mm:ss"/><numFmt numFmtId="165" formatCode="[m]:ss"/><numFmt numFmtId="166" formatCode="mm:ss"/></numFmts><cellXfs count="9"><xf numFmtId="0"/><xf numFmtId="46"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="21"/><xf numFmtId="14"/><xf numFmtId="45"/><xf numFmtId="47"/><xf numFmtId="166"/></cellXfs></styleSheet>`,
      'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="2"><c r="A2" s="1"><v>1.5</v></c><c r="B2" s="2"><v>1.5</v></c><c r="C2" s="3"><v>0.0625</v></c><c r="D2" s="4"><v>0.375</v></c><c r="E2" s="5"><v>46379</v></c><c r="F2" s="6"><v>0.0625</v></c><c r="G2" s="7"><v>0.0625</v></c><c r="H2" s="8"><v>0.0625</v></c></row></sheetData></worksheet>`,
    });

    // 2. PPTX: Slide 1 has title "Quarterly sales" + embedded image (<p:pic>); Slide 2 is pure text (no warning)
    const pptxBuf = buildZip({
      'ppt/presentation.xml': `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`,
      'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>`,
      'ppt/slides/slide1.xml': `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Quarterly sales</a:t></a:r></a:p></p:txBody></p:sp><p:pic><p:blipFill><a:blip r:embed="rIdImg1"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>`,
      'ppt/slides/slide2.xml': `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Plain text summary slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    });

    const dir = path.join(tmpDir, 'docs');
    fs.mkdirSync(dir, { recursive: true });
    const xlsxPath = path.join(dir, 'durations.xlsx');
    const pptxPath = path.join(dir, 'quarterly.pptx');
    fs.writeFileSync(xlsxPath, xlsxBuf);
    fs.writeFileSync(pptxPath, pptxBuf);

    // Verify Excel durations & time-of-day vs calendar date
    const xlsRes = extractDocumentText(xlsxBuf, 'durations.xlsx', { maxChars: 0 });
    assert.ok(xlsRes.text.includes('A2=36:00:00'), `Built-in numFmtId=46 must format 1.5 as 36:00:00:\n${xlsRes.text}`);
    assert.ok(xlsRes.text.includes('B2=36:00:00'), `Custom [h]:mm:ss must format 1.5 as 36:00:00:\n${xlsRes.text}`);
    assert.ok(xlsRes.text.includes('C2=90:00'), `Custom [m]:ss must format 0.0625 days (90m) as 90:00:\n${xlsRes.text}`);
    assert.ok(xlsRes.text.includes('D2=09:00:00'), `Time-of-day numFmtId=21 must format 0.375 as 09:00:00:\n${xlsRes.text}`);
    assert.ok(xlsRes.text.includes('E2=2026-12-23'), `Calendar date numFmtId=14 must format 46379 as 2026-12-23:\n${xlsRes.text}`);
    assert.ok(xlsRes.text.includes('F2=30:00'), `Built-in numFmtId=45 (mm:ss) must format 0.0625 as clock 30:00 (NOT 90:00):\n${xlsRes.text}`);
    assert.ok(xlsRes.text.includes('G2=30:00.0'), `Built-in numFmtId=47 (mmss.0) must format 0.0625 as clock 30:00.0:\n${xlsRes.text}`);
    assert.ok(xlsRes.text.includes('H2=30:00'), `Custom unbracketed mm:ss must format 0.0625 as clock 30:00:\n${xlsRes.text}`);
    assert.ok(!xlsRes.text.includes('1900-01-01'), `Elapsed duration must never convert to 1900-01-01:\n${xlsRes.text}`);

    // Verify PPTX title+image slide surfaces visual-media note & warning while keeping text intact
    const pptRes = extractDocumentText(pptxBuf, 'quarterly.pptx', { maxChars: 0 });
    assert.ok(pptRes.text.includes('Quarterly sales'), pptRes.text);
    assert.ok(pptRes.text.includes('[Visual media present — image/chart content not extracted; visual check recommended]'), pptRes.text);
    assert.deepEqual(pptRes.visualSlides, [1]);
    assert.ok(pptRes.warning && pptRes.warning.includes('pptx-visual-media-slides:slides=1'), pptRes.warning);

    // Search surfaces visual-media warning even on 0-match query & cites 작업시간!A2,B2 on 36:00:00
    const searchDur = searchFiles(dir, '36:00:00');
    assert.equal(searchDur.matchedFiles, 1);
    assert.ok(searchDur.text.includes('작업시간!A2,B2'), searchDur.text);
    assert.ok(searchDur.hasDocumentWarnings && searchDur.text.includes('pptx-visual-media-slides:slides=1'), searchDur.text);

    // Live MCP E2E check for human-readable hint on title+image PPTX slide
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: path.join(tmpDir, 'cp.json'), TRIM_STATS_FILE: path.join(tmpDir, 'stats.jsonl') },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const wait = (id) => new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const hit = responses.find((r) => r.id === id);
        if (hit) { clearInterval(iv); resolve(hit); }
        else if (Date.now() - t0 > 5000) { clearInterval(iv); reject(new Error(`Timeout id=${id}`)); }
      }, 15);
    });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await wait(1);
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: pptxPath, mode: 'range', startLine: 1, endLine: 6 } } });
      const mcpPpt = (await wait(2)).result.content[0].text;
      assert.ok(mcpPpt.includes('Quarterly sales'), mcpPpt);
      assert.ok(mcpPpt.includes('Slide 1 contains image/chart media not searched as text'), mcpPpt);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.14.0 PPTX direct slide read: search Slide N -> slide jump, strict per-slide warning isolation, and doc-level warning preservation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2140-pptx-'));

  const buildZip = (fileMap, corruptEntries = new Set()) => {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const [name, content] of Object.entries(fileMap)) {
      const nameBuf = Buffer.from(name, 'utf8');
      const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
      const compBuf = corruptEntries.has(name) ? Buffer.from('not-valid-deflate-bytes', 'utf8') : zlib.deflateRawSync(rawBuf);
      const localHdr = Buffer.alloc(30);
      localHdr.writeUInt32LE(0x04034b50, 0);
      localHdr.writeUInt16LE(20, 4);
      localHdr.writeUInt16LE(8, 8);
      localHdr.writeUInt32LE(compBuf.length, 18);
      localHdr.writeUInt32LE(rawBuf.length, 22);
      localHdr.writeUInt16LE(nameBuf.length, 26);
      localParts.push(localHdr, nameBuf, compBuf);

      const cdHdr = Buffer.alloc(46);
      cdHdr.writeUInt32LE(0x02014b50, 0);
      cdHdr.writeUInt16LE(20, 4);
      cdHdr.writeUInt16LE(20, 6);
      cdHdr.writeUInt16LE(8, 10);
      cdHdr.writeUInt32LE(compBuf.length, 20);
      cdHdr.writeUInt32LE(rawBuf.length, 24);
      cdHdr.writeUInt16LE(nameBuf.length, 28);
      cdHdr.writeUInt32LE(offset, 42);
      centralParts.push(cdHdr, nameBuf);

      offset += 30 + nameBuf.length + compBuf.length;
    }
    const cdBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(Object.keys(fileMap).length, 8);
    eocd.writeUInt16LE(Object.keys(fileMap).length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...localParts, cdBuf, eocd]);
  };

  try {
    const deckFiles = {
      'ppt/presentation.xml': `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/><p:sldId id="258" r:id="rId3"/><p:sldId id="259" r:id="rId4"/></p:sldIdLst></p:presentation>`,
      'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/><Relationship Id="rId3" Target="slides/slide3.xml"/><Relationship Id="rId4" Target="slides/slide4.xml"/></Relationships>`,
      'ppt/slides/slide1.xml': `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Roadmap milestone</a:t></a:r></a:p></p:txBody></p:sp><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Budget</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>42000</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></p:spTree></p:cSld></p:sld>`,
      'ppt/slides/_rels/slide1.xml.rels': `<Relationships><Relationship Id="rIdN1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
      'ppt/notesSlides/notesSlide1.xml': `<p:notes><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>발표 메모: 3분기 확정 예산</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
      'ppt/slides/slide2.xml': `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Quarterly chart overview</a:t></a:r></a:p></p:txBody></p:sp><p:pic><p:blipFill><a:blip r:embed="rIdImg1"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>`,
      'ppt/slides/slide3.xml': `<p:sld><p:cSld><p:spTree><p:pic><p:blipFill><a:blip r:embed="rIdImg2"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>`,
      'ppt/slides/slide4.xml': `<p:sld><p:cSld><p:spTree></p:spTree></p:cSld></p:sld>`,
    };
    const corruptDeckFiles = {
      'ppt/presentation.xml': `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
      'ppt/slides/slide1.xml': `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Clean slide text with damaged archive entry</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      'ppt/media/corrupt-extra.xml': '<extra>broken</extra>',
    };
    const missingSlide2Files = {
      'ppt/presentation.xml': `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/><p:sldId id="258" r:id="rId3"/></p:sldIdLst></p:presentation>`,
      'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/><Relationship Id="rId3" Target="slides/slide3.xml"/></Relationships>`,
      'ppt/slides/slide1.xml': `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Opening cover slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      // ppt/slides/slide2.xml intentionally missing!
      'ppt/slides/slide3.xml': `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>ThirdDeckSentinel942 final milestone</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    };
    const missingRelsAndSlide2Files = {
      'ppt/presentation.xml': `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/><p:sldId id="258" r:id="rId3"/></p:sldIdLst></p:presentation>`,
      // ppt/_rels/presentation.xml.rels AND ppt/slides/slide2.xml intentionally missing!
      'ppt/slides/slide1.xml': `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Unverified cover text</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      'ppt/slides/slide3.xml': `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>UnverifiedOrderToken777 content</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    };

    const dir = path.join(tmpDir, 'decks');
    fs.mkdirSync(dir, { recursive: true });
    const pptxPath = path.join(dir, 'plan.pptx');
    const corruptPptxPath = path.join(dir, 'damaged.pptx');
    const missingSlide2Path = path.join(dir, 'missing-slide2.pptx');
    const missingRelsPath = path.join(dir, 'missing-rels-slide2.pptx');
    fs.writeFileSync(pptxPath, buildZip(deckFiles));
    fs.writeFileSync(corruptPptxPath, buildZip(corruptDeckFiles, new Set(['ppt/media/corrupt-extra.xml'])));
    fs.writeFileSync(missingSlide2Path, buildZip(missingSlide2Files));
    fs.writeFileSync(missingRelsPath, buildZip(missingRelsAndSlide2Files));

    // 1. Search -> Slide 1 citation -> direct readFileExcerpt({ slide: 1 })
    const s = searchFiles(dir, '3분기 확정 예산');
    assert.equal(s.matchedFiles, 1);
    const slideCiteM = s.text.match(/\(Slide (\d+)\)/);
    assert.ok(slideCiteM, `Search must cite Slide N:\n${s.text}`);
    const citedSlide = Number(slideCiteM[1]);
    assert.equal(citedSlide, 1);

    const s1 = readFileExcerpt(pptxPath, '', 4800, { slide: citedSlide });
    assert.equal(s1.mode, 'slide');
    assert.equal(s1.slide, 1);
    assert.equal(s1.totalSlides, 4);
    assert.equal(s1.slideStatus, 'ok');
    assert.equal(s1.warning, undefined, 'Clean Slide 1 must NOT inherit warnings from Slides 2-3');
    assert.equal(s1.truncated, false);
    assert.ok(s1.text.includes('Roadmap milestone') && s1.text.includes('Budget\t42000') && s1.text.includes('발표 메모: 3분기 확정 예산'), s1.text);

    // 2. Slide 2 (mixed visual-media), Slide 3 (image-only), Slide 4 (empty) — each strictly isolated
    const s2 = readFileExcerpt(pptxPath, '', 4800, { slide: 2 });
    assert.equal(s2.slideStatus, 'visual-media');
    assert.equal(s2.warning, 'pptx-visual-media-slides:slides=2');
    assert.ok(!String(s2.warning).includes('slides=3'));

    const s3 = readFileExcerpt(pptxPath, '', 4800, { slide: 3 });
    assert.equal(s3.slideStatus, 'image-only');
    assert.equal(s3.warning, 'pptx-image-only-slides:slides=3');

    const s4 = readFileExcerpt(pptxPath, '', 4800, { slide: 4 });
    assert.equal(s4.slideStatus, 'empty');
    assert.equal(s4.warning, undefined);
    assert.ok(s4.text.includes('(empty slide)'), s4.text);

    // 3. Unlocated document-level ZIP warning MUST be preserved on direct slide read
    const damagedSlide1 = readFileExcerpt(corruptPptxPath, '', 4800, { slide: 1 });
    assert.equal(damagedSlide1.slideStatus, 'ok');
    assert.equal(damagedSlide1.truncated, true);
    assert.ok(damagedSlide1.warning && damagedSlide1.warning.includes('zip-entry-corrupt'), `Must preserve unlocated doc warning: ${damagedSlide1.warning}`);
    assert.ok(damagedSlide1.text.includes('Clean slide text with damaged archive entry'), damagedSlide1.text);

    // 3b. Missing Slide 2 in 3-slide PPTX: preserve presentation numbering (Slide 3 stays Slide 3!) & flag Slide 2 as failed
    const searchSlide3 = searchFiles(dir, 'ThirdDeckSentinel942');
    assert.equal(searchSlide3.matchedFiles, 1);
    assert.ok(searchSlide3.text.includes('(Slide 3)'), `Search must cite Slide 3 (not shifted Slide 2):\n${searchSlide3.text}`);
    assert.ok(searchSlide3.text.includes('pptx-failed-slides:slides=2'), `Search must warn about missing Slide 2:\n${searchSlide3.text}`);

    const missingS2 = readFileExcerpt(missingSlide2Path, '', 4800, { slide: 2 });
    assert.equal(missingS2.totalSlides, 3);
    assert.equal(missingS2.slideStatus, 'failed');
    assert.equal(missingS2.truncated, true);
    assert.equal(missingS2.warning, 'pptx-failed-slides:slides=2');
    assert.ok(!missingS2.text.includes('ThirdDeckSentinel942'), `Slide 2 must not return Slide 3 text:\n${missingS2.text}`);

    const intactS3 = readFileExcerpt(missingSlide2Path, '', 4800, { slide: 3 });
    assert.equal(intactS3.totalSlides, 3);
    assert.equal(intactS3.slideStatus, 'ok');
    assert.equal(intactS3.truncated, false);
    assert.equal(intactS3.warning, undefined, 'Healthy Slide 3 must stay ok without Slide 2 failure taint');
    assert.ok(intactS3.text.includes('ThirdDeckSentinel942 final milestone'), intactS3.text);

    // 3c. Missing BOTH .rels AND slide2.xml: must warn pptx-slide-order-unverified and NEVER cite guessed Slide 2
    const searchNoRels = searchFiles(dir, 'UnverifiedOrderToken777');
    assert.equal(searchNoRels.matchedFiles, 1);
    assert.ok(!/\(Slide \d+\)/.test(searchNoRels.text), `Search must NOT cite guessed (Slide N) when order is unverified:\n${searchNoRels.text}`);
    assert.ok(searchNoRels.text.includes('pptx-slide-order-unverified'), `Search must warn pptx-slide-order-unverified:\n${searchNoRels.text}`);

    const rangeNoRels = readFileExcerpt(missingRelsPath, '', 4800, { mode: 'range', startLine: 1, endLine: 20 });
    assert.equal(rangeNoRels.truncated, true);
    assert.ok(rangeNoRels.warning && rangeNoRels.warning.includes('pptx-slide-order-unverified'), rangeNoRels.warning);
    assert.ok(rangeNoRels.text.includes('## Slide (unverified order: slide3.xml)') && rangeNoRels.text.includes('UnverifiedOrderToken777 content'), rangeNoRels.text);
    assert.ok(!rangeNoRels.text.includes('## Slide 2'), `Must NOT label slide3.xml as confirmed ## Slide 2:\n${rangeNoRels.text}`);
    assert.throws(() => readFileExcerpt(missingRelsPath, '', 4800, { slide: 2 }), /pptx-slide-order-unverified/);

    // 4. Validation errors (mutual exclusivity & out of range)
    assert.throws(() => readFileExcerpt(pptxPath, '', 4800, { slide: 1, page: 1 }), /only one direct selector/i);
    assert.throws(() => readFileExcerpt(pptxPath, '', 4800, { slide: 99 }), /out of range/i);

    // 5. Live MCP stdio E2E: search -> slide jump, clean slide 1 has NO visual warning, slide 2 has visual warning
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: path.join(tmpDir, 'cp.json'), TRIM_STATS_FILE: path.join(tmpDir, 'stats.jsonl') },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const wait = (id) => new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const hit = responses.find((r) => r.id === id);
        if (hit) { clearInterval(iv); resolve(hit); }
        else if (Date.now() - t0 > 5000) { clearInterval(iv); reject(new Error(`Timeout id=${id}`)); }
      }, 15);
    });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await wait(1);

      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const toolsList = (await wait(2)).result.tools;
      const modelTools = toolsList.filter((t) => !(t._meta && t._meta.ui && Array.isArray(t._meta.ui.visibility) && t._meta.ui.visibility.length === 1 && t._meta.ui.visibility[0] === 'app'));
      assert.equal(modelTools.length, 6, 'Must remain strictly 6 model-visible MCP tools');
      const readTool = modelTools.find((t) => t.name === 'trim_read_excerpt');
      assert.ok(readTool.inputSchema.properties.slide && readTool.inputSchema.properties.sheet && readTool.inputSchema.properties.cellRange);

      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: pptxPath, slide: 1 } } });
      const mcpS1 = (await wait(3)).result.content[0].text;
      assert.ok(mcpS1.includes('TRIM Slide:') && mcpS1.includes('Slide 1/4 · status=ok'), mcpS1);
      assert.ok(mcpS1.includes('발표 메모: 3분기 확정 예산'), mcpS1);
      assert.ok(!mcpS1.includes('WARNING') && !mcpS1.includes('image/chart') && !mcpS1.includes('Slide 2'), `Clean Slide 1 MCP response must not carry Slide 2/3 warnings:\n${mcpS1}`);

      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: pptxPath, slide: 2 } } });
      const mcpS2 = (await wait(4)).result.content[0].text;
      assert.ok(mcpS2.includes('Slide 2/4 · status=visual-media') && mcpS2.includes('pptx-visual-media-slides:slides=2'), mcpS2);

      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: corruptPptxPath, slide: 1 } } });
      const mcpDamaged = (await wait(5)).result.content[0].text;
      assert.ok(mcpDamaged.includes('zip-entry-corrupt') && mcpDamaged.includes('Clean slide text with damaged archive entry'), mcpDamaged);

      send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: missingSlide2Path, slide: 2 } } });
      const mcpMissing2 = (await wait(6)).result.content[0].text;
      assert.ok(mcpMissing2.includes('Slide 2/3 · status=failed') && mcpMissing2.includes('pptx-failed-slides:slides=2') && mcpMissing2.includes('Slide 2 failed to read'), mcpMissing2);

      send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: missingRelsPath, slide: 2 } } });
      const mcpNoRelsSlide = await wait(7);
      assert.equal(mcpNoRelsSlide.result.isError, true);
      assert.ok(mcpNoRelsSlide.result.content[0].text.includes('pptx-slide-order-unverified'), mcpNoRelsSlide.result.content[0].text);

      send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: { path: missingRelsPath, query: 'UnverifiedOrderToken777' } } });
      const mcpNoRelsExcerpt = (await wait(8)).result.content[0].text;
      assert.ok(mcpNoRelsExcerpt.includes('UnverifiedOrderToken777 content') && mcpNoRelsExcerpt.includes('pptx-slide-order-unverified') && mcpNoRelsExcerpt.includes('slide numbers are unconfirmed'), mcpNoRelsExcerpt);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.14.0 XLSX direct sheet/cellRange read: search Sheet!Cell -> jump, bounded continuation, oversized row no-loop, confirmed-empty vs row-limit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-v2140-xlsx-'));

  const buildZip = (fileMap) => {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const [name, content] of Object.entries(fileMap)) {
      const nameBuf = Buffer.from(name, 'utf8');
      const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
      const compBuf = zlib.deflateRawSync(rawBuf);
      const localHdr = Buffer.alloc(30);
      localHdr.writeUInt32LE(0x04034b50, 0);
      localHdr.writeUInt16LE(20, 4);
      localHdr.writeUInt16LE(8, 8);
      localHdr.writeUInt32LE(compBuf.length, 18);
      localHdr.writeUInt32LE(rawBuf.length, 22);
      localHdr.writeUInt16LE(nameBuf.length, 26);
      localParts.push(localHdr, nameBuf, compBuf);

      const cdHdr = Buffer.alloc(46);
      cdHdr.writeUInt32LE(0x02014b50, 0);
      cdHdr.writeUInt16LE(20, 4);
      cdHdr.writeUInt16LE(20, 6);
      cdHdr.writeUInt16LE(8, 10);
      cdHdr.writeUInt32LE(compBuf.length, 20);
      cdHdr.writeUInt32LE(rawBuf.length, 24);
      cdHdr.writeUInt16LE(nameBuf.length, 28);
      cdHdr.writeUInt32LE(offset, 42);
      centralParts.push(cdHdr, nameBuf);

      offset += 30 + nameBuf.length + compBuf.length;
    }
    const cdBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(Object.keys(fileMap).length, 8);
    eocd.writeUInt16LE(Object.keys(fileMap).length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...localParts, cdBuf, eocd]);
  };

  try {
    const longDesc = 'WIDE_ROW_SEGMENT_'.repeat(20); // 340 chars — exceeds maxChars=240 on a single row
    const xlsxBuf = buildZip({
      'xl/workbook.xml': `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="매출" sheetId="1" r:id="rIdS1"/><sheet name="Q1 Sales" sheetId="2" r:id="rIdS2"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rIdS1" Target="worksheets/sheet1.xml"/><Relationship Id="rIdS2" Target="worksheets/sheet2.xml"/></Relationships>`,
      'xl/styles.xml': `<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`,
      'xl/worksheets/sheet1.xml': `<worksheet><sheetData>
        <row r="7"><c r="A7" t="inlineStr"><is><t>OUTSIDE_ROW_7</t></is></c><c r="B7"><v>700</v></c></row>
        <row r="8"><c r="A8" t="inlineStr"><is><t>ItemAlpha-Row08-Desc</t></is></c><c r="B8"><v>51000</v></c><c r="C8" s="1"><v>46377</v></c><c r="D8" t="inlineStr"><is><t>OUTSIDE_COL_D_R8</t></is></c></row>
        <row r="9"><c r="A9" t="inlineStr"><is><t>ItemBeta-Row09-Desc</t></is></c><c r="B9"><v>62000</v></c><c r="C9" s="1"><v>46378</v></c><c r="D9" t="inlineStr"><is><t>OUTSIDE_COL_D_R9</t></is></c></row>
        <row r="10"><c r="A10" t="inlineStr"><is><t>ItemGamma-Row10-Desc</t></is></c><c r="B10"><v>72000</v></c><c r="C10" s="1"><v>46379</v></c><c r="D10" t="inlineStr"><is><t>OUTSIDE_COL_D_R10</t></is></c></row>
        <row r="11"><c r="A11" t="inlineStr"><is><t>ItemDelta-Row11-Desc</t></is></c><c r="B11"><v>83000</v></c><c r="C11" s="1"><v>46380</v></c><c r="D11" t="inlineStr"><is><t>OUTSIDE_COL_D_R11</t></is></c></row>
        <row r="12"><c r="A12" t="inlineStr"><is><t>ItemEpsilon-Row12-Desc</t></is></c><c r="B12"><v>94000</v></c><c r="C12" s="1"><v>46381</v></c><c r="D12" t="inlineStr"><is><t>OUTSIDE_COL_D_R12</t></is></c></row>
        <row r="13"><c r="A13" t="inlineStr"><is><t>OUTSIDE_ROW_13</t></is></c><c r="B13"><v>999999</v></c></row>
        <row r="20"><c r="A20" t="inlineStr"><is><t>${longDesc}</t></is></c><c r="B20"><v>2001</v></c><c r="C20"><v>2002</v></c><c r="D20"><v>2003</v></c></row>
        <row r="21"><c r="A21" t="inlineStr"><is><t>Row21AfterOversized</t></is></c><c r="B21"><v>2100</v></c></row>
      </sheetData></worksheet>`,
      'xl/worksheets/sheet2.xml': `<worksheet><sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>Region</t></is></c><c r="B1" t="inlineStr"><is><t>Total</t></is></c></row>
        <row r="2"><c r="A2" t="inlineStr"><is><t>Seoul</t></is></c><c r="B2"><v>99000</v></c></row>
      </sheetData></worksheet>`,
    });

    const dir = path.join(tmpDir, 'sheets');
    fs.mkdirSync(dir, { recursive: true });
    const xlsxPath = path.join(dir, 'ledger.xlsx');
    fs.writeFileSync(xlsxPath, xlsxBuf);

    // 1. Search -> 매출!B10 citation -> pass citation directly as cellRange
    const searchRes = searchFiles(dir, '72000');
    assert.equal(searchRes.matchedFiles, 1);
    const cellCiteM = searchRes.text.match(/(매출![A-Z]+\d+)/);
    assert.ok(cellCiteM, `Search must cite 매출!B10:\n${searchRes.text}`);
    assert.equal(cellCiteM[1], '매출!B10');

    const singleCell = readFileExcerpt(xlsxPath, '', 4800, { cellRange: cellCiteM[1] });
    assert.equal(singleCell.mode, 'xlsx-range');
    assert.equal(singleCell.sheet, '매출');
    assert.equal(singleCell.cellRange, 'B10');
    assert.equal(singleCell.matchedRows, 1);
    assert.equal(singleCell.truncated, false);
    assert.equal(singleCell.warning, undefined);
    assert.ok(singleCell.text.includes('[R10] B10=72000') && !singleCell.text.includes('C10='), singleCell.text);

    // 2. Quoted sheet name with space
    const quotedRes = readFileExcerpt(xlsxPath, '', 4800, { cellRange: "'Q1 Sales'!A1:B2" });
    assert.equal(quotedRes.sheet, 'Q1 Sales');
    assert.ok(quotedRes.text.includes('A1=Region') && quotedRes.text.includes('B2=99000'), quotedRes.text);

    // 3. Ambiguous multi-sheet error (no guessing)
    assert.throws(() => readFileExcerpt(xlsxPath, '', 4800, { cellRange: 'A1:B2' }), /Multiple sheets.*매출.*Q1 Sales/);

    // 4. Oversized single row (A20:D20) at strict maxChars=200 — must fit strictly <= 200 incl. guidance, advise narrowing columns, NEVER loop on R20
    const overSingle = readFileExcerpt(xlsxPath, '', 200, { sheet: '매출', cellRange: 'A20:D20' });
    assert.equal(overSingle.truncated, true);
    assert.equal(overSingle.oversizedRow, 20);
    assert.equal(overSingle.next, undefined, 'Oversized single row must NOT emit a looping next hint for R20');
    assert.ok(overSingle.text.length <= 200, `Output incl. guidance must stay <= maxChars (200), got ${overSingle.text.length}:\n${overSingle.text}`);
    assert.ok(overSingle.text.includes('narrow columns'), overSingle.text);

    // Oversized row followed by another row (A20:D21) at strict maxChars=200 — stays <= 200 and advances strictly past R20 to A21:D21
    const overWithMore = readFileExcerpt(xlsxPath, '', 200, { sheet: '매출', cellRange: 'A20:D21' });
    assert.equal(overWithMore.oversizedRow, 20);
    assert.deepEqual(overWithMore.next, { sheet: '매출', cellRange: 'A21:D21' });
    assert.ok(overWithMore.text.length <= 200, `Output incl. guidance+next must stay <= maxChars (200), got ${overWithMore.text.length}:\n${overWithMore.text}`);

    // 5. Confirmed-empty range vs. unverified range (xlsx-row-limit)
    const confirmedEmpty = readFileExcerpt(xlsxPath, '', 4800, { sheet: '매출', cellRange: 'A30:C35' });
    assert.equal(confirmedEmpty.empty, true);
    assert.equal(confirmedEmpty.truncated, false);
    assert.equal(confirmedEmpty.warning, undefined);
    assert.ok(confirmedEmpty.text.includes('(no non-empty cells in 매출!A30:C35)'), confirmedEmpty.text);

    const rowLimitedPast = readFileExcerpt(xlsxPath, '', 4800, { sheet: '매출', cellRange: 'A11:C13', maxXlsxRowsPerSheet: 3 });
    assert.equal(rowLimitedPast.empty, true);
    assert.equal(rowLimitedPast.truncated, true);
    assert.equal(rowLimitedPast.warning, 'xlsx-row-limit');
    assert.ok(rowLimitedPast.text.includes('could not be fully verified due to xlsx-row-limit'), rowLimitedPast.text);

    const rowLimitedInside = readFileExcerpt(xlsxPath, '', 4800, { sheet: '매출', cellRange: 'A7:C9', maxXlsxRowsPerSheet: 3 });
    assert.equal(rowLimitedInside.truncated, false);
    assert.equal(rowLimitedInside.warning, undefined);
    assert.ok(rowLimitedInside.text.includes('B8=51000') && rowLimitedInside.text.includes('B9=62000'), rowLimitedInside.text);

    // 6. Live MCP E2E: follow ONLY the `next:` continuation hint from 매출!A8:C12 and verify exact bounds
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: path.join(tmpDir, 'cp.json'), TRIM_STATS_FILE: path.join(tmpDir, 'stats.jsonl') },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const wait = (id) => new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const hit = responses.find((r) => r.id === id);
        if (hit) { clearInterval(iv); resolve(hit); }
        else if (Date.now() - t0 > 5000) { clearInterval(iv); reject(new Error(`Timeout id=${id}`)); }
      }, 15);
    });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } } });
      await wait(1);

      let nextArgs = { path: xlsxPath, sheet: '매출', cellRange: 'A8:C12', maxChars: 240 };
      let combinedChunks = '';
      let callId = 2;
      let hops = 0;
      while (nextArgs && hops < 10) {
        hops += 1;
        send({ jsonrpc: '2.0', id: callId, method: 'tools/call', params: { name: 'trim_read_excerpt', arguments: nextArgs } });
        const txt = (await wait(callId)).result.content[0].text;
        callId += 1;
        combinedChunks += '\n' + txt;
        const nextM = txt.match(/next:\s*sheet="([^"]+)",\s*cellRange="([^"]+)"/);
        if (nextM) {
          assert.equal(nextM[1], '매출', `Continuation must preserve sheet name:\n${txt}`);
          assert.ok(/^A\d+:C12$/.test(nextM[2]), `Continuation must preserve cols A:C and endRow 12, got ${nextM[2]}:\n${txt}`);
          nextArgs = { path: xlsxPath, sheet: nextM[1], cellRange: nextM[2], maxChars: 240 };
        } else {
          nextArgs = null;
        }
      }
      assert.ok(hops >= 2 && hops < 10, `Expected multi-hop bounded continuation, got hops=${hops}`);
      assert.ok(combinedChunks.includes('B8=51000') && combinedChunks.includes('B10=72000') && combinedChunks.includes('C10=2026-12-23') && combinedChunks.includes('B12=94000'), combinedChunks);
      assert.ok(!combinedChunks.includes('OUTSIDE_ROW_7'), 'Must not include row before A8');
      assert.ok(!combinedChunks.includes('OUTSIDE_ROW_13'), 'Must not leak row after C12');
      assert.ok(!combinedChunks.includes('OUTSIDE_COL_D'), 'Must not leak column D outside A:C');
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('install.js resolves Windows Claude Desktop v19+ Claude-Data, legacy MSIX Packages, and classic AppData paths safely', () => {
  const { resolveWindowsClaudeDesktopDir, getPlatformPaths } = require('./install');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-win-claude-paths-'));
  try {
    const fakeHome = path.join(tmpDir, 'home');
    const fakeAppData = path.join(fakeHome, 'AppData', 'Roaming');
    const fakeLocalAppData = path.join(fakeHome, 'AppData', 'Local');

    // 1. Classic fallback when neither Claude-Data nor Packages exists
    const classic = resolveWindowsClaudeDesktopDir(fakeHome, fakeAppData, fakeLocalAppData);
    assert.equal(classic, path.join(fakeAppData, 'Claude'));

    // 2. Legacy MSIX Packages path picked when present
    const msixDir = path.join(fakeLocalAppData, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude');
    fs.mkdirSync(msixDir, { recursive: true });
    assert.equal(resolveWindowsClaudeDesktopDir(fakeHome, fakeAppData, fakeLocalAppData), msixDir);

    // 3. Claude Desktop v19+ Claude-Data path takes priority over legacy MSIX Packages
    const v19Dir = path.join(fakeLocalAppData, 'Claude-Data', 'claude_pzs8sxrjxfjjc');
    fs.mkdirSync(v19Dir, { recursive: true });
    fs.writeFileSync(path.join(v19Dir, 'claude_desktop_config.json'), '{"preferences":{}}\n', 'utf8');
    assert.equal(resolveWindowsClaudeDesktopDir(fakeHome, fakeAppData, fakeLocalAppData), v19Dir);

    // 4. getPlatformPaths isolates customHome from host LOCALAPPDATA
    const platMap = getPlatformPaths({
      homeDir: fakeHome,
      appDataDir: '',
      localAppDataDir: '',
      customHome: true,
      customAppData: false,
      platform: 'win32',
    });
    assert.equal(platMap['claude-desktop'].configPath, path.join(v19Dir, 'claude_desktop_config.json'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scripts/build-mcpb.js builds a valid MCPB v0.3 ZIP bundle with CRC32 and runnable server/mcp-server.js', async () => {
  const { buildMcpbBundle, crc32 } = require('./scripts/build-mcpb');
  const { readZipEntries } = require('./doc-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-mcpb-test-'));
  try {
    const outFile = path.join(tmpDir, 'trim-mcp.mcpb');
    const built = buildMcpbBundle(outFile);
    assert.ok(fs.existsSync(outFile) && built.bytes > 10000);
    const zipBuf = fs.readFileSync(outFile);
    const entries = readZipEntries(zipBuf);

    // Verify required MCPB v0.3 files and CRC-32 checksums
    for (const reqFile of ['manifest.json', 'icon.png', 'LICENSE', 'README.md', 'server/mcp-server.js', 'server/trim-core.js', 'server/doc-parser.js', 'server/profiles.js', 'server/ui/dashboard.html']) {
      assert.ok(entries.has(reqFile), `Bundle missing ${reqFile}`);
    }
    const iconBuf = entries.get('icon.png');
    assert.deepEqual([...iconBuf.subarray(0, 8)], [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], 'icon.png must be a valid PNG');

    const manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
    assert.equal(manifest.manifest_version, '0.3');
    assert.equal(manifest.name, 'trim-mcp');
    assert.equal(manifest.display_name, 'TRIM Token Saver');
    assert.equal(manifest.author.name, 'jihun18');
    assert.equal(manifest.icon, 'icon.png');
    assert.equal(manifest.server.type, 'node');
    assert.equal(manifest.server.entry_point, 'server/mcp-server.js');
    assert.equal(manifest.tools.length, 6);

    // Verify IEEE 802.3 CRC-32 standard check vector ("123456789" -> 0xCBF43926)
    assert.equal(crc32(Buffer.from('123456789', 'ascii')), 0xCBF43926);

    // Unpack bundle into isolated directory and boot server/mcp-server.js standalone over MCP stdio
    const unpackedDir = path.join(tmpDir, 'unpacked');
    for (const [relPath, buf] of entries.entries()) {
      const dst = path.join(unpackedDir, relPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, buf);
    }
    const child = spawn(process.execPath, [path.join(unpackedDir, manifest.server.entry_point), '--profile', 'claude'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TRIM_CHECKPOINT_FILE: path.join(tmpDir, 'cp.json'), TRIM_STATS_FILE: path.join(tmpDir, 'stats.jsonl') },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const wait = (id) => new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const hit = responses.find((r) => r.id === id);
        if (hit) { clearInterval(iv); resolve(hit); }
        else if (Date.now() - t0 > 5000) { clearInterval(iv); reject(new Error(`Timeout id=${id}`)); }
      }, 15);
    });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1.0' } } });
      const init = await wait(1);
      assert.equal(init.result.serverInfo.name, 'trim-mcp');
      assert.equal(init.result.serverInfo.version, manifest.version);

      send({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'ui://trim/dashboard.html' } });
      const uiRes = await wait(2);
      assert.ok(uiRes.result.contents[0].text.includes('TRIM Token Saver'), 'Unpacked .mcpb must serve dashboard.html');
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('searchFiles strictly enforces maxChars (including first block, warnings, and tree mode) and flags truncated', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-search-cap-'));
  try {
    const longLines = [];
    for (let i = 1; i <= 15; i++) {
      longLines.push(`Line ${i}: alphaKeyword ${'detail-segment-'.repeat(12)} end-${i}`);
    }
    fs.writeFileSync(path.join(tmpDir, 'notes.txt'), longLines.join('\n'), 'utf8');

    // 1) Single plain text file with tight maxChars=200 must stay <= 200 and mark truncated
    const res1 = searchFiles(tmpDir, 'alphaKeyword', { maxChars: 200 });
    assert.ok(res1.text.length <= 200, `Expected <= 200 chars, got ${res1.text.length}: ${res1.text}`);
    assert.equal(res1.truncated, true);
    assert.equal(res1.outputTruncated, true);
    assert.equal(res1.scanTruncated, false);
    assert.ok(res1.text.includes('notes.txt'));

    // 2) Add an image-only PPTX that triggers partial-document warnings + verify budget still <= 200
    const { buildStandardZip } = require('./scripts/build-mcpb');
    const imgOnlyPptx = buildStandardZip([
      { name: 'ppt/presentation.xml', data: Buffer.from('<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>', 'utf8') },
      { name: 'ppt/_rels/presentation.xml.rels', data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>', 'utf8') },
      { name: 'ppt/slides/slide1.xml', data: Buffer.from('<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:pic/></p:spTree></p:cSld></p:sld>', 'utf8') },
    ]);
    fs.writeFileSync(path.join(tmpDir, 'diagram.pptx'), imgOnlyPptx);
    const res2 = searchFiles(tmpDir, 'alphaKeyword', { maxChars: 200 });
    assert.ok(res2.text.length <= 200, `Expected <= 200 chars with doc warning, got ${res2.text.length}: ${res2.text}`);
    assert.equal(res2.truncated, true);
    assert.equal(res2.outputTruncated, true);
    assert.equal(res2.hasDocumentWarnings, true);
    assert.ok(res2.text.includes('PARTIAL'), `Expected compact warning notice inside cap: ${res2.text}`);

    // 2b) When body + full detailed warning ALREADY fit within maxChars=200 (e.g. no-match + image-only PPTX),
    //     do NOT prematurely compact the warning — preserve the reason and slide number.
    const res2b = searchFiles(tmpDir, 'nonexistentTermXYZ', { maxChars: 200 });
    assert.ok(res2b.text.length <= 200, `Expected <= 200 chars, got ${res2b.text.length}: ${res2b.text}`);
    assert.equal(res2b.truncated, false);
    assert.equal(res2b.outputTruncated, false);
    assert.equal(res2b.hasDocumentWarnings, true);
    assert.ok(
      res2b.text.includes('pptx-image-only-slides:slides=1'),
      `Expected full warning reason & slide number preserved when <= 200 chars: ${res2b.text}`
    );

    // 3) Tree mode with many files and tight maxChars=150 must stay <= 150 and mark truncated
    for (let i = 1; i <= 20; i++) {
      fs.writeFileSync(path.join(tmpDir, `extra-file-${String(i).padStart(2, '0')}.txt`), 'hello', 'utf8');
    }
    const res3 = searchFiles(tmpDir, '', { mode: 'tree', maxChars: 150 });
    assert.ok(res3.text.length <= 150, `Expected tree <= 150 chars, got ${res3.text.length}: ${res3.text}`);
    assert.equal(res3.truncated, true);
    assert.equal(res3.outputTruncated, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('XLSX 1900 date system distinguishes serial 59 (1900-02-28), serial 60 (1900-02-29), and serial 61 (1900-03-01)', () => {
  const { buildStandardZip } = require('./scripts/build-mcpb');
  const { extractDocumentText } = require('./doc-parser');

  const sheetXml =
    '<worksheet><sheetData>' +
    '<row r="1"><c r="A1" t="inlineStr"><is><t>Serial</t></is></c><c r="B1" t="inlineStr"><is><t>Date</t></is></c></row>' +
    '<row r="2"><c r="A2"><v>59</v></c><c r="B2" s="1"><v>59</v></c></row>' +
    '<row r="3"><c r="A3"><v>60</v></c><c r="B3" s="1"><v>60</v></c></row>' +
    '<row r="4"><c r="A4"><v>60.5</v></c><c r="B4" s="2"><v>60.5</v></c></row>' +
    '<row r="5"><c r="A5"><v>61</v></c><c r="B5" s="1"><v>61</v></c></row>' +
    '</sheetData></worksheet>';

  const stylesXml =
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/><xf numFmtId="22" applyNumberFormat="1"/></cellXfs>' +
    '</styleSheet>';

  const xlsxBuf = buildStandardZip([
    {
      name: 'xl/workbook.xml',
      data: Buffer.from('<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Dates" sheetId="1" r:id="rId1"/></sheets></workbook>', 'utf8'),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>', 'utf8'),
    },
    { name: 'xl/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml, 'utf8') },
  ]);

  const parsed = extractDocumentText(xlsxBuf, 'dates-1900.xlsx', { maxChars: 0 });
  assert.ok(parsed.text.includes('A2=59\tB2=1900-02-28'), `Expected serial 59 -> 1900-02-28:\n${parsed.text}`);
  assert.ok(parsed.text.includes('A3=60\tB3=1900-02-29'), `Expected serial 60 -> 1900-02-29:\n${parsed.text}`);
  assert.ok(parsed.text.includes('A4=60.5\tB4=1900-02-29 12:00:00'), `Expected serial 60.5 -> 1900-02-29 12:00:00:\n${parsed.text}`);
  assert.ok(parsed.text.includes('A5=61\tB5=1900-03-01'), `Expected serial 61 -> 1900-03-01:\n${parsed.text}`);
});

test('pytest summary includes verbatim ANSI-stripped > and E failure lines (indentation & trailing spaces preserved) with refId fallback', () => {
  const { buildBenchmarkLargePytestLog } = require('./scripts/benchmark');
  const raw = buildBenchmarkLargePytestLog();
  const res = compressLogText(raw);
  assert.equal(res.mode, 'cli-pytest');
  assert.equal(res.partialParse, false);
  assert.equal(res.verbatimFailureLinesIncluded, 2);
  assert.ok(res.refId, 'expected refId for raw log recovery');

  // 1) Default (<=5 failures): exact `>` and `E` lines with preserved indentation and external raw line numbers
  assert.ok(
    res.text.includes('[verbatim raw L1722-L1723, ANSI-stripped, indentation & trailing spaces preserved]:\n>       assert result == 4\nE       assert 5.0 == 4'),
    `Expected verbatim L1722-L1723 block for test_divide_zero:\n${res.text}`
  );
  assert.ok(res.text.includes('use refId only for full multi-frame traceback or surrounding context'), res.text);

  // 2) Multi-frame failure includes deepest verbatim `>`/`E` block AND full multi-frame refId span
  const multiM = res.text.match(/test_expired_jwt[^\n]*\[traceback raw L(\d+)-L(\d+)\]/);
  assert.ok(multiM, `Expected full traceback span for test_expired_jwt:\n${res.text}`);
  assert.ok(
    res.text.includes("[verbatim raw L1740-L1741, ANSI-stripped, indentation & trailing spaces preserved]:\n>           raise ValueError('Token expired at 2026-01-01')\nE           ValueError: Token expired at 2026-01-01"),
    res.text
  );
  const fullTb = readCachedLogRange(res.refId, Number(multiM[1]), Number(multiM[2]));
  assert.ok(fullTb.text.includes('verify_token(token)') && fullTb.text.includes('decode_claims(token)') && fullTb.text.includes('jwt_validator.py:92'), fullTb.text);

  // 3) Trailing spaces are preserved verbatim on `>` and `E` lines
  const trailingLog = [
    '============================= test session starts ==============================',
    '=================================== FAILURES ===================================',
    '_______________________________ test_whitespace ________________________________',
    '',
    '    def test_whitespace():',
    '>       assert msg == "ok"   ',
    'E       AssertionError: trailing   ',
    '',
    'tests/test_ws.py:6: AssertionError',
    '=========================== short test summary info ============================',
    'FAILED tests/test_ws.py::test_whitespace - AssertionError: trailing',
    '============================== 1 failed in 0.05s ===============================',
  ].join('\n');
  const wsRes = compressLogText(trailingLog);
  assert.ok(
    wsRes.text.includes('\n>       assert msg == "ok"   \nE       AssertionError: trailing   \n'),
    `Expected preserved indentation and trailing spaces:\n${JSON.stringify(wsRes.text)}`
  );

  // 4) includeFailureLines: false falls back to compact failing line preview
  const noVerb = compressLogText(raw, 80, { includeFailureLines: false });
  assert.equal(noVerb.verbatimFailureLinesIncluded, 0);
  assert.ok(noVerb.text.includes('failing line preview (raw L1722): > assert result == 4'), noVerb.text);
  assert.ok(!noVerb.text.includes('[verbatim raw'), noVerb.text);

  // 5) Oversized >1200-char failure block safely falls back to capped failing line preview + refId
  const longExpr = 'assert ' + 'x'.repeat(1300) + ' == 1';
  const longPytest = [
    '============================= test session starts ==============================',
    '=================================== FAILURES ===================================',
    '________________________________ test_long_line ________________________________',
    '',
    '    def test_long_line():',
    `>       ${longExpr}`,
    'E       AssertionError',
    '',
    'tests/test_long.py:5: AssertionError',
    '=========================== short test summary info ============================',
    'FAILED tests/test_long.py::test_long_line - AssertionError',
    '============================== 1 failed in 0.10s ===============================',
  ].join('\n');
  const longRes = compressLogText(longPytest);
  assert.equal(longRes.verbatimFailureLinesIncluded, 0);
  const capM = longRes.text.match(/failing line preview \(raw L6\): > ([^\n]+?) \[traceback raw/);
  assert.ok(capM, `Expected capped failing line preview at raw L6:\n${longRes.text}`);
  assert.ok(capM[1].length <= 160 && capM[1].endsWith('...'), `Expected <=160 chars ending in ..., got len=${capM[1].length}`);
});

test('pytest opt-in includeTracebacks returns full verbatim tracebacks within 4000-char budget and falls back to refId when exceeded', () => {
  const { buildBenchmarkLargePytestLog } = require('./scripts/benchmark');
  const raw = buildBenchmarkLargePytestLog();

  // 1) Default (opt-in off): does not include full tracebacks
  const defRes = compressLogText(raw);
  assert.equal(defRes.verbatimTracebacksIncluded, 0);
  assert.ok(!defRes.text.includes('[verbatim full traceback'), defRes.text);

  // 2) includeTracebacks: true returns full multi-frame traceback verbatim on first call
  const tbRes = compressLogText(raw, 80, { includeTracebacks: true });
  assert.equal(tbRes.verbatimTracebacksIncluded, 3);
  assert.ok(tbRes.text.includes('[verbatim full traceback, raw L1726-L1743, ANSI-stripped, indentation & trailing spaces preserved]:'), tbRes.text);
  assert.ok(tbRes.text.includes('verify_token(token)') && tbRes.text.includes('decode_claims(token)') && tbRes.text.includes('src/auth/jwt_validator.py:92: ValueError'), tbRes.text);
  assert.ok(tbRes.text.includes('no refId re-read needed for included spans'), tbRes.text);

  // 3) Oversized traceback (>4000 chars) falls back cleanly to refId without dropping sibling failures
  const bigLines = [
    '============================= test session starts ==============================',
    '=================================== FAILURES ===================================',
    '_______________________________ test_huge_tb ___________________________________',
    '',
    '    def test_huge_tb():',
  ];
  for (let i = 0; i < 60; i++) {
    bigLines.push(`        frame_${i} = "${'a'.repeat(80)}"`);
  }
  bigLines.push(
    '>       assert False',
    'E       AssertionError',
    '',
    'tests/test_big.py:65: AssertionError',
    '_______________________________ test_small_sibling _____________________________',
    '',
    '    def test_small_sibling():',
    '>       assert 1 == 2',
    'E       assert 1 == 2',
    '',
    'tests/test_big.py:70: AssertionError',
    '=========================== short test summary info ============================',
    'FAILED tests/test_big.py::test_huge_tb - AssertionError',
    'FAILED tests/test_big.py::test_small_sibling - assert 1 == 2',
    '============================== 2 failed in 0.20s ==============================='
  );
  const bigRes = compressLogText(bigLines.join('\n'), 80, { includeTracebacks: true });
  assert.equal(bigRes.verbatimTracebacksIncluded, 1, 'Huge traceback should be skipped while small sibling fits');
  assert.ok(bigRes.text.includes('test_huge_tb') && bigRes.text.includes('test_small_sibling'), bigRes.text);
  assert.ok(bigRes.text.includes('exceeded 4000-char/line budget; use refId'), bigRes.text);
  const hugeSpanM = bigRes.text.match(/test_huge_tb[^\n]*\[traceback raw L(\d+)-L(\d+)\]/);
  assert.ok(hugeSpanM, `Expected traceback raw span for oversized test_huge_tb:\n${bigRes.text}`);
  const hugeRecovered = readCachedLogRange(bigRes.refId, Number(hugeSpanM[1]), Number(hugeSpanM[2]));
  assert.ok(hugeRecovered.text.includes('frame_0 =') && hugeRecovered.text.includes('frame_59 ='), hugeRecovered.text);
});

test('dashboard factual metrics: excludes estimated search/checkpoint baselines from measured totals, includes refId re-reads in response total, and never fabricates legacy coords', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-dash-factual-'));
  const statsPath = path.join(tmpDir, 'stats.jsonl');
  const cpPath = path.join(tmpDir, 'checkpoints.json');
  try {
    // 1) Legacy row with NO coord, NO fileFormat, NO warningFlagged
    fs.writeFileSync(
      statsPath,
      JSON.stringify({
        ts: Date.now() - 50000,
        tool: 'trim_read_excerpt',
        profile: 'claude',
        target: 'legacy-notes.txt (excerpt)',
        originalChars: 4000,
        outputChars: 500,
        savedChars: 3500,
        savedTokens: 1225,
        savedPct: 88,
        cached: false,
        estimated: false,
      }) + '\n',
      'utf8'
    );

    // 2) Measured log compression (339 chars) + refId raw re-read (765 chars) on 7,008-char log
    recordTrimStat({
      tool: 'trim_compress_log',
      profile: 'chatgpt',
      target: 'pytest-ci.log (pytest)',
      opId: 'log:ref99',
      originalChars: 7008,
      outputChars: 339,
      savedPct: 95,
      estimated: false,
      fidelity: 'recoverable',
    }, statsPath);
    recordTrimStat({
      tool: 'trim_compress_log',
      profile: 'chatgpt',
      target: 'raw:ref99',
      opId: 'log:ref99',
      coord: 'L138-L145',
      followUp: true,
      originalChars: 7008,
      outputChars: 765,
      savedPct: 0,
      cached: true,
      estimated: false,
      fidelity: 'raw-recovery',
    }, statsPath);

    // 3) PDF p.23 read + p.30 scan warning on same file op
    recordTrimStat({
      tool: 'trim_read_excerpt',
      profile: 'claude',
      target: 'policy.pdf (page)',
      opId: 'file:pdf1:50000',
      coord: 'p.23',
      fileFormat: 'pdf',
      originalChars: 50000,
      outputChars: 800,
      savedPct: 98,
      estimated: false,
      fidelity: 'verbatim',
    }, statsPath);
    recordTrimStat({
      tool: 'trim_read_excerpt',
      profile: 'claude',
      target: 'policy.pdf (page)',
      opId: 'file:pdf1:50000',
      coord: 'p.30',
      fileFormat: 'pdf',
      originalChars: 50000,
      outputChars: 120,
      savedPct: 0,
      estimated: false,
      fidelity: 'partial-warning',
      warningFlagged: true,
      warningDetail: 'pdf-no-text-layer-ocr-needed:pages=30',
    }, statsPath);

    // 4) Excel Sales!A140:D145 read
    recordTrimStat({
      tool: 'trim_read_excerpt',
      profile: 'chatgpt',
      target: 'q4.xlsx (xlsx-range)',
      opId: 'file:xlsx1:10000',
      coord: 'Sales!A140:D145',
      fileFormat: 'xlsx',
      originalChars: 10000,
      outputChars: 288,
      savedPct: 97,
      estimated: false,
      fidelity: 'verbatim',
    }, statsPath);

    // 5) Estimated search & checkpoint calls (must NEVER enter measuredOriginalChars/measuredOutputChars)
    recordTrimStat({
      tool: 'trim_search_files',
      profile: 'chatgpt',
      target: 'workspace',
      originalChars: 18000,
      outputChars: 420,
      savedPct: 98,
      estimated: true,
    }, statsPath);
    recordTrimStat({
      tool: 'trim_checkpoint',
      profile: 'claude',
      target: 'save:cp1',
      originalChars: 12000,
      outputChars: 250,
      savedPct: 98,
      estimated: true,
    }, statsPath);

    const stats = getTrimStats({ statsPath, checkpointPath: cpPath });

    // Measured totals MUST include only legacy(4000->500) + log(7008->339+765) + pdf(50000->800+120) + xlsx(10000->288)
    assert.equal(stats.measuredOriginalChars, 4000 + 7008 + 50000 + 10000);
    assert.equal(stats.measuredOutputChars, 500 + 339 + 765 + 800 + 120 + 288);
    assert.equal(stats.nonMeasuredOutputChars, 420 + 250);
    assert.equal(stats.totalOutputChars, stats.measuredOutputChars + stats.nonMeasuredOutputChars);
    assert.equal(stats.measuredOps, 4);
    assert.equal(stats.qualityGuardrail.rawRecoveries, 1);
    assert.equal(stats.qualityGuardrail.warningsSurfaced, 1);

    // Verify recentOps factual details
    const logOp = stats.recentOps.find((o) => o.tool === 'trim_compress_log');
    assert.ok(logOp);
    assert.equal(logOp.originalChars, 7008);
    assert.equal(logOp.summaryOutputChars, 339);
    assert.equal(logOp.followUpOutputChars, 765);
    assert.equal(logOp.outputChars, 1104);
    assert.equal(logOp.responseRatioPct, 16);
    assert.deepEqual(logOp.followUpCoords, ['L138-L145']);

    const pdfOp = stats.recentOps.find((o) => o.fileFormat === 'pdf');
    assert.ok(pdfOp);
    assert.deepEqual(pdfOp.readCoords, ['p.23']);
    assert.equal(pdfOp.warnings.length, 1);
    assert.equal(pdfOp.warnings[0].detail, 'pdf-no-text-layer-ocr-needed:pages=30');

    const xlsxOp = stats.recentOps.find((o) => o.fileFormat === 'xlsx');
    assert.ok(xlsxOp);
    assert.deepEqual(xlsxOp.readCoords, ['Sales!A140:D145']);

    // Search & checkpoint ops must expose originalChars=0 and responseRatioPct=null (no fabricated baselines)
    const searchOp = stats.recentOps.find((o) => o.tool === 'trim_search_files');
    const cpOp = stats.recentOps.find((o) => o.tool === 'trim_checkpoint');
    assert.equal(searchOp.originalChars, 0);
    assert.equal(searchOp.responseRatioPct, null);
    assert.equal(cpOp.originalChars, 0);
    assert.equal(cpOp.responseRatioPct, null);

    // Legacy row must NOT have fabricated coords, format, or warnings
    const legacyOp = stats.recentOps.find((o) => o.target === 'legacy-notes.txt');
    assert.ok(legacyOp);
    assert.deepEqual(legacyOp.readCoords, []);
    assert.deepEqual(legacyOp.followUpCoords, []);
    assert.deepEqual(legacyOp.warnings, []);
    assert.equal(legacyOp.fileFormat, undefined);

    // Dashboard HTML must NOT contain removed hero/conversion labels
    const html = fs.readFileSync(path.join(__dirname, 'ui', 'dashboard.html'), 'utf8');
    for (const forbidden of ['절감 토큰', '순절감률', '200K 대화창', 'A4 약', '200K chats', 'A4 pages', '자동 도구 호출', 'Auto Tool Calls']) {
      assert.ok(!html.includes(forbidden), `dashboard.html must not contain removed metric label: ${forbidden}`);
    }

    // 6) recentOps must sort by last activity timestamp descending (A compress -> B compress -> A refId puts A first)
    const orderStatsPath = path.join(tmpDir, 'order-stats.jsonl');
    const t0 = Date.now() - 10000;
    const orderRows = [
      { ts: t0, tool: 'trim_compress_log', profile: 'chatgpt', target: 'log-A.log (pytest)', opId: 'log:A', originalChars: 5000, outputChars: 300, savedPct: 94, estimated: false, fidelity: 'recoverable' },
      { ts: t0 + 1000, tool: 'trim_compress_log', profile: 'chatgpt', target: 'log-B.log (pytest)', opId: 'log:B', originalChars: 6000, outputChars: 320, savedPct: 95, estimated: false, fidelity: 'recoverable' },
      { ts: t0 + 2000, tool: 'trim_compress_log', profile: 'chatgpt', target: 'raw:A', opId: 'log:A', coord: 'L10-L20', followUp: true, originalChars: 5000, outputChars: 400, savedPct: 0, cached: true, estimated: false, fidelity: 'raw-recovery' },
    ];
    fs.writeFileSync(orderStatsPath, orderRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const orderStats = getTrimStats({ statsPath: orderStatsPath, checkpointPath: cpPath });
    assert.equal(orderStats.recentOps[0].target, 'log-A.log (pytest)', 'A must appear first after follow-up refId re-read');
    assert.equal(orderStats.recentOps[1].target, 'log-B.log (pytest)', 'B must appear second');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
