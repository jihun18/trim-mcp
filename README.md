# trim-mcp

**Zero-dependency MCP server & Agent Skill** bringing [TRIM](https://github.com/jihun18/TRIM)'s 5 research-backed token-saving techniques to **Antigravity**, **OpenAI Codex CLI**, **Claude Code**, and **Cursor**.

- **Zero external npm dependencies** — runs directly on Node.js 22+ with no `npm install`.
- **Dual protocol support** — supports both `Content-Length` framed and newline-delimited JSON-RPC 2.0 over stdio.
- **Built-in document parser** — reads **TXT, MD, source code, PDF, DOCX, HWPX, and HWP** natively.

---

## Included Token-Saving Techniques (5)

| # | Technique | Paper / Basis | Provided By |
|---|---|---|---|
| 1 | **Query-Aware File Excerpting** | *LongLLMLingua* (ACL 2024) | `trim_read_excerpt` MCP tool |
| 2 | **Sub-step Decomposition & Focus** | *Plan-and-Budget* (ICLR 2026) | `trim_budget_check` + Skill |
| 3 | **Difficulty-Scaled Output Budget** | *TALE* (ACL Findings 2025) | `trim_budget_check` + Skill |
| 4 | **Anti-Overthinking & Concise Output** | *CONCISON* (IJCNLP-AACL 2026) | `trim-token-saver` Skill |
| 5 | **Large Log / Terminal Compression** | Deduplication + Error-Context Window | `trim_compress_log` MCP tool |

---

## Quick Start

### 1. Clone the repository
```bash
git clone https://github.com/jihun18/trim-mcp.git
```

### 2. Register in your AI tool

#### OpenAI Codex CLI
```bash
codex mcp add trim -- node /path/to/trim-mcp/mcp-server.js
```

#### Claude Code
```bash
claude mcp add trim -- node /path/to/trim-mcp/mcp-server.js
```

#### Antigravity / Cursor (`mcp.json`)
Add to your MCP configuration (`mcp_config.json` / `.cursor/mcp.json`):
```json
{
  "mcpServers": {
    "trim": {
      "command": "node",
      "args": ["/path/to/trim-mcp/mcp-server.js"]
    }
  }
}
```

#### Optional: Install the Agent Skill (`skills/trim-token-saver/SKILL.md`)
Copy `skills/trim-token-saver` into your tool's skills directory (e.g. `~/.gemini/antigravity/skills/trim-token-saver` or `.agents/skills/trim-token-saver`) so the AI automatically calls `trim_read_excerpt` / `trim_compress_log` and follows TALE / Plan-and-Budget / CONCISON budgets.

---

## MCP Tools

1. **`trim_read_excerpt`**
   - Extracts only the query-relevant chunks from large code, Markdown, PDF, DOCX, HWPX, or HWP files.
   - Inputs: `path` (required), `query` (optional), `maxChars` (optional, default `4800`).
2. **`trim_compress_log`**
   - Collapses repetitive log lines and preserves `ERROR`/`WARN`/stack-trace lines with surrounding context.
   - Inputs: `text` (required), `maxLines` (optional, default `80`).
3. **`trim_budget_check`**
   - Classifies prompt complexity (`lite` / `standard` / `pro`) and returns TALE word budget + Plan-and-Budget / CONCISON guidance.
   - Inputs: `prompt` (required), `concise` (optional, default `false`).

---

## Test

```bash
node --test trim-mcp.test.js
```

## License

MIT
