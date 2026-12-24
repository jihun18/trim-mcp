<div align="center">
  <img src="assets/trim-mcp-logo.svg" width="72" height="72" alt="TRIM Token Saver Logo" />
  <h1>trim-mcp (v2.14.0)</h1>
  <p>
    <a href="https://github.com/jihun18/trim-mcp/actions/workflows/ci.yml"><img src="https://github.com/jihun18/trim-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen" alt="Node >= 22" />
    <img src="https://img.shields.io/badge/dependencies-0-blue" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/MCP%20tools-6-purple" alt="6 MCP Tools" />
    <img src="https://img.shields.io/badge/license-MIT-lightgrey" alt="MIT License" />
  </p>
  <p><strong>Zero-dependency, zero-friction automatic token saver &amp; interactive MCP App dashboard</strong></p>
  <p>Works out of the box on <strong>Claude Desktop (Free/Pro)</strong>, <strong>Claude Code</strong>, <strong>Antigravity</strong>, <strong>Gemini CLI</strong>, <strong>OpenAI Codex / ChatGPT</strong>, and <strong>Cursor</strong></p>
  <p><strong>English</strong> | <a href="README.ko.md">한국어 상세 가이드 (Korean)</a></p>
</div>

---

## Why `trim-mcp`?

- **Install once, saves tokens automatically** — injects MCP `initialize.instructions` (works automatically even on Claude Desktop!) plus marked global rules (`CLAUDE.md` / `GEMINI.md` / `AGENTS.md`) so the AI uses `trim_*` tools on its own without you ever reminding it.
- **Interactive MCP App Dashboard (`ui://trim/dashboard.html`)** — responsive centered bento layout with **Korean/English toggle**, per-operation net savings (counts original size once per log/file session including `refId` re-reads), **Savings by AI App** breakdown (`Codex / ChatGPT`, `Antigravity`, `Claude`, `Gemini`), **Quality Guardrail** verified counters (exact-span reads, `refId` recoveries, lossless compaction, and surfaced scan/partial warnings), discovered project instruction-file token audit, local 5-minute activity timer, checkpoints, and 2-step stats reset confirmation — refreshing the UI costs **0 model tokens**.
- **Hardened Data Fidelity & Security Boundaries** — structure-aware TOML updater (preserves indented sections and `.orig.bak`), per-font PDF `ToUnicode CMap` binding, C-quoted Korean `git diff` handling, strict uniform-schema/safe-integer JSON compaction, optional `--root` / `TRIM_ALLOWED_ROOTS` directory sandboxing, and decompression byte limits.
- **Adaptive Platform Profiles (`--profile auto|claude|antigravity|gemini|chatgpt`)** — auto-detects the host AI both during installation (`install.js`) and during MCP `initialize.clientInfo`.
- **Quality-preserving by design** — never runs lossy secondary LLM summaries; combines direct PDF `page` & JS/TS `symbol` reads, BM25 + Korean/code-aware excerpting, `outline` maps (~95% smaller), lossless `range` reads, server-side `trim_compress_log(filePath)` & deterministic `tsc`/`eslint`/`pytest`/`git diff`/JSON compression with session `refId` verbatim raw recovery (preserving ANSI & LF/CRLF), and ~100-token cross-chat checkpoints.
- **Separated PDF Engine & Native Document Parser** — zero npm dependencies; automatically uses Poppler `pdftotext` when installed for full-fidelity PDF extraction (`TRIM_PDF_ENGINE=auto|pdftotext|builtin`), with an automatic built-in JS fallback supporting Korean `ToUnicode CMap`, Standard-14 encodings/AFM widths, ordered `/Filter` chains (`/ASCII85Decode`, `/ASCIIHexDecode`, `/RunLengthDecode`, `/FlateDecode`), `/ObjStm` unpacking, and per-page status (`ok` / `empty` / `ocr-needed` / `partial` / `failed`). Also includes native **DOCX**, **PPTX** (exact slide order, DrawingML tables, speaker notes, `Slide N` citations, image-only & mixed text+visual slide notices), **XLSX** (workbook sheets, `Sheet!Cell` citations, `xl/styles.xml` calendar dates, clock `mm:ss`/`mmss.0`, and elapsed `[h]:mm:ss`/`[m]:ss`/`[s]` durations, shared/inline strings & formulas), **HWPX**, **HWP**, and **EUC-KR/CP949** parsing with encrypted-Office detection and `mtime` caching.

---

## One-Prompt Auto-Install (Copy & Paste to Your AI)

See [docs/INSTALL_AGENT.md](docs/INSTALL_AGENT.md) for full agent safety rules and uninstall instructions.

> **한국어**: `https://github.com/jihun18/trim-mcp 를 설치해서 내 현재 AI 환경에 맞게 적용해줘. README와 docs/INSTALL_AGENT.md를 읽고 통합 설치기(install.ps1 / install.sh)로 자동 감지 설치해줘. 기존 설정·플러그인·대화는 건드리지 말고 설치 후 버전과 프로필을 알려줘.`

