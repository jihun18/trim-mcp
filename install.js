#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency auto-detect installer for trim-mcp v2.3.
 * Installs both the profile-optimized MCP entry AND automatic always-on global rules
 * so users get automatic token savings without ever having to ask the AI to use trim.
 *
 * Usage:
 *   node install.js [--target auto|claude-desktop|claude-code|antigravity|gemini|codex|cursor|all]
 *                   [--dry-run] [--uninstall]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_DIR = __dirname;
const SERVER_PATH = path.join(REPO_DIR, 'mcp-server.js');
const PKG_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')).version || '2.3.0'; }
  catch { return '2.3.0'; }
})();

const VALID_TARGETS = ['claude-desktop', 'claude-code', 'antigravity', 'gemini', 'codex', 'cursor'];

const RULE_START = '<!-- trim-mcp:start -->';
const RULE_END = '<!-- trim-mcp:end -->';
const AUTO_RULE_BLOCK = `${RULE_START}
## Automatic Token Saving (trim-mcp — Always-On)
Apply automatically without waiting for the user to ask, **never reducing accuracy, reasoning depth, or code completeness**:
- Large files (>200 lines) or PDF/DOCX/HWPX/HWP/EUC-KR: call \`trim_read_excerpt\` (\`mode="outline"\` or \`"excerpt"\` first, then lossless \`"range"\` before editing).
- Folder exploration: call \`trim_search_files\` (\`mode="search"\` or \`"tree"\`) first instead of opening many files.
- Verbose logs (>50 lines) or repetitive JSON arrays: call \`trim_compress_log\` first.
- Long chats (or >5 min idle): save a compact handoff with \`trim_checkpoint(action="save")\` so the user can resume cleanly in a fresh chat.
- Strip filler greetings/restatements only; honor explicit requests for detailed output (\`자세히\`, \`detailed\`).
${RULE_END}`;

function parseArgs(argv) {
  const opts = { target: 'auto', dryRun: false, uninstall: false, homeDir: os.homedir(), appDataDir: process.env.APPDATA || '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) opts.target = String(argv[++i]).toLowerCase();
    else if (a.startsWith('--target=')) opts.target = a.slice('--target='.length).toLowerCase();
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--uninstall') opts.uninstall = true;
    else if (a === '--home' && argv[i + 1]) opts.homeDir = path.resolve(argv[++i]);
    else if (a === '--appdata' && argv[i + 1]) opts.appDataDir = path.resolve(argv[++i]);
    else if (a === '-h' || a === '--help') opts.help = true;
  }
  return opts;
}

function getPlatformPaths(opts) {
  const home = opts.homeDir;
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const appData = opts.appDataDir || (isWin ? path.join(home, 'AppData', 'Roaming') : path.join(home, '.config'));

  const claudeDesktopDir = isWin
    ? path.join(appData, 'Claude')
    : isMac
      ? path.join(home, 'Library', 'Application Support', 'Claude')
      : path.join(home, '.config', 'Claude');

  return {
    'claude-desktop': {
      profile: 'claude',
      configPath: path.join(claudeDesktopDir, 'claude_desktop_config.json'),
      detectPath: claudeDesktopDir,
      rulePath: null, // Uses MCP initialize.result.instructions automatically
      kind: 'json',
    },
    'claude-code': {
      profile: 'claude',
      configPath: path.join(home, '.claude.json'),
      detectPath: path.join(home, '.claude'),
      rulePath: path.join(home, '.claude', 'CLAUDE.md'),
      kind: 'json',
    },
    antigravity: {
      profile: 'antigravity',
      configPath: path.join(home, '.gemini', 'config', 'plugins', 'trim-mcp'),
      detectPath: path.join(home, '.gemini', 'config', 'plugins'),
      rulePath: null, // Plugin loads rules/AGENTS.md & skills/ automatically
      kind: 'antigravity-plugin',
    },
    gemini: {
      profile: 'gemini',
      configPath: path.join(home, '.gemini', 'settings.json'),
      detectPath: path.join(home, '.gemini', 'settings.json'),
      rulePath: path.join(home, '.gemini', 'GEMINI.md'),
      kind: 'json',
    },
    codex: {
      profile: 'chatgpt',
      configPath: path.join(home, '.codex', 'config.toml'),
      detectPath: path.join(home, '.codex'),
      rulePath: path.join(home, '.codex', 'AGENTS.md'),
      kind: 'codex-toml',
    },
    cursor: {
      profile: 'claude',
      configPath: path.join(home, '.cursor', 'mcp.json'),
      detectPath: path.join(home, '.cursor'),
      rulePath: null,
      kind: 'json',
    },
  };
}

