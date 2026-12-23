#!/usr/bin/env node
'use strict';

/**
 * TRIM MCP Server v2.0 (Model Context Protocol — JSON-RPC 2.0 over stdio)
 * Zero external npm dependencies (Node.js 22+ built-ins only).
 * Works with Claude Desktop (Free/Pro), Claude Code, Antigravity, OpenAI Codex CLI, and Cursor.
 */

const {
  readFileExcerpt,
  searchFiles,
  compressLogText,
  evaluateBudget,
} = require('./trim-core');

const SERVER_INFO = {
  name: 'trim-mcp',
  version: '2.0.0',
};

// Keep tool schemas concise so MCP definitions themselves consume minimal tokens per turn.
const TOOLS = [
  {
    name: 'trim_read_excerpt',
    description:
      'Read a local file (code, TXT, MD, PDF, DOCX, HWPX, HWP) without wasting tokens. Modes: "excerpt" (BM25 + Korean/code query excerpt with line numbers), "outline" (symbols/headings map, ~95% smaller), or "range" (lossless exact startLine-endLine slice).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Local file path.' },
        query: { type: 'string', description: 'Keywords or question (used in excerpt mode).' },
        mode: {
          type: 'string',
          enum: ['excerpt', 'outline', 'range'],
          description: 'Reading mode (default: excerpt).',
        },
        startLine: { type: 'number', description: 'Start line for range mode (1-based).' },
        endLine: { type: 'number', description: 'End line for range mode (1-based).' },
        maxChars: { type: 'number', description: 'Max output chars (default 4800, range 600-24000).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'trim_search_files',
    description:
      'Search a local folder (code, docs, PDF/DOCX/HWPX/HWP; auto-skips node_modules/.git/dist) and return ranked file paths + matching line snippets, or a compact file tree (mode="tree").',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Directory path to search.' },
        query: { type: 'string', description: 'Search query (omit for tree mode).' },
        mode: { type: 'string', enum: ['search', 'tree'], description: 'Default: search if query given, else tree.' },
        extensions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional extension filter, e.g. [".ts", ".md", ".pdf"].',
        },
        maxResults: { type: 'number', description: 'Max matched files (default 15).' },
        maxChars: { type: 'number', description: 'Max output chars (default 4500).' },
      },
      required: ['dir'],
    },
  },
  {
    name: 'trim_compress_log',
    description:
      'Compress verbose logs/stack traces (strips ANSI, dedupes repeats, folds node_modules frames, keeps errors & test summaries) OR losslessly compacts repetitive JSON arrays into columnar schema+rows.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Raw log, terminal output, or JSON string.' },
        maxLines: { type: 'number', description: 'Max lines for log mode (default 80, range 20-300).' },
      },
      required: ['text'],
    },
  },
  {
    name: 'trim_budget_check',
    description:
      'Score task complexity (0-100) and return quality-preserving TALE / Plan-and-Budget / CONCISON token guidance.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Prompt or task description.' },
        concise: { type: 'boolean', description: 'Strip filler while preserving full technical accuracy.' },
      },
      required: ['prompt'],
    },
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
    writeMessage({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: (params && params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    });
    return;
  }

  if (method === 'ping') {
    writeMessage({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params && params.name;
    const args = (params && params.arguments) || {};
    try {
      let textResult = '';
      if (toolName === 'trim_read_excerpt') {
        const res = readFileExcerpt(args.path, args.query || '', args.maxChars, {
          mode: args.mode || 'excerpt',
          startLine: args.startLine,
          endLine: args.endLine,
        });
        const cacheTag = res.cached ? ' · cached' : '';
        if (res.mode === 'outline') {
          textResult =
            `[TRIM Outline: ${res.file} (${res.format.toUpperCase()}) · ${res.totalLines} lines · ${res.outlineItems} items · -${res.savedPct}%${cacheTag}]\n\n` +
            res.text;
        } else if (res.mode === 'range') {
          textResult =
            `[TRIM Range: ${res.file} (${res.format.toUpperCase()}) · L${res.startLine}-L${res.endLine}/${res.totalLines} · -${res.savedPct}%${cacheTag}]\n\n` +
            res.text;
        } else {
          textResult =
            `[TRIM Excerpt: ${res.file} (${res.format.toUpperCase()}) · ${res.originalChars.toLocaleString()} -> ${res.outputChars.toLocaleString()} chars (-${res.savedPct}%)${cacheTag}]\n\n` +
            res.text;
        }
      } else if (toolName === 'trim_search_files') {
        const res = searchFiles(args.dir, args.query || '', {
          mode: args.mode,
          extensions: args.extensions,
          maxResults: args.maxResults,
          maxChars: args.maxChars,
        });
        const header =
          res.mode === 'tree'
            ? `[TRIM Tree: ${res.root} · ${res.scannedFiles} files]`
            : `[TRIM Search: ${res.root} · ${res.matchedFiles}/${res.scannedFiles} files matched]`;
        textResult = `${header}\n\n${res.text}`;
      } else if (toolName === 'trim_compress_log') {
        const res = compressLogText(args.text || '', args.maxLines || 80);
        const label =
          res.mode === 'lossless-json'
            ? `[TRIM Lossless JSON: -${res.savedPct}% chars]`
            : `[TRIM Compressed Log: ${res.originalLines} -> ${res.outputLines} lines (-${res.savedPct}%)]`;
        textResult = `${label}\n\n${res.text}`;
      } else if (toolName === 'trim_budget_check') {
        const res = evaluateBudget(args.prompt || '', Boolean(args.concise));
        textResult = JSON.stringify(res, null, 2);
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
      // Wait for more bytes in case a Content-Length header arrived split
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
