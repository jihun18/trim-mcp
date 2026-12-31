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
- Folder exploration: call \`trim_search_files\` (\`mode="search"\` or \`"tree"\`) first instead of opening many files.
- Large files (>200 lines) or PDF/DOCX/PPTX/XLSX/HWPX/HWP/EUC-KR: call \`trim_read_excerpt\` — jump straight via \`page\` (PDF \`p.N\`), \`slide\` (PPTX \`Slide N\`), \`sheet\`/\`cellRange\` (XLSX \`Sheet!Cell\`), or \`symbol\` (JS/TS function/class) when known, otherwise \`outline\`/\`excerpt\` then lossless \`range\` before editing.
- Large logs (>250 lines), git diffs, JSON arrays, or verbose \`tsc\`/\`eslint\`/\`pytest\` output: call \`trim_compress_log\` first (use \`filePath\` for log files on disk before reading raw text, or \`text\`); re-read omitted details/tracebacks verbatim via \`refId\` + \`startLine\`/\`endLine\`. *(For short logs <=250 lines, read directly in one turn.)*
- Long chats (or >5 min idle): save a compact handoff with \`trim_checkpoint(action="save")\` to resume cleanly in a fresh chat.
- Strip filler greetings/restatements only; honor explicit requests for detailed output (\`자세히\`, \`detailed\`).
${RULE_END}`;

function parseArgs(argv) {
  const opts = {
    target: 'auto',
    dryRun: false,
    uninstall: false,
    homeDir: os.homedir(),
    appDataDir: '',
    localAppDataDir: '',
    customHome: false,
    customAppData: false,
    customLocalAppData: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) opts.target = String(argv[++i]).toLowerCase();
    else if (a.startsWith('--target=')) opts.target = a.slice('--target='.length).toLowerCase();
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--uninstall') opts.uninstall = true;
    else if (a === '--home' && argv[i + 1]) { opts.homeDir = path.resolve(argv[++i]); opts.customHome = true; }
    else if (a === '--appdata' && argv[i + 1]) { opts.appDataDir = path.resolve(argv[++i]); opts.customAppData = true; }
    else if (a === '--localappdata' && argv[i + 1]) { opts.localAppDataDir = path.resolve(argv[++i]); opts.customLocalAppData = true; }
    else if (a === '-h' || a === '--help') opts.help = true;
  }
  return opts;
}

function resolveWindowsClaudeDesktopDir(home, appData, localAppData) {
  // Priority 1: Claude Desktop v19+ Windows MSIX migrated userData (%LOCALAPPDATA%\Claude-Data\claude_*)
  if (localAppData) {
    const claudeDataRoot = path.join(localAppData, 'Claude-Data');
    if (fs.existsSync(claudeDataRoot)) {
      try {
        const subdirs = fs.readdirSync(claudeDataRoot, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^claude_/i.test(d.name))
          .map((d) => path.join(claudeDataRoot, d.name))
          .sort();
        const withConfig = subdirs.find((d) => fs.existsSync(path.join(d, 'claude_desktop_config.json')));
        if (withConfig) return withConfig;
        if (subdirs.length > 0) return subdirs[0];
      } catch {
        // Fall through to legacy paths
      }
    }

    // Priority 2: Legacy Windows Store / MSIX virtualized Roaming path (%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude)
    const packagesRoot = path.join(localAppData, 'Packages');
    if (fs.existsSync(packagesRoot)) {
      try {
        const pkgDirs = fs.readdirSync(packagesRoot, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^Claude_/i.test(d.name))
          .map((d) => path.join(packagesRoot, d.name, 'LocalCache', 'Roaming', 'Claude'))
          .filter((d) => fs.existsSync(d))
          .sort();
        const withConfig = pkgDirs.find((d) => fs.existsSync(path.join(d, 'claude_desktop_config.json')));
        if (withConfig) return withConfig;
        if (pkgDirs.length > 0) return pkgDirs[0];
      } catch {
        // Fall through to classic %APPDATA%\Claude
      }
    }
  }

  // Priority 3: Classic non-MSIX path (%APPDATA%\Claude)
  return path.join(appData, 'Claude');
}