function detectTargets(pathsMap, env = process.env) {
  const envDetected = [];
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) envDetected.push('claude-code');
  if (env.ANTIGRAVITY_AGENT || env.AGY_ACCOUNT || Object.keys(env).some((k) => k.startsWith('ANTIGRAVITY_'))) {
    envDetected.push('antigravity');
  }
  if (env.CODEX_SANDBOX || env.CODEX_HOME) envDetected.push('codex');
  if (env.GEMINI_CLI) envDetected.push('gemini');
  if (env.CURSOR_AGENT || env.CURSOR_TRACE_ID) envDetected.push('cursor');

  if (envDetected.length > 0) return [...new Set(envDetected)];

  const found = [];
  for (const name of VALID_TARGETS) {
    const info = pathsMap[name];
    if (fs.existsSync(info.detectPath) || fs.existsSync(info.configPath)) {
      found.push(name);
    }
  }
  return found;
}

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  try { fs.renameSync(tmp, filePath); }
  catch {
    fs.copyFileSync(tmp, filePath);
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function backupFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  // Preserve the original pre-trim file permanently in .orig.bak (never overwrite it)
  const origBackup = `${filePath}.orig.bak`;
  if (!fs.existsSync(origBackup)) {
    fs.copyFileSync(filePath, origBackup);
  }
  fs.copyFileSync(filePath, `${filePath}.bak`);
}

function applyAutoRuleFile(rulePath, opts) {
  if (!rulePath) return null;
  const blockRe = /<!-- trim-mcp:start -->[\s\S]*?<!-- trim-mcp:end -->/g;
  const exists = fs.existsSync(rulePath);
  let content = exists ? fs.readFileSync(rulePath, 'utf8') : '';

  if (opts.uninstall) {
    if (!exists || !blockRe.test(content)) return { rulePath, ruleStatus: 'not-found' };
    if (!opts.dryRun) {
      backupFile(rulePath);
      const cleaned = content.replace(blockRe, '').replace(/\n{3,}/g, '\n\n').trim();
      atomicWrite(rulePath, cleaned ? cleaned + '\n' : '');
    }
    return { rulePath, ruleStatus: 'removed' };
  }

  let updated;
  if (blockRe.test(content)) {
    updated = content.replace(blockRe, AUTO_RULE_BLOCK);
  } else {
    updated = content.trim() ? `${content.trim()}\n\n${AUTO_RULE_BLOCK}\n` : `${AUTO_RULE_BLOCK}\n`;
  }
  if (!opts.dryRun) {
    backupFile(rulePath);
    atomicWrite(rulePath, updated);
  }
  return { rulePath, ruleStatus: 'auto-rule-installed' };
}

function applyJsonConfig(configPath, profile, opts) {
  let data = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8').trim();
    if (raw) data = JSON.parse(raw);
  }
  if (!data.mcpServers || typeof data.mcpServers !== 'object') data.mcpServers = {};

  if (opts.uninstall) {
    const existed = Boolean(data.mcpServers.trim);
    delete data.mcpServers.trim;
    if (!opts.dryRun && existed) {
      backupFile(configPath);
      atomicWrite(configPath, JSON.stringify(data, null, 2) + '\n');
    }
    return { status: existed ? 'removed' : 'not-found', configPath, profile };
  }

  data.mcpServers.trim = {
    command: 'node',
    args: [SERVER_PATH, '--profile', profile],
  };

  if (!opts.dryRun) {
    backupFile(configPath);
    atomicWrite(configPath, JSON.stringify(data, null, 2) + '\n');
  }
  return { status: 'installed', configPath, profile };
}

