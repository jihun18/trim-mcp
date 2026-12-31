# Changelog

All notable releases of **trim-mcp** (zero-dependency MCP server, adaptive platform profiles, and interactive MCP App dashboard).

## [v2.14.7] — 2026-12-31
- **Factual local dashboard redesign (`ui/dashboard.html`, `trim-core.js`, `mcp-server.js`):** Replaced estimated token-savings / 200K-chat / A4-page hero cards with directly recorded local metrics: **Tool Calls (`도구 호출`)**, **TRIM Response Body Chars (`TRIM 응답 본문 문자 수`)**, **Raw Re-reads (`원문 재조회`)**, and **Warnings Surfaced (`경고 전달`)**. Original-vs-response comparisons now include only measured file/log inputs (including pasted logs, using full extracted text for PDF/Office, counted once per op) while excluding folder search and checkpoints; recent operations sort by last activity timestamp (`lastTs` desc) and display recorded coordinates (`PDF p.23`, `Excel Sales!A140:D145`), scan/image warnings, and log summary vs. `refId` raw re-read breakdown without fabricating values on legacy records.
- **Verbatim `pytest` failure lines & opt-in `includeTracebacks` (`trim-core.js`, `mcp-server.js`, `profiles.js`, `rules/AGENTS.md`, `skills/trim-token-saver/SKILL.md`):** Include exact ANSI-stripped `>` and `E` failure lines (preserving indentation and trailing spaces, with raw line numbers outside the lines) on the first call by default for `<= 5` failures within `1,200` chars, eliminating `refId` re-reads on 12/12 live assertion-quote runs (`-25%` API tokens on Codex and `-9~11%` on Antigravity vs. `v2.14.6`). Added opt-in `includeTracebacks: true` (default `false`, `4,000`-char budget, `refId` overflow fallback) for full traceback requests (`refId=0` on 3/3 Antigravity runs, `-3%` vs. shell baseline, `38.6s → 27.0s`; `-23%` vs. `v2.14.6` on Codex).
- **Docs & preview screenshot (`README.md`, `README.ko.md`, `docs/BENCHMARK.md`, `assets/dashboard-preview.png`):** Refreshed `assets/dashboard-preview.png` to show the new factual `v2.14.7` dashboard, aligned bilingual README dashboard descriptions and version-pinned `trim-mcp@2.14.7` examples (76 passing tests).

## [v2.14.6] — 2026-12-31
- **Detailed search warning preservation (`trim-core.js`):** In `trim_search_files`, keep full detailed document warnings (including slide/page numbers and causes such as `pptx-image-only-slides:slides=1`) whenever `body + fullWarnings <= maxChars`, instead of collapsing them to a generic summary line when budget allows; tight caps still enforce `maxChars` strictly and flag `outputTruncated`.
- **Faster `pytest` failure triage & log auto-use threshold (`trim-core.js`, `rules/AGENTS.md`, `skills/trim-token-saver/SKILL.md`, `install.js`):** Added a normalized `failing line preview (raw L#): > ...` (capped at 160 chars) to `pytest` compressed failure summaries so the failing location and expression are visible on the first response while preserving exact verbatim whitespace and multi-frame traceback recovery via `refId`; raised the auto-use log compression rule threshold from `> 50` to `> 250` lines.
- **Benchmark clarity & live real-API A/B measurements (`scripts/benchmark.js`, `scripts/live-ab-bench.js`, `docs/BENCHMARK.md`, `README.md`, `README.ko.md`):** Renamed `Output-Only Savings` to `Tool I/O Savings`, added `scripts/live-ab-bench.js` (with 1,750-line CI `pytest` fixtures, `--runs N` median reporting, and `refId` call tracking), recorded real provider-billed A/B results on Codex CLI and Antigravity CLI (PDF/XLSX `-18%` to `-46%` on both-PASS tasks, Antigravity XLSX Baseline FAIL → TRIM PASS, and CLI `pytest` verbatim-quote `+16%` to `+40%`), and updated version-pinned npm/npx examples to `trim-mcp@2.14.6` (74 passing tests).

