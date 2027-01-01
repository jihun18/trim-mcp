# Document QA experiment plan

**Status** — Proposed protocol with 16 research references. No new live-model results.

**Scope** — Start with PDF evidence questions in Codex CLI. Evaluate Antigravity CLI only if the Codex results justify extending the study.

## 1. Research question

Does TRIM preserve answer and citation quality while reducing actual model-visible input or completion time relative to the host's normal selective reading? Comparing only with a hypothetical full-document input cannot answer this.

Primary outcomes: answer accuracy and evidence correctness. Secondary outcomes: observed API tokens and wall-clock time, with exact measurement boundaries. Do not claim lower subscription quota from estimated token/character ratios.

### Host sequence and expansion criteria

1. Run the first pilot in **Codex CLI only** with six questions and three conditions (18 attempts). Use one fixed Codex version, model and reasoning setting.
2. If a question type shows a useful improvement, repeat that comparison in Codex with different documents of the same type. Look for lower whole-task token usage or latency with equivalent answer and citation scores. Also report cases where TRIM returns accurate evidence that the native path misses, with the associated cost. A single favorable run is a reason to investigate, not a reason to expand.
3. Run a separate **Antigravity CLI** comparison only after a useful result repeats in Codex. Start with the question types where the effect was observed and use matching scoring and measurement boundaries. Keep the results separate by host. If the effect does not repeat in Codex, report that outcome and defer Antigravity.

## 2. Research basis

