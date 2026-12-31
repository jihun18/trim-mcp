# TRIM MCP Scripted Protocol Benchmark (`v2.14.6`)

Reproducible local MCP stdio benchmark measuring two **scripted** comparisons against the same running `mcp-server.js` process across **5 tasks (PDF, TypeScript, `pytest`, PPTX, XLSX)**:
1. **Scripted Multi-Step Flow (`v2.10.0` guidance) → Scripted Direct-Jump Flow (`v2.14.x` guidance)**: measures whether the `autoInstructions` char/token delta is outweighed when the scripted path skips intermediate `excerpt` and `outline` calls in favor of direct `page`, `symbol`, `slide`, and `sheet`/`cellRange` reads. *(Note: this executes predefined call paths, not live stochastic LLM tool selection.)*
2. **Full-Text Reference → TRIM `v2.14.6` Scripted Flow**: compares an assumed full-text baseline (full extracted PDF/PPTX/XLSX text, full TS file, and raw `pytest` log sent directly into context—not live host file upload or native host tool calls) against TRIM's full session cost (`initialize.instructions` + 6-tool `tools/list` schema + tool arguments/responses + `refId` raw re-reads).

Run locally anytime (zero dependencies, Node 22+):
```bash
npm run bench
# or JSON output:
node scripts/benchmark.js --json
```

---

## Fixtures & Ground-Truth Checks (1 representative fixture per task)

| Task | Fixture | Ground-Truth Answer, Citation & Warning Checked |
|---|---|---|
| **1. Long PDF Evidence** | 30-page PDF (`policy-manual.pdf`, 29 dense text pages + 1 scanned appendix `p.30`, ~58.6 KB extracted text) | Exact clause (`72 hours for legacy HSM clients`), physical page (`p.23`), and scanned-page disclosure (`p.30` `ocr-needed`) |
| **2. Large TS Declaration** | 599-line TypeScript module (`billing-engine.ts`, 18 functions + 18 classes + target `reconcileInvoice`) | Exact logic (`lateFeeBps ?? 250`, `graceDays ?? 7`) and exact line range (`L454-L470`) |
| **3. Failing `pytest` Log** | 160-line verbose ANSI `pytest` run (`120 PASSED`, 1 collection error, 2 failures) | Collection error (`ModuleNotFoundError: No module named 'nonexistent_pkg'`), failing test (`test_divide_zero`), and verbatim traceback line (`>       assert result == 4`) recovered via `refId` |
| **4. Multi-Slide PPTX Deck** | 18-slide PPTX (`board-deck.pptx`, 17 dense slides + table & speaker note on `Slide 12` + image-only `Slide 18`) | Exact table + speaker note (`$4.82M`, `118%`), exact physical slide citation (`Slide 12`), and image-only slide warning preserved (`Slide 18` / `pptx-visual-media`) |
| **5. Multi-Sheet XLSX Workbook** | 2-sheet XLSX (`q4-financials.xlsx`, `Sales` 220 rows + `OpsLog` 80 rows, `[h]:mm:ss` custom format) | Exact target row (`Seoul-HQ-Flagship`, `4820000`), elapsed duration (`36:00:00`), and exact sheet/cell citation (`Sales!A142` / `Sales!A140:D145`) |

---

## 1. Scripted Multi-Step (`v2.10.0`) → Scripted Direct-Jump (`main`, post-`v2.14.6`) (5-Task Session)

*All token figures are local estimates (`[est.]`, `estimateTokens`: `ko*0.75 + other*0.28`). Exact PDF totals vary slightly by environment and PDF engine (e.g., `builtin` vs. Linux Poppler `pdftotext`). Figures below are from Linux Node 22 (`pdfEngine=builtin`).*

| Profile | `autoInstructions` (`v2.10.0` → current) | Instr. Delta `[est.]` | `tools/list` Schema `[est.]` | Scripted Calls | `filePath` Log Total `[est.]` (`multi` → `direct`) | Inline `text` Log Turn-1 Total `[est.]` *(incl. raw log arg)* | vs. Full-Text Ref (`37,649`) *(`filePath` / inline `text`)* |
|---|---|---:|---:|---:|---:|---:|---:|
| **`claude`** | `582` → `646` chars | **+18 tok** | 1,598 tok | `13` → `9` | `6,817` → **`4,410` tok** (-2,407) | **8,261 tok** | **-88% / -78%** |
| **`antigravity`** | `381` → `498` chars | **+32 tok** | 1,476 tok | `13` → `9` | `6,935` → **`4,167` tok** (-2,768) | **8,019 tok** | **-89% / -79%** |
| **`gemini`** | `273` → `482` chars | **+59 tok** | 1,551 tok | `13` → `9` | `7,553` → **`4,238` tok** (-3,315) | **8,090 tok** | **-89% / -79%** |
| **`chatgpt`** | `340` → `469` chars | **+36 tok** | 1,554 tok | `13` → `9` | `6,885` → **`4,237` tok** (-2,648) | **8,089 tok** | **-89% / -79%** |