## [v2.14.5] — 2026-12-31
- **Strict `trim_search_files` `maxChars` enforcement (`trim-core.js`, `mcp-server.js`):** Lowered minimum `maxChars` floor to `120`, budgeted the first result block, remaining blocks, document warnings, and partial-scan notices together inside `maxChars` (both `search` and `tree` modes), separated `outputTruncated` from `scanTruncated` so `TRUNCATED (maxChars)` never emits `next offset=null`, and clarified the `maxChars` tool schema (`Max search body chars (min 120; excludes MCP wrapper)`).
- **Excel 1900 serial `60` date fidelity (`doc-parser.js`):** Distinguished Excel 1900 Lotus leap-year serial `60` (`1900-02-29` / `1900-02-29 HH:MM:SS`) from serial `59` (`1900-02-28`) and serial `61` (`1900-03-01`).
- **Benchmark & README updates (`README.md`, `README.ko.md`, `docs/BENCHMARK.md`):** Re-ran the 5-task protocol benchmark after the schema description update (`6,632 -> 4,225` est. tokens, `-89% vs. ref / -36% vs. multi-step`), added live npm badge, and updated version-pinned npm/npx examples to `trim-mcp@2.14.5` (73 passing tests).

## [v2.14.4] — 2026-12-30
- **5-task PPTX & XLSX protocol benchmark (`scripts/benchmark.js`, `docs/BENCHMARK.md`):** Expanded the reproducible MCP stdio benchmark to 5 tasks by adding an 18-slide PPTX deck (`Slide 12` table/speaker notes + `Slide 18` image-only warning isolation) and a 2-sheet XLSX workbook (`Sales!A140:D145` + `[h]:mm:ss` `36:00:00`), with separate search vs. direct-read assertions and real `filePath -> refId` vs. inline `text -> refId` RPC accounting (`13 -> 9` calls, `37,649 -> 4,215` est. tokens, `-89%`).
- **Cross-platform npm tarball CI smoke verification & npm/npx docs (`scripts/verify-tarball.js`, `.github/workflows/ci.yml`):** Added a shared-tarball CI gate testing global install (`trim-mcp` / `trim-mcp.cmd`), direct `npx`, and `trim-mcp-install` generated `.claude.json` & `.codex/config.toml` configs with spaces in paths and strict JSON-RPC `stdout` checks on both `ubuntu-latest` and `windows-latest`; updated `README.md` and `README.ko.md` with version-pinned `trim-mcp@2.14.4` npm/npx instructions.

## [v2.14.3] — 2026-12-30
- **Dashboard UI fix (`ui/dashboard.html`):** Widened `.compare-row` label column (`112px` → `168px`) with ellipsis overflow protection and `< 480px` narrow-panel stacking so the English `Total Sent (incl. re-reads)` label no longer overlaps the progress bar.
- **Packaging & OSS metadata:** Added root MIT `LICENSE` (included in both the npm tarball and `.mcpb` bundle), populated `package.json` metadata/files (`author`, `repository`, `homepage`, `bugs`, `files`), added `SECURITY.md` (with GitHub Private Vulnerability Reporting enabled) and `CONTRIBUTING.md`, and embedded a sample-data dashboard preview screenshot in `README.md` and `README.ko.md`.

## [v2.14.2] — 2026-12-24
- **Unverified PPTX slide order guard:** When `ppt/presentation.xml` or `ppt/_rels/presentation.xml.rels` is missing and the parser falls back to `ppt/slides/slide*.xml` filenames, emit `pptx-slide-order-unverified` (and `truncated: true`), label headings as `## Slide (unverified order: slideN.xml)` instead of confirmed `## Slide N`, omit guessed `(Slide N)` search citations, and reject `trim_read_excerpt(slide: N)` with clear guidance to use `outline`/`excerpt`/`range` so shifted slides are never mis-cited as confirmed slide numbers.

## [v2.14.1] — 2026-12-24
- **Damaged PPTX slide numbering preservation:** Keep exact presentation `<p:sldId>` slot numbers even when an intermediate slide target/entry is missing (e.g. Slide 3 stays Slide 3 when Slide 2 is missing), mark missing slots as `status=failed` with `pptx-failed-slides:slides=...` warning across `trim_search_files` and `trim_read_excerpt(slide)`.
- **Strict XLSX `maxChars` budget:** Account for header and truncation/continuation guidance length when computing XLSX row budgets so `outText.length` stays strictly `<= maxChars` (including at `maxChars=200` on oversized single rows).

