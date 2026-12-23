#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency auto-detect installer for trim-mcp.
 * Detects the host AI platform (Claude Desktop, Claude Code, Antigravity,
 * Gemini CLI, OpenAI Codex/ChatGPT, Cursor) and installs the profile-optimized config.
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

const VALID_TARGETS = ['claude-desktop', 'claude-code', 'antigravity', 'gemini', 'codex', 'cursor'];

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
      kind: 'json',
    },
    'claude-code': {
      profile: 'claude',
      configPath: path.join(home, '.claude.json'),
      detectPath: path.join(home, '.claude'),
      kind: 'json',
    },
    antigravity: {
      profile: 'antigravity',
      configPath: path.join(home, '.gemini', 'config', 'plugins', 'trim-mcp'),
      detectPath: path.join(home, '.gemini', 'config', 'plugins'),
      kind: 'antigravity-plugin',
    },
    gemini: {
      profile: 'gemini',
      configPath: path.join(home, '.gemini', 'settings.json'),
      detectPath: path.join(home, '.gemini', 'settings.json'),
      kind: 'json',
    },
    codex: {
      profile: 'chatgpt',
      configPath: path.join(home, '.codex', 'config.toml'),
      detectPath: path.join(home, '.codex'),
      kind: 'codex-toml',
    },
    cursor: {
      profile: 'claude',
      configPath: path.join(home, '.cursor', 'mcp.json'),
      detectPath: path.join(home, '.cursor'),
      kind: 'json',
    },
  };
}

function detectTargets(pathsMap, env = process.env) {
  // 1. Check active AI runtime environment variables first
  const envDetected = [];
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) envDetected.push('claude-code');
  if (env.ANTIGRAVITY_AGENT || env.AGY_ACCOUNT || Object.keys(env).some((k) => k.startsWith('ANTIGRAVITY_'))) {
    envDetected.push('antigravity');
  }
  if (env.CODEX_SANDBOX || env.CODEX_HOME) envDetected.push('codex');
  if (env.GEMINI_CLI) envDetected.push('gemini');
  if (env.CURSOR_AGENT || env.CURSOR_TRACE_ID) envDetected.push('cursor');

  if (envDetected.length > 0) {
    return [...new Set(envDetected)];
  }

  // 2. Fallback: detect installed AI apps/CLIs on disk
  const found = [];
  for (const name of VALID_TARGETS) {
    const info = pathsMap[name];
    if (fs.existsSync(info.detectPath) || fs.existsSync(info.configPath)) {
      found.push(name);
    }
  }
  return found;
}

function backupFile(filePath) {
  if (fs.existsSync(filePath)) {
    fs.copyFileSync(filePath, `${filePath}.bak`);
  }
}

function applyJsonConfig(configPath, profile, opts) {
  let data = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8').trim();
    if (raw) data = JSON.parse(raw);
  }
  if (!data.mcpServers || typeof data.mcpServers !== 'object') {
    data.mcpServers = {};
  }

  if (opts.uninstall) {
    const existed = Boolean(data.mcpServers.trim);
    delete data.mcpServers.trim;
    if (!opts.dryRun && existed) {
      backupFile(configPath);
      fs.writeFileSync(configPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    }
    return { status: existed ? 'removed' : 'not-found', configPath, profile };
  }

  data.mcpServers.trim = {
    command: 'node',
    args: [SERVER_PATH, '--profile', profile],
  };

  if (!opts.dryRun) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    backupFile(configPath);
    fs.writeFileSync(configPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  }
  return { status: 'installed', configPath, profile };
}

function applyCodexToml(configPath, profile, opts) {
  const escapedServer = SERVER_PATH.replace(/\\/g, '\\\\');
  const block = [
    '[mcp_servers.trim]',
    'command = "node"',
    `args = ["${escapedServer}", "--profile", "${profile}"]`,
  ].join('\n');

  let content = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const sectionRe = /\[mcp_servers\.trim\][\s\S]*?(?=\n\[|\s*$)/;
  const existed = sectionRe.test(content);

  if (opts.uninstall) {
    if (existed && !opts.dryRun) {
      backupFile(configPath);
      content = content.replace(sectionRe, '').replace(/\n{3,}/g, '\n\n').trim() + '\n';
      fs.writeFileSync(configPath, content, 'utf8');
    }
    return { status: existed ? 'removed' : 'not-found', configPath, profile };
  }

  if (existed) {
    content = content.replace(sectionRe, block);
  } else {
    content = content.trim() ? `${content.trim()}\n\n${block}\n` : `${block}\n`;
  }

  if (!opts.dryRun) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    backupFile(configPath);
    fs.writeFileSync(configPath, content, 'utf8');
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
    results.push({ target: t, ...res, dryRun: opts.dryRun });
  }

  return { ok: true, results };
}

if (require.main === module) {
  try {
    const out = runInstaller();
    if (out.message) console.log(out.message);
    for (const r of out.results) {
      const prefix = r.dryRun ? '[DRY-RUN] ' : '';
      console.log(`${prefix}${r.target} (profile=${r.profile}): ${r.status} -> ${r.configPath}`);
    }
    if (out.results.some((r) => r.target === 'claude-desktop' && r.status === 'installed')) {
      console.log('\n[Tip] Restart Claude Desktop to load trim-mcp.');
      console.log('Recommended Claude Settings -> Instructions for Claude:');
      console.log('- Omit greetings/filler, lead with direct results, and NEVER cut accuracy or code completeness.');
      console.log('- For large files/PDF/DOCX/HWPX/HWP/logs, use trim_read_excerpt, trim_search_files, or trim_compress_log first.');
      console.log('- Before a chat gets long, save state via trim_checkpoint(action="save") and resume in a fresh chat.');
    }
    process.exit(out.ok ? 0 : 1);
  } catch (err) {
    console.error(`Error: ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  }
}

module.exports = { runInstaller, detectTargets, getPlatformPaths };