**Takeaway:** When the model follows the direct-jump path across PDF, TS, PPTX, and XLSX, skipping intermediate `excerpt`/`outline` calls cuts tool calls from **13 → 9** and saves **`2,407–3,315 est. tokens`**—far outweighing the `+18` to `+59 est. token` instruction delta.

---

## 2. Full-Text Reference → TRIM Scripted Flow (Per-Task, `claude` Profile)

*`Cold 1-Task` charges the entire `1,779 est. tokens` (`181` instructions + `1,598` 6-tool schema) against a single task.*

| Task | Accuracy, Citation & Warnings | Full-Text Reference `[est.]` | Multi-Step (`v2.10.0` flow) | Direct-Jump (current flow) | Tool I/O Savings | Cold 1-Task Total *(incl. 1,779 overhead)* |
|---|---:|---:|---:|---:|---:|---:|
| **30-page PDF (`p.23` + `p.30` scan)** | **PASS** | 16,404 tok | 3 calls / 1,208 tok | 2 calls / **806 tok** | **-95%** | **2,585 tok (-84%)** |
| **599-line TS (`reconcileInvoice`)** | **PASS** | 4,633 tok | 2 calls / 1,385 tok | 1 call / **315 tok** | **-93%** | **2,094 tok (-55%)** |
| **160-line `pytest` (A: `filePath` → `refId`, incl. path arg)** | **PASS** | 3,479 tok | 2 calls / 458 tok | 2 calls / **458 tok** | **-87%** | **2,237 tok (-36%)** |
| **160-line `pytest` (B: inline `text` → `refId`, incl. raw `text` arg)** | **PASS** | 3,479 tok | 2 calls / 4,309 tok | 2 calls / **4,309 tok** | **+24% on turn 1** *(saves on later turns)* | **6,088 tok (+75% on turn 1)** |
| **18-slide PPTX (`Slide 12` + `Slide 18` image)** | **PASS** | 7,692 tok | 3 calls / 1,518 tok | 2 calls / **764 tok** | **-90%** | **2,543 tok (-67%)** |
| **2-sheet XLSX (`Sales!A140:D145` + `36:00:00`)** | **PASS** | 5,441 tok | 3 calls / 487 tok | 2 calls / **288 tok** | **-95%** | **2,067 tok (-62%)** |

---

## Methodology & Scope Limits

1. **Local token estimates (`[est.]`)**: Computed deterministically via `estimateTokens()` (`ko*0.75 + other*0.28`), not provider BPE/SentencePiece billing APIs. Exact character counts are emitted by `node scripts/benchmark.js --json`.
2. **Scripted paths, not live LLM sampling**: `scripts/benchmark.js` drives real JSON-RPC calls against `mcp-server.js` to verify exact protocol payloads, separate search vs. direct-read assertions (including per-slide warning isolation on PPTX), and local MCP I/O latency (`~64–79 ms` across all 5 tasks). Actual host tool-selection rates and remote LLM latency depend on the host model.
3. **Log compression paths (Path A vs. Path B)**:
   - **Path A (`458 tok`, `-87%`)** executes the real `trim_compress_log({ filePath })` → `trim_compress_log({ refId })` RPC flow, including all JSON-RPC argument and response tokens (server reads & compresses the log file from disk before raw text enters context).
   - **Path B (`4,309 tok`, `+24%` on turn 1)** executes the real `trim_compress_log({ text })` → `trim_compress_log({ refId })` RPC flow, including the JSON-serialized raw `text` argument when the model itself pastes a raw log into context. In that case, turn 1 costs more than raw paste; savings accrue only if the raw log is dropped or avoided on subsequent turns.
4. **No universal break-even rule**: This benchmark tests one representative fixture per task. Actual break-even depends on line length, how much excerpt/code needs to be read, how many follow-up `range`/`refId` calls occur, and how many tasks share the session's fixed `~1,600–1,779 est. token` instructions + schema cost.

---

## 3. Live Real-API A/B Measurements (`scripts/live-ab-bench.js`, Windows)

Unlike the scripted local estimates above, `node scripts/live-ab-bench.js` runs **real provider-billed API sessions** (`codex exec --json` and `agy --output-format stream-json --dangerously-skip-permissions --print`) on identical plain natural-language prompts (zero tool names mentioned) comparing **A (Baseline, TRIM disabled)** vs. **B (TRIM + `AGENTS.md` enabled)**.

### 3a. Binary / Office Documents (PDF & XLSX — single run per task)