function getPlatformPaths(opts) {
  const home = opts.homeDir || os.homedir();
  const plat = opts.platform || process.platform;
  const isWin = plat === 'win32';
  const isMac = plat === 'darwin';
  const isDefaultHome = path.resolve(home).toLowerCase() === path.resolve(os.homedir()).toLowerCase();
  const appData = opts.appDataDir
    || (isDefaultHome && !opts.customHome && isWin && process.env.APPDATA ? process.env.APPDATA : '')
    || (isWin ? path.join(home, 'AppData', 'Roaming') : path.join(home, '.config'));
  const localAppData = opts.localAppDataDir
    || (isDefaultHome && !opts.customHome && !opts.customAppData && !opts.appDataDir && isWin && process.env.LOCALAPPDATA ? process.env.LOCALAPPDATA : '')
    || (isWin ? path.join(home, 'AppData', 'Local') : '');

  const claudeDesktopDir = isWin
    ? resolveWindowsClaudeDesktopDir(home, appData, localAppData)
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

function unescapeTomlBasicChar(str, i) {
  const esc = str[i];
  if (esc === 'b') return { ch: '\b', advance: 1 };
  if (esc === 't') return { ch: '\t', advance: 1 };
  if (esc === 'n') return { ch: '\n', advance: 1 };
  if (esc === 'f') return { ch: '\f', advance: 1 };
  if (esc === 'r') return { ch: '\r', advance: 1 };
  if (esc === '"') return { ch: '"', advance: 1 };
  if (esc === '\\') return { ch: '\\', advance: 1 };
  if (esc === 'u') {
    const hex = str.slice(i + 1, i + 5);
    if (/^[0-9A-Fa-f]{4}$/.test(hex)) {
      return { ch: String.fromCodePoint(parseInt(hex, 16)), advance: 5 };
    }
    return null;
  }
  if (esc === 'U') {
    const hex = str.slice(i + 1, i + 9);
    if (/^[0-9A-Fa-f]{8}$/.test(hex)) {
      const cp = parseInt(hex, 16);
      if (cp <= 0x10FFFF) return { ch: String.fromCodePoint(cp), advance: 9 };
    }
    return null;
  }
  return null;
}

/**
 * Parse a TOML dotted key string into an array of unquoted segment names.
 * Supports TOML basic-string escapes (\uXXXX, \UXXXXXXXX) and preserves dots inside quotes:
 *   mcp_servers."trim.metrics" -> ["mcp_servers", "trim.metrics"]
 *   mcp_servers."\u0074rim"    -> ["mcp_servers", "trim"]
 */
function parseTomlDottedKey(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return null;
  const segments = [];
  let cur = '';
  let hasToken = false;
  let i = 0;

  while (i < s.length) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t') {
      i += 1;
      continue;
    }
    if (ch === '.') {
      if (!hasToken) return null;
      segments.push(cur);
      cur = '';
      hasToken = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (hasToken) return null;
      i += 1;
      let val = '';
      let closed = false;
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) {
          const dec = unescapeTomlBasicChar(s, i + 1);
          if (!dec) return null;
          val += dec.ch;
          i += 1 + dec.advance;
        } else if (s[i] === '"') {
          closed = true;
          i += 1;
          break;
        } else {
          val += s[i];
          i += 1;
        }
      }
      if (!closed) return null;
      cur = val;
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      if (hasToken) return null;
      i += 1;
      const end = s.indexOf("'", i);
      if (end < 0) return null;
      cur = s.slice(i, end);
      hasToken = true;
      i = end + 1;
      continue;
    }
    // Bare key: A-Za-z0-9_-
    if (hasToken) return null;
    let j = i;
    while (j < s.length && /[A-Za-z0-9_-]/.test(s[j])) j += 1;
    if (j === i) return null;
    cur = s.slice(i, j);
    hasToken = true;
    i = j;
  }

  if (!hasToken) return null;
  segments.push(cur);
  return segments;
}

function parseTomlHeaderSegments(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  const isArrayTable = trimmed.startsWith('[[');
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let endIdx = -1;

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
      if (isArrayTable) {
        if (trimmed[i + 1] === ']') {
          endIdx = i;
          break;
        }
        return null;
      }
      endIdx = i;
      break;
    } else if (ch === '#') {
      return null;
    }
  }
  if (endIdx < 0) return null;
  const after = trimmed.slice(endIdx + (isArrayTable ? 2 : 1)).trim();
  if (after && !after.startsWith('#')) return null;

  const rawKey = trimmed.slice(isArrayTable ? 2 : 1, endIdx);
  const segments = parseTomlDottedKey(rawKey);
  if (!segments) return null;
  return { segments, isArrayTable };
}

/**
 * Advance TOML multiline string state across one line, properly ignoring `# comments`
 * and single-line quoted strings so triple quotes inside comments NEVER corrupt state.
 */
function advanceTomlLineState(line, state) {
  let { inTripleDouble, inTripleSingle } = state;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inTripleDouble) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (line.startsWith('"""', i)) { inTripleDouble = false; i += 2; }
      continue;
    }
    if (inTripleSingle) {
      if (line.startsWith("'''", i)) { inTripleSingle = false; i += 2; }
      continue;
    }
    if (inDouble) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '#') break; // Rest of line is comment
    if (line.startsWith('"""', i)) { inTripleDouble = true; i += 2; continue; }
    if (line.startsWith("'''", i)) { inTripleSingle = true; i += 2; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "'") { inSingle = true; continue; }
  }
  return { inTripleDouble, inTripleSingle };
}

