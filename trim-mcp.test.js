'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  selectRelevantExcerpt,
  compressLogText,
  evaluateBudget,
} = require('./trim-core');

test('selectRelevantExcerpt returns full text when within maxChars', () => {
  const shortText = 'Hello world\nThis is a short document.';
  const res = selectRelevantExcerpt(shortText, 'hello', 800);
  assert.equal(res.sliced, false);
  assert.equal(res.text, shortText);
  assert.equal(res.savedPct, 0);
});

test('selectRelevantExcerpt extracts query-relevant chunks and reduces size', () => {
  const filler = Array.from({ length: 40 }, (_, i) => `Paragraph ${i}: unrelated boilerplate text about weather and sports.`).join('\n\n');
  const target = 'CRITICAL AUTH BUG: OAuth2 refresh_token rotation fails with HTTP 401 when clock skew exceeds 60 seconds.';
  const fullText = `${filler}\n\n${target}\n\n${filler}`;

  const res = selectRelevantExcerpt(fullText, 'OAuth2 refresh_token HTTP 401 clock skew', 1500);
  assert.equal(res.sliced, true);
  assert.ok(res.text.includes('OAuth2 refresh_token'), 'excerpt should include matching target chunk');
  assert.ok(res.outputChars < res.originalChars, 'excerpt should be shorter than original');
  assert.ok(res.savedPct > 50, 'should save >50% characters');
});

test('compressLogText collapses repeated lines and keeps error context', () => {
  const lines = [
    'Starting build...',
    ...Array.from({ length: 30 }, () => 'INFO downloading dependency package-xyz'),
    'Step 2: compiling',
    'ERROR: Cannot find module "./missing-file"',
    '    at Object.<anonymous> (/app/index.js:12:5)',
    ...Array.from({ length: 40 }, (_, i) => `DEBUG trace line ${i}`),
    'Build failed with exit code 1',
  ];
  const raw = lines.join('\n');
  const res = compressLogText(raw, 30);

  assert.ok(res.outputLines < res.originalLines, 'compressed log should have fewer lines');
  assert.ok(res.text.includes('ERROR: Cannot find module'), 'error line must be preserved');
  assert.ok(res.text.includes('Build failed'), 'tail line must be preserved');
  assert.ok(res.savedPct > 20, 'should save >20%');
});

test('evaluateBudget classifies lite, standard, and pro prompts', () => {
  const lite = evaluateBudget('영어로 번역해줘: 안녕하세요');
  assert.equal(lite.recommendedTier, 'lite');
  assert.equal(lite.recommendedEffort, 'low');

  const pro = evaluateBudget(
    'Design a distributed multi-region architecture for our payment service, fix the deadlock, and refactor the migration plan step by step with failure recovery. ' + 'x'.repeat(250)
  );
  assert.equal(pro.recommendedTier, 'pro');
  assert.equal(pro.recommendedEffort, 'high');
  assert.ok(pro.guidance.includes('Plan-and-Budget'));
});

test('MCP stdio server handles initialize, tools/list, and tools/call end-to-end', async () => {
  const tmpFile = path.join(os.tmpdir(), `trim-mcp-test-${Date.now()}.txt`);
  const filler = 'Unrelated filler line about gardening and cooking.\n'.repeat(120);
  fs.writeFileSync(tmpFile, `${filler}\n\nTARGET_SECRET_TOKEN: trim_mcp_verified_ok\n\n${filler}`, 'utf8');

  const serverPath = path.join(__dirname, 'mcp-server.js');
  const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });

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
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    const initRes = await waitForId(1);
    assert.equal(initRes.result.serverInfo.name, 'trim-mcp');

    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listRes = await waitForId(2);
    const toolNames = listRes.result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ['trim_budget_check', 'trim_compress_log', 'trim_read_excerpt']);

    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'trim_read_excerpt',
        arguments: { path: tmpFile, query: 'TARGET_SECRET_TOKEN', maxChars: 1500 },
      },
    });
    const readRes = await waitForId(3);
    const readText = readRes.result.content[0].text;
    assert.ok(readText.includes('trim_mcp_verified_ok'), 'tool should return matching excerpt');

    send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'trim_compress_log',
        arguments: { text: 'INFO ok\n'.repeat(50) + 'ERROR boom\n', maxLines: 30 },
      },
    });
    const logRes = await waitForId(4);
    assert.ok(logRes.result.content[0].text.includes('ERROR boom'));

    send({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'trim_budget_check',
        arguments: { prompt: '영어로 번역해줘: 안녕', concise: true },
      },
    });
    const budgetRes = await waitForId(5);
    assert.ok(budgetRes.result.content[0].text.includes('"recommendedTier": "lite"'));
  } finally {
    child.kill();
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});