/**
 * Structure-aware TOML section updater for [mcp_servers.trim] (and [mcp_servers.trim.*]).
 * Respects leading indentation on table headers and multiline string literals so
 * neighboring indented sections (e.g., `  [mcp_servers.other]`) are NEVER deleted.
 */
function parseTomlHeaderKey(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  // Strip inline comment outside quotes/brackets
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let endIdx = -1;
  const isArrayTable = trimmed.startsWith('[[');
  for (let i = isArrayTable ? 2 : 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === ']') {
      if (isArrayTable && trimmed[i + 1] === ']') {
        endIdx = i;
        break;
      } else if (!isArrayTable) {
        endIdx = i;
        break;
      }
    } else if (ch === '#') {
      return null;
    }
  }
  if (endIdx < 0) return null;
  const after = trimmed.slice(endIdx + (isArrayTable ? 2 : 1)).trim();
  if (after && !after.startsWith('#')) return null;

  const rawKey = trimmed.slice(isArrayTable ? 2 : 1, endIdx).trim();
  // Normalize quoted segments like mcp_servers."trim" -> mcp_servers.trim
  const parts = rawKey
    .split('.')
    .map((p) => p.trim().replace(/^["']|["']$/g, ''));
  return parts.join('.');
}

function editCodexTomlContent(content, block, uninstall) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content ? content.replace(/\r\n/g, '\n').split('\n') : [];

  let inTripleDouble = false;
  let inTripleSingle = false;
  let currentSection = null;
  let existed = false;
  let inserted = false;
  const outLines = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Track multiline strings so [brackets] inside strings are not treated as table headers
    if (!inTripleDouble && !inTripleSingle) {
      const headerKey = parseTomlHeaderKey(line);
      if (headerKey !== null) {
        currentSection = headerKey;
        const isTrimSection = currentSection === 'mcp_servers.trim' || currentSection.startsWith('mcp_servers.trim.');
        if (isTrimSection) {
          existed = true;
          if (!uninstall && !inserted && currentSection === 'mcp_servers.trim') {
            outLines.push(...block.split('\n'));
            inserted = true;
          }
          continue;
        }
      }
    }

    const isTrimSection = currentSection === 'mcp_servers.trim' || (currentSection && currentSection.startsWith('mcp_servers.trim.'));

    // Update triple-quote state on this line
    const countDelim = (str, delim) => (str.match(new RegExp(delim, 'g')) || []).length;
    if (!inTripleSingle && countDelim(line, '"""') % 2 === 1) inTripleDouble = !inTripleDouble;
    if (!inTripleDouble && countDelim(line, "'''") % 2 === 1) inTripleSingle = !inTripleSingle;

    if (isTrimSection) continue;
    outLines.push(line);
  }

  if (!uninstall && !inserted) {
    while (outLines.length > 0 && outLines[outLines.length - 1].trim() === '') outLines.pop();
    if (outLines.length > 0) outLines.push('');
    outLines.push(...block.split('\n'));
  }

  const cleaned = outLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { existed, content: cleaned ? cleaned.replace(/\n/g, eol) + eol : '' };
}

