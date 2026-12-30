#!/usr/bin/env node
'use strict';

/**
 * Cross-platform (Linux / macOS / Windows) end-to-end verification of a packed
 * `trim-mcp-*.tgz` npm tarball across 3 real installation paths using paths
 * containing spaces:
 *   1) Global install (`npm install -g --prefix "<dir with spaces>" <tgz>`) -> `trim-mcp` / `trim-mcp.cmd`
 *   2) Direct `npx --yes --package <tgz> trim-mcp`
 *   3) `trim-mcp-install --target auto` from the global prefix -> boot MCP server
 *      using the exact `command` + `args` recorded in `.claude.json` and `.codex/config.toml`
 *
 * Every MCP session verifies:
 *   - Strict JSON-RPC 2.0-only `stdout` (zero stray lines)
 *   - `initialize`, `tools/list` (6 model-visible + 3 app-only tools)
 *   - `trim_search_files`, `trim_read_excerpt(symbol)`
 *   - `trim_compress_log(filePath)` -> `trim_compress_log(refId)` verbatim raw recovery
 *   - `trim_dashboard` (`structuredContent` + instruction-file audit)
 *   - `resources/read` (`ui://trim/dashboard.html`)
 *
 * Usage:
 *   node scripts/verify-tarball.js [path/to/trim-mcp-x.y.z.tgz]
 */

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_DIR = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';
const NPM_CMD = IS_WIN ? 'npm.cmd' : 'npm';
const NPX_CMD = IS_WIN ? 'npx.cmd' : 'npx';

