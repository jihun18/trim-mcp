#!/usr/bin/env node
'use strict';

/**
 * TRIM MCP Server v2.3 (Model Context Protocol — JSON-RPC 2.0 over stdio)
 * Zero external npm dependencies (Node.js 22+ built-ins only).
 * Features:
 * - Adaptive platform profiles (--profile auto|claude|antigravity|gemini|chatgpt)
 * - Automatic zero-friction instructions via MCP initialize.result.instructions
 * - Official MCP App UI Dashboard (ui://trim/dashboard.html, SEP-1865 + Antigravity entrypoints)
 * - Local telemetry (stats.jsonl) & 5-min prompt cache observation
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  readFileExcerpt,
  searchFiles,
  compressLogText,
  compressLogFile,
  readCachedLogRange,
  evaluateBudget,
  estimateTokens,
  manageCheckpoint,
  recordTrimStat,
  getTrimStats,
  auditInstructionFiles,
  clearTrimStats,
} = require('./trim-core');
const {
  normalizeProfileName,
  detectProfileFromClientInfo,
  getProfile,
  formatToolOutput,
} = require('./profiles');

function parseCliOptions(argv) {
  let profile = process.env.TRIM_PROFILE ? normalizeProfileName(process.env.TRIM_PROFILE) : 'auto';
  const allowedRoots = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--profile' && argv[i + 1]) profile = normalizeProfileName(argv[++i]);
    else if (arg.startsWith('--profile=')) profile = normalizeProfileName(arg.slice('--profile='.length));
    else if (arg === '--root' && argv[i + 1]) allowedRoots.push(argv[++i]);
    else if (arg.startsWith('--root=')) allowedRoots.push(arg.slice('--root='.length));
  }
  return { profile, allowedRoots };
}

const cliOpts = parseCliOptions(process.argv.slice(2));
const explicitProfile = cliOpts.profile;
const cliAllowedRoots = cliOpts.allowedRoots;
let activeProfile = getProfile(explicitProfile);

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const FALLBACK_PROTOCOL_VERSION = '2025-03-26';

const SERVER_INFO = {
  name: 'trim-mcp',
  version: '2.14.7',
};

let lastDashboardAuditDir = null;

const DASHBOARD_URI = 'ui://trim/dashboard.html';
const DASHBOARD_HTML_PATH = process.env.TRIM_APP_HTML || path.join(__dirname, 'ui', 'dashboard.html');

function formatHumanWarningHint(warningStr) {
  if (!warningStr) return '';
  const parts = String(warningStr).split(/\s*;\s*/).filter(Boolean);
  const hints = [];
  for (const w of parts) {
    const ocrM = w.match(/^pdf-no-text-layer-ocr-needed:pages=(.+)$/);
    if (ocrM) {
      hints.push(`p.${ocrM[1]} scanned body not searched (OCR or visual check needed).`);
      continue;
    }
    const partM = w.match(/^pdf-(?:page-partial|partial-pages):pages=([^(\s]+)/);
    if (partM) {
      hints.push(`p.${partM[1]} partially read; some content could not be verified.`);
      continue;
    }
    const failM = w.match(/^pdf-(?:page-failed|failed-pages):pages=([^(\s]+)/);
    if (failM) {
      hints.push(`p.${failM[1]} failed to extract; verify manually.`);
      continue;
    }
    if (w === 'encrypted-office-document') {
      hints.push('Document appears encrypted and cannot be extracted.');
      continue;
    }
    if (w === 'pptx-slide-order-unverified') {
      hints.push('Presentation slide order could not be verified (missing presentation.xml or _rels); slide numbers are unconfirmed.');
      continue;
    }
    if (w === 'pptx-image-only-slides:unverified' || w === 'pptx-visual-media-slides:unverified') {
      hints.push('One or more unverified-order slides contain image/chart media not extracted as text (visual check needed).');
      continue;
    }
    const pptFailM = w.match(/^pptx-failed-slides:slides=(.+)$/);
    if (pptFailM) {
      hints.push(`Slide ${pptFailM[1]} failed to read (missing or damaged slide data); verify manually.`);
      continue;
    }
    const pptImgM = w.match(/^pptx-image-only-slides:slides=(.+)$/);
    if (pptImgM) {
      hints.push(`Slide ${pptImgM[1]} has no extractable text (contains image/visual; visual check needed).`);
      continue;
    }
    const pptVisM = w.match(/^pptx-visual-media-slides:slides=(.+)$/);
    if (pptVisM) {
      hints.push(`Slide ${pptVisM[1]} contains image/chart media not searched as text (visual check recommended).`);
      continue;
    }
    if (w.startsWith('zip-') || w === 'xlsx-row-limit') {
      hints.push(`Document partially extracted (${w}); some entries or rows were skipped.`);
      continue;
    }
    if (!/:pages=/.test(w)) {
      hints.push('Some content could not be verified; affected page unknown.');
    }
  }
  const uniq = [...new Set(hints)];
  return uniq.length > 0 ? `\n\n[Note: ${uniq.join(' ')}]` : '';
}

function buildDashboardPayload(auditDir = null) {
  const stats = getTrimStats();
  const payload = {
    version: SERVER_INFO.version,
    profile: activeProfile.name,
    profileLabel: activeProfile.label,
    ...stats,
  };
  const targetDir = auditDir !== undefined && auditDir !== null && String(auditDir).trim() !== ''
    ? String(auditDir).trim()
    : lastDashboardAuditDir;
  if (targetDir) {
    payload.instructionAudit = auditInstructionFiles(targetDir, { allowedRoots: cliAllowedRoots });
    lastDashboardAuditDir = payload.instructionAudit.root;
  }
  return payload;
}

function buildDashboardSummaryText(payload) {
  const pc = payload.promptCache || {};
  const qg = payload.qualityGuardrail || {};
  const measuredLine = payload.measuredOriginalChars > 0
    ? `Measured file/log inputs: original/extracted ${payload.measuredOriginalChars.toLocaleString()} chars · TRIM response body total ${payload.measuredOutputChars.toLocaleString()} chars (${payload.measuredResponseRatioPct}% of original, incl. raw re-reads)`
    : 'Measured file/log inputs: none recorded yet';
  const lines = [
    `[TRIM Dashboard · v${payload.version} · profile=${payload.profile}]`,
    `Tool calls: ${payload.totalCalls.toLocaleString()} (${payload.totalOps.toLocaleString()} ops, ${payload.cacheHits} file cache hits) · TRIM response body: ${payload.totalOutputChars.toLocaleString()} chars · Raw re-reads: ${qg.rawRecoveries || 0} · Warnings: ${qg.warningsSurfaced || 0}`,
    measuredLine,
    `Checkpoints: ${payload.checkpoints.length}`,
    `5-min Cache: ${pc.advice || 'idle'}`,
  ];
  const audit = payload.instructionAudit;
  if (audit) {
    const reasons = Array.isArray(audit.truncationReasons) && audit.truncationReasons.length > 0
      ? ` (${audit.truncationReasons.join(', ')})`
      : '';
    const truncTag = audit.truncated ? ` · some files not counted${reasons}` : '';
    lines.push(
      `Instruction Files (discovered in ${audit.root} · sum of discovered files only): ${audit.fileCount} files, ~${audit.totalEstTokens.toLocaleString()} est. tokens${truncTag}`
    );
    if (Array.isArray(audit.skippedOversize) && audit.skippedOversize.length > 0) {
      for (const s of audit.skippedOversize.slice(0, 5)) {
        const mb = (s.bytes / (1024 * 1024)).toFixed(2);
        lines.push(`  ! ${s.path}: skipped (exceeds size limit, ${mb} MiB)`);
      }
    }
    const shown = audit.files.slice(0, 10);
    for (const f of shown) {
      lines.push(`  - ${f.path}: ~${f.estTokens.toLocaleString()} est. tokens (${f.chars.toLocaleString()} chars, ${f.lines} lines)`);
    }
    if (audit.files.length > shown.length) {
      lines.push(`  ... (+${audit.files.length - shown.length} more files)`);
    }
  }
  return lines.join('\n');
}

function buildToolsForProfile(profile) {
  const d = profile.toolDescriptions;
  return [
    {
      name: 'trim_read_excerpt',
      description: d.trim_read_excerpt,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Local file path.' },
          query: { type: 'string', description: 'Keywords/question (excerpt mode).' },
          mode: {
            type: 'string',
            enum: ['excerpt', 'outline', 'range'],
            description: 'Mode (default: excerpt).',
          },
          startLine: { type: 'number', description: '1-based start line (range mode).' },
          endLine: { type: 'number', description: '1-based end line (range mode).' },
          page: { type: 'number', description: '1-based physical PDF page number to read directly.' },
          slide: { type: 'number', description: '1-based physical PPTX slide number to read directly.' },
          sheet: { type: 'string', description: 'XLSX sheet name to read directly (optionally combined with cellRange).' },
          cellRange: { type: 'string', description: 'XLSX A1 cell/range to read directly, e.g. "B10", "A1:D20", "10:20", "A:C", or "Sheet!A8:C12".' },
          symbol: { type: 'string', description: 'Named JS/TS function or class declaration to read directly.' },
          maxChars: {
            type: 'number',
            description: `Max output chars (default ${profile.defaultMaxChars}).`,
          },
        },
        required: ['path'],
      },
    },
    {
      name: 'trim_search_files',
      description: d.trim_search_files,
      inputSchema: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Directory path.' },
          query: { type: 'string', description: 'Search query (omit for tree).' },
          mode: { type: 'string', enum: ['search', 'tree'], description: 'search or tree.' },
          extensions: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional ext filter, e.g. [".ts", ".pdf"].',
          },
          maxResults: { type: 'number', description: 'Max matched files (default 15).' },
          maxFiles: { type: 'number', description: 'Max files scanned per page (default 250, max 2000).' },
          offset: { type: 'number', description: 'Zero-based file scan offset for paginating large directories.' },
          maxChars: {
            type: 'number',
            description: `Max search body chars (min 120; excludes MCP wrapper; default ${profile.defaultSearchChars}).`,
          },
        },
        required: ['dir'],
      },
    },
    {
      name: 'trim_compress_log',
      description: d.trim_compress_log,
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Raw log, git diff, or JSON string to compress (mutually exclusive with filePath and refId).' },
          filePath: { type: 'string', description: 'Local log/diff/JSON file path to read and compress server-side before loading raw text into context (mutually exclusive with text and refId).' },
          maxLines: {
            type: 'number',
            description: `Max lines for log mode (default ${profile.defaultLogLines}).`,
          },
          refId: {
            type: 'string',
            description: 'Session refId from a previous trim_compress_log result to read exact raw lines (mutually exclusive with text and filePath).',
          },
          startLine: { type: 'number', description: '1-based start line of original raw log (with refId).' },
          endLine: { type: 'number', description: '1-based end line of original raw log (with refId).' },
          charOffset: { type: 'number', description: '0-based char offset within startLine to continue reading a truncated long line (with refId).' },
          maxChars: { type: 'number', description: 'Max output chars when reading raw lines via refId (default 12000, max 24000).' },
          includeFailureLines: {
            type: 'boolean',
            description: 'Include verbatim ANSI-stripped pytest > and E failure lines (default true for <=5 failures within 1200 chars).',
          },
          includeTracebacks: {
            type: 'boolean',
            description: 'Set true when user asks for full pytest traceback(s) to return verbatim tracebacks on first call within 4000 chars (default false; otherwise use refId).',
          },
        },
      },
    },
    {
      name: 'trim_budget_check',
      description: d.trim_budget_check,
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Prompt or task description.' },
          concise: { type: 'boolean', description: 'Strip filler while keeping full accuracy.' },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'trim_checkpoint',
      description: d.trim_checkpoint,
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['save', 'load', 'list', 'delete'], description: 'Operation.' },
          id: { type: 'string', description: 'Session key (default: "default").' },
          goal: { type: 'string', description: '1-line goal (save).' },
          decisions: { type: 'array', items: { type: 'string' }, description: 'Key decisions (save).' },
          files: { type: 'array', items: { type: 'string' }, description: 'Key files (save).' },
          next: { type: 'array', items: { type: 'string' }, description: 'Next actions (save).' },
          notes: { type: 'string', description: 'Constraints/gotchas (save).' },
        },
        required: ['action'],
      },
    },
    {
      name: 'trim_dashboard',
      title: 'TRIM Saver',
      description: d.trim_dashboard,
      inputSchema: {
        type: 'object',
        properties: {
          dir: {
            type: 'string',
            description: 'Optional project directory to list discovered instruction files (CLAUDE.md, AGENTS.md, GEMINI.md, etc.) and their estimated tokens.',
          },
        },
      },
      _meta: {
        ui: { resourceUri: DASHBOARD_URI },
        'ui/resourceUri': DASHBOARD_URI,
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'TRIM Saver' },
            { type: 'global', title: 'TRIM Saver' },
          ],
        },
      },
    },
    // App-only zero-token tools (hidden from the model; callable only by ui://trim/dashboard.html)
    {
      name: 'trim_app_refresh',
      description: 'Internal dashboard refresh.',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'trim_app_delete_checkpoint',
      description: 'Internal dashboard checkpoint delete.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'trim_app_clear_stats',
      description: 'Internal dashboard stats reset.',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
  ];
}

