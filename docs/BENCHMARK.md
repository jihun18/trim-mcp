# TRIM MCP Benchmark (`v2.10.1`)

Reproducible local MCP stdio benchmark measuring:
1. **`v2.10.0` → `v2.10.1`**: whether the updated `autoInstructions` (direct `page` / `symbol` / `refId` guidance) pay back their own character/token delta by removing intermediate discovery calls.
2. **Host Baseline → TRIM `v2.10.1`**: total input tokens (including `initialize.instructions`, full `tools/list` schema, tool call args/responses, and `refId` raw re-reads), ground-truth accuracy & citation checks, and local MCP latency.

Run locally anytime (zero dependencies, Node 22+):
```bash
npm run bench
# or JSON output:
node scripts/benchmark.js --json
```

---

## Fixtures & Ground-Truth Checks

| Task | Fixture | Ground-Truth Answer & Citation Checked |
|---|---|---|
| **1. Long PDF Evidence** | 30-page PDF (`policy-manual.pdf`, 29 dense text pages + 1 scanned appendix `p.30`, ~58.6 KB extracted text) | Exact clause (`72 hours for legacy HSM clients`), physical page (`p.23`), and scanned-page disclosure (`p.30` `ocr-needed`) |
| **2. Large TS Declaration** | 599-line TypeScript module (`billing-engine.ts`, 18 functions + 18 classes + target `reconcileInvoice`) | Exact logic (`lateFeeBps ?? 250`, `graceDays ?? 7`) and exact line range (`L454-L470`) |
| **3. Failing `pytest` Log** | 160-line verbose ANSI `pytest` run (`120 PASSED`, 1 collection error, 2 failures) | Collection error (`ModuleNotFoundError: No module named 'nonexistent_pkg'`), failing test (`test_divide_zero`), and verbatim traceback line (`>       assert result == 4`) recovered via `refId` |

---

## 1. `v2.10.0` → `v2.10.1` (Instruction Cost vs. Call Reduction, 3-Task Session)

*All token figures are local estimates (`[est.]`, `estimateTokens`: `ko*0.75 + other*0.28`) because MCP servers do not receive provider billing telemetry.*

| Profile | `autoInstructions` (`v2.10.0` → `v2.10.1`) | Instr. Delta `[est.]` | `tools/list` Schema `[est.]` | Tool Calls | Total Session Input `[est.]` (`v2.10.0` → `v2.10.1`) | Net Delta `[est.]` | vs. Host Baseline (`24,516`) | MCP Time |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **`claude`** | `582` → `566` chars | **-5 tok** | 1,284 tok | `7` → `5` | `4,377` → **`2,879` tok** | **-1,498 tok (-34%)** | **-88%** | 65.0 ms |
| **`antigravity`** | `381` → `424` chars | **+12 tok** | 1,179 tok | `7` → `5` | `4,166` → **`2,693` tok** | **-1,473 tok (-35%)** | **-89%** | 71.3 ms |
| **`gemini`** | `273` → `417` chars | **+41 tok** | 1,244 tok | `7` → `5` | `4,200` → **`2,756` tok** | **-1,444 tok (-34%)** | **-89%** | 46.8 ms |
| **`chatgpt`** | `340` → `397` chars | **+16 tok** | 1,242 tok | `7` → `5` | `4,217` → **`2,748` tok** | **-1,469 tok (-35%)** | **-89%** | 61.8 ms |

**Key takeaway:** Even on `gemini` (largest instruction increase: `+144` chars / `+41 est. tokens`), skipping the intermediate `excerpt` and `outline` calls saves `1,485 est. tokens` — a **36x return** (`antigravity`: **124x**, `chatgpt`: **93x**, `claude`: instruction itself shrank by `-5 est. tokens`).

---

## 2. Host Baseline → TRIM `v2.10.1` (Per-Task Breakdown, `claude` Profile)

*`Cold 1-Task` charges the entire `1,442 est. tokens` (`158` instructions + `1,284` 6-tool schema) against a single task. `Payload-Only` shows marginal cost once the session is active.*

| Task | Accuracy & Citation | Host Baseline `[est.]` | `v2.10.0` Flow (Calls / Payload) | `v2.10.1` Flow (Calls / Payload) | Payload Savings | Cold 1-Task Total (incl. 1,442 overhead) | MCP Time |
|---|---:|---:|---:|---:|---:|---:|---:|
| **30-page PDF (`p.23` + `p.30` scan)** | **PASS** | 16,404 tok | 3 calls / 1,250 tok (`search`→`excerpt`→`range`) | 2 calls / **837 tok** (`search`→`page:23`) | **-95%** | **2,279 tok (-86%)** | 35.3 ms |
| **599-line TS (`reconcileInvoice`)** | **PASS** | 4,633 tok | 2 calls / 1,406 tok (`outline`→`range`) | 1 call / **326 tok** (`symbol`) | **-93%** | **1,768 tok (-62%)** | 8.5 ms |
| **160-line failing `pytest` + `refId`** | **PASS** | 3,479 tok | 2 calls / 274 tok (`compress`→`refId`) | 2 calls / **274 tok** (`compress`→`refId`) | **-92%** | **1,716 tok (-51%)** | 21.2 ms |
| **3-Task Session Combined** | **3/3 PASS** | **24,516 tok** | 7 calls / **4,377 tok** *(incl. overhead)* | 5 calls / **2,879 tok** *(incl. overhead)* | **-94%** | **2,879 tok (-88%)** | **65.0 ms** |

---

## Methodology & Honest Caveats

1. **Estimated tokens (`[est.]`)**: Numbers are computed deterministically via `estimateTokens()` (`ko*0.75 + other*0.28`), not provider-specific BPE/SentencePiece billing APIs. Exact character counts are emitted alongside estimates in `node scripts/benchmark.js --json`.
2. **Prescribed workflow vs. live LLM sampling**: `scripts/benchmark.js` executes real JSON-RPC calls against a live `mcp-server.js` process to measure exact protocol overhead, payload sizes, ground-truth assertions, and local MCP wall-clock latency (`47–71 ms`). Live end-to-end LLM response time and stochastic tool-selection adherence depend on the host model.
3. **`trim_compress_log` context timing**: When raw CLI output is filtered *before* entering chat history (e.g., via wrapper/hook or multi-turn retention), the full `-92%` savings apply immediately on turn 1. If the raw log was already dumped into the prompt by another shell tool, compressing it primarily saves tokens on subsequent turns in the same conversation.
4. **Break-even threshold**: Because the 6-tool schema + `autoInstructions` cost `~1,298–1,442 est. tokens` once per session, TRIM breaks even on the very first task whenever a file exceeds `~200 lines` (~5–6 KB) or a log exceeds `~50 lines`, which matches the threshold in `rules/AGENTS.md` and `profiles.js`.