| Host | Task | Baseline Real API Total (in/out) | TRIM Real API Total (in/out) | Real API Delta | Wall Time (A → B) | Accuracy (A / B) |
|---|---|---:|---:|---:|---:|---:|
| **Codex CLI** | 30-page PDF (`p.23` + `p.30` scan) | `117,309` (`116,695` / `614`) | `62,831` (`62,493` / `338`) | **-46%** | `32.1s → 19.4s` | **PASS / PASS** |
| **Codex CLI** | 2-sheet XLSX (`Sales!A142` + `36:00:00`) | `101,665` (`101,082` / `583`) | `83,504` (`83,244` / `260`) | **-18%** | `30.3s → 16.2s` | **PASS / PASS** |
| **Antigravity CLI** | 30-page PDF (`p.23` + `p.30` scan) | `36,460` (`33,857` / `2,603`) | `26,322` (`24,196` / `2,126`) | **-28%** | `36.3s → 35.3s` | **PASS / PASS** |
| **Antigravity CLI** | 2-sheet XLSX (`Sales!A142` + `36:00:00`) | `16,002` *(exited `status=3`)* | `26,843` (`24,951` / `1,892`) | *Baseline failed* | `14.0s → 32.9s` | **FAIL / PASS** |

### 3b. CLI `pytest` Verbatim-Quote & Full-Traceback Logs (3-Run Median, `--runs 3`)

Comparing **Shell Baseline** vs. **`v2.14.6`** *(normalized preview only)* vs. **current `main`** *(verbatim ANSI-stripped `>` & `E` failure lines included on first call for `<= 5` failures within `1,200` chars)*:

| Host | Task | Shell Baseline (median) | `v2.14.6` (`refId`) | Current `main` (`refId`) | vs. `v2.14.6` | vs. Shell Baseline | Median Time (Shell → `main`) | Accuracy (A / B) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Codex CLI** | 160-line `pytest` (assertion quote) | `61,796` | `83,654` (`1`) | **`62,534`** (`0`) | **-25%** | **+1%** | `17.7s → 15.7s` | **3/3 / 3/3** |
| **Codex CLI** | 1,750-line `pytest` (assertion quote) | `60,570` | `83,751` (`1`) | **`62,593`** (`0`) | **-25%** | **+3%** | `20.0s → 15.3s` | **3/3 / 3/3** |
| **Codex CLI** | 1,750-line `pytest` (full traceback) | `60,080` | `83,971` (`1`) | **`84,260`** (`1`) | `0%` | **+40%** | `20.6s → 17.5s` | **3/3 / 3/3** |
| **Antigravity CLI** | 160-line `pytest` (assertion quote) | `23,125` | `26,883` (`1`) | **`24,360`** (`0`) | **-9%** | **+5%** | `28.7s → 31.0s` | **3/3 / 3/3** |
| **Antigravity CLI** | 1,750-line `pytest` (assertion quote) | `23,856` | `27,016` (`1`) | **`24,260`** (`0`) | **-10%** | **+2%** | `30.3s → 29.7s` | **3/3 / 3/3** |
| **Antigravity CLI** | 1,750-line `pytest` (full traceback) | `23,943` | `27,064` (`1`) | **`27,253`** (`1`) | `+1%` | **+14%** | `34.4s → 32.6s` | **3/3 / 3/3** |

**Key Takeaways from Real-API A/B Testing:**
1. **PDF & XLSX (Office / binary documents):** On tasks where both Baseline and TRIM passed, real API token usage dropped by **18% to 46%** (up to **1.9× faster** on Codex). Separately, Antigravity's XLSX case moved from **Baseline FAIL (`status=3`) → TRIM PASS** with exact `Sales!C142`/`Sales!D142` (`36:00:00`) citations (not counted in the both-PASS token savings range).
2. **CLI `pytest` assertion-quote logs (verbatim failure lines on first call):** Including exact ANSI-stripped `>` and `E` failure lines (preserving indentation and trailing spaces, with raw line numbers outside the lines) eliminated `refId` re-reads on **12/12 assertion-quote runs** (`1 → 0`), cutting TRIM's real API token usage by **25% on Codex** and **9–10% on Antigravity** compared to `v2.14.6` while maintaining 100% accuracy. Compared to the shell baseline, medians remain **1% to 5% higher** (so this is framed as single-call verbatim failure evidence and overhead reduction rather than CLI log token savings).
3. **Full multi-frame tracebacks & scope:** Full-traceback requests continue to use `refId` (`1` call) to recover every stack frame verbatim (`+14%` to `+40%` vs. shell baseline on CLI hosts). Non-shell hosts (e.g., Claude Desktop) and summary-only (non-quote) log prompts were not measured in this live CLI A/B.
