<div align="center">
  <img src="assets/trim-mcp-logo.svg" width="72" height="72" alt="TRIM Token Saver Logo" />
  <h1>trim-mcp (v2.14.6)</h1>
  <p>
    <a href="https://github.com/jihun18/trim-mcp/actions/workflows/ci.yml"><img src="https://github.com/jihun18/trim-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://www.npmjs.com/package/trim-mcp"><img src="https://img.shields.io/npm/v/trim-mcp?color=cb3837" alt="npm version" /></a>
    <a href="https://github.com/jihun18/trim-mcp/releases/latest"><img src="https://img.shields.io/badge/Claude%20Desktop-.mcpb%20download-blueviolet" alt="Download .mcpb" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen" alt="Node >= 22" />
    <img src="https://img.shields.io/badge/dependencies-0-blue" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/MCP%20tools-6-purple" alt="6 MCP Tools" />
    <img src="https://img.shields.io/badge/tests-73%20passing-brightgreen" alt="73 Tests Passing" />
    <img src="https://img.shields.io/badge/license-MIT-lightgrey" alt="MIT License" />
  </p>
  <p><strong>Zero-dependency MCP server &amp; interactive dashboard for precision local document, code, and log reading</strong></p>
  <p>Search mixed folders (PDF · PPTX · XLSX · DOCX · HWP/HWPX · code), jump straight to exact coordinates (<code>p.N</code> · <code>Slide N</code> · <code>Sheet!Cell</code> · <code>symbol</code> · <code>refId</code>), and surface scan/missing/partial limits honestly.</p>
  <p>Works out of the box on <strong>Claude Desktop (Free/Pro)</strong>, <strong>Claude Code</strong>, <strong>Antigravity</strong>, <strong>Gemini CLI</strong>, <strong>OpenAI Codex / ChatGPT</strong>, and <strong>Cursor</strong></p>
  <p><strong>English</strong> | <a href="README.ko.md">한국어 상세 가이드 (Korean)</a></p>
</div>

---

## Core Workflow: Search → Direct Coordinate Jump → Evidence + Warnings

Instead of dumping whole files or relying on lossy secondary LLM summaries, `trim-mcp` retrieves **exact spans with original coordinates** and explicitly flags anything that could not be verified.

| Target | Locate | Direct Jump (`trim_read_excerpt` / `trim_compress_log`) | Transparency & Fidelity Guardrails |
|---|---|---|---|
| **PDF** | `trim_search_files` → `p.14` | `page: 14` | Poppler `pdftotext` auto-use + pure-JS fallback (`ToUnicode CMap`, `/ObjStm`, filter chains); per-page `ok` / `empty` / `ocr-needed` / `partial` / `failed` status |
| **PowerPoint (`.pptx`)** | `trim_search_files` → `Slide 2` | `slide: 2` | Exact `presentation.xml` order, DrawingML tables, speaker notes; isolated per-slide visual/image-only/failed warnings & `pptx-slide-order-unverified` guard when `.rels` is missing |
| **Excel (`.xlsx`)** | `trim_search_files` → `Sales!B10` | `sheet` + `cellRange: "A8:C12"` | Single cells, rectangles, row/col ranges, quoted sheet names; bounded `next` continuation (preserves sheet, cols & end row), oversized-row column guidance, strict `maxChars` cap, dates vs. clock `mm:ss` vs. elapsed `[h]:mm:ss`, confirmed-empty vs. `xlsx-row-limit` |
| **DOCX · HWPX · HWP** | `trim_search_files` → `L42` | `mode: "outline"` / `"excerpt"` / `"range"` | Pure-Node OOXML & Korean Hangul (`.hwpx`/`.hwp`) + `EUC-KR`/`CP949` support, encrypted-Office detection, `mtime` caching |
| **JS / TS Code** | `trim_search_files` | `symbol: "fnName"` | Zero-dependency JS/TS lexer (generics, overloads, regex/template safety); lists scope & line candidates on duplicate names |
| **Logs · Diffs · JSON** | `trim_compress_log(filePath)` | `refId` + `startLine`/`endLine` | Server-side file reading (up to 20 MiB) before raw text enters context; deterministic `pytest`/`tsc`/`eslint`/`git diff`/JSON compression + verbatim LF/CRLF/ANSI recovery & long-line `charOffset` continuation |

---

## Why `trim-mcp`?