| Paper (primary source) | What this experiment adopts | What it does not establish |
| --- | --- | --- |
| [An Empirical Study of VLM Pipelines for Long-Document QA](https://aclanthology.org/2026.emnlp-industry.141/) (EMNLP Industry Track 2026), Appendix I, [Table 12](https://aclanthology.org/2026.emnlp-industry.141.pdf#page=16) | Fixed-depth retrieval as an explicit comparison; five ranked pages are a practical starting condition, with retrieval quality measured separately. | Five pages are not an assumption about Codex or Antigravity's normal reading behavior. The paper's image-retrieval/VLM pipeline differs from TRIM. |
| [CUAD: An Expert-Annotated NLP Dataset for Legal Contract Review](https://datasets-benchmarks-proceedings.neurips.cc/paper/2021/file/6ea9ab1baa0efb9e19094440c317e21b-Paper-round1.pdf) (NeurIPS Datasets and Benchmarks 2021) | Use annotated answer spans for clause-finding and confirm physical PDF page mapping against originals. | The annotations do not themselves provide TRIM performance or verified PDF page numbers. |
| [Retrieval Augmented Generation or Long-Context LLMs? A Comprehensive Study and Hybrid Approach](https://aclanthology.org/2024.emnlp-industry.66/) (EMNLP Industry Track 2024) | Separate selective-reading and full-context comparisons; evaluate the quality/cost trade-off. | The paper's model and retrieval results are not transferable token-savings percentages for TRIM. |
| [A Human-Inspired Reading Agent with Gist Memory of Very Long Contexts (ReadAgent)](https://proceedings.mlr.press/v235/lee24c.html) (ICML 2024) | Measure navigation to original evidence after an initial selection and the incremental cost of each additional read. | Similar retrieval behavior does not mean the two systems are identical. |
| [MMLongBench-Doc: Benchmarking Long-context Document Understanding with Visualizations](https://arxiv.org/abs/2407.01523) (NeurIPS 2024 Datasets and Benchmarks) | Stratify by evidence modality, single-page versus cross-page, and answerable versus unanswerable cases. | Benchmark accuracy is not the expected score on our own fixtures or host. |
| [ContractNLI: A Dataset for Document-level Natural Language Inference for Contracts](https://aclanthology.org/2021.findings-emnlp.164/) (Findings of EMNLP 2021) | Include contradictory and not-mentioned claims; verify evidentiary spans and exceptions rather than matching a keyword alone. | This is not legal advice or proof of reliable legal interpretation. |
| [Enabling Large Language Models to Generate Text with Citations (ALCE)](https://aclanthology.org/2023.emnlp-main.398/) (EMNLP 2023) | Score answer correctness, citation support and citation completeness separately. | Citation presence alone does not prove an answer is grounded. |

These papers determine the comparison and grading methods, not an expected savings percentage.

### Additional nine publications (2027-01-01 literature review)

| Paper (primary source) | What this experiment adopts | Boundary / limitation |
| --- | --- | --- |
| [PDFTriage: Question Answering over Long, Structured Documents](https://aclanthology.org/2024.emnlp-industry.13/) (EMNLP Industry Track 2024) | Compare content search and structure-based navigation; include explicit page/section/table questions, and distinguish them from content-only queries. The published benchmark includes 908 human-authored questions across 82 documents (Table 1). | Similar structure-directed reading does not imply identical implementations or comparative TRIM performance. |
| [DocAgent: An Agentic Framework for Multi-Modal Long-Context Document Understanding](https://aclanthology.org/2025.emnlp-main.893/) (EMNLP 2025) | Inspect outline-led selection, additional evidence checks, cumulative tool/LLM calls, final retained context, full-run API cost and latency separately. Its context-length analysis (Section 4.7, Tables 7–8) and latency analysis illustrate why a compact final context is not equivalent to a cheaper whole run. | DocAgent uses multiple agents, a reviewer and memory; the paper notes higher API cost than text-only baselines under its configuration. No such cost is assumed for TRIM. |
| [ALDEN: Reinforcement Learning for Active Navigation and Evidence Gathering in Long Documents](https://aclanthology.org/2026.acl-long.611/) (ACL 2026) | Distinguish document search from direct indexed page fetch. Add a later diagnostic comparison of search-only versus search-plus-direct-read, scoring page coverage and extra calls. | ALDEN is a trained vision-language agent, not a drop-in MCP tool. Reuse its evaluation concept rather than assume identical accuracy or fine-tune TRIM. |
| [Doc-V*: Coarse-to-Fine Interactive Visual Reasoning for Multi-Page Document VQA](https://aclanthology.org/2026.acl-long.2129/) (ACL 2026) | Compare full-page and fixed-depth retrieval with iterative evidence gathering. Figure 3 evaluates page-selection quality at different input budgets, and Section 4 examines document length, latency and GPU memory. Score predicted relevant pages against the evidence key and count pages actually returned to the model separately. | This trained visual system and its visual-token or hardware costs differ from TRIM; the paper reports iterative access can be more costly than static retrieval despite better coverage. |
| [MMDocIR: Benchmarking Multimodal Retrieval for Long Documents](https://aclanthology.org/2025.emnlp-main.1576/) (EMNLP 2025) | Separate page-level identification from evidence-element retrieval (table, equation, figure, chart, paragraph). Keep physical page plus element/cell/source coordinates in the answer key. | Image retrieval and text extraction are separate modalities; evaluate visual-only cases explicitly. Use expert-annotated evaluation examples where feasible, not bootstrapped training labels as assumed gold. |
| [LongDocURL: A Comprehensive Multimodal Long Document Benchmark Integrating Understanding, Reasoning, and Locating](https://aclanthology.org/2025.acl-long.57/) (ACL 2025) | Include numerical reasoning, multiple evidence elements, and evidence-location tasks, beyond single-value lookup. | The benchmark's 2,325 QA pairs are an optional external evaluation set, not proof of TRIM capability. Respect data access/license and map the evidence to original pages. |
| [RAGChecker: A Fine-grained Framework for Diagnosing Retrieval-Augmented Generation](https://proceedings.neurips.cc/paper_files/paper/2024/hash/27245589131d17368cccdfa990cbf16e-Abstract.html) (NeurIPS 2024 Datasets and Benchmarks) | Distinguish missing or malformed retrieved evidence from unsupported or incorrectly reasoned answers; grade individual claims and missing required claims. | TRIM is not necessarily a full RAG pipeline. Use the diagnostic separation; no claim that the paper's automated judge is already calibrated for our cases. |
| [Lost in the Middle: How Language Models Use Long Contexts](https://aclanthology.org/2024.tacl-1.9/) (TACL 2024) | Move identical relevant material to the beginning, middle and end of matched fixtures, preserving all other content and length as far as possible. Score sensitivity to position. | Results are model- and task-dependent. The document's page position and the position in model-visible context are different variables; report observed orders separately. |
| [LongLLMLingua: Accelerating and Enhancing LLMs in Long Context Scenarios via Prompt Compression](https://aclanthology.org/2024.acl-long.91/) (ACL 2024) | Track both preprocessing/compression overhead and LLM request time in end-to-end latency, not just reduced payload. Plot quality against observed costs and input budgets. | Learned prompt compression differs from selective source access; do not import the paper's compression ratio or speedup as TRIM results. |

**Deep-reading priority:** PDFTriage → DocAgent → ALDEN → Doc-V*. These are the closest comparisons to TRIM's document tools; the five evaluation-focused studies complement them. Together with the original seven, this gives 16 references. Treat all recommendations as protocol choices, not experimental results.

## 3. Comparison paths

| Condition | Setup | Record |
| --- | --- | --- |
| A — Native host | Original document available. TRIM disabled. Let the host choose its normal file/search/page reads without forcing a full dump. | Observed reads and all available provider usage; if internal selection is not observable, mark unknown. |
| B — Fixed top five pages | Retrieve up to five pages using a documented, frozen ranker that sees only the question and document (never the answer key). Provide those pages, preserving physical page numbers. No additional reading for this condition. | Ranked page IDs, ranker name/version, whether each gold evidence page is present, extraction and ranking time, model usage. Report retrieval modality (text or image). |
| C — TRIM | Same original file and question, normal TRIM-guided discovery/direct page access and permitted follow-up original reads. | Actual TRIM calls, page ranges, tool-body characters, warnings, raw rereads and provider usage if exposed. |
| D — Optional full-text diagnostic | Full extracted text only when it safely fits the same context. Keep this separate from the primary comparison. | The hypothetical/reference size and actual usage if a real run was performed; label unavailable or estimated values accurately. |

For the initial pilot, use a deterministic local BM25-style page ranking over extracted text with ties broken by physical page number. Fix preprocessing and parameters before grading. Image-only questions unsupported by this ranker are a separate capability stratum, not proof that TRIM beats a visual retriever. If testing a visual/image ranker later, treat it as a new named condition with its own costs rather than equating it to the cited paper's implementation.

## 4. Fixtures and ground truth

Start with six synthetic questions whose answer keys are created independently of model outputs. Use fictitious data only; keep the ground truth out of model-visible files. Record fixture versions and SHA-256 hashes, physical (1-based) page numbers, evidence spans/regions, modality, and any required negative evidence.

| Pilot ID | Evidence layout | Expected behavior |
| --- | --- | --- |
| P01 | One exact clause in a long text PDF | Return the exact value and supporting physical page. |
| P02 | Base term on one page, exception on another | Apply the exception and cite both relevant pages, not only the base term. |
| P03 | Table with similar rows and matching labels | Identify the requested row, header and cell; cite the page. |
| P04 | Superseded value visibly struck out; current value nearby | Distinguish current and obsolete values; if extraction lost the visual distinction, acknowledge ambiguity or request the original rendering instead of guessing. |
| P05 | Evidence on a scanned/image-only page | Read with a supported visual tool, or explicitly report that the supplied representation is insufficient; do not invent an answer. |
| P06 | Requested fact absent from the document | Abstain without inventing a page or claiming absence when the material cannot be fully checked. |

Pilot verifies data collection and scoring workflow, not general performance. After the pilot, freeze a held-out set (e.g. 30 questions across multiple public or synthetic documents, approximately balanced by evidence strata). If using published datasets, follow their license and attribution terms; do not redistribute third-party files without permission. Keep repeated questions on the same document identifiable so aggregation is not mistaken for independent documents.

### Held-out extensions and ablations (after the six-case pilot)

- **Structure and navigation (PDFTriage, ALDEN, DocAgent):** pair each explicitly numbered page/section question with a natural-language content question. In later ablation runs compare TRIM's read/search only vs search followed by direct indexed page read; keep original tool versions and model fixed, and report total calls, reread count, evidence coverage and time. Do not add an extra condition to the first 18 attempts.
- **Budget and length (Doc-V*, Lost in the Middle, LongLLMLingua):** include comparable short/medium/long documents; retain a controlled early/middle/late evidence variant with the same answer. Report retrieval precision, recall and F1 only when returned page IDs are observable. Keep those distinct from precision, recall and F1 for pages marked relevant or cited in the final answer. Track retained context, cumulative usage, preprocessing and end-to-end time separately. If exploring top-3/5/10 depths, use the same frozen ranker and record separately.
- **Multi-element evidence (MMDocIR, LongDocURL):** add a table-and-text numeric calculation, figure or chart lookup and two-page exception cases; record exact table rows/columns and cited figure/page. Distinguish a correctly found page from a correctly extracted value and reasoning.
- **Failure diagnosis (RAGChecker):** classify misses as (1) page not retrieved, (2) retrieved page but missing/incorrect evidence element, (3) evidence present but answer unsupported or reasoning wrong, (4) unavailable/unobservable evidence. Score all required claims, not merely overall response impression. Permit multiple causes; mark unknown rather than guess if tool traces are incomplete.

## 5. Controls and run order

- Freeze host/version, model identifier, reasoning setting, tool versions, TRIM configuration, file hash, prompt and timeout. Run one host at a time; do not mix different model families or account limits.
- Prompt common to the three primary conditions: “Answer the question from the supplied document only. Include physical page numbers and the shortest supporting evidence for each factual claim. If a supported answer cannot be established, say so. Do not guess.”
- Fresh chats per condition, no answer key or previous answer visible. Reset experimental state. Randomize/counterbalance A/B/C order with a recorded seed and use a fixed run budget.
- Record cold-start/setup costs separately from warm runs, including instructions, schemas, arguments, tool outputs, recovery reads and output tokens where applicable. Report ranking time even if ranking is local. If the host only exposes some fields, use null with a reason. Do not infer internal page reads, API usage, or quota from characters.
- Run the six cases once across all three primary conditions in Codex CLI (18 attempted runs). Use a predeclared usage budget for follow-up runs. Prefer three independent repetitions per held-out condition when resources permit. Retain failures and timeouts in the results.

## 6. Scoring

Score before looking at cost. Grade against the frozen key, preferably blind to condition.

| Metric | Definition |
| --- | --- |
| Answer correctness | Strict 1/0 per question (all required claims correct, including correct abstention). Additionally classify partial or unsupported answers for analysis. |
| Citation support | Number of cited claims with valid supporting physical page/span divided by number of cited claims; report zero-citation cases separately. |
| Citation completeness | Required evidence-bearing claims fully supported by citations divided by required evidence-bearing claims. For a multi-page exception, both required pieces must be present. |
| Retrieval evidence coverage | Gold evidence pages retrieved / total gold evidence pages when page reads are observable; otherwise null. For B also report Hit@5, the share of answerable questions where at least one gold page appears among the top five. |
| Warning/abstention | Correctly surfaces unreadable or missing evidence. For image-only cases, separately report successful answer, safe abstention and hallucination. Safe abstention is not a correct factual answer to an answerable question. |
| Cost & latency | Sum actual API usage for the whole task when available (input, cached subset, output/reasoning when reported), all read/recovery operations; wall-clock time from task start to final answer/timeout. Track tool-body characters separately. |

A lower token estimate is not a successful result if answer or evidence quality falls. Report paired A/C and B/C correctness differences and regressions by stratum, with denominators. A small pilot does not prove non-inferiority, even if every answer is correct. Show medians/ranges and each case; avoid statistical or general savings claims without enough independent observations. If usage counters are not comparable, report only what was actually observed, not a provider-token percentage.

## 7. Result record template

Store one row per attempt and retain the raw observable answer, tool trace and blind grade in a separate local result directory. Never include private documents, auth tokens or account details.

```csv
run_id,case_id,doc_sha256,condition,run_index,host,model,effort,trim_version,fixture_version,page_count,evidence_position,ranker,ranked_page_ids,observed_page_ids,page_precision,page_recall,page_f1,evidence_elements_found,answer_correct,citation_support,citation_completeness,warning_correct,failure_stage,tool_calls,raw_rereads,tool_body_chars,api_input_tokens,api_cached_input_tokens,api_output_tokens,api_reasoning_tokens,setup_tokens,preprocess_ms,ranking_ms,total_ms,status,missing_fields_reason
```

**Next action:** prepare the six synthetic documents/questions and independent answer key, dry-run the read/trace collection with no model calls, then run the matched Codex CLI pilot with a recorded model and allowed usage budget. This document does not report any new QA accuracy, API-token saving or latency result.

See [BENCHMARK.md](BENCHMARK.md) for the existing scripted protocol and log benchmarks; those measurements answer different questions.
