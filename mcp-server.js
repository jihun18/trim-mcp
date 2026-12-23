#!/usr/bin/env node
'use strict';

/**
 * TRIM MCP Server v2.2 (Model Context Protocol — JSON-RPC 2.0 over stdio)
 * Zero external npm dependencies (Node.js 22+ built-ins only).
 * Supports --profile auto|claude|antigravity|gemini|chatgpt (or env TRIM_PROFILE).
 * When --profile auto (default), detects the host AI automatically from initialize.clientInfo.
 */

const {
  readFileExcerpt,
  searchFiles,
  compressLogText,
  evaluateBudget,
  manageCheckpoint,
} = require('./trim-core');
const {
  normalizeProfileName,
  detectProfileFromClientInfo,
  getProfile,
  formatToolOutput,
} = require('./profiles');

function parseCliProfile(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--profile' && argv[i + 1]) return normalizeProfileName(argv[i + 1]);
    if (arg.startsWith('--profile=')) return normalizeProfileName(arg.slice('--profile='.length));
  }
  if (process.env.TRIM_PROFILE) return normalizeProfileName(process.env.TRIM_PROFILE);
  return 'auto';
}

const explicitProfile = parseCliProfile(process.argv.slice(2));
let activeProfile = getProfile(explicitProfile);

const SERVER_INFO = {
  name: 'trim-mcp',
  version: '2.2.0',
};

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
          maxChars: {
            type: 'number',
            description: `Max output chars (default ${profile.defaultSearchChars}).`,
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
          text: { type: 'string', description: 'Raw log, stack trace, or JSON string.' },
          maxLines: {
            type: 'number',
            description: `Max lines for log mode (default ${profile.defaultLogLines}).`,
          },
        },
        required: ['text'],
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
  ];
}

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
    writeMessage({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: (params && params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { ...SERVER_INFO, profile: activeProfile.name },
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

  if (method === 'tools/call') {
    const toolName = params && params.name;
    const args = (params && params.arguments) || {};
    try {
      let textResult = '';
      if (toolName === 'trim_read_excerpt') {
        const maxChars = args.maxChars !== undefined ? args.maxChars : activeProfile.defaultMaxChars;
        const res = readFileExcerpt(args.path, args.query || '', maxChars, {
          mode: args.mode || 'excerpt',
          startLine: args.startLine,
          endLine: args.endLine,
        });
        const cacheTag = res.cached ? ' · cached' : '';
        const encTag = res.encoding && res.encoding !== 'utf-8' ? ` · ${res.encoding}` : '';
        if (res.mode === 'outline') {
          const meta = `TRIM Outline: ${res.file} (${res.format.toUpperCase()}${encTag}) · ${res.totalLines} lines · ${res.outlineItems} items · -${res.savedPct}%${cacheTag}`;
          textResult = formatToolOutput(activeProfile, 'outline', meta, res.text);
        } else if (res.mode === 'range') {
          const meta = `TRIM Range: ${res.file} (${res.format.toUpperCase()}${encTag}) · L${res.startLine}-L${res.endLine}/${res.totalLines} · -${res.savedPct}%${cacheTag}`;
          textResult = formatToolOutput(activeProfile, 'range', meta, res.text);
        } else {
          const meta = `TRIM Excerpt: ${res.file} (${res.format.toUpperCase()}${encTag}) · ${res.originalChars.toLocaleString()} -> ${res.outputChars.toLocaleString()} chars (-${res.savedPct}%)${cacheTag}`;
          textResult = formatToolOutput(activeProfile, 'excerpt', meta, res.text);
        }
      } else if (toolName === 'trim_search_files') {
        const res = searchFiles(args.dir, args.query || '', {
          mode: args.mode,
          extensions: args.extensions,
          maxResults: args.maxResults,
          maxChars: args.maxChars !== undefined ? args.maxChars : activeProfile.defaultSearchChars,
        });
        const meta =
          res.mode === 'tree'
            ? `TRIM Tree: ${res.root} · ${res.scannedFiles} files`
            : `TRIM Search: ${res.root} · ${res.matchedFiles}/${res.scannedFiles} files matched`;
        textResult = formatToolOutput(activeProfile, 'search', meta, res.text);
      } else if (toolName === 'trim_compress_log') {
        const maxLines = args.maxLines !== undefined ? args.maxLines : activeProfile.defaultLogLines;
        const res = compressLogText(args.text || '', maxLines);
        const meta =
          res.mode === 'lossless-json'
            ? `TRIM Lossless JSON: -${res.savedPct}% chars`
            : `TRIM Compressed Log: ${res.originalLines} -> ${res.outputLines} lines (-${res.savedPct}%)`;
        textResult = formatToolOutput(activeProfile, 'log', meta, res.text);
      } else if (toolName === 'trim_budget_check') {
        const res = evaluateBudget(args.prompt || '', Boolean(args.concise));
        res.profile = activeProfile.name;
        res.platformHint = activeProfile.budgetHint;
        textResult = JSON.stringify(res, null, 2);
      } else if (toolName === 'trim_checkpoint') {
        const res = manageCheckpoint(args);
        textResult =
          activeProfile.outputFormat === 'xml'
            ? `<trim_checkpoint action="${res.action}">\n${res.text}\n</trim_checkpoint>`
            : res.text;
      } else {
        writeMessage({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        });
        return;
      }

      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: textResult }],
        },
      });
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