function applyCodexToml(configPath, profile, opts) {
  const escapedServer = SERVER_PATH.replace(/\\/g, '\\\\');
  const block = [
    '[mcp_servers.trim]',
    'command = "node"',
    `args = ["${escapedServer}", "--profile", "${profile}"]`,
  ].join('\n');

  const raw = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const edited = editCodexTomlContent(raw, block, opts.uninstall);

  if (opts.uninstall) {
    if (edited.existed && !opts.dryRun) {
      backupFile(configPath);
      atomicWrite(configPath, edited.content);
    }
    return { status: edited.existed ? 'removed' : 'not-found', configPath, profile };
  }

  if (!opts.dryRun) {
    backupFile(configPath);
    atomicWrite(configPath, edited.content);
  }
  return { status: 'installed', configPath, profile };
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function applyAntigravityPlugin(pluginDir, profile, opts) {
  const sameDir = path.resolve(pluginDir).toLowerCase() === path.resolve(REPO_DIR).toLowerCase();
  if (opts.uninstall) {
    if (sameDir) return { status: 'skipped-self', configPath: pluginDir, profile };
    const existed = fs.existsSync(pluginDir);
    if (existed && !opts.dryRun) fs.rmSync(pluginDir, { recursive: true, force: true });
    return { status: existed ? 'removed' : 'not-found', configPath: pluginDir, profile };
  }

  if (!sameDir && !opts.dryRun) {
    copyDirRecursive(REPO_DIR, pluginDir);
  }
  return { status: sameDir ? 'already-in-place' : 'installed', configPath: pluginDir, profile };
}

function runInstaller(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv);
  if (opts.help) {
    return {
      ok: true,
      version: PKG_VERSION,
      message:
        'Usage: node install.js [--target auto|claude-desktop|claude-code|antigravity|gemini|codex|cursor|all] [--dry-run] [--uninstall]',
      results: [],
    };
  }

  const pathsMap = getPlatformPaths(opts);
  let targets = [];
  if (opts.target === 'all') {
    targets = [...VALID_TARGETS];
  } else if (opts.target === 'auto') {
    targets = detectTargets(pathsMap, env);
  } else if (opts.target === 'claude') {
    targets = ['claude-desktop', 'claude-code'].filter((t) => fs.existsSync(pathsMap[t].detectPath) || fs.existsSync(pathsMap[t].configPath));
    if (targets.length === 0) targets = ['claude-desktop'];
  } else if (opts.target === 'chatgpt') {
    targets = ['codex'];
  } else if (VALID_TARGETS.includes(opts.target)) {
    targets = [opts.target];
  } else {
    throw new Error(`Unknown target "${opts.target}". Valid: auto, ${VALID_TARGETS.join(', ')}, all`);
  }

  if (targets.length === 0) {
    return {
      ok: false,
      version: PKG_VERSION,
      message: 'No supported AI client detected automatically. Specify --target claude-desktop|claude-code|antigravity|gemini|codex|cursor.',
      results: [],
    };
  }

  const results = [];
  for (const t of targets) {
    const info = pathsMap[t];
    let res;
    if (info.kind === 'json') res = applyJsonConfig(info.configPath, info.profile, opts);
    else if (info.kind === 'codex-toml') res = applyCodexToml(info.configPath, info.profile, opts);
    else res = applyAntigravityPlugin(info.configPath, info.profile, opts);

    const ruleRes = applyAutoRuleFile(info.rulePath, opts);
    results.push({ target: t, ...res, ...(ruleRes || {}), dryRun: opts.dryRun });
  }

  // Write install receipt (~/.trim-mcp/.trim-install.json) for version verification
  if (!opts.dryRun && !opts.uninstall) {
    const receiptPath = path.join(opts.homeDir, '.trim-mcp', '.trim-install.json');
    atomicWrite(
      receiptPath,
      JSON.stringify({ version: PKG_VERSION, installedAt: new Date().toISOString(), targets: results.map((r) => r.target) }, null, 2) + '\n'
    );
  }

  return { ok: true, version: PKG_VERSION, results };
}

if (require.main === module) {
  try {
    const out = runInstaller();
    if (out.message) console.log(out.message);
    for (const r of out.results) {
      const prefix = r.dryRun ? '[DRY-RUN] ' : '';
      const ruleInfo = r.ruleStatus ? ` + rules(${r.ruleStatus}: ${r.rulePath})` : '';
      console.log(`${prefix}${r.target} (profile=${r.profile}): ${r.status} -> ${r.configPath}${ruleInfo}`);
    }
    if (out.results.some((r) => r.target === 'claude-desktop' && r.status === 'installed')) {
      console.log('\n[Done] Restart Claude Desktop once. Automatic token-saving instructions are injected via MCP initialize.instructions.');
      console.log('Open the live savings UI anytime by saying: "Open TRIM dashboard" (or call trim_dashboard).');
    }
    process.exit(out.ok ? 0 : 1);
  } catch (err) {
    console.error(`Error: ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  }
}

module.exports = { runInstaller, detectTargets, getPlatformPaths, AUTO_RULE_BLOCK };