### Manual Terminal One-Liner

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

*(Uninstall anytime via `./uninstall.ps1` or `./uninstall.sh` — removes only the `trim` MCP entry and the marked `<!-- trim-mcp:start -->` rule block.)*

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
1. **`trim_read_excerpt`** — `path`, `query?`, `mode?` (`excerpt` | `outline` | `range`), `startLine?`, `endLine?`, `page?` (1-based physical PDF page), `slide?` (1-based physical PPTX slide), `sheet?` (XLSX sheet name), `cellRange?` (XLSX A1 cell/range, e.g. `"B10"`, `"A8:C12"`, `"매출!A8:C12"`), `symbol?` (named JS/TS function or class declaration; lists candidates on duplicates), `maxChars?`
2. **`trim_search_files`** — `dir`, `query?`, `mode?` (`search` | `tree`), `extensions?`, `maxResults?`, `maxFiles?`, `offset?`, `maxChars?` (reports exact citations for PDF physical pages `p.N`, PPTX `Slide N`, and XLSX `Sheet!Cell`, plus unverified/OCR-needed/visual-media notices and partial scan `offset`)
3. **`trim_compress_log`** — `text?`, `filePath?`, `maxLines?`, `refId?`, `startLine?`, `endLine?`, `charOffset?`, `maxChars?` (provide exactly one of `text`, `filePath`, or `refId`; `filePath` reads & compresses local log files server-side under `--root` and size limits before raw text enters model context; caches raw text in-memory under a bounded session `refId` for exact LF/CRLF/ANSI line-range and long-line continuation re-reads)
4. **`trim_budget_check`** — `prompt`, `concise?` (includes 5-min prompt cache advice)
5. **`trim_checkpoint`** — `action` (`save` | `load` | `list` | `delete`), `id?`, `goal?`, `decisions?`, `files?`, `next?`, `notes?`
6. **`trim_dashboard`** — `dir?` (opens the live MCP App UI `ui://trim/dashboard.html`; when `dir` is provided, lists discovered project instruction files such as `CLAUDE.md`/`AGENTS.md`/`GEMINI.md` and their per-file & discovered-total estimated tokens)

**App-only Zero-Token Tools (`visibility: ["app"]`):** `trim_app_refresh`, `trim_app_delete_checkpoint`, `trim_app_clear_stats`  
**Prompts:** `trim-dashboard`, `trim-handoff`

---

## Benchmark (`v2.10.1`)

Scripted local MCP stdio comparison across 1 representative fixture per task (30-page PDF `p.23` + `p.30` scan warning, 599-line TS module `symbol`, 160-line failing `pytest` log with `refId` traceback), **including** `initialize.instructions` and the 6-tool `tools/list` schema (`[est.]` local estimates; exact figures vary slightly by PDF engine/OS). See [docs/BENCHMARK.md](docs/BENCHMARK.md) for per-profile tables, log timing split (pre-context vs. in-model turn-1), and methodology limits.

| 3-Task Session (`claude` profile, scripted paths) | Accuracy & Citation | Calls | Pre-Context Log Total `[est.]` | In-Model Log Turn-1 Total `[est.]` *(incl. raw log arg)* |
|---|---:|---:|---:|---:|
| **Full-Text Reference** *(assumed full PDF text + full TS file + raw log)* | 3/3 PASS | — | 24,516 tok | 24,516 tok |
| **TRIM `v2.10.0` multi-step flow** (`search`→`excerpt`→`range`, `outline`→`range`, `compress`→`refId`) | 3/3 PASS | 7 | 4,377 tok *(-82%)* | 8,263 tok *(-66%)* |
| **TRIM `v2.10.1` direct-jump flow** (`search`→`page`, `symbol`, `compress`→`refId`) | **3/3 PASS** | **5** | **2,879 tok (-88%)** | **6,765 tok (-72%)** |

```bash
npm run bench
```

**Observed Live Host Check (OpenAI Codex, `v2.12.0`):** On a 150-line failing `pytest` log (`7,008 chars`) with a plain natural-language prompt (no tool names mentioned), Codex performed **0 shell raw reads → 1 `trim_compress_log(filePath)` (`339 chars`) → 1 `refId` traceback re-read (`765 chars`)**, totaling **`1,104 chars` (-84% vs. raw log)** in `16s` (down from `22s` before `filePath`) with exact failure/error counts and verbatim traceback lines.

---

## Test & Changelog

69 automated tests covering PDF engines (`auto`/Poppler & `builtin`), native OOXML (`DOCX`/`PPTX`/`XLSX` including direct `slide` & `sheet`/`cellRange` reads) & `HWPX`/`HWP` parsers, JS/TS symbol lexer, CLI log compression + `refId` recovery, `filePath` security guards, dashboard per-op & per-app net aggregation, and cross-platform CI (Linux Node 22/24 & Windows Node 22).

```bash
node --test trim-mcp.test.js
```

See [CHANGELOG.md](CHANGELOG.md) for release history.

## License

MIT
