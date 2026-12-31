#!/usr/bin/env node
'use strict';

/**
 * Live Real-API A/B Token Benchmark for OpenAI Codex CLI & Google Antigravity CLI (agy).
 *
 * Compares real provider-reported API token usage on identical natural-language prompts
 * (ZERO tool names mentioned):
 *   A (Baseline): Clean environment with TRIM disabled
 *   B (TRIM):     Same environment with trim-mcp + rules/AGENTS.md enabled
 *
 * Usage:
 *   node scripts/live-ab-bench.js [--host codex|agy|all] [--tasks pdf,xlsx,log,log-large-quote,log-large-tb] [--runs 1]
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const {
  buildBenchmarkPdf,
  buildBenchmarkPytestLog,
  buildBenchmarkLargePytestLog,
  buildBenchmarkXlsx,
} = require('./benchmark');

const REPO_DIR = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';

function quoteCmdArg(arg) {
  const s = String(arg);
  if (s === '' || /[\s&|<>^()%]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function resolveBin(name) {
  const check = IS_WIN
    ? spawnSync('where.exe', [name], { encoding: 'utf8' })
    : spawnSync('which', [name], { encoding: 'utf8' });
  if (check.status !== 0) return null;
  const lines = (check.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (IS_WIN) {
    const preferred = lines.find((l) => /\.(cmd|exe|bat)$/i.test(l));
    return preferred || lines[0] || null;
  }
  return lines[0] || null;
}

function runProcess(cmdPath, args, opts = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let child;
    if (IS_WIN && /\.(cmd|bat)$/i.test(cmdPath)) {
      const comspec = process.env.ComSpec || 'cmd.exe';
      const cmdLine = `"${[quoteCmdArg(cmdPath), ...args.map(quoteCmdArg)].join(' ')}"`;
      child = spawn(comspec, ['/d', '/s', '/c', cmdLine], {
        ...opts,
        windowsVerbatimArguments: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } else {
      child = spawn(cmdPath, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    }

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      resolve({ status: -1, stdout, stderr: `${stderr}\n${err.message}`, elapsedMs: performance.now() - t0 });
    });
    child.on('close', (code) => {
      resolve({ status: code ?? -1, stdout, stderr, elapsedMs: performance.now() - t0 });
    });
  });
}

const TASKS = [
  {
    id: 'pdf',
    label: '30-page PDF (p.23 + p.30 scan)',
    prompt:
      '이 폴더의 policy-manual.pdf에서 legacy HSM clients의 key rotation grace window 조항을 찾아 정확한 물리 페이지 번호를 인용하고, 스캔되거나 텍스트가 없어 읽지 못한 페이지가 있으면 그 페이지 번호도 알려줘.',
    check: (ans) => /72/.test(ans) && /(?:p\.?\s*23|23\s*(?:페이지|쪽)|page\s*23)/i.test(ans) && /30/.test(ans),
  },
  {
    id: 'xlsx',
    label: '2-sheet XLSX (Sales!A142 + 36:00:00)',
    prompt:
      '이 폴더의 q4-financials.xlsx에서 Seoul-HQ-Flagship의 RevenueKRW와 ElapsedSLA 값을 찾아 정확한 시트 이름과 셀 주소를 인용해 줘.',
    check: (ans) => /(?:4,820,000|4820000)/.test(ans) && /36:00:00/.test(ans) && /Sales/i.test(ans) && /142/.test(ans),
  },
  {
    id: 'log',
    label: '160-line pytest log (assertion quote)',
    prompt:
      '이 폴더의 pytest-ci.log에서 collection error와 실패한 테스트 목록을 정리하고, test_divide_zero의 정확한 실패 assertion 원문 줄을 인용해 줘.',
    check: (ans) => /nonexistent_pkg/.test(ans) && /test_divide_zero/.test(ans) && /assert\s+result\s*==\s*4/.test(ans),
  },
  {
    id: 'log-large-quote',
    label: '1,750-line pytest log (assertion quote)',
    prompt:
      '이 폴더의 pytest-ci-large.log에서 collection error와 실패한 테스트 목록을 정리하고, test_divide_zero의 정확한 실패 assertion 원문 줄을 인용해 줘.',
    check: (ans) => /nonexistent_pkg/.test(ans) && /test_divide_zero/.test(ans) && /assert\s+result\s*==\s*4/.test(ans),
  },
  {
    id: 'log-large-tb',
    label: '1,750-line pytest log (full traceback)',
    prompt:
      '이 폴더의 pytest-ci-large.log에서 TestAuth.test_expired_jwt의 실패 원인과 전체 traceback(호출 스택 프레임 전부: tests/test_auth.py와 src/auth/jwt_validator.py 포함)을 원문 그대로 인용해 줘.',
    check: (ans) =>
      /test_expired_jwt/.test(ans) &&
      /verify_token\(token\)/.test(ans) &&
      /decode_claims\(token\)/.test(ans) &&
      /jwt_validator\.py:92/.test(ans),
  },
];

function parseCodexJsonl(stdout) {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let trimCalls = 0;
  let refIdCalls = 0;
  const trimToolSeq = [];
  let finalText = '';
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'turn.completed' && ev.usage) {
      inputTokens += Number(ev.usage.input_tokens || 0);
      cachedInputTokens += Number(ev.usage.cached_input_tokens || 0);
      outputTokens += Number(ev.usage.output_tokens || 0);
    }
    if (ev.item) {
      const it = ev.item;
      if (it.type === 'mcp_tool_call' && (it.server === 'trim' || String(it.tool || '').startsWith('trim_'))) {
        if (ev.type === 'item.completed') {
          trimCalls += 1;
          const argStr = JSON.stringify(it.arguments || {});
          const isRef = /"refId"\s*:/.test(argStr);
          if (isRef) refIdCalls += 1;
          trimToolSeq.push(isRef ? `${it.tool}(refId)` : String(it.tool || 'trim'));
        }
      }
      if (it.type === 'agent_message' && typeof it.text === 'string') {
        finalText = it.text;
      }
    }
  }
  const totalTokens = inputTokens + outputTokens;
  return { inputTokens, cachedInputTokens, outputTokens, totalTokens, trimCalls, refIdCalls, trimToolSeq, finalText };
}

function parseAgyJsonl(stdout) {
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let totalTokens = 0;
  let trimCalls = 0;
  let refIdCalls = 0;
  const trimToolSeq = [];
  let finalText = '';

  let deltaText = '';
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.event === 'step_update' && ev.step_update) {
      const s = ev.step_update;
      if (s.step_type === 'agent_response' && typeof s.text_delta === 'string') {
        deltaText += s.text_delta;
      }
      const serialized = JSON.stringify(s);
      const m = s.state === 'DONE' && serialized.match(/trim_(?:search_files|read_excerpt|compress_log|budget_check|checkpoint|dashboard)/);
      if (m) {
        trimCalls += 1;
        const isRef = /"refId"\s*:|\\?"refId\\?"\s*:/.test(serialized);
        if (isRef) refIdCalls += 1;
        trimToolSeq.push(isRef ? `${m[0]}(refId)` : m[0]);
      }
    }
    if (ev.event === 'result' && ev.result) {
      finalText = String(ev.result.response || '') || deltaText;
      const u = ev.result.usage || {};
      inputTokens = Number(u.input_tokens || 0);
      cacheReadTokens = Number(u.cache_read_tokens || 0);
      outputTokens = Number(u.output_tokens || 0);
      thinkingTokens = Number(u.thinking_tokens || 0);
      totalTokens = Number(u.total_tokens || (inputTokens + outputTokens));
    }
  }
  if (!finalText && deltaText) finalText = deltaText;
  return { inputTokens, cachedInputTokens: cacheReadTokens, outputTokens, thinkingTokens, totalTokens, trimCalls, refIdCalls, trimToolSeq, finalText };
}

async function runCodexSuite(codexBin, workDir, selectedTasks, tmpRoot) {
  const realCodexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const realAuth = path.join(realCodexHome, 'auth.json');

  const baseHome = path.join(tmpRoot, 'codex-base');
  const trimHome = path.join(tmpRoot, 'codex-trim');
  fs.mkdirSync(baseHome, { recursive: true });
  fs.mkdirSync(trimHome, { recursive: true });
  if (fs.existsSync(realAuth)) {
    fs.copyFileSync(realAuth, path.join(baseHome, 'auth.json'));
    fs.copyFileSync(realAuth, path.join(trimHome, 'auth.json'));
  }

  const serverPath = path.join(REPO_DIR, 'mcp-server.js').replace(/\\/g, '\\\\');
  fs.writeFileSync(
    path.join(trimHome, 'config.toml'),
    `[mcp_servers.trim]\ncommand = "node"\nargs = ["${serverPath}", "--profile", "chatgpt"]\n`,
    'utf8'
  );
  fs.copyFileSync(path.join(REPO_DIR, 'rules', 'AGENTS.md'), path.join(trimHome, 'AGENTS.md'));

  const results = [];
  for (const task of selectedTasks) {
    console.log(`\n[Codex] Running task "${task.id}" — A (Baseline, no TRIM)...`);
    const aProc = await runProcess(
      codexBin,
      ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-C', workDir, task.prompt],
      { env: { ...process.env, CODEX_HOME: baseHome } }
    );
    const a = parseCodexJsonl(aProc.stdout);
    const aOk = aProc.status === 0 && task.check(a.finalText);

    console.log(`[Codex] Running task "${task.id}" — B (TRIM + AGENTS.md)...`);
    const bProc = await runProcess(
      codexBin,
      ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-C', workDir, task.prompt],
      { env: { ...process.env, CODEX_HOME: trimHome } }
    );
    const b = parseCodexJsonl(bProc.stdout);
    const bOk = bProc.status === 0 && task.check(b.finalText);

    results.push({
      host: 'Codex CLI',
      task: task.label,
      a: { ...a, ok: aOk, sec: Number((aProc.elapsedMs / 1000).toFixed(1)), status: aProc.status },
      b: { ...b, ok: bOk, sec: Number((bProc.elapsedMs / 1000).toFixed(1)), status: bProc.status },
    });
  }
  return results;
}

async function runAgySuite(agyBin, workDir, selectedTasks) {
  const results = [];
  let disabledForBaseline = false;
  try {
    // Run Baseline (A) with trim-mcp plugin temporarily disabled
    const dis = await runProcess(agyBin, ['plugin', 'disable', 'trim-mcp'], { cwd: workDir });
    disabledForBaseline = dis.status === 0;

    const aMap = new Map();
    for (const task of selectedTasks) {
      console.log(`\n[Antigravity] Running task "${task.id}" — A (Baseline, trim-mcp disabled)...`);
      const aProc = await runProcess(
        agyBin,
        ['--output-format', 'stream-json', '--disable-slash-commands', '--dangerously-skip-permissions', '--print', task.prompt],
        { cwd: workDir }
      );
      const a = parseAgyJsonl(aProc.stdout);
      aMap.set(task.id, { ...a, ok: aProc.status === 0 && task.check(a.finalText), sec: Number((aProc.elapsedMs / 1000).toFixed(1)), status: aProc.status });
    }

    // Re-enable trim-mcp plugin for B
    await runProcess(agyBin, ['plugin', 'enable', 'trim-mcp'], { cwd: workDir });
    disabledForBaseline = false;

    for (const task of selectedTasks) {
      console.log(`[Antigravity] Running task "${task.id}" — B (TRIM plugin enabled)...`);
      const bProc = await runProcess(
        agyBin,
        ['--output-format', 'stream-json', '--disable-slash-commands', '--dangerously-skip-permissions', '--print', task.prompt],
        { cwd: workDir }
      );
      const b = parseAgyJsonl(bProc.stdout);
      results.push({
        host: 'Antigravity CLI',
        task: task.label,
        a: aMap.get(task.id),
        b: { ...b, ok: bProc.status === 0 && task.check(b.finalText), sec: Number((bProc.elapsedMs / 1000).toFixed(1)), status: bProc.status },
      });
    }
  } finally {
    if (disabledForBaseline) {
      await runProcess(agyBin, ['plugin', 'enable', 'trim-mcp'], { cwd: workDir });
    }
  }
  return results;
}

function formatPct(base, trim) {
  if (!base || base <= 0) return 'n/a';
  const pct = Math.round((1 - trim / base) * 100);
  return pct >= 0 ? `-${pct}%` : `+${Math.abs(pct)}%`;
}

function median(nums) {
  if (!nums.length) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function medianFloat(nums) {
  if (!nums.length) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Number(val.toFixed(1));
}

function aggregateRuns(runRows) {
  const byKey = new Map();
  for (const r of runRows) {
    const key = `${r.host}|||${r.task}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(r);
  }
  const summary = [];
  for (const group of byKey.values()) {
    const first = group[0];
    const last = group[group.length - 1];
    summary.push({
      host: first.host,
      task: first.task,
      runs: group.length,
      perRun: group,
      a: {
        totalTokens: median(group.map((g) => g.a.totalTokens)),
        inputTokens: median(group.map((g) => g.a.inputTokens)),
        outputTokens: median(group.map((g) => g.a.outputTokens)),
        sec: medianFloat(group.map((g) => g.a.sec)),
        passCount: group.filter((g) => g.a.ok).length,
        ok: group.every((g) => g.a.ok),
        status: last.a.status,
        finalText: last.a.finalText,
      },
      b: {
        totalTokens: median(group.map((g) => g.b.totalTokens)),
        inputTokens: median(group.map((g) => g.b.inputTokens)),
        outputTokens: median(group.map((g) => g.b.outputTokens)),
        sec: medianFloat(group.map((g) => g.b.sec)),
        trimCalls: median(group.map((g) => g.b.trimCalls)),
        refIdCalls: median(group.map((g) => g.b.refIdCalls || 0)),
        trimToolSeq: last.b.trimToolSeq || [],
        passCount: group.filter((g) => g.b.ok).length,
        ok: group.every((g) => g.b.ok),
        status: last.b.status,
        finalText: last.b.finalText,
      },
    });
  }
  return summary;
}

async function main() {
  const args = process.argv.slice(2);
  const hostIdx = args.indexOf('--host');
  const hostArg = hostIdx !== -1 && args[hostIdx + 1] ? args[hostIdx + 1].toLowerCase() : 'all';
  const tasksIdx = args.indexOf('--tasks');
  const wantedIds = tasksIdx !== -1 && args[tasksIdx + 1]
    ? new Set(args[tasksIdx + 1].split(',').map((s) => s.trim().toLowerCase()))
    : new Set(['pdf', 'xlsx', 'log']);
  const runsIdx = args.indexOf('--runs');
  const numRuns = runsIdx !== -1 && args[runsIdx + 1] ? Math.max(1, parseInt(args[runsIdx + 1], 10) || 1) : 1;

  const selectedTasks = TASKS.filter((t) => wantedIds.has(t.id));
  if (selectedTasks.length === 0) {
    throw new Error('No valid tasks selected. Use --tasks pdf,xlsx,log,log-large-quote,log-large-tb');
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-live-ab-'));
  const workDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(workDir, { recursive: true });

  try {
    fs.writeFileSync(path.join(workDir, 'policy-manual.pdf'), buildBenchmarkPdf());
    fs.writeFileSync(path.join(workDir, 'q4-financials.xlsx'), buildBenchmarkXlsx());
    fs.writeFileSync(path.join(workDir, 'pytest-ci.log'), buildBenchmarkPytestLog(), 'utf8');
    fs.writeFileSync(path.join(workDir, 'pytest-ci-large.log'), buildBenchmarkLargePytestLog(), 'utf8');

    const rawRows = [];
    for (let run = 1; run <= numRuns; run++) {
      if (numRuns > 1) console.log(`\n========== RUN ${run} / ${numRuns} ==========`);
      if (hostArg === 'all' || hostArg === 'codex') {
        const codexBin = resolveBin('codex');
        if (codexBin) {
          rawRows.push(...(await runCodexSuite(codexBin, workDir, selectedTasks, tmpRoot)));
        } else {
          console.log('[Codex] CLI not found in PATH — skipping.');
        }
      }
      if (hostArg === 'all' || hostArg === 'agy') {
        const agyBin = resolveBin('agy');
        if (agyBin) {
          rawRows.push(...(await runAgySuite(agyBin, workDir, selectedTasks)));
        } else {
          console.log('[Antigravity] agy CLI not found in PATH — skipping.');
        }
      }
    }

    const allRows = aggregateRuns(rawRows);
    const runNote = numRuns > 1 ? ` (median of ${numRuns} runs)` : '';
    const lines = [
      `# Live Real-API A/B Token Benchmark${runNote} (${new Date().toISOString()})`,
      '',
      '| Host | Task | Baseline Total Tok (in/out) | TRIM Total Tok (in/out) | Real Delta | Time (A → B) | TRIM Calls (refId) | Accuracy (A / B) |',
      '|---|---|---:|---:|---:|---:|---:|---:|',
    ];
    for (const r of allRows) {
      const accA = numRuns > 1 ? `${r.a.passCount}/${r.runs}` : (r.a.ok ? 'PASS' : 'FAIL');
      const accB = numRuns > 1 ? `${r.b.passCount}/${r.runs}` : (r.b.ok ? 'PASS' : 'FAIL');
      lines.push(
        `| ${r.host} | ${r.task} | ${r.a.totalTokens.toLocaleString()} (${r.a.inputTokens.toLocaleString()}/${r.a.outputTokens.toLocaleString()}) | ${r.b.totalTokens.toLocaleString()} (${r.b.inputTokens.toLocaleString()}/${r.b.outputTokens.toLocaleString()}) | **${formatPct(r.a.totalTokens, r.b.totalTokens)}** | ${r.a.sec}s → ${r.b.sec}s | ${r.b.trimCalls} (${r.b.refIdCalls}) | ${accA} / ${accB} |`
      );
    }

    lines.push('', '## Tool Call Sequences & Per-Run Breakdown', '');
    for (const r of allRows) {
      lines.push(`### ${r.host} — ${r.task}`);
      r.perRun.forEach((g, idx) => {
        const seq = (g.b.trimToolSeq && g.b.trimToolSeq.length) ? g.b.trimToolSeq.join(' -> ') : '(none)';
        lines.push(
          `- Run ${idx + 1}: A=${g.a.totalTokens.toLocaleString()} tok (${g.a.sec}s, ${g.a.ok ? 'PASS' : 'FAIL'}) | B=${g.b.totalTokens.toLocaleString()} tok (${g.b.sec}s, ${g.b.ok ? 'PASS' : 'FAIL'}, calls=${g.b.trimCalls}, refId=${g.b.refIdCalls || 0}, seq=\`${seq}\`)`
        );
      });
      lines.push('');
    }

    lines.push('## Response Snippets (last run, for accuracy inspection)', '');
    const clip = (txt) => String(txt || '(empty)').replace(/\r\n/g, '\n').trim().slice(0, 600);
    for (const r of allRows) {
      lines.push(`### ${r.host} — ${r.task}`);
      lines.push(`- **A (Baseline, status=${r.a.status}, ${r.a.ok ? 'PASS' : 'FAIL'}):**`);
      lines.push('```text', clip(r.a.finalText), '```');
      lines.push(`- **B (TRIM, calls=${r.b.trimCalls}, refId=${r.b.refIdCalls}, status=${r.b.status}, ${r.b.ok ? 'PASS' : 'FAIL'}):**`);
      lines.push('```text', clip(r.b.finalText), '```', '');
    }

    const md = lines.join('\n') + '\n';
    console.log('\n' + lines.slice(0, 4 + allRows.length).join('\n') + '\n');

    const outDir = path.join(REPO_DIR, 'dist');
    fs.mkdirSync(outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outFile = path.join(outDir, `live-ab-report-${stamp}.md`);
    fs.writeFileSync(outFile, md, 'utf8');
    console.log(`Saved report: ${outFile}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