## [v2.14.0] — 2026-12-24
- **Direct PPTX `slide` & XLSX `sheet`/`cellRange` reading (`trim_read_excerpt`):** Completes the `search -> direct coordinate read -> citation` workflow for Office files while keeping strictly 6 model-visible MCP tools.
  - **PPTX (`slide`):** Reads a 1-based physical slide directly (body, tables, and speaker notes) with strict per-slide warning isolation (`ok` / `visual-media` / `image-only` / `empty`) while preserving unlocated document-level warnings (`zip-*`, `encrypted-office-document`).
  - **XLSX (`sheet`, `cellRange`):** Supports single cells (`B10`), rectangles (`A8:C12`), row/column ranges (`10:20`, `A:C`), embedded & quoted sheet names (`매출!A8:C12`, `'Q1 Sales'!B10`), and full-sheet preview; rejects ambiguous multi-sheet ranges by listing available sheets.
  - **Bounded XLSX continuation & oversized-row safety:** Preserves original sheet, column range, and end row in `next: sheet="...", cellRange="..."` hints so following continuation never leaks outside the requested rectangle; if a single row exceeds `maxChars`, explicitly reports truncation and advises narrowing columns instead of looping on the same row.
  - **Confirmed-empty vs. unverified distinction:** Separates verified empty ranges (`truncated: false`, no warning) from ranges unverified due to per-sheet `xlsx-row-limit` or ZIP/encryption warnings (`truncated: true`, explicit warning).

## [v2.13.3] — 2026-12-24
- **XLSX clock `mm:ss` vs. elapsed `[m]:ss`:** Separate built-in `numFmtId=45` (`mm:ss`) / `47` (`mmss.0`) and unbracketed custom `mm:ss` from cumulative elapsed `[m]:ss` so `0.0625` formats as `30:00` under `mm:ss`, `30:00.0` under `mmss.0`, and `90:00` under `[m]:ss`.

## [v2.13.2] — 2026-12-24
- **XLSX temporal format distinction:** Separate calendar dates (`date`/`datetime`), time-of-day (`time`), and elapsed durations (`[h]:mm:ss`, `[h]:mm`, `[m]:ss`, `[s]`, built-in `numFmtId=46`) so `1.5` under `[h]:mm:ss` formats as `36:00:00` instead of `1900-01-01 12:00:00`.
- **PPTX mixed text+visual slide notice:** Slides combining text (e.g. a title) with embedded images/charts now include an explicit visual-media note and `pptx-visual-media-slides:slides=...` warning in both `trim_read_excerpt` and `trim_search_files`.

## [v2.13.1] — 2026-12-24
- **PPTX speaker notes fix:** Scope `sldNum` placeholder removal strictly to its own `<p:sp>` shape so speaker notes appearing before `sldNum` are never dropped.
- **PPTX image-only slide detection & slide citations:** Distinguish image/chart-only slides (`no extractable text — contains image/visual; visual check needed` + `pptx-image-only-slides:slides=...` warning) from truly blank slides, and include `Slide N` citations in `trim_search_files`.
- **XLSX cell addresses (`Sheet!Cell`) & Excel date formatting:** Preserve original row/cell references (`[R10] B10=72000`, `매출!B10` in search hits) and format Excel date serials via `xl/styles.xml` (`1900`/`1904` date systems and custom date `numFmt`s, e.g. `46379` → `2026-12-23`).

## [v2.13.0] — 2026-12-24
- **Native PowerPoint (`.pptx`) & Excel (`.xlsx`) support:** Zero-dependency OOXML parsers built on the existing pure-Node ZIP reader with `## Slide N` / `## Sheet: <Name>` headings for `outline`/`excerpt`/`range` and `trim_search_files`.
  - **`.pptx`:** Preserves exact `ppt/presentation.xml` slide order, DrawingML tables (TSV), XML entities, and speaker notes (excluding `sldNum` placeholders).
  - **`.xlsx`:** Preserves workbook sheet names & order, `sharedStrings.xml` (stripping CJK `<rPh>` phonetic runs), `inlineStr`, formula strings, booleans, errors, sparse column alignment, and unevaluated formulas.
  - **Transparency & safety:** Detects encrypted OLE2-wrapped Office files (`encrypted-office-document`) and surfaces ZIP size/corruption limits instead of silently returning empty text.

## [v2.12.7] — 2026-12-24
- **Per-AI-app savings breakdown (`byProfile`):** Separates operation groups and signed net savings by AI host profile (`Codex / ChatGPT`, `Antigravity`, `Claude`, `Gemini`) in `getTrimStats()` and displays a bilingual **Savings by AI App (`앱별 절감 현황`)** panel plus per-row app chips in the dashboard.