function isTrimTableSegments(segments) {
  return Array.isArray(segments) && segments.length >= 2 && segments[0] === 'mcp_servers' && segments[1] === 'trim';
}

function extractAssignmentKeySegments(line) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let eqIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '#') break;
    else if (ch === '=') { eqIdx = i; break; }
  }
  if (eqIdx < 0) return null;
  const lhs = line.slice(0, eqIdx).trim();
  const rhs = line.slice(eqIdx + 1).trim();
  const segs = parseTomlDottedKey(lhs);
  if (!segs) return null;
  return { segments: segs, rhs };
}

/**
 * Count net unquoted bracket/brace balance delta on a single TOML line (for multiline array/table values).
 */
function countTomlBracketDelta(line, startState) {
  let { inTripleDouble, inTripleSingle } = startState;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let delta = 0;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inTripleDouble) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (line.startsWith('"""', i)) { inTripleDouble = false; i += 2; }
      continue;
    }
    if (inTripleSingle) {
      if (line.startsWith("'''", i)) { inTripleSingle = false; i += 2; }
      continue;
    }
    if (inDouble) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '#') break;
    if (line.startsWith('"""', i)) { inTripleDouble = true; i += 2; continue; }
    if (line.startsWith("'''", i)) { inTripleSingle = true; i += 2; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '[' || ch === '{') delta += 1;
    else if (ch === ']' || ch === '}') delta -= 1;
  }
  return delta;
}

/**
 * Validate resulting TOML structure before writing to disk:
 * checks balanced multiline strings, duplicate table headers, dotted-key implicit tables,
 * and inline-table conflicts.
 */
function validateTomlStructure(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let state = { inTripleDouble: false, inTripleSingle: false };
  let bracketDepth = 0;
  const definedTables = new Set();
  const dottedImplicitTables = new Set();
  const definedKeys = new Set();
  const inlineTables = new Set();
  const arrayTableCounts = new Map();
  let currentPath = [];

  // Resolve any raw header path against the MOST RECENT element index of every enclosing [[array_of_tables]]
  // even when unrelated tables appeared in between (exact TOML 1.0 rule).
  const resolveWithLatestArrayIndices = (rawSegments) => {
    const scoped = [];
    for (let k = 0; k < rawSegments.length; k++) {
      scoped.push(rawSegments[k]);
      if (k < rawSegments.length - 1) {
        const prefixKey = JSON.stringify(scoped);
        if (arrayTableCounts.has(prefixKey)) {
          scoped.push(`#${arrayTableCounts.get(prefixKey) - 1}`);
        }
      }
    }
    return scoped;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const inMulti = state.inTripleDouble || state.inTripleSingle;
    if (!inMulti && bracketDepth === 0) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        if (trimmed.startsWith('[')) {
          const hdr = parseTomlHeaderSegments(line);
          if (!hdr) {
            return { ok: false, error: `Invalid TOML table header at line ${i + 1}: ${trimmed}` };
          }
          const parentScoped = resolveWithLatestArrayIndices(hdr.segments);
          if (hdr.isArrayTable) {
            const scopedArrayKey = JSON.stringify(parentScoped);
            if (definedTables.has(scopedArrayKey) || inlineTables.has(scopedArrayKey)) {
              return { ok: false, error: `TOML conflict at line ${i + 1}: cannot define array table ${trimmed} over existing table` };
            }
            const itemIdx = arrayTableCounts.get(scopedArrayKey) || 0;
            arrayTableCounts.set(scopedArrayKey, itemIdx + 1);
            currentPath = [...parentScoped, `#${itemIdx}`];
          } else {
            const keyStr = JSON.stringify(parentScoped);
            if (definedTables.has(keyStr) || dottedImplicitTables.has(keyStr) || definedKeys.has(keyStr)) {
              return { ok: false, error: `Duplicate TOML table definition at line ${i + 1}: ${trimmed}` };
            }
            definedTables.add(keyStr);
            for (let depth = 1; depth <= parentScoped.length; depth++) {
              const anc = JSON.stringify(parentScoped.slice(0, depth));
              if (inlineTables.has(anc)) {
                return { ok: false, error: `TOML conflict at line ${i + 1}: cannot open ${trimmed} when parent is an inline table` };
              }
            }
            currentPath = parentScoped;
          }
        } else {
          const assign = extractAssignmentKeySegments(line);
          if (assign) {
            const fullPath = [...currentPath, ...assign.segments];
            const fullKey = JSON.stringify(fullPath);
            if (definedKeys.has(fullKey) || definedTables.has(fullKey)) {
              return { ok: false, error: `Duplicate TOML key at line ${i + 1}: ${fullPath.join('.')}` };
            }
            definedKeys.add(fullKey);
            for (let depth = currentPath.length + 1; depth < fullPath.length; depth++) {
              const implKey = JSON.stringify(fullPath.slice(0, depth));
              dottedImplicitTables.add(implKey);
              if (definedTables.has(implKey)) {
                return { ok: false, error: `TOML conflict at line ${i + 1}: dotted key reopens table ${fullPath.slice(0, depth).join('.')}` };
              }
            }
            if (assign.rhs.startsWith('{')) {
              inlineTables.add(fullKey);
              for (const dt of definedTables) {
                const dtArr = JSON.parse(dt);
                if (dtArr.length >= fullPath.length && fullPath.every((p, idx) => dtArr[idx] === p)) {
                  return { ok: false, error: `TOML conflict at line ${i + 1}: inline table conflicts with existing table` };
                }
              }
            }
          }
        }
      }
    }
    bracketDepth = Math.max(0, bracketDepth + countTomlBracketDelta(line, state));
    state = advanceTomlLineState(line, state);
  }

  if (state.inTripleDouble || state.inTripleSingle) {
    return { ok: false, error: 'Unclosed TOML multiline string' };
  }
  return { ok: true };
}