- **Install once, zero dependencies (`node_modules` = 0)** — runs on Node.js 22+ built-ins only; injects MCP `initialize.instructions` (works automatically even on Claude Desktop!) plus marked global rule blocks (`CLAUDE.md` / `GEMINI.md` / `AGENTS.md`).
- **Strictly 6 model-visible MCP tools** — keeps schema token overhead tiny across every turn; dashboard refresh/reset actions run as app-only zero-token tools (`visibility: ["app"]`).
- **Interactive Bilingual MCP App Dashboard (`ui://trim/dashboard.html`)** — responsive centered bento UI with **EN / 한국어 toggle**, operation-level signed net savings (counts original size once per log/file session including `refId` re-reads), **Savings by AI App** breakdown (`Codex / ChatGPT`, `Antigravity`, `Claude`, `Gemini`), **Quality Guardrail** verified counters (exact-span reads, `refId` recoveries, lossless compaction, surfaced scan/partial warnings), project instruction-file token audit (with `depth-limit`/`size-limit`/`unreadable` notices), local 5-minute activity timer, checkpoints, and 2-step reset confirmation.
- **Hardened Security & Fidelity Boundaries** — optional `--root` / `TRIM_ALLOWED_ROOTS` directory sandboxing (with `realpath` symlink checks), structure-aware TOML/JSON config merger (`.orig.bak` backups), decompression byte/entry limits, restricted-permission temp PDF cleanup, and encrypted OLE2 Office detection.
- **Adaptive Platform Profiles (`--profile auto|claude|antigravity|gemini|chatgpt`)** — auto-detects the host AI both during installation (`install.js`) and MCP `initialize.clientInfo`.

---

## Interactive Dashboard Preview

