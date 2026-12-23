# trim-mcp (v2.2)

**Zero-dependency, quality-preserving MCP server & Agent Skill** with **adaptive platform profiles** for **Claude Desktop (Free/Pro)**, **Claude Code**, **Antigravity**, **Gemini CLI**, **OpenAI Codex / ChatGPT**, and **Cursor**.

- **Zero external npm dependencies** — runs directly on Node.js 22+ with no `npm install`.
- **Adaptive Platform Profiles (`--profile auto|claude|antigravity|gemini|chatgpt`)** — automatically tunes default char/line budgets, schema size, and XML/Markdown framing to the host AI (even auto-detecting from MCP `initialize.clientInfo`!).
- **One-Prompt AI Auto-Install (`install.js` / `install.ps1` / `install.sh`)** — tell any AI *"Install https://github.com/jihun18/trim-mcp for my environment"* and the installer detects and configures the matching platform profile safely.
- **Quality-preserving by design** — never uses lossy secondary LLM summarization; combines BM25 + Korean/code-aware excerpting, `outline` maps, lossless `range` reads, lossless JSON compaction, and compact cross-chat checkpoints.
- **Built-in document parser** — reads **TXT, MD, source code, PDF (including Korean `ToUnicode CMap` CIDFonts), DOCX, HWPX, HWP, and EUC-KR/CP949 text files** natively with in-memory `mtime` caching.

---

## One-Prompt Auto-Install (For AI Agents & Users)

> **Instructions for AI Agents**: If the user asks you to install `trim-mcp` from this repository, clone it locally and run `node install.js --target auto` (or explicitly pass `--target claude-desktop`, `claude-code`, `antigravity`, `gemini`, `codex`, or `cursor`). Existing configs are backed up (`.bak`) and merged safely.

### Windows (PowerShell)
```powershell
git clone https://github.com/jihun18/trim-mcp.git "$HOME\.trim-mcp-src"
& "$HOME\.trim-mcp-src\install.ps1" -Target auto
```

### macOS / Linux
```bash
git clone https://github.com/jihun18/trim-mcp.git "$HOME/.trim-mcp-src"
bash "$HOME/.trim-mcp-src/install.sh" --target auto
```

*(Add `--dry-run` / `-DryRun` to preview without editing files, or `--uninstall` / `-Uninstall` to remove.)*

---

## Platform Optimization Profiles (`--profile`)

| Profile | Target AI | Default Chars | Output Format | Optimization Focus |
|---|---|---|---|---|
| **`claude`** | Claude Desktop (Free/Pro), Claude Code, Cursor | `3600` | XML tags (`<trim_...>`) | Tight rolling-quota budget, `trim_checkpoint` handoff, full file search |
| **`antigravity`** | Google Antigravity | `5600` | Compact Markdown | Ultra-short tool schemas (relies on `AGENTS.md` + `SKILL.md`), doc/BM25/log focus |
| **`gemini`** | Gemini CLI / API Agents | `7200` | Compact Markdown | Roomier context excerpts + CONCISON anti-overthinking guidance |
| **`chatgpt`** | OpenAI Codex CLI / ChatGPT | `4800` | Compact Markdown | Code-first Markdown output + Codex `config.toml` auto-registration |
| **`auto`** *(default)* | Any MCP client | Adaptive | Adaptive | Auto-detects host AI from MCP `initialize.clientInfo` before `tools/list` |

---

## Manual Configuration

### Claude Desktop (Windows / macOS — works on Free plan)
Edit `%APPDATA%\Claude\claude_desktop_config.json` (Windows) or `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS):
```json
{
  "mcpServers": {
    "trim": {
      "command": "node",
      "args": ["C:\\path\\to\\trim-mcp\\mcp-server.js", "--profile", "claude"]
    }
  }
}
```

### Claude Code / Codex CLI / Gemini CLI
```bash
claude mcp add trim -- node /path/to/trim-mcp/mcp-server.js --profile claude
codex mcp add trim -- node /path/to/trim-mcp/mcp-server.js --profile chatgpt
```

---

## MCP Tools (5)

1. **`trim_read_excerpt`** — `path`, `query?`, `mode?` (`excerpt` | `outline` | `range`), `startLine?`, `endLine?`, `maxChars?`
2. **`trim_search_files`** — `dir`, `query?`, `mode?` (`search` | `tree`), `extensions?`, `maxResults?`, `maxChars?`
3. **`trim_compress_log`** — `text`, `maxLines?` (strips ANSI, folds `node_modules` frames, keeps test summaries, losslessly compacts JSON arrays)
4. **`trim_budget_check`** — `prompt`, `concise?`
5. **`trim_checkpoint`** — `action` (`save` | `load` | `list` | `delete`), `id?`, `goal?`, `decisions?`, `files?`, `next?`, `notes?`

---

## Test

```bash
node --test trim-mcp.test.js
```

## License

MIT