function quoteCmdArg(arg) {
  const s = String(arg);
  if (s === '' || /[\s&|<>^()%]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function spawnCrossPlatform(cmd, args, opts = {}) {
  if (IS_WIN && /\.(cmd|bat)$/i.test(cmd)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const cmdLine = `"${[quoteCmdArg(cmd), ...args.map(quoteCmdArg)].join(' ')}"`;
    return spawn(comspec, ['/d', '/s', '/c', cmdLine], {
      ...opts,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(cmd, args, opts);
}

function runSyncCrossPlatform(cmd, args, opts = {}) {
  let res;
  if (IS_WIN && /\.(cmd|bat)$/i.test(cmd)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const cmdLine = `"${[quoteCmdArg(cmd), ...args.map(quoteCmdArg)].join(' ')}"`;
    res = spawnSync(comspec, ['/d', '/s', '/c', cmdLine], {
      encoding: 'utf8',
      ...opts,
      windowsVerbatimArguments: true,
    });
  } else {
    res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  }
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `Command failed (exit ${res.status}): ${cmd} ${args.join(' ')}\nSTDOUT:\n${res.stdout || ''}\nSTDERR:\n${res.stderr || ''}`
    );
  }
  return res.stdout || '';
}

function buildCleanInstallEnv(fakeHome) {
  const env = {};
  const keepKeys = IS_WIN
    ? ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'COMSPEC', 'TEMP', 'TMP', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']
    : ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'];
  for (const k of keepKeys) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  env.HOME = fakeHome;
  env.USERPROFILE = fakeHome;
  if (IS_WIN) {
    env.APPDATA = path.join(fakeHome, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(fakeHome, 'AppData', 'Local');
  }
  return env;
}

function parseCodexTrimBlock(tomlText) {
  const start = tomlText.indexOf('[mcp_servers.trim]');
  assert.ok(start !== -1, `Expected [mcp_servers.trim] section in Codex config.toml:\n${tomlText}`);
  const rest = tomlText.slice(start + '[mcp_servers.trim]'.length);
  const nextSec = rest.search(/\r?\n\[/);
  const block = nextSec === -1 ? rest : rest.slice(0, nextSec);
  const cmdMatch = block.match(/^\s*command\s*=\s*("(?:\\.|[^"\\])*")/m);
  const argsMatch = block.match(/^\s*args\s*=\s*(\[[^\]]*\])/m);
  assert.ok(cmdMatch && argsMatch, `Could not parse command/args from Codex block:\n${block}`);
  return {
    command: JSON.parse(cmdMatch[1]),
    args: JSON.parse(argsMatch[1]),
  };
}

async function runMcpSessionCheck(label, cmd, args, cwd, env, testFiles, expectedVersion) {
  const child = spawnCrossPlatform(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  const invalidStdoutLines = [];
  const responses = new Map();
  let buf = '';

  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
  });

  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, '').trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        invalidStdoutLines.push(line);
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || parsed.jsonrpc !== '2.0') {
        invalidStdoutLines.push(line);
        continue;
      }
      if (parsed.id !== undefined) responses.set(parsed.id, parsed);
    }
  });

  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  const wait = (id, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        if (invalidStdoutLines.length > 0) {
          clearInterval(iv);
          reject(new Error(`[${label}] Non-JSON-RPC line on stdout: ${JSON.stringify(invalidStdoutLines[0])}`));
          return;
        }
        if (responses.has(id)) {
          clearInterval(iv);
          resolve(responses.get(id));
        } else if (Date.now() - t0 > timeoutMs) {
          clearInterval(iv);
          reject(new Error(`[${label}] Timeout waiting for RPC id=${id}\nSTDERR:\n${stderr}`));
        }
      }, 20);
    });

  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } },
    });
    const r1 = await wait(1);
    assert.equal(r1.result?.serverInfo?.name, 'trim-mcp', `[${label}] serverInfo.name mismatch`);
    assert.equal(r1.result?.serverInfo?.version, expectedVersion, `[${label}] serverInfo.version mismatch`);
    assert.ok(r1.result?.instructions?.includes('AUTOMATIC TOKEN SAVING'), `[${label}] missing initialize.instructions`);

    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const r2 = await wait(2);
    const allTools = r2.result?.tools || [];
    const modelTools = allTools.filter(
      (t) => !(t._meta && t._meta.ui && Array.isArray(t._meta.ui.visibility) && !t._meta.ui.visibility.includes('model'))
    );
    assert.equal(modelTools.length, 6, `[${label}] expected 6 model-visible tools, got ${modelTools.length}`);

    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'trim_search_files', arguments: { dir: testFiles.dir, query: 'calculateDiscount' } },
    });
    const r3 = await wait(3);
    assert.equal(r3.result?.isError, undefined, `[${label}] trim_search_files error: ${r3.result?.content?.[0]?.text}`);
    assert.ok(r3.result.content[0].text.includes('pricing.ts'), `[${label}] trim_search_files missed pricing.ts`);

    send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'trim_read_excerpt', arguments: { path: testFiles.tsFile, symbol: 'calculateDiscount' } },
    });
    const r4 = await wait(4);
    assert.equal(r4.result?.isError, undefined, `[${label}] trim_read_excerpt error: ${r4.result?.content?.[0]?.text}`);
    assert.ok(r4.result.content[0].text.includes('return price * 0.85'), `[${label}] symbol body missing`);

    send({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'trim_compress_log', arguments: { filePath: testFiles.logFile, maxLines: 20 } },
    });
    const r5 = await wait(5);
    assert.equal(r5.result?.isError, undefined, `[${label}] trim_compress_log(filePath) error: ${r5.result?.content?.[0]?.text}`);
    const logOut = r5.result.content[0].text;
    const refMatch = logOut.match(/refId=(log-\d+-[0-9a-f]+)/);
    assert.ok(refMatch, `[${label}] expected refId in log output:\n${logOut}`);

    send({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'trim_compress_log', arguments: { refId: refMatch[1], startLine: 118, endLine: 122 } },
    });
    const r6 = await wait(6);
    assert.equal(r6.result?.isError, undefined, `[${label}] trim_compress_log(refId) error: ${r6.result?.content?.[0]?.text}`);
    assert.ok(
      r6.result.content[0].text.includes('ERROR: payment gateway timeout at checkout.ts:88'),
      `[${label}] refId raw recovery missed exact error line`
    );

    send({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'trim_dashboard', arguments: { dir: testFiles.dir } },
    });
    const r7 = await wait(7);
    assert.equal(r7.result?.isError, undefined, `[${label}] trim_dashboard error: ${r7.result?.content?.[0]?.text}`);
    const sc = r7.result.structuredContent;
    assert.equal(sc?.version, expectedVersion, `[${label}] dashboard version mismatch`);
    const calls = sc?.stats?.totalCalls ?? sc?.totalCalls ?? 0;
    assert.ok(calls >= 3, `[${label}] expected >= 3 recorded calls, got ${calls}`);
    assert.ok((sc?.instructionAudit?.files?.length || 0) >= 1, `[${label}] expected AGENTS.md in instruction audit`);

    send({
      jsonrpc: '2.0',
      id: 8,
      method: 'resources/read',
      params: { uri: 'ui://trim/dashboard.html' },
    });
    const r8 = await wait(8);
    const html = r8.result?.contents?.[0]?.text || '';
    assert.ok(html.includes(`v${expectedVersion}`), `[${label}] dashboard HTML missing v${expectedVersion}`);
    assert.ok(html.includes('grid-template-columns: 168px'), `[${label}] dashboard HTML missing 168px compare-row fix`);
    assert.equal(invalidStdoutLines.length, 0, `[${label}] stdout contained non-JSON-RPC lines`);

    return {
      label,
      ok: true,
      profile: r1.result.serverInfo.profile,
      modelTools: modelTools.length,
      totalTools: allTools.length,
      dashboardCalls: calls,
      dashboardHtmlBytes: Buffer.byteLength(html, 'utf8'),
      stdoutPureJsonRpc: true,
    };
  } finally {
    try {
      child.kill();
    } catch {}
  }
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'));
  const expectedVersion = pkg.version;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-tarball-verify-'));
  const globalPrefix = path.join(tmp, 'trim global prefix');
  const workDir = path.join(tmp, 'sample project dir');
  const fakeHome = path.join(tmp, 'fake user home');
  const npxCache = path.join(tmp, 'npx cache dir');

  fs.mkdirSync(globalPrefix, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(npxCache, { recursive: true });

  try {
    let tgzPath = process.argv[2] ? path.resolve(process.argv[2]) : '';
    if (!tgzPath) {
      const packDir = path.join(tmp, 'pack dir');
      fs.mkdirSync(packDir, { recursive: true });
      const packJsonRaw = runSyncCrossPlatform(NPM_CMD, ['pack', '--json', '--pack-destination', packDir], { cwd: REPO_DIR });
      const parsed = JSON.parse(packJsonRaw);
      const info = Array.isArray(parsed) ? parsed[0] : (parsed['trim-mcp'] || Object.values(parsed)[0]);
      tgzPath = path.join(packDir, info.filename);
    }
    assert.ok(fs.existsSync(tgzPath), `Tarball not found: ${tgzPath}`);

    // Create sample project files inside a directory with spaces
    const tsLines = ['// pricing module'];
    for (let i = 1; i <= 120; i++) tsLines.push(`export const k${i} = ${i};`);
    tsLines.push('export function calculateDiscount(price: number): number {', '  return price * 0.85;', '}');
    for (let i = 121; i <= 250; i++) tsLines.push(`export const m${i} = ${i};`);
    const tsFile = path.join(workDir, 'pricing.ts');
    fs.writeFileSync(tsFile, tsLines.join('\n'), 'utf8');

    const logLines = Array.from({ length: 120 }, (_, i) => `INFO step ${i + 1} ok`);
    logLines.push('ERROR: payment gateway timeout at checkout.ts:88');
    const logFile = path.join(workDir, 'app.log');
    fs.writeFileSync(logFile, logLines.join('\n'), 'utf8');
    fs.writeFileSync(path.join(workDir, 'AGENTS.md'), '# Sample project rules\n', 'utf8');

    const testFiles = { dir: workDir, tsFile, logFile };

    // 1. Global install into prefix with spaces -> execute trim-mcp / trim-mcp.cmd
    runSyncCrossPlatform(NPM_CMD, ['install', '-g', '--prefix', globalPrefix, '--no-audit', '--no-fund', tgzPath]);
    const globalBin = IS_WIN ? path.join(globalPrefix, 'trim-mcp.cmd') : path.join(globalPrefix, 'bin', 'trim-mcp');
    const globalInstallBin = IS_WIN
      ? path.join(globalPrefix, 'trim-mcp-install.cmd')
      : path.join(globalPrefix, 'bin', 'trim-mcp-install');
    assert.ok(fs.existsSync(globalBin), `Global bin missing: ${globalBin}`);
    assert.ok(fs.existsSync(globalInstallBin), `Global installer bin missing: ${globalInstallBin}`);

    const pkgRoot = IS_WIN
      ? path.join(globalPrefix, 'node_modules', 'trim-mcp')
      : path.join(globalPrefix, 'lib', 'node_modules', 'trim-mcp');
    assert.ok(fs.existsSync(path.join(pkgRoot, 'LICENSE')), 'Installed npm package missing LICENSE');
    assert.ok(fs.existsSync(path.join(pkgRoot, 'ui', 'dashboard.html')), 'Installed npm package missing ui/dashboard.html');
    assert.ok(!fs.existsSync(path.join(pkgRoot, 'assets', 'dashboard-preview.png')), 'Preview PNG should be excluded from npm package');

    const globalRes = await runMcpSessionCheck(
      'global-bin',
      globalBin,
      ['--profile', 'chatgpt', '--root', workDir],
      workDir,
      { ...process.env, TRIM_STATS_FILE: path.join(tmp, 'stats-global.jsonl') },
      testFiles,
      expectedVersion
    );

    // 2. Direct npx execution against the tarball
    const npxRes = await runMcpSessionCheck(
      'npx-package',
      NPX_CMD,
      ['--yes', '--package', tgzPath, 'trim-mcp', '--profile', 'claude', '--root', workDir],
      workDir,
      { ...process.env, npm_config_cache: npxCache, TRIM_STATS_FILE: path.join(tmp, 'stats-npx.jsonl') },
      testFiles,
      expectedVersion
    );

    // 3. Run trim-mcp-install from the global prefix into a clean fake HOME (with spaces)
    //    and boot the exact command + args recorded in `.claude.json` and `.codex/config.toml`
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'config', 'plugins'), { recursive: true });
    const cleanEnv = buildCleanInstallEnv(fakeHome);
    runSyncCrossPlatform(globalInstallBin, ['--target', 'auto'], { env: cleanEnv });

    const claudeJson = JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude.json'), 'utf8'));
    const claudeEntry = claudeJson.mcpServers?.trim;
    assert.ok(claudeEntry && claudeEntry.command && Array.isArray(claudeEntry.args), 'Missing trim entry in .claude.json');
    assert.ok(!claudeEntry.args.join(' ').includes('_npx'), '.claude.json must not reference transient _npx cache');
    assert.ok(claudeEntry.args[0].includes('trim global prefix'), 'Expected installed space-containing prefix in .claude.json');

    const codexToml = fs.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8');
    const codexEntry = parseCodexTrimBlock(codexToml);
    assert.ok(!codexEntry.args.join(' ').includes('_npx'), '.codex/config.toml must not reference transient _npx cache');
    assert.ok(codexEntry.args[0].includes('trim global prefix'), 'Expected installed space-containing prefix in .codex/config.toml');

    assert.ok(
      fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'trim-mcp', 'mcp-server.js')),
      'Antigravity plugin directory missing mcp-server.js'
    );

    const claudeCfgRes = await runMcpSessionCheck(
      'installer-claude-config',
      claudeEntry.command,
      [...claudeEntry.args, '--root', workDir],
      workDir,
      { ...process.env, TRIM_STATS_FILE: path.join(tmp, 'stats-claude-cfg.jsonl') },
      testFiles,
      expectedVersion
    );

    const codexCfgRes = await runMcpSessionCheck(
      'installer-codex-config',
      codexEntry.command,
      [...codexEntry.args, '--root', workDir],
      workDir,
      { ...process.env, TRIM_STATS_FILE: path.join(tmp, 'stats-codex-cfg.jsonl') },
      testFiles,
      expectedVersion
    );

    console.log(
      JSON.stringify(
        {
          platform: process.platform,
          nodeVersion: process.version,
          tarball: path.basename(tgzPath),
          version: expectedVersion,
          pathsWithSpaces: true,
          checks: [globalRes, npxRes, claudeCfgRes, codexCfgRes],
        },
        null,
        2
      )
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
