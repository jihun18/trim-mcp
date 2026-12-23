# trim-mcp (v2.0)

**Zero-dependency, quality-preserving MCP server & Agent Skill** bringing [TRIM](https://github.com/jihun18/TRIM)'s token-saving techniques to **Claude Desktop (Free/Pro)**, **Claude Code**, **Antigravity**, **OpenAI Codex CLI**, and **Cursor**.

- **Zero external npm dependencies** — runs directly on Node.js 22+ with no `npm install`.
- **Ultra-lean 4-tool schema** — minimal per-turn MCP tool schema token overhead (crucial on Claude Free).
- **Quality-preserving by design** — never uses lossy secondary LLM summarization; combines BM25 + Korean/code-aware excerpting, `outline` maps, lossless `range` reads, and lossless JSON compaction.
- **Built-in document parser** — reads **TXT, MD, source code, PDF, DOCX, HWPX, and HWP** natively with in-memory `mtime` caching.

---

## What's New in v2.0

- **Fixed & Full-Document Binary Parsing**: PDF/DOCX/HWPX/HWP files are parsed in full before excerpting (no 12,000-char pre-truncation) and cached in memory by `(path, mtime, size)`.
- **BM25 + Bilingual/Code Tokenizer**: Okapi BM25 ranking with Korean particle stemming (`토큰을` → `토큰`), Korean compound 2-grams, and `camelCase`/`snake_case` identifier splitting.
- **Code-Aware Chunking + Exact Line Numbers**: Splits source files along function/class/symbol boundaries, propagates Markdown/Korean article breadcrumbs, and annotates every chunk with `[Lstart-Lend]`.
- **Progressive Lossless Modes**: `mode="outline"` (headings/symbols map, ~95% token reduction) + `mode="range"` (`startLine`–`endLine` lossless slice).
- **New Tool `trim_search_files`**: Fast directory search & compact file tree (auto-skips `node_modules`, `.git`, `dist`, etc.) across code and PDF/DOCX/HWPX/HWP docs.
- **Upgraded `trim_compress_log`**: Strips ANSI codes, folds `node_modules` stack frames, preserves test summaries (`pass`/`fail`), and losslessly compacts repetitive JSON arrays into `{ _schema, _rows }`.

---

## Quick Start

### 1. Claude Desktop (Windows / macOS — works on Free plan)

Edit `%APPDATA%\Claude\claude_desktop_config.json` (Windows) or `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS):

```json
{
  "mcpServers": {
    "trim": {
      "command": "node",
      "args": ["C:\\path\\to\\trim-mcp\\mcp-server.js"]
    }
  }
}
```

### 2. Claude Code / Codex CLI / Antigravity / Cursor

```bash
claude mcp add trim -- node /path/to/trim-mcp/mcp-server.js
codex mcp add trim -- node /path/to/trim-mcp/mcp-server.js
```

---

## MCP Tools (4)

1. **`trim_read_excerpt`** — `path`, `query?`, `mode?` (`excerpt` | `outline` | `range`), `startLine?`, `endLine?`, `maxChars?`
2. **`trim_search_files`** — `dir`, `query?`, `mode?` (`search` | `tree`), `extensions?`, `maxResults?`, `maxChars?`
3. **`trim_compress_log`** — `text`, `maxLines?` (handles verbose logs, stack traces, and lossless JSON arrays)
4. **`trim_budget_check`** — `prompt`, `concise?`

---

## Test

```bash
node --test trim-mcp.test.js
```

## License

MIT
