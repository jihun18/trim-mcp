# TRIM MCP Scripted Protocol Benchmark (`v2.10.1`)

Reproducible local MCP stdio benchmark measuring two **scripted** comparisons against the same running `mcp-server.js` process:
1. **Scripted Multi-Step Flow (`v2.10.0` guidance) → Scripted Direct-Jump Flow (`v2.10.1` guidance)**: measures whether the `autoInstructions` char/token delta is outweighed when the scripted path skips intermediate `excerpt` and `outline` calls in favor of direct `page` and `symbol` reads. *(Note: this executes predefined call paths, not live stochastic LLM tool selection.)*
2. **Full-Text Reference → TRIM `v2.10.1` Scripted Flow**: compares an assumed full-text baseline (full extracted PDF text, full TS file, and raw `pytest` log sent directly into context—not live host PDF upload or native host tool calls) against TRIM's full session cost (`initialize.instructions` + 6-tool `tools/list` schema + tool arguments/responses + `refId` raw re-reads).

Run locally anytime (zero dependencies, Node 22+):
```bash
npm run bench
# or JSON output:
node scripts/benchmark.js --json
```

---

## Fixtures & Ground-Truth Checks (1 representative fixture per task)

| Task | Fixture | Ground-Truth Answer & Citation Checked |
|---|---|---|
| **1. Long PDF Evidence** | 30-page PDF (`policy-manual.pdf`, 29 dense text pages + 1 scanned appendix `p.30`, ~58.6 KB extracted text) | Exact clause (`72 hours for legacy HSM clients`), physical page (`p.23`), and scanned-page disclosure (`p.30` `ocr-needed`) |
| **2. Large TS Declaration** | 599-line TypeScript module (`billing-engine.ts`, 18 functions + 18 classes + target `reconcileInvoice`) | Exact logic (`lateFeeBps ?? 250`, `graceDays ?? 7`) and exact line range (`L454-L470`) |
| **3. Failing `pytest` Log** | 160-line verbose ANSI `pytest` run (`120 PASSED`, 1 collection error, 2 failures) | Collection error (`ModuleNotFoundError: No module named 'nonexistent_pkg'`), failing test (`test_divide_zero`), and verbatim traceback line (`>       assert result == 4`) recovered via `refId` |

---

## 1. Scripted Multi-Step (`v2.10.0`) → Scripted Direct-Jump (`v2.10.1`) (3-Task Session)

*All token figures are local estimates (`[est.]`, `estimateTokens`: `ko*0.75 + other*0.28`). Exact PDF totals vary slightly by environment and PDF engine (e.g., Windows `builtin` vs. Linux Poppler `pdftotext`). Figures below are from Windows Node 24 (`pdfEngine=builtin`); Linux Poppler totals differ by ~1–2%.*

| Profile | `autoInstructions` (`v2.10.0` → `v2.10.1`) | Instr. Delta `[est.]` | `tools/list` Schema `[est.]` | Scripted Calls | Pre-Context Log Total `[est.]` (`multi` → `direct`) | In-Model Log Turn-1 Total `[est.]` *(incl. raw log arg)* | vs. Full-Text Ref (`24,516`) *(pre-ctx / in-model)* |
|---|---|---:|---:|---:|---:|---:|---:|
| **`claude`** | `582` → `566` chars | **-5 tok** | 1,284 tok | `7` → `5` | `4,377` → **`2,879` tok** (-1,498) | **6,765 tok** | **-88% / -72%** |
| **`antigravity`** | `381` → `424` chars | **+12 tok** | 1,179 tok | `7` → `5` | `4,166` → **`2,693` tok** (-1,473) | **6,579 tok** | **-89% / -73%** |
| **`gemini`** | `273` → `417` chars | **+41 tok** | 1,244 tok | `7` → `5` | `4,200` → **`2,756` tok** (-1,444) | **6,642 tok** | **-89% / -73%** |
| **`chatgpt`** | `340` → `397` chars | **+16 tok** | 1,242 tok | `7` → `5` | `4,217` → **`2,748` tok** (-1,469) | **6,634 tok** | **-89% / -73%** |

**Takeaway:** When the model follows the direct-jump path, skipping the intermediate `excerpt` and `outline` calls saves `~1,485 est. tokens` on these fixtures—far outweighing the `+12` to `+41 est. token` instruction delta (`claude` shrank by `-5 est. tokens`).

---

## 2. Full-Text Reference → TRIM `v2.10.1` Scripted Flow (Per-Task, `claude` Profile)

*`Cold 1-Task` charges the entire `1,442 est. tokens` (`158` instructions + `1,284` 6-tool schema) against a single task.*

| Task | Accuracy & Citation | Full-Text Reference `[est.]` | Multi-Step (`v2.10.0` flow) | Direct-Jump (`v2.10.1` flow) | Output-Only Savings | Cold 1-Task Total *(incl. 1,442 overhead)* |
|---|---:|---:|---:|---:|---:|---:|
| **30-page PDF (`p.23` + `p.30` scan)** | **PASS** | 16,404 tok | 3 calls / 1,250 tok | 2 calls / **837 tok** | **-95%** | **2,279 tok (-86%)** |
| **599-line TS (`reconcileInvoice`)** | **PASS** | 4,633 tok | 2 calls / 1,406 tok | 1 call / **326 tok** | **-93%** | **1,768 tok (-62%)** |
| **160-line `pytest` (A: pre-context / retained output)** | **PASS** | 3,479 tok | 2 calls / 274 tok | 2 calls / **274 tok** | **-92%** | **1,716 tok (-51%)** |
| **160-line `pytest` (B: in-model turn-1, incl. JSON-serialized raw `text` arg)** | **PASS** | 3,479 tok | 2 calls / 4,160 tok | 2 calls / **4,160 tok** | **+20% on turn 1** *(saves on later turns)* | **5,602 tok (+61% on turn 1)** |

---

## Methodology & Scope Limits

1. **Local token estimates (`[est.]`)**: Computed deterministically via `estimateTokens()` (`ko*0.75 + other*0.28`), not provider BPE/SentencePiece billing APIs. Exact character counts are emitted by `node scripts/benchmark.js --json`.
2. **Scripted paths, not live LLM sampling**: `scripts/benchmark.js` drives real JSON-RPC calls against `mcp-server.js` to verify exact protocol payloads, ground-truth assertions, and local MCP I/O latency (`~50–90 ms`). Actual host tool-selection rates and remote LLM latency depend on the host model.
3. **Log compression timing (Path A vs. Path B)**:
   - **Path A (`274 tok`, `-92%`)** measures compressed output + `refId` traceback re-read only—applicable when logs are compressed *before* entering the model's context (wrapper/hook) or when measuring retained context across follow-up turns.
   - **Path B (`4,160 tok`, `+20%` on turn 1)** includes the `3,886 est. token` JSON-serialized raw `text` argument (escaping `\u001b` ANSI codes and newlines) when the model itself sends a raw log to `trim_compress_log`. In that case, turn 1 costs more than raw paste; savings accrue only if the raw log is dropped or avoided on subsequent turns.
4. **No universal break-even rule**: This benchmark tests one representative fixture per task. Actual break-even depends on line length, how much excerpt/code needs to be read, how many follow-up `range`/`refId` calls occur, and how many tasks share the session's fixed `~1,300–1,442 est. token` instructions + schema cost.