## [v2.12.6] — 2026-12-24
- **Per-operation net stats accuracy:** Hash normalized file paths (`file:<sha256-12>:<size>`) so distinct same-name/same-length files in different directories stay separate operations while repeat reads of the same file merge cleanly.
- **Signed net savings:** Sum signed original/output deltas across all operations before clamping to `0`, keeping top KPI totals and Before/After comparison bars mathematically consistent even when re-reads expand output.

## [v2.12.5] — 2026-12-24
- **Operation-level net aggregation:** Group `trim_compress_log` + `refId` raw re-reads and session multi-page reads so original size is counted once and all follow-up outputs sum into total sent chars.
- **Verified-fact quality labels:** Exclude warned/incomplete reads (`ocr-needed`, `partial`, `failed`, `truncated`) from `Exact Span Reads` (`verbatimReads`); update UI wording (`원문 범위 읽기`, `기록된 경고 없음`) and separate selective reads from compression ratios.
- **2-step `Reset Stats` confirmation:** Separate `통계 초기화` / `Reset Stats` from `Refresh` and require inline confirmation before calling `trim_app_clear_stats`.
- **Test isolation:** Isolate legacy stdio tests from the user's `~/.trim-mcp/stats.jsonl`.

## [v2.12.1 – v2.12.4] — 2026-12-24
- **Dashboard UX & Bilingual UI:** Added automatic locale detection + `EN / 한국어` toggle, centered responsive 2-column bento layout (`max-width: 960px`), Before/After comparison bar, human-friendly tool roles, and **Quality Guardrail** panel (`verbatimReads`, `rawRecoveries`, `losslessStructured`, `warningsSurfaced` + recent flagged items).

## [v2.12.0] — 2026-12-23
- **Server-side log reading (`trim_compress_log(filePath)`):** Reads and compresses local log files server-side before raw text enters model context (preserving 6 model-visible tools, strict `text`/`filePath`/`refId` mutual exclusivity, `--root`/symlink guard, 20 MiB cap, binary guard, and UTF-16LE/EUC-KR/CRLF fidelity). Live-verified on OpenAI Codex (`0` shell raw reads, `7,008 → 1,104 chars`, `-84%`).

## [v2.11.0 – v2.11.3] — 2026-12-23
- **Dashboard instruction-file audit:** Lists discovered project rule files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`, etc.) with per-file & discovered-only token totals and explicit scan-limit notices (`depth-limit`, `size-limit`, `entry-limit`, `unreadable`/EACCES).
- **`pytest` frame-divider fix (`v2.11.3`):** Ignore multi-frame `_ _ _ _ _` and `_ _ _ helper _ _ _` traceback dividers in `FAILURES`/`ERRORS` blocks so failure counts and `refId` traceback spans remain exact.

## [v2.10.0 – v2.10.1] — 2026-12-23
- **`pytest` CLI compressor:** Separates collection/setup errors from test failures, preserves `xpassed`/`xfailed`, links exact traceback `refId` ranges, and cross-checks counts (`partial parse`).
- **Direct-jump guidance & benchmark:** Updated auto-instructions for direct `page` / `symbol` / `refId` calls and added reproducible `npm run bench` (`docs/BENCHMARK.md`).

## [v2.9.0 – v2.9.1] — 2026-12-23
- **`tsc` & `eslint` CLI compressors:** Preserves file/line/col/code-or-rule IDs with verbatim `refId` span recovery, mixed-tool protection, ruleless ESLint warning handling, and `partial parse` safety checks.

## [v2.8.0 – v2.8.1] — 2026-12-23
- **JS/TS `symbol` direct read:** Zero-dependency lexer for named function & class declarations (handling generics, overloads, inline object return types, template literals, regexes after control-flow blocks/for-await/labels, and duplicate candidate lists).

## [v2.7.0 – v2.7.1] — 2026-12-23
- **Session `refId` lossless raw log cache:** Bounded in-memory LRU/TTL cache with exact LF/CRLF/ANSI line-range re-reads and surrogate-safe `charOffset` continuation for >24,000-char single-line logs.

## [v2.5.0 – v2.6.8] — 2026-12-23
- **Separated PDF engine & physical page status model:** Auto Poppler `pdftotext` + built-in JS fallback, per-page `ok`/`empty`/`ocr-needed`/`partial`/`failed` classification, drawn-image coverage & split-scan union, `/ObjStm` unpacking, direct `trim_read_excerpt(page)` + `trim_search_files` `p.N` citations, Windows temp-file handling, and GitHub Actions CI (Linux Node 22/24 + Windows Node 22).