const RESOURCES = [
  {
    uri: DASHBOARD_URI,
    name: 'TRIM Token Saver Dashboard',
    description: 'Interactive token-savings, 5-min prompt cache, and checkpoint dashboard.',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: { prefersBorder: false },
    },
  },
];

const PROMPTS = [
  {
    name: 'trim-dashboard',
    description: 'Open the live TRIM Token Saver dashboard.',
    arguments: [],
  },
  {
    name: 'trim-handoff',
    description: 'Save a compact ~100-token checkpoint so you can switch to a fresh chat cleanly.',
    arguments: [
      { name: 'id', description: 'Optional checkpoint name (default: "default").', required: false },
    ],
  },
];

let useContentLengthFraming = false;

function writeMessage(msg) {
  const json = JSON.stringify(msg);
  if (useContentLengthFraming) {
    const len = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function handleRequest(req) {
  if (!req || typeof req !== 'object') return;
  const { id, method, params } = req;

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return;
  }

  if (method === 'initialize') {
    if (explicitProfile === 'auto') {
      const detected = detectProfileFromClientInfo(params && params.clientInfo);
      if (detected) activeProfile = getProfile(detected);
    }
    const requestedVersion = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : FALLBACK_PROTOCOL_VERSION;
    writeMessage({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiatedVersion,
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { ...SERVER_INFO, profile: activeProfile.name },
        instructions: activeProfile.autoInstructions,
      },
    });
    return;
  }

  if (method === 'ping') {
    writeMessage({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    writeMessage({ jsonrpc: '2.0', id, result: { tools: buildToolsForProfile(activeProfile) } });
    return;
  }

  if (method === 'resources/list') {
    writeMessage({ jsonrpc: '2.0', id, result: { resources: RESOURCES } });
    return;
  }

  if (method === 'resources/read') {
    const uri = params && params.uri;
    if (uri === DASHBOARD_URI) {
      const html = fs.readFileSync(DASHBOARD_HTML_PATH, 'utf8');
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: DASHBOARD_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: html,
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      });
    } else {
      writeMessage({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource: ${uri}` } });
    }
    return;
  }

  if (method === 'prompts/list') {
    writeMessage({ jsonrpc: '2.0', id, result: { prompts: PROMPTS } });
    return;
  }

  if (method === 'prompts/get') {
    const pName = params && params.name;
    const pArgs = (params && params.arguments) || {};
    if (pName === 'trim-dashboard') {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          description: 'Open TRIM Token Saver dashboard',
          messages: [
            { role: 'user', content: { type: 'text', text: 'Call trim_dashboard to show my live token savings and checkpoints.' } },
          ],
        },
      });
    } else if (pName === 'trim-handoff') {
      const cpId = pArgs.id || 'default';
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          description: 'Save compact checkpoint handoff',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Save our current goal, key decisions, touched files, and immediate next steps via trim_checkpoint(action="save", id="${cpId}") so I can continue cleanly in a fresh chat.`,
              },
            },
          ],
        },
      });
    } else {
      writeMessage({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown prompt: ${pName}` } });
    }
    return;
  }

  if (method === 'tools/call') {
    const toolName = params && params.name;
    const args = (params && params.arguments) || {};
    try {
      let textResult = '';
      let structuredContent;

      if (toolName === 'trim_read_excerpt') {
        const maxChars = args.maxChars !== undefined ? args.maxChars : activeProfile.defaultMaxChars;
        const res = readFileExcerpt(args.path, args.query || '', maxChars, {
          mode: args.mode || 'excerpt',
          startLine: args.startLine,
          endLine: args.endLine,
          page: args.page,
          slide: args.slide,
          sheet: args.sheet,
          cellRange: args.cellRange,
          symbol: args.symbol,
          allowedRoots: cliAllowedRoots,
        });
        const hasQualityWarning = Boolean(
          res.warning ||
          res.ocrNeeded ||
          res.truncated ||
          (res.pageStatus && res.pageStatus !== 'ok' && res.pageStatus !== 'empty') ||
          (res.slideStatus && res.slideStatus !== 'ok' && res.slideStatus !== 'empty')
        );
        const isVerbatimMode =
          res.mode === 'page' ||
          res.mode === 'slide' ||
          res.mode === 'xlsx-range' ||
          res.mode === 'symbol' ||
          res.mode === 'range';
        const normPathKey = process.platform === 'win32'
          ? String(res.path || res.file || '').toLowerCase()
          : String(res.path || res.file || '');
        const pathHash = crypto.createHash('sha256').update(normPathKey).digest('hex').slice(0, 12);
        const readCoord =
          res.mode === 'page' && res.page ? `p.${res.page}`
            : res.mode === 'slide' && res.slide ? `Slide ${res.slide}`
              : res.mode === 'xlsx-range' ? (res.cellRange === 'all rows' ? String(res.sheet || '') : `${res.sheet}!${res.cellRange}`)
                : res.mode === 'symbol' && res.symbol ? `${res.symbol} (L${res.startLine}-L${res.endLine})`
                  : res.mode === 'range' && res.startLine ? `L${res.startLine}-L${res.endLine}`
                    : res.mode === 'outline' && res.totalLines ? `outline (${res.totalLines}L)`
                      : undefined;
        recordTrimStat({
          tool: toolName,
          profile: activeProfile.name,
          target: `${res.file} (${res.mode})`,
          opId: res.originalChars > 0 ? `file:${pathHash}:${res.originalChars}` : undefined,
          coord: readCoord,
          fileFormat: res.format,
          originalChars: res.originalChars,
          outputChars: res.outputChars,
          savedPct: res.savedPct,
          cached: res.cached,
          estimated: false,
          fidelity: isVerbatimMode
            ? (hasQualityWarning ? 'partial-warning' : 'verbatim')
            : (hasQualityWarning ? 'partial-warning' : 'summary'),
          warningFlagged: hasQualityWarning,
          warningDetail: res.warning || (res.truncated ? 'output truncated' : (res.pageStatus && res.pageStatus !== 'ok' && res.pageStatus !== 'empty' ? `page status=${res.pageStatus}` : (res.slideStatus && res.slideStatus !== 'ok' && res.slideStatus !== 'empty' ? `slide status=${res.slideStatus}` : undefined))),
        });
        const cacheTag = res.cached ? ' · cached' : '';
        const encTag = res.encoding && res.encoding !== 'utf-8' ? ` · ${res.encoding}` : '';
        const warnTag = res.warning
          ? (res.truncated
              ? ` · PARTIAL/TRUNCATED (${res.warning})`
              : (res.ocrNeeded ? ` · PARTIAL/OCR NEEDED (${res.warning})` : ` · WARNING (${res.warning})`))
          : (res.truncated ? ' · TRUNCATED' : '');
        const hintSuffix = res.warning ? formatHumanWarningHint(res.warning) : '';
        if (res.mode === 'page') {
          const meta = `TRIM Page: ${res.file} (${res.format.toUpperCase()}${encTag}) · p.${res.page}/${res.totalPages} · status=${res.pageStatus} · -${res.savedPct}%${cacheTag}${warnTag}`;
          textResult = formatToolOutput(activeProfile, 'page', meta, res.text + hintSuffix);
        } else if (res.mode === 'slide') {
          const meta = `TRIM Slide: ${res.file} (${res.format.toUpperCase()}${encTag}) · Slide ${res.slide}/${res.totalSlides} · status=${res.slideStatus} · -${res.savedPct}%${cacheTag}${warnTag}`;
          textResult = formatToolOutput(activeProfile, 'slide', meta, res.text + hintSuffix);
        } else if (res.mode === 'xlsx-range') {
          const rangeTag = res.cellRange === 'all rows' ? res.sheet : `${res.sheet}!${res.cellRange}`;
          const meta = `TRIM Sheet: ${res.file} (${res.format.toUpperCase()}${encTag}) · ${rangeTag} · ${res.matchedRows} rows · -${res.savedPct}%${cacheTag}${warnTag}`;
          textResult = formatToolOutput(activeProfile, 'sheet', meta, res.text + hintSuffix);
        } else if (res.mode === 'symbol') {
          const scopeTag = res.scope ? ` · in ${res.scope}` : '';
          const meta = `TRIM Symbol: ${res.file} (${res.format.toUpperCase()}${encTag}) · ${res.symbolKind} ${res.symbol}${scopeTag} · L${res.startLine}-L${res.endLine}/${res.totalLines} · -${res.savedPct}%${cacheTag}${warnTag}`;
          textResult = formatToolOutput(activeProfile, 'symbol', meta, res.text + hintSuffix);
        } else if (res.mode === 'symbol-candidates') {
          const meta = `TRIM Symbol Candidates: ${res.file} (${res.format.toUpperCase()}${encTag}) · ${res.symbol} (${res.matchedCount} matches)${cacheTag}${warnTag}`;
          textResult = formatToolOutput(activeProfile, 'symbol', meta, res.text + hintSuffix);
        } else if (res.mode === 'outline') {
          const meta = `TRIM Outline: ${res.file} (${res.format.toUpperCase()}${encTag}) · ${res.totalLines} lines · ${res.outlineItems} items · -${res.savedPct}%${cacheTag}${warnTag}`;
          textResult = formatToolOutput(activeProfile, 'outline', meta, res.text + hintSuffix);
        } else if (res.mode === 'range') {
          const meta = `TRIM Range: ${res.file} (${res.format.toUpperCase()}${encTag}) · L${res.startLine}-L${res.endLine}/${res.totalLines} · -${res.savedPct}%${cacheTag}${warnTag}`;
          textResult = formatToolOutput(activeProfile, 'range', meta, res.text + hintSuffix);
        } else {
          const meta = `TRIM Excerpt: ${res.file} (${res.format.toUpperCase()}${encTag}) · ${res.originalChars.toLocaleString()} -> ${res.outputChars.toLocaleString()} chars (-${res.savedPct}%)${cacheTag}${warnTag}`;
          textResult = formatToolOutput(activeProfile, 'excerpt', meta, res.text + hintSuffix);
        }
      } else if (toolName === 'trim_search_files') {
        const res = searchFiles(args.dir, args.query || '', {
          mode: args.mode,
          extensions: args.extensions,
          maxResults: args.maxResults,
          maxFiles: args.maxFiles,
          offset: args.offset,
          maxChars: args.maxChars !== undefined ? args.maxChars : activeProfile.defaultSearchChars,
          allowedRoots: cliAllowedRoots,
        });
        const approxFull = Math.max(res.text.length, res.scannedFiles * 1800);
        const savedPct = approxFull > 0 ? Math.max(0, Math.round((1 - res.text.length / approxFull) * 100)) : 0;
        recordTrimStat({
          tool: toolName,
          profile: activeProfile.name,
          target: path.basename(res.root) || res.root,
          originalChars: approxFull,
          outputChars: res.text.length,
          savedPct,
          estimated: true,
          fidelity: 'summary',
          warningFlagged: Boolean(res.partialFiles && res.partialFiles.length > 0),
          warningDetail: res.partialFiles && res.partialFiles.length > 0
            ? res.partialFiles.slice(0, 2).map((p) => `${p.rel}: ${p.warning}`).join('; ')
            : undefined,
        });
        const partialTag = (res.scanTruncated || (res.truncated && res.nextOffset != null))
          ? ` · PARTIAL (next offset=${res.nextOffset})`
          : '';
        const outTruncTag = res.outputTruncated ? ' · TRUNCATED (maxChars)' : '';
        const docWarnTag = res.partialFiles && res.partialFiles.length > 0
          ? ` · ${res.partialFiles.length} PARTIAL DOC(S)`
          : '';
        const meta =
          res.mode === 'tree'
            ? `TRIM Tree: ${res.root} · ${res.scannedFiles} files${partialTag}${outTruncTag}`
            : `TRIM Search: ${res.root} · ${res.matchedFiles}/${res.scannedFiles} files matched${partialTag}${outTruncTag}${docWarnTag}`;
        textResult = formatToolOutput(activeProfile, 'search', meta, res.text);
      } else if (toolName === 'trim_compress_log') {
        const hasRefId = args.refId !== undefined && args.refId !== null && String(args.refId).trim() !== '';
        const hasFilePath = args.filePath !== undefined && args.filePath !== null && String(args.filePath).trim() !== '';
        const hasText = args.text !== undefined && args.text !== null;
        const providedModes = [
          hasRefId ? 'refId' : null,
          hasFilePath ? 'filePath' : null,
          hasText ? 'text' : null,
        ].filter(Boolean);
        if (providedModes.length > 1) {
          throw new Error(`Provide exactly one of "text", "filePath", or "refId", not multiple (${providedModes.join(', ')}).`);
        }
        if (providedModes.length === 0) {
          throw new Error('Provide exactly one of "text" (log/diff/JSON string), "filePath" (local log file to compress server-side), or "refId" (to read raw lines from a previously compressed log).');
        }
        if (hasRefId) {
          const res = readCachedLogRange(args.refId, args.startLine, args.endLine, {
            charOffset: args.charOffset,
            maxChars: args.maxChars,
          });
          recordTrimStat({
            tool: toolName,
            profile: activeProfile.name,
            target: `raw:${res.refId}`,
            opId: `log:${res.refId}`,
            coord: `L${res.startLine}-L${res.endLine}`,
            followUp: true,
            originalChars: res.originalChars,
            outputChars: res.outputChars,
            savedPct: 0,
            cached: true,
            estimated: false,
            fidelity: 'raw-recovery',
          });
          const offsetTag = res.truncated && res.nextStartLine === res.endLine && res.nextCharOffset > 0
            ? ` · chars=${res.charOffset}..${res.endCharOffset}`
            : (res.charOffset > 0 ? ` · charOffset=${res.charOffset}` : '');
          const nextTag = res.truncated
            ? (res.nextCharOffset > 0
                ? ` · TRUNCATED · next: startLine=${res.nextStartLine}, endLine=${res.nextEndLine}, charOffset=${res.nextCharOffset}`
                : ` · TRUNCATED · next: startLine=${res.nextStartLine}, endLine=${res.nextEndLine}`)
            : '';
          const meta = `TRIM Raw Log: refId=${res.refId} · L${res.startLine}-L${res.endLine}/${res.totalLines}${offsetTag} (-${res.savedPct}%)${nextTag}`;
          textResult = formatToolOutput(activeProfile, 'log', meta, res.text);
        } else {
          const maxLines = args.maxLines !== undefined ? args.maxLines : activeProfile.defaultLogLines;
          const compressOpts = {};
          if (args.includeFailureLines !== undefined) {
            compressOpts.includeFailureLines = Boolean(args.includeFailureLines);
          }
          if (args.includeTracebacks !== undefined) {
            compressOpts.includeTracebacks = Boolean(args.includeTracebacks);
          }
          const res = hasFilePath
            ? compressLogFile(args.filePath, maxLines, { allowedRoots: cliAllowedRoots, ...compressOpts })
            : compressLogText(String(args.text), maxLines, compressOpts);
          const originalChars = hasFilePath ? res.originalChars : String(args.text).length;
          const modeLabel =
            res.mode === 'lossless-json' ? 'json-array'
              : res.mode === 'json-unmodified' ? 'json-raw'
              : res.mode === 'git-diff' ? `git-diff (${res.originalLines}L)`
              : res.mode === 'cli-tsc' ? `tsc (${res.errorCount}E)`
              : res.mode === 'cli-eslint' ? `eslint (${res.errorCount}E/${res.warningCount}W)`
              : res.mode === 'cli-pytest' ? `pytest (${res.failedCount}F/${res.errorCount}E)`
              : `${res.originalLines} lines`;
          recordTrimStat({
            tool: toolName,
            profile: activeProfile.name,
            target: res.file ? `${res.file} (${modeLabel})` : modeLabel,
            opId: res.refId ? `log:${res.refId}` : undefined,
            originalChars,
            outputChars: res.text.length,
            savedPct: res.savedPct,
            estimated: false,
            fidelity: (res.mode === 'lossless-json' || res.mode === 'json-unmodified' || res.mode === 'git-diff') ? 'lossless' : 'recoverable',
            warningFlagged: Boolean(res.partialParse || res.rawCacheSkipReason === 'exceeds-max-entry-bytes'),
            warningDetail: res.partialParse
              ? `${res.mode}: partial parse`
              : (res.rawCacheSkipReason === 'exceeds-max-entry-bytes' ? 'raw not cached (>size limit)' : undefined),
          });
          const fileTag = res.file ? ` · ${res.file}${res.encoding && res.encoding !== 'utf-8' ? ` (${res.encoding})` : ''}` : '';
          const refTag = res.refId
            ? ` · refId=${res.refId} (L1-L${res.rawTotalLines} raw cached ${res.rawTtlLabel})`
            : (res.rawCacheSkipReason === 'exceeds-max-entry-bytes' ? ' · raw not cached (>size limit)' : '');
          const meta =
            res.mode === 'lossless-json'
              ? `TRIM Lossless JSON${fileTag}: -${res.savedPct}% chars${refTag}`
              : res.mode === 'json-unmodified'
                ? `TRIM JSON${fileTag} (unmodified for exact fidelity)${refTag}`
                : res.mode === 'git-diff'
                  ? `TRIM Git Diff${fileTag}: ${res.originalLines} -> ${res.outputLines} lines (-${res.savedPct}%${res.lockfilesCollapsed ? `, ${res.lockfilesCollapsed} lockfile collapsed` : ''})${refTag}`
                  : res.mode === 'cli-tsc'
                    ? `TRIM tsc${res.partialParse ? ` (partial parse: ${res.errorCount}E vs ${res.reportedErrorCount}E reported)` : `: ${res.errorCount}E${res.warningCount ? `/${res.warningCount}W` : ''}`}${fileTag} · ${res.originalLines} -> ${res.outputLines} lines (-${res.savedPct}%)${refTag}`
                    : res.mode === 'cli-eslint'
                      ? `TRIM eslint${res.partialParse ? ` (partial parse: ${res.errorCount}E/${res.warningCount}W vs ${res.reportedErrorCount}E/${res.reportedWarningCount}W reported)` : `: ${res.errorCount}E/${res.warningCount}W`}${fileTag} · ${res.originalLines} -> ${res.outputLines} lines (-${res.savedPct}%)${refTag}`
                      : res.mode === 'cli-pytest'
                        ? `TRIM pytest${res.partialParse ? ` (partial parse: ${res.failedCount}F/${res.errorCount}E vs ${res.reportedFailedCount}F/${res.reportedErrorCount}E reported)` : `: ${res.failedCount}F${res.errorCount ? `/${res.errorCount}E` : ''}/${res.passedCount}P${res.xpassedCount ? `/${res.xpassedCount}XP` : ''}`}${fileTag} · ${res.originalLines} -> ${res.outputLines} lines (-${res.savedPct}%)${refTag}`
                        : `TRIM Compressed Log${fileTag}: ${res.originalLines} -> ${res.outputLines} lines (-${res.savedPct}%)${refTag}`;
          textResult = formatToolOutput(activeProfile, 'log', meta, res.text);
        }
      } else if (toolName === 'trim_budget_check') {
        const res = evaluateBudget(args.prompt || '', Boolean(args.concise));
        const stats = getTrimStats();
        res.profile = activeProfile.name;
        res.platformHint = activeProfile.budgetHint;
        res.promptCache = stats.promptCache;
        textResult = JSON.stringify(res, null, 2);
      } else if (toolName === 'trim_checkpoint') {
        // Strictly whitelist only public schema fields (block internal storePath injection)
        const safeArgs = {
          action: args.action,
          id: args.id,
          goal: args.goal,
          decisions: args.decisions,
          files: args.files,
          next: args.next,
          notes: args.notes,
        };
        const res = manageCheckpoint(safeArgs);
        if (res.action === 'save') {
          recordTrimStat({
            tool: toolName,
            profile: activeProfile.name,
            target: `save:${res.id}`,
            originalChars: 12000,
            outputChars: res.text.length,
            savedPct: Math.max(0, Math.round((1 - res.text.length / 12000) * 100)),
            estimated: true,
          });
        }
        textResult =
          activeProfile.outputFormat === 'xml'
            ? `<trim_checkpoint action="${res.action}">\n${res.text}\n</trim_checkpoint>`
            : res.text;
      } else if (toolName === 'trim_dashboard' || toolName === 'trim_app_refresh') {
        structuredContent = buildDashboardPayload(args.dir);
        textResult = buildDashboardSummaryText(structuredContent);
      } else if (toolName === 'trim_app_delete_checkpoint') {
        manageCheckpoint({ action: 'delete', id: args.id });
        structuredContent = buildDashboardPayload();
        textResult = buildDashboardSummaryText(structuredContent);
      } else if (toolName === 'trim_app_clear_stats') {
        clearTrimStats();
        structuredContent = buildDashboardPayload();
        textResult = buildDashboardSummaryText(structuredContent);
      } else {
        writeMessage({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        });
        return;
      }

      const resultObj = { content: [{ type: 'text', text: textResult }] };
      if (structuredContent !== undefined) resultObj.structuredContent = structuredContent;

      writeMessage({ jsonrpc: '2.0', id, result: resultObj });
    } catch (err) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Error: ${err && err.message ? err.message : String(err)}` }],
        },
      });
    }
    return;
  }

  if (id !== undefined) {
    writeMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

// Support both byte-safe LSP Content-Length framing and newline-delimited JSON-RPC
const HEADER_PREFIX = Buffer.from('Content-Length:');
const HEADER_DELIM = Buffer.from('\r\n\r\n');
let buffer = Buffer.alloc(0);

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length > 0) {
    if (buffer.length >= HEADER_PREFIX.length && buffer.subarray(0, HEADER_PREFIX.length).equals(HEADER_PREFIX)) {
      useContentLengthFraming = true;
      const headerEnd = buffer.indexOf(HEADER_DELIM);
      if (headerEnd === -1) return;
      const header = buffer.subarray(0, headerEnd).toString('ascii');
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }
      const len = parseInt(m[1], 10);
      const bodyStart = headerEnd + 4;
      if (buffer.length < bodyStart + len) return;
      const bodyStr = buffer.subarray(bodyStart, bodyStart + len).toString('utf8');
      buffer = buffer.subarray(bodyStart + len);
      try { handleRequest(JSON.parse(bodyStr)); } catch {}
    } else if (buffer.length < HEADER_PREFIX.length && HEADER_PREFIX.subarray(0, buffer.length).equals(buffer)) {
      return;
    } else {
      const nl = buffer.indexOf(0x0a);
      if (nl === -1) return;
      const line = buffer.subarray(0, nl).toString('utf8').trim();
      buffer = buffer.subarray(nl + 1);
      if (!line) continue;
      try { handleRequest(JSON.parse(line)); } catch {}
    }
  }
});