<p align="center">
  <img src="assets/dashboard-preview.png" width="760" alt="TRIM Token Saver interactive MCP App dashboard showing PDF page read, Excel cell range read, and log compression with refId raw recovery" />
  <br />
  <sub><em>Sample data · local estimates (<code>ui://trim/dashboard.html</code>). Shows PDF physical page reads (<code>p.23</code> + <code>p.30</code> OCR warning), Excel cell range reads (<code>Sales!A8:C12</code>), and log compression → verbatim <code>refId</code> re-read.</em></sub>
</p>

---

## One-Prompt Auto-Install (Copy & Paste to Your AI)

See [docs/INSTALL_AGENT.md](docs/INSTALL_AGENT.md) for agent safety rules and uninstall instructions.

### Claude Desktop 1-Click Extension (`.mcpb`)

1. Download [**`trim-mcp.mcpb`**](https://github.com/jihun18/trim-mcp/releases/latest/download/trim-mcp.mcpb) from GitHub Releases *(requires Node.js `>= 22.0.0`)*.
2. In **Claude Desktop**, open **Settings → Desktop app → Extensions → Manage → Advanced settings → Install Extension…** and select `trim-mcp.mcpb` *(or drag `trim-mcp.mcpb` onto the main Claude Desktop window; note that `Plugins → Upload` is only for `.skill`/`.plugin` archives)*.
3. *(Recommended)* In the installed **TRIM Token Saver → Settings** panel, switch the read-only tools (`trim_read_excerpt`, `trim_search_files`, `trim_compress_log`, `trim_budget_check`, `trim_dashboard`) to **Always allow** so TRIM runs without repeated approval prompts.
4. Call the **`trim-dashboard`** prompt (or ask *"Open TRIM dashboard"*) to view the live interactive savings widget inline. *(All local clients — Antigravity, Claude Desktop, and Codex — share `~/.trim-mcp/stats.jsonl` in real time.)*

*(You can also build `dist/trim-mcp.mcpb` locally anytime via `npm run build:mcpb`. Unsigned local `.mcpb` bundles show "Unknown developer" in Claude Desktop by security policy even with `author` metadata included.)*

### AI Prompt Auto-Install (Claude Code · Codex · Antigravity · Gemini · Cursor)

> **English**: `Please install https://github.com/jihun18/trim-mcp for my current AI environment. Read README.md and docs/INSTALL_AGENT.md first, then run the bundled installer (install.ps1 or install.sh) with --target auto. Keep all existing plugins, MCP servers, accounts, and chats intact, and do not force-close the running client. Report the installed version and active profile when finished.`

> **한국어**: `https://github.com/jihun18/trim-mcp 를 설치해서 내 현재 AI 환경에 맞게 적용해줘. README와 docs/INSTALL_AGENT.md를 읽고 통합 설치기(install.ps1 / install.sh)로 자동 감지 설치해줘. 기존 설정·플러그인·대화는 건드리지 말고 설치 후 버전과 프로필을 알려줘.`

### npm / `npx` (Codex CLI · Claude Code · Cursor · Gemini CLI)

Choose one of two paths *(Claude Desktop should continue using the 1-click `.mcpb` bundle above)*:

1. **Direct MCP server via version-pinned `npx`** — use this when registering the server directly in MCP config (no `trim-mcp-install`):
   ```bash
   # OpenAI Codex CLI
   codex mcp add trim -- npx -y trim-mcp@2.14.6 --profile chatgpt

   # Claude Code
   claude mcp add trim -- npx -y trim-mcp@2.14.6 --profile claude
   ```
   Or in JSON MCP configs (`.cursor/mcp.json`, `~/.gemini/settings.json`):
   ```json
   {
     "mcpServers": {
       "trim": {
         "command": "npx",
         "args": ["-y", "trim-mcp@2.14.6", "--profile", "auto"]
       }
     }
   }
   ```
   *(On Windows JSON hosts that do not resolve `.cmd` shims directly, use `"command": "cmd"`, `"args": ["/c", "npx", "-y", "trim-mcp@2.14.6", "--profile", "auto"]` — or use Global Install below so the config points directly to `node`. Note: `npx` registers the MCP server only; on hosts with unrestricted shell/Python access such as Codex CLI, use Global Install + `trim-mcp-install` below if you want automatic TRIM preference via `AGENTS.md` / `CLAUDE.md` / `GEMINI.md`.)*

2. **Global install + `trim-mcp-install` (recommended for automatic tool preference — writes config + auto-use rules)**:
   ```bash
   npm install -g trim-mcp@2.14.6
   trim-mcp-install --target auto
   ```
   *(Important: install globally first before running `trim-mcp-install`. Do **not** run `trim-mcp-install` via transient `npx`, because the installer records its own `mcp-server.js` path and would otherwise save a temporary `_npx` cache path into your host config.)*

### Manual Terminal One-Liner (From GitHub Source)

**Windows (PowerShell):**
```powershell
git clone https://github.com/jihun18/trim-mcp.git "$HOME\.trim-mcp-src"
& "$HOME\.trim-mcp-src\install.ps1" -Target auto
```

**macOS / Linux:**
```bash
git clone https://github.com/jihun18/trim-mcp.git "$HOME/.trim-mcp-src"
bash "$HOME/.trim-mcp-src/install.sh" --target auto
```

*(Windows installer automatically detects Claude Desktop v19+ `%LOCALAPPDATA%\Claude-Data\claude_*`, legacy MSIX `Packages\Claude_*\LocalCache\Roaming\Claude`, and classic `%APPDATA%\Claude`. Uninstall anytime via `./uninstall.ps1` or `./uninstall.sh` — removes only the `trim` MCP entry and the marked `<!-- trim-mcp:start -->` rule block.)*

### Try It Right After Installing (Copy & Paste)

Ask in plain natural language — no tool names needed — then run **`Open TRIM dashboard`** to see how many tokens were saved:

1. **Document evidence & exact citations (PDF · PPTX · XLSX · DOCX · HWP):**
   > `Search ./docs for the key-rotation grace period (or Q4 revenue), cite the exact PDF page / slide / Excel cell, and tell me if any scanned or image-only pages could not be read.`
   - *Expected flow:* `trim_search_files` locates `p.N` / `Slide N` / `Sheet!Cell` + scan/image warnings → `trim_read_excerpt` jumps straight to that exact coordinate.
2. **Failing log & verbatim traceback recovery:**
   > `Analyze ./ci-test.log, explain why the build failed, and quote the exact failing traceback lines.`
   - *Expected flow:* `trim_compress_log(filePath)` reads & compresses the log on disk first → `trim_compress_log(refId, startLine, endLine)` restores only the exact traceback lines verbatim.

---

## Platform Optimization Profiles (`--profile`)

| Profile | Target AI | Default Chars | Output Format | Auto-Use Mechanism |
|---|---|---|---|---|
| **`claude`** | Claude Desktop (Free/Pro), Claude Code, Cursor | `3600` | XML (`<trim_...>`) | MCP `initialize.instructions` + `~/.claude/CLAUDE.md` |
| **`antigravity`** | Google Antigravity | `5600` | Compact Markdown | Plugin `rules/AGENTS.md` + `SKILL.md` + Sidebar/Aux-Pane Dashboard |
| **`gemini`** | Gemini CLI / API Agents | `7200` | Compact Markdown | MCP `initialize.instructions` + `~/.gemini/GEMINI.md` |
| **`chatgpt`** | OpenAI Codex CLI / ChatGPT | `4800` | Compact Markdown | MCP `initialize.instructions` + `~/.codex/AGENTS.md` |
| **`auto`** *(default)* | Any MCP client | Adaptive | Adaptive | Auto-detects host AI from `initialize.clientInfo` |

---

## MCP Tools, Resources & Prompts

**Model-visible Tools (6):**
1. **`trim_read_excerpt`** — `path`, `query?`, `mode?` (`excerpt` | `outline` | `range`), `startLine?`, `endLine?`, `page?` (1-based physical PDF page), `slide?` (1-based physical PPTX slide), `sheet?` (XLSX sheet name), `cellRange?` (XLSX A1 cell/range, e.g. `"B10"`, `"A8:C12"`, `"10:20"`, `"A:C"`, `"Sales!A8:C12"`, `"'Q1 Sales'!B10"`), `symbol?` (named JS/TS function or class declaration; lists candidates on duplicates), `maxChars?`
2. **`trim_search_files`** — `dir`, `query?`, `mode?` (`search` | `tree`), `extensions?`, `maxResults?`, `maxFiles?`, `offset?`, `maxChars?` (reports exact citations for PDF physical pages `p.N`, PPTX `Slide N`, and XLSX `Sheet!Cell`, plus unverified/OCR-needed/visual-media/missing-slide notices and partial scan `offset`)
3. **`trim_compress_log`** — `text?`, `filePath?`, `maxLines?`, `refId?`, `startLine?`, `endLine?`, `charOffset?`, `maxChars?` (provide exactly one of `text`, `filePath`, or `refId`; `filePath` reads & compresses local log files server-side under `--root` and 20 MiB size limits before raw text enters model context; caches raw text in-memory under a bounded session `refId` for exact LF/CRLF/ANSI line-range and long-line continuation re-reads)
4. **`trim_budget_check`** — `prompt`, `concise?` (complexity budget + 5-min prompt cache advice)
5. **`trim_checkpoint`** — `action` (`save` | `load` | `list` | `delete`), `id?`, `goal?`, `decisions?`, `files?`, `next?`, `notes?`
6. **`trim_dashboard`** — `dir?` (opens live MCP App UI `ui://trim/dashboard.html`; when `dir` is provided, lists discovered project instruction files such as `CLAUDE.md`/`AGENTS.md`/`GEMINI.md` and their per-file & discovered-total estimated tokens)

**App-only Zero-Token Tools (`visibility: ["app"]`):** `trim_app_refresh`, `trim_app_delete_checkpoint`, `trim_app_clear_stats`  
**Prompts:** `trim-dashboard`, `trim-handoff`

### CLI Flags & Environment Variables

- `--profile auto|claude|antigravity|gemini|chatgpt` / `TRIM_PROFILE`: choose optimization profile (default `auto`).
- `--root <dir>` (repeatable) / `TRIM_ALLOWED_ROOTS`: enforce directory sandboxing with `realpath` symlink checks.
- `TRIM_PDF_ENGINE=auto|pdftotext|builtin`: choose PDF extraction engine (`auto` uses Poppler `pdftotext` when available, else built-in JS fallback).
- `TRIM_STATS_FILE`: override shared local stats JSONL path (default `~/.trim-mcp/stats.jsonl`).

---

## Benchmark & Live Host Check

Scripted local MCP stdio comparison across 1 representative fixture per task (30-page PDF `p.23` + `p.30` scan warning, 599-line TS module `symbol`, 160-line failing `pytest` log with `refId` traceback, 18-slide PPTX `Slide 12` + `Slide 18` image warning, and 2-sheet XLSX `Sales!A140:D145` + `36:00:00`), **including** `initialize.instructions` and the 6-tool `tools/list` schema (`[est.]` local estimates; exact figures vary slightly by PDF engine/OS). See [docs/BENCHMARK.md](docs/BENCHMARK.md) for per-profile and per-task tables, log timing split (pre-context vs. in-model turn-1), and methodology limits.

| 5-Task Session (`claude` profile, scripted paths) | Accuracy, Citations & Warnings | Calls | `filePath` Log Total `[est.]` | Inline `text` Log Turn-1 Total `[est.]` *(incl. raw log arg)* |
|---|---:|---:|---:|---:|
| **Full-Text Reference** *(assumed full PDF/PPTX/XLSX/TS + raw log)* | 5/5 PASS | — | 37,649 tok | 37,649 tok |
| **TRIM `v2.10.0` multi-step flow** (`search`→`excerpt`→`range`, `outline`→`range`, `compress`→`refId`) | 5/5 PASS | 13 | 6,663 tok *(-82%)* | 10,515 tok *(-72%)* |
| **TRIM `v2.14.6` direct-jump flow** (`search`→`page`/`slide`/`cellRange`, `symbol`, `filePath`→`refId`) | **5/5 PASS** | **9** | **4,256 tok (-89% vs. ref / -36% vs. multi-step)** | **8,108 tok (-78%)** |

```bash
npm run bench
```

**Observed Live Host Checks & Real-API A/B (plain natural-language prompts, no tool names mentioned):**
- **Live Real-API A/B (`scripts/live-ab-bench.js`, Windows — Codex CLI & Antigravity CLI):** On both-PASS PDF & XLSX tasks, TRIM reduced provider-billed API tokens by **18–46%** (Codex PDF `-46%`, Codex XLSX `-18%`, Antigravity PDF `-28%`), and Antigravity XLSX moved from **Baseline FAIL → TRIM PASS**. Conversely, on shell-enabled CLI `pytest` verbatim-quote tasks (160-line and 1,750-line, 3-run median), TRIM used **16–40% more** API tokens due to the extra `refId` turn; see [docs/BENCHMARK.md](docs/BENCHMARK.md#3-live-real-api-ab-measurements-scriptslive-ab-benchjs-windows) for full tables and scope limits.
- **OpenAI Codex (global install + `AGENTS.md`, Windows):** On a real multi-sheet Korean Excel workbook, Codex auto-selected `trim_read_excerpt` without tool names mentioned, cited exact source cell ranges across multiple sheets, and flagged raw date typos verbatim. *(In an isolated `CODEX_HOME` with `npx`-only registration and no `AGENTS.md`, unrestricted Codex CLI fell back to PowerShell/`openpyxl` — confirming why `trim-mcp-install` + `AGENTS.md` is recommended for automatic preference on shell-enabled hosts.)*
- **Claude Desktop (Free plan, `.mcpb` `v2.14.2`, Windows):** Across 3 natural-language tasks in one session (mixed PDF/PPTX/XLSX evidence + scan/image warnings, TS `reconcileInvoice` symbol read, and 150-line `pytest` log recovery), Claude auto-selected TRIM on all 3 tasks with exact citations (`p.23` + `p.30` OCR warning, `Slide 2` table/notes + `Slide 3` visual warning, `매출!B10`/`C10` + `운영시간!B2` `36:00:00`, L238–250 symbol, verbatim tracebacks) and reported **`~36.4K → ~6,972` est. tokens (-81%, 5.2×)** in the inline MCP App dashboard *(single-session local estimate; not provider API billing)*.

---

## Test & Changelog

74 automated tests covering PDF engines (`auto`/Poppler & `builtin`), native OOXML (`DOCX`/`PPTX`/`XLSX` including direct `slide` & `sheet`/`cellRange` reads, missing-slide preservation, unverified-order guard, bounded continuation, strict `maxChars` cap & detailed warning preservation) & `HWPX`/`HWP` parsers, JS/TS symbol lexer, CLI log compression + failing line preview + `refId` recovery, `filePath` security guards, dashboard per-op & per-app net aggregation, Windows Claude Desktop v19/MSIX installer paths, `.mcpb` bundle build/boot E2E, and cross-platform CI (Linux Node 22/24 & Windows Node 22).

```bash
node --test trim-mcp.test.js
```

See [CHANGELOG.md](CHANGELOG.md) for release history and [README.ko.md](README.ko.md) for the detailed Korean guide.

## License

MIT