function editCodexTomlContent(content, block, uninstall) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content ? content.replace(/\r\n/g, '\n').split('\n') : [];

  let state = { inTripleDouble: false, inTripleSingle: false };
  let bracketDepth = 0;
  let skippingTrimAssignment = false;
  let currentSegments = [];
  let existed = false;
  let inserted = false;
  const outLines = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const inMulti = state.inTripleDouble || state.inTripleSingle;

    if (skippingTrimAssignment) {
      bracketDepth = Math.max(0, bracketDepth + countTomlBracketDelta(line, state));
      state = advanceTomlLineState(line, state);
      if (!state.inTripleDouble && !state.inTripleSingle && bracketDepth === 0) {
        skippingTrimAssignment = false;
      }
      continue;
    }

    if (!inMulti && bracketDepth === 0) {
      const hdr = parseTomlHeaderSegments(line);
      if (hdr !== null) {
        currentSegments = hdr.segments;
        if (isTrimTableSegments(currentSegments)) {
          existed = true;
          if (!uninstall && !inserted && currentSegments.length === 2) {
            outLines.push(...block.split('\n'));
            inserted = true;
          }
          state = advanceTomlLineState(line, state);
          continue;
        }
      } else {
        // Check assignments at root OR under [mcp_servers] (e.g. `trim.command = "node"`, `"\u0074rim".command = "node"`)
        const assign = extractAssignmentKeySegments(line);
        if (assign) {
          const fullPath = [...currentSegments, ...assign.segments];
          if (fullPath.length === 1 && fullPath[0] === 'mcp_servers' && assign.rhs.startsWith('{')) {
            throw new Error(
              'Existing Codex config.toml defines `mcp_servers` as an inline table (`mcp_servers = { ... }`). ' +
              'To preserve your configuration safely, convert it to `[mcp_servers.<name>]` table sections before running install.js.'
            );
          }
          if (isTrimTableSegments(fullPath)) {
            existed = true;
            bracketDepth = Math.max(0, bracketDepth + countTomlBracketDelta(line, state));
            state = advanceTomlLineState(line, state);
            if (state.inTripleDouble || state.inTripleSingle || bracketDepth > 0) {
              skippingTrimAssignment = true;
            }
            continue;
          }
        }
      }
    }

    const inTrim = isTrimTableSegments(currentSegments);
    bracketDepth = Math.max(0, bracketDepth + countTomlBracketDelta(line, state));
    state = advanceTomlLineState(line, state);
    if (inTrim) continue;
    outLines.push(line);
  }

  if (!uninstall && !inserted) {
    while (outLines.length > 0 && outLines[outLines.length - 1].trim() === '') outLines.pop();
    if (outLines.length > 0) outLines.push('');
    outLines.push(...block.split('\n'));
  }

  // Preserve ALL untouched lines and multiline string contents byte-for-byte (never collapse internal newlines)
  while (outLines.length > 0 && outLines[outLines.length - 1] === '') outLines.pop();
  const finalContent = outLines.length > 0 ? outLines.join(eol) + eol : '';
  const check = validateTomlStructure(finalContent);
  if (!check.ok) {
    throw new Error(`Refusing to write invalid Codex config.toml (${check.error}). Original file was left untouched.`);
  }
  return { existed, content: finalContent };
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

module.exports = { runInstaller, detectTargets, getPlatformPaths, resolveWindowsClaudeDesktopDir, AUTO_RULE_BLOCK };
