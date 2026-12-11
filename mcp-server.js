#!/usr/bin/env node
'use strict';

/**
 * TRIM MCP Server (Model Context Protocol — JSON-RPC 2.0 over stdio)
 * Zero external npm dependencies (Node.js 22+ built-ins only).
 * Works with Antigravity, OpenAI Codex CLI, Claude Code, and Cursor.
 */

const { readFileExcerpt, compressLogText, evaluateBudget } = require('./trim-core');

const SERVER_INFO = {
  name: 'trim-mcp',
  version: '1.0.0',
};

const TOOLS = [
  {
    name: 'trim_read_excerpt',
    description:
      'Read a large local file (code, log, TXT, MD, PDF, DOCX, HWP/HWPX) and return ONLY the query-relevant excerpt (LongLLMLingua-style compression, 50-80% fewer input tokens). Use this instead of reading huge files in full.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or relative path to the local file.' },
        query: { type: 'string', description: 'User question or keywords to prioritize relevant sections.' },
        maxChars: { type: 'number', description: 'Maximum characters to return (default 4800, range 600-20000).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'trim_compress_log',
    description:
      'Compress a verbose terminal log, build output, or stack trace by deduplicating repeated lines and preserving errors, warnings, head, and tail.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Raw log or command output text to compress.' },
        maxLines: { type: 'number', description: 'Target maximum output lines (default 80, range 20-300).' },
      },
      required: ['text'],
    },
  },
  {
    name: 'trim_budget_check',
    description:
      'Score task complexity (0-100) and return Plan-and-Budget (ICLR 2026), TALE (ACL 2025), and CONCISON (AACL 2026) token-budget guidance to prevent overthinking.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The user prompt or task description.' },
        concise: { type: 'boolean', description: 'Enable Concise Output Mode (skip filler/greetings).' },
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
        const res = readFileExcerpt(args.path, args.query || '', args.maxChars || 4800);
        textResult =
          `[TRIM Excerpt: ${res.file} (${res.format.toUpperCase()}) · ${res.originalChars.toLocaleString()} -> ${res.outputChars.toLocaleString()} chars (-${res.savedPct}%)]\n\n` +
          res.text;
      } else if (toolName === 'trim_compress_log') {
        const res = compressLogText(args.text || '', args.maxLines || 80);
        textResult =
          `[TRIM Compressed Log: ${res.originalLines} -> ${res.outputLines} lines (-${res.savedPct}%)]\n\n` +
          res.text;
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

// Support both LSP-style Content-Length framing and newline-delimited JSON-RPC
let buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length > 0) {
    const str = buffer.toString('utf8');
    if (str.startsWith('Content-Length:')) {
      useContentLengthFraming = true;
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const header = buffer.slice(0, headerEnd).toString('utf8');
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        buffer = buffer.slice(headerEnd + 4);
        continue;
      }
      const len = parseInt(m[1], 10);
      const bodyStart = headerEnd + 4;
      if (buffer.length < bodyStart + len) return;
      const bodyStr = buffer.slice(bodyStart, bodyStart + len).toString('utf8');
      buffer = buffer.slice(bodyStart + len);
      try { handleRequest(JSON.parse(bodyStr)); } catch {}
    } else {
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;
      const line = buffer.slice(0, nl).toString('utf8').trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try { handleRequest(JSON.parse(line)); } catch {}
    }
  }
});
