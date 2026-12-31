#!/usr/bin/env node
'use strict';

/**
 * Reproducible zero-dependency scripted protocol benchmark harness for trim-mcp.
 *
 * Compares:
 *   1) Scripted Multi-Step Flow (v2.10.0 guidance) -> Scripted Direct-Jump Flow (v2.10.1 guidance)
 *   2) Full-Text Reference (assumed full PDF text / full TS file / raw pytest log) -> TRIM v2.10.1
 *
 * Measures live MCP stdio protocol payloads (initialize.instructions, tools/list schema,
 * tool call arguments + responses + refId raw re-reads), splits log compression into
 * pre-context/retained output vs. in-model turn-1 (including raw `text` arg), verifies
 * ground-truth answer & exact citation presence on every task, and records local MCP latency.
 *
 * Token counts use `estimateTokens()` and are explicitly labeled as estimates (`[est.]`).
 * Usage:
 *   node scripts/benchmark.js [--profile claude|antigravity|gemini|chatgpt|all] [--json]
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const { estimateTokens } = require('../trim-core');
const { extractDocumentText } = require('../doc-parser');
const { buildStandardZip } = require('./build-mcpb');

const REPO_DIR = path.resolve(__dirname, '..');

// Exact v2.10.0 (commit d054e3e) autoInstructions snapshot for apples-to-apples comparison
const V2100_AUTO_INSTRUCTIONS = {
  claude:
    'AUTOMATIC TOKEN SAVING (ALWAYS ON — DO NOT WAIT FOR USER TO ASK): For large local files (>200 lines) or PDF/DOCX/HWPX/HWP/EUC-KR docs, ALWAYS call trim_read_excerpt (mode="outline" or "excerpt" first, then lossless "range" before edits). For folders, call trim_search_files first. For long logs (>50 lines) or repetitive JSON, call trim_compress_log first. When a chat grows long or >5 min idle, proactively save trim_checkpoint(action="save") so the user can resume cleanly in a fresh chat. Strip greetings/filler only; NEVER reduce reasoning depth, accuracy, or code completeness.',
  antigravity:
    'AUTOMATIC TOKEN SAVING (ALWAYS ON): Proactively use trim_read_excerpt (outline/excerpt/range) for large files and PDF/DOCX/HWPX/HWP/EUC-KR docs, trim_search_files for BM25/doc folder search, trim_compress_log for verbose logs/JSON, and trim_checkpoint for cross-chat handoffs—without waiting for the user to ask. Strip filler only; never compromise accuracy or deliverable quality.',
  gemini:
    'AUTOMATIC TOKEN SAVING (ALWAYS ON): Proactively call trim_read_excerpt, trim_search_files, trim_compress_log, and trim_checkpoint before dumping large files or logs into context. Stop circular re-verification once verified (CONCISON); never reduce factual or code accuracy.',
  chatgpt:
    'AUTOMATIC TOKEN SAVING (ALWAYS ON): Automatically call trim_read_excerpt (outline/excerpt/range) for large files & PDF/DOCX/HWPX/HWP, trim_search_files for folders, trim_compress_log for verbose logs/JSON, and trim_checkpoint for long-session handoffs without waiting for the user to ask. Lead with direct answers/code; never drop accuracy.',
};

const CLIENT_BY_PROFILE = {
  claude: { name: 'claude-desktop', version: '1.0.0' },
  antigravity: { name: 'antigravity', version: '1.0.0' },
  gemini: { name: 'gemini-cli', version: '1.0.0' },
  chatgpt: { name: 'codex', version: '1.0.0' },
};

function escapePdfLiteral(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Build a realistic 30-page PDF (29 dense text pages + 1 scanned appendix page p.30)
 * with buried ground-truth evidence on physical page 23.
 */
function buildBenchmarkPdf() {
  const totalPages = 30;
  const pageObjStart = 4; // 1=Catalog, 2=Pages, 3=Font
  const streamObjStart = pageObjStart + totalPages;
  const imgObjId = streamObjStart + totalPages;

  const parts = [];
  const kids = [];
  for (let p = 0; p < totalPages; p++) kids.push(`${pageObjStart + p} 0 R`);

  parts.push(Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'));
  parts.push(Buffer.from(`2 0 obj\n<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${totalPages} >>\nendobj\n`, 'latin1'));
  parts.push(Buffer.from('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'));

  const streams = [];
  for (let p = 1; p <= totalPages; p++) {
    const pageId = pageObjStart + (p - 1);
    const stId = streamObjStart + (p - 1);
    const xobjRes = p === totalPages ? ` /XObject << /Im1 ${imgObjId} 0 R >>` : '';
    parts.push(
      Buffer.from(
        `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >>${xobjRes} >> /Contents ${stId} 0 R >>\nendobj\n`,
        'latin1'
      )
    );

    if (p === totalPages) {
      // Scanned appendix page with digital footer only
      const rawContent = `q 500 0 0 700 56 60 cm /Im1 Do Q\nBT /F1 10 Tf 270 30 Td (Page ${p} Appendix) Tj ET`;
      streams.push({ id: stId, data: zlib.deflateSync(Buffer.from(rawContent, 'latin1')) });
      continue;
    }

    const lines = [
      `Enterprise Security and SLA Policy Manual - Chapter ${p}`,
      `Document Control Reference: POL-SEC-2026-CH${String(p).padStart(2, '0')} Revision 4.2`,
    ];
    for (let s = 1; s <= 14; s++) {
      if (p === 23 && s === 4) {
        lines.push('Section 23.4: Key rotation grace window is 72 hours for legacy HSM clients.');
        lines.push('After 72 hours, unrotated HSM tokens are revoked automatically by gateway-auth.');
      } else {
        lines.push(
          `Section ${p}.${s}: Standard operational guideline ${p}-${s} covers routine audit logging, regional failover drills, and quarterly access reviews.`
        );
      }
    }
    const cmds = ['BT /F1 10 Tf 50 750 Td 14 TL'];
    for (let idx = 0; idx < lines.length; idx++) {
      cmds.push(`${idx === 0 ? '' : 'T* '}(${escapePdfLiteral(lines[idx])}) Tj`);
    }
    cmds.push('ET');
    streams.push({ id: stId, data: zlib.deflateSync(Buffer.from(cmds.join('\n'), 'latin1')) });
  }

  for (const st of streams) {
    parts.push(Buffer.from(`${st.id} 0 obj\n<< /Length ${st.data.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'));
    parts.push(st.data);
    parts.push(Buffer.from('\nendstream\nendobj\n', 'latin1'));
  }

  const imgObjBuf = Buffer.concat([
    Buffer.from(
      `${imgObjId} 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 12 >>\nstream\n`,
      'latin1'
    ),
    Buffer.alloc(12, 0x80),
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
  ]);
  parts.push(imgObjBuf);

  // Build valid xref table & trailer so Poppler/Xpdf parse with zero syntax warnings
  const rawBody = Buffer.concat(parts);
  const totalObjs = imgObjId + 1;
  const offsets = new Array(totalObjs).fill(0);
  const bodyStr = rawBody.toString('latin1');
  for (let id = 1; id < totalObjs; id++) {
    const idx = bodyStr.indexOf(`\n${id} 0 obj\n`);
    offsets[id] = idx !== -1 ? idx + 1 : 0;
  }
  const xrefLines = [`xref`, `0 ${totalObjs}`, '0000000000 65535 f '];
  for (let id = 1; id < totalObjs; id++) {
    xrefLines.push(`${String(offsets[id]).padStart(10, '0')} 00000 n `);
  }
  const trailer = `${xrefLines.join('\n')}\ntrailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${rawBody.length}\n%%EOF\n`;
  return Buffer.concat([rawBody, Buffer.from(trailer, 'latin1')]);
}

/**
 * Build a realistic ~600-line TypeScript billing module with target `reconcileInvoice` near line 450.
 */
function buildBenchmarkTsFile() {
  const lines = [
    '// Auto-generated deterministic benchmark fixture: billing-engine.ts',
    'export interface InvoiceRecord {',
    '  id: string;',
    '  customerId: string;',
    '  amountCents: number;',
    '  currency: string;',
    '  dueEpochMs: number;',
    '  paidEpochMs?: number;',
    '}',
    '',
  ];

  for (let i = 1; i <= 18; i++) {
    lines.push(
      `export function computeTierMetric${i}(baseCents: number, seats: number): { subtotal: number; tax: number } {`,
      `  const factor = 1 + (${i} % 5) * 0.02;`,
      `  const subtotal = Math.round(baseCents * seats * factor);`,
      `  const discount = seats > 50 ? Math.round(subtotal * 0.08) : 0;`,
      `  const net = Math.max(0, subtotal - discount);`,
      `  const tax = Math.round(net * 0.1);`,
      `  const auditTag = \`tier-${i}-\${seats}-\${net}\`;`,
      `  if (!auditTag.length) throw new Error('invalid audit tag');`,
      `  const normalized = { subtotal: net, tax };`,
      `  return normalized;`,
      `}`,
      '',
      `export class LedgerBucket${i}<T extends { id: string }> {`,
      `  private readonly entries: T[] = [];`,
      `  append(item: T): number {`,
      `    this.entries.push(item);`,
      `    return this.entries.length;`,
      `  }`,
      `  snapshot(): readonly T[] {`,
      `    return [...this.entries];`,
      `  }`,
      `}`,
      ''
    );
  }

  const targetStartLine = lines.length + 1;
  lines.push(
    'export async function reconcileInvoice<T extends InvoiceRecord>(',
    '  invoice: T,',
    '  nowEpochMs: number,',
    '  opts: { graceDays?: number; lateFeeBps?: number } = {}',
    '): Promise<{ invoiceId: string; status: "paid" | "grace" | "overdue"; lateFeeCents: number }> {',
    '  const graceDays = opts.graceDays ?? 7;',
    '  const lateFeeBps = opts.lateFeeBps ?? 250;',
    '  if (invoice.paidEpochMs !== undefined) {',
    '    return { invoiceId: invoice.id, status: "paid", lateFeeCents: 0 };',
    '  }',
    '  const graceCutoff = invoice.dueEpochMs + graceDays * 86_400_000;',
    '  if (nowEpochMs <= graceCutoff) {',
    '    return { invoiceId: invoice.id, status: "grace", lateFeeCents: 0 };',
    '  }',
    '  const lateFeeCents = Math.round((invoice.amountCents * lateFeeBps) / 10_000);',
    '  return { invoiceId: invoice.id, status: "overdue", lateFeeCents };',
    '}'
  );
  const targetEndLine = lines.length;
  lines.push('');

  for (let i = 19; i <= 24; i++) {
    lines.push(
      `export function formatStatementLine${i}(code: string, amountCents: number): string {`,
      `  const dollars = (amountCents / 100).toFixed(2);`,
      `  const prefix = code.trim().toUpperCase();`,
      `  const label = \`[\${prefix}#${i}] $\${dollars}\`;`,
      `  return label;`,
      `}`,
      ''
    );
  }

  return {
    content: lines.join('\n'),
    totalLines: lines.length,
    targetStartLine,
    targetEndLine,
  };
}

/**
 * Build a realistic 160+ line verbose ANSI pytest failure log with 120 PASSED lines,
 * 1 collection error, and 2 test failures.
 */
function buildBenchmarkPytestLog() {
  const lines = [
    '============================= test session starts ==============================',
    'platform linux -- Python 3.12.3, pytest-8.4.2, pluggy-1.5.0',
    'rootdir: /workspace/payments-service',
    'collected 122 items / 1 error',
    '',
  ];
  for (let i = 1; i <= 120; i++) {
    const pct = String(Math.round((i / 122) * 100)).padStart(3);
    lines.push(`tests/test_billing_suite.py::TestLedger::test_settlement_case_${String(i).padStart(3, '0')} \x1b[32mPASSED\x1b[0m [${pct}%]`);
  }
  lines.push(
    '',
    '==================================== ERRORS ====================================',
    '____________________ ERROR collecting tests/test_broken.py _____________________',
    "ImportError while importing test module '/workspace/payments-service/tests/test_broken.py'.",
    'Hint: make sure your test modules/packages have valid Python test names.',
    'Traceback:',
    '/usr/lib/python3.12/importlib/__init__.py:90: in import_module',
    '    return _bootstrap._gcd_import(name[level:], package, level)',
    'tests/test_broken.py:2: in <module>',
    '    import nonexistent_pkg',
    "\x1b[31mE   ModuleNotFoundError: No module named 'nonexistent_pkg'\x1b[0m",
    '=================================== FAILURES ===================================',
    '_______________________________ test_divide_zero _______________________________',
    '',
    '    def test_divide_zero():',
    '        result = divide(10, 2)',
    '>       assert result == 4',
    '\x1b[31mE       assert 5.0 == 4\x1b[0m',
    '',
    'tests/test_math.py:18: AssertionError',
    '__________________________ TestAuth.test_expired_jwt ___________________________',
    '',
    '    def test_expired_jwt(self):',
    '        token = issue_token(ttl=-60)',
    '>       verify_token(token)',
    '\x1b[31mE       ValueError: Token expired at 2026-01-01\x1b[0m',
    '',
    'tests/test_auth.py:44: ValueError',
    '=========================== short test summary info ============================',
    'ERROR tests/test_broken.py',
    'FAILED tests/test_math.py::test_divide_zero - assert 5.0 == 4',
    'FAILED tests/test_auth.py::TestAuth::test_expired_jwt - ValueError: Token expired at 2026-01-01',
    '=================== 2 failed, 120 passed, 1 error in 1.42s ====================='
  );
  return lines.join('\n');
}

/**
 * Build a realistic ~1,750-line CI pytest failure log with 1,700 PASSED lines,
 * 1 collection error, 1 single-frame assertion failure, and 1 multi-frame traceback failure.
 */
function buildBenchmarkLargePytestLog() {
  const suites = [
    'tests/test_billing_suite.py::TestLedger::test_settlement_case',
    'tests/test_fx_rates.py::TestFxQuote::test_cross_rate_case',
    'tests/test_payout_batch.py::TestDisbursement::test_batch_case',
    'tests/test_reconciliation.py::TestRecon::test_window_case',
  ];
  const passedCount = 1700;
  const totalCollected = passedCount + 2;
  const lines = [
    '============================= test session starts ==============================',
    'platform linux -- Python 3.12.3, pytest-8.4.2, pluggy-1.5.0',
    'rootdir: /workspace/payments-service',
    `collected ${totalCollected} items / 1 error`,
    '',
  ];
  for (let i = 1; i <= passedCount; i++) {
    const pct = String(Math.round((i / totalCollected) * 100)).padStart(3);
    const suite = suites[(i - 1) % suites.length];
    lines.push(`${suite}_${String(i).padStart(4, '0')} \x1b[32mPASSED\x1b[0m [${pct}%]`);
  }
  lines.push(
    '',
    '==================================== ERRORS ====================================',
    '____________________ ERROR collecting tests/test_broken.py _____________________',
    "ImportError while importing test module '/workspace/payments-service/tests/test_broken.py'.",
    'Hint: make sure your test modules/packages have valid Python test names.',
    'Traceback:',
    '/usr/lib/python3.12/importlib/__init__.py:90: in import_module',
    '    return _bootstrap._gcd_import(name[level:], package, level)',
    'tests/test_broken.py:2: in <module>',
    '    import nonexistent_pkg',
    "\x1b[31mE   ModuleNotFoundError: No module named 'nonexistent_pkg'\x1b[0m",
    '=================================== FAILURES ===================================',
    '_______________________________ test_divide_zero _______________________________',
    '',
    '    def test_divide_zero():',
    '        result = divide(10, 2)',
    '>       assert result == 4',
    '\x1b[31mE       assert 5.0 == 4\x1b[0m',
    '',
    'tests/test_math.py:18: AssertionError',
    '__________________________ TestAuth.test_expired_jwt ___________________________',
    '',
    '    def test_expired_jwt(self):',
    '        token = issue_token(ttl=-60)',
    '>       verify_token(token)',
    '',
    'tests/test_auth.py:44:',
    '_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _',
    '',
    "token = 'eyJhbGciOiJIUzI1NiJ9.expired'",
    '',
    '    def verify_token(token: str) -> dict:',
    '        claims = decode_claims(token)',
    "        if claims['exp'] < now_ts():",
    ">           raise ValueError('Token expired at 2026-01-01')",
    '\x1b[31mE           ValueError: Token expired at 2026-01-01\x1b[0m',
    '',
    'src/auth/jwt_validator.py:92: ValueError',
    '=========================== short test summary info ============================',
    'ERROR tests/test_broken.py',
    'FAILED tests/test_math.py::test_divide_zero - assert 5.0 == 4',
    'FAILED tests/test_auth.py::TestAuth::test_expired_jwt - ValueError: Token expired at 2026-01-01',
    `=================== 2 failed, ${passedCount} passed, 1 error in 18.74s ====================`
  );
  return lines.join('\n');
}


/**
 * Build a realistic 18-slide PPTX deck (17 dense text/table slides + 1 image-only visual slide #18)
 * with buried ground-truth table + speaker note evidence on physical Slide 12.
 */
function buildBenchmarkPptx() {
  const totalSlides = 18;
  const entries = [];
  const sldIds = [];
  const rels = [];

  for (let i = 1; i <= totalSlides; i++) {
    sldIds.push(`<p:sldId id="${255 + i}" r:id="rId${i}"/>`);
    rels.push(
      `<Relationship Id="rId${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i}.xml"/>`
    );

    if (i === totalSlides) {
      // Image-only slide (no text runs) to verify visual/image-only warning preservation
      entries.push({
        name: `ppt/slides/slide${i}.xml`,
        data: Buffer.from(
          `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld><p:spTree><p:pic><p:nvPicPr><p:cNvPr id="2" name="Architecture Diagram"/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdImg1"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>`,
          'utf8'
        ),
      });
      continue;
    }

    const bullets = [];
    for (let b = 1; b <= 10; b++) {
      bullets.push(
        `<a:p><a:r><a:t>Slide ${i} Bullet ${b}: Regional quarterly review covering pipeline velocity, enterprise renewal cadence, and infrastructure utilization metrics for cohort ${i}-${b}.</a:t></a:r></a:p>`
      );
    }

    let tableXml = '';
    if (i === 12) {
      tableXml =
        `<p:graphicFrame><a:graphic><a:graphicData><a:tbl>` +
        `<a:tr><a:tc><a:txBody><a:p><a:r><a:t>Segment</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Q4 ARR</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>YoY Growth</a:t></a:r></a:p></a:txBody></a:tc></a:tr>` +
        `<a:tr><a:tc><a:txBody><a:p><a:r><a:t>APAC Enterprise ARR</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>$4.82M</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>+31% YoY</a:t></a:r></a:p></a:txBody></a:tc></a:tr>` +
        `</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
      entries.push({
        name: `ppt/slides/_rels/slide${i}.xml.rels`,
        data: Buffer.from(
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdN1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${i}.xml"/></Relationships>`,
          'utf8'
        ),
      });
      entries.push({
        name: `ppt/notesSlides/notesSlide${i}.xml`,
        data: Buffer.from(
          `<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Speaker Note: CFO confirmed Q4 net retention 118% across APAC enterprise renewals.</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
          'utf8'
        ),
      });
    }

    entries.push({
      name: `ppt/slides/slide${i}.xml`,
      data: Buffer.from(
        `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Q4 Board Review — Section ${i}</a:t></a:r></a:p>${bullets.join('')}</p:txBody></p:sp>${tableXml}</p:spTree></p:cSld></p:sld>`,
        'utf8'
      ),
    });
  }

  entries.push({
    name: 'ppt/presentation.xml',
    data: Buffer.from(
      `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>${sldIds.join('')}</p:sldIdLst></p:presentation>`,
      'utf8'
    ),
  });
  entries.push({
    name: 'ppt/_rels/presentation.xml.rels',
    data: Buffer.from(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`,
      'utf8'
    ),
  });

  return buildStandardZip(entries);
}

/**
 * Build a realistic 2-sheet XLSX workbook (Sales: 220 rows, OpsLog: 80 rows)
 * with buried target row at Sales!A142:D142 including elapsed duration [h]:mm:ss = 36:00:00.
 */
function buildBenchmarkXlsx() {
  const salesRows = [
    `<row r="1"><c r="A1" t="inlineStr"><is><t>Region</t></is></c><c r="B1" t="inlineStr"><is><t>Segment</t></is></c><c r="C1" t="inlineStr"><is><t>RevenueKRW</t></is></c><c r="D1" t="inlineStr"><is><t>ElapsedSLA</t></is></c></row>`,
  ];
  for (let r = 2; r <= 220; r++) {
    if (r === 142) {
      salesRows.push(
        `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>Seoul-HQ-Flagship</t></is></c><c r="B${r}" t="inlineStr"><is><t>Enterprise</t></is></c><c r="C${r}"><v>4820000</v></c><c r="D${r}" s="1"><v>1.5</v></c></row>`
      );
    } else {
      salesRows.push(
        `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>Branch-${String(r).padStart(3, '0')}</t></is></c><c r="B${r}" t="inlineStr"><is><t>Standard</t></is></c><c r="C${r}"><v>${120000 + r * 350}</v></c><c r="D${r}" s="1"><v>0.25</v></c></row>`
      );
    }
  }

  const opsRows = [
    `<row r="1"><c r="A1" t="inlineStr"><is><t>Batch</t></is></c><c r="B1" t="inlineStr"><is><t>Status</t></is></c><c r="C1" t="inlineStr"><is><t>Notes</t></is></c></row>`,
  ];
  for (let r = 2; r <= 80; r++) {
    opsRows.push(
      `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>OPS-${r}</t></is></c><c r="B${r}" t="inlineStr"><is><t>OK</t></is></c><c r="C${r}" t="inlineStr"><is><t>Routine nightly settlement verification batch ${r}</t></is></c></row>`
    );
  }

  const entries = [
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(
        `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/><sheet name="OpsLog" sheetId="2" r:id="rId2"/></sheets></workbook>`,
        'utf8'
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
          `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>` +
          `</Relationships>`,
        'utf8'
      ),
    },
    {
      name: 'xl/styles.xml',
      data: Buffer.from(
        `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="[h]:mm:ss"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs></styleSheet>`,
        'utf8'
      ),
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: Buffer.from(`<worksheet><sheetData>${salesRows.join('')}</sheetData></worksheet>`, 'utf8'),
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      data: Buffer.from(`<worksheet><sheetData>${opsRows.join('')}</sheetData></worksheet>`, 'utf8'),
    },
  ];

  return buildStandardZip(entries);
}

function createMcpSession(profileName, tmpDir) {
  const cpFile = path.join(tmpDir, `cp-${profileName}.json`);
  const statsFile = path.join(tmpDir, `stats-${profileName}.jsonl`);
  const child = spawn(process.execPath, [path.join(REPO_DIR, 'mcp-server.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, TRIM_CHECKPOINT_FILE: cpFile, TRIM_STATS_FILE: statsFile },
  });
  const responses = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });
  let seq = 1;
  const callRpc = (method, params) => {
    const id = seq++;
    const t0 = performance.now();
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const timer = setInterval(() => {
        const found = responses.find((r) => r.id === id);
        if (found) {
          clearInterval(timer);
          resolve({ response: found, elapsedMs: performance.now() - t0 });
        } else if (Date.now() - start > 10000) {
          clearInterval(timer);
          reject(new Error(`MCP RPC timeout on ${method} (id=${id})`));
        }
      }, 5);
    });
  };
  return {
    callRpc,
    close: () => {
      try { child.kill(); } catch {}
    },
  };
}

function measureCall(name, args, rpcResult) {
  const argStr = JSON.stringify({ name, arguments: args });
  const text = rpcResult.response.result.content[0].text;
  assert.equal(rpcResult.response.result.isError, undefined, `tool ${name} failed: ${text}`);
  return {
    name,
    argChars: argStr.length,
    outChars: text.length,
    totalChars: argStr.length + text.length,
    estTokens: estimateTokens(argStr) + estimateTokens(text),
    elapsedMs: rpcResult.elapsedMs,
    text,
  };
}

async function runProfileBenchmark(profileName, fixtures, tmpDir) {
  const session = createMcpSession(profileName, tmpDir);
  try {
    const init = await session.callRpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: CLIENT_BY_PROFILE[profileName],
    });
    const list = await session.callRpc('tools/list', {});

    const newInstructions = init.response.result.instructions;
    const oldInstructions = V2100_AUTO_INSTRUCTIONS[profileName];
    const modelTools = list.response.result.tools.filter(
      (t) => !(t._meta && t._meta.ui && Array.isArray(t._meta.ui.visibility) && !t._meta.ui.visibility.includes('model'))
    );
    const schemaJson = JSON.stringify(modelTools);

    const overheadV2100 = {
      instructionsChars: oldInstructions.length,
      instructionsEstTokens: estimateTokens(oldInstructions),
      schemaChars: schemaJson.length,
      schemaEstTokens: estimateTokens(schemaJson),
      totalEstTokens: estimateTokens(oldInstructions) + estimateTokens(schemaJson),
    };
    const overheadV2101 = {
      instructionsChars: newInstructions.length,
      instructionsEstTokens: estimateTokens(newInstructions),
      schemaChars: schemaJson.length,
      schemaEstTokens: estimateTokens(schemaJson),
      totalEstTokens: estimateTokens(newInstructions) + estimateTokens(schemaJson),
    };

    // --- Task 1: 30-page PDF evidence lookup (p.23) ---
    // Baseline: full extracted 30-page PDF text in context
    const baselinePdfTokens = estimateTokens(fixtures.pdfFullText);

    // v2.10.0 flow (pre-direct-page guidance): search -> excerpt -> range
    const t1OldCalls = [];
    t1OldCalls.push(measureCall('trim_search_files', { dir: fixtures.pdfDir, query: 'key rotation grace window HSM' },
      await session.callRpc('tools/call', { name: 'trim_search_files', arguments: { dir: fixtures.pdfDir, query: 'key rotation grace window HSM' } })));
    t1OldCalls.push(measureCall('trim_read_excerpt', { path: fixtures.pdfPath, query: 'key rotation grace window HSM', mode: 'excerpt' },
      await session.callRpc('tools/call', { name: 'trim_read_excerpt', arguments: { path: fixtures.pdfPath, query: 'key rotation grace window HSM', mode: 'excerpt' } })));
    const pdfLineMatch = t1OldCalls[0].text.match(/L(\d+)\s+\(p\.23\):/);
    assert.ok(pdfLineMatch, `expected p.23 match in search: ${t1OldCalls[0].text}`);
    const hitLine = Number(pdfLineMatch[1]);
    t1OldCalls.push(measureCall('trim_read_excerpt', { path: fixtures.pdfPath, mode: 'range', startLine: Math.max(1, hitLine - 2), endLine: hitLine + 4 },
      await session.callRpc('tools/call', { name: 'trim_read_excerpt', arguments: { path: fixtures.pdfPath, mode: 'range', startLine: Math.max(1, hitLine - 2), endLine: hitLine + 4 } })));

    // v2.10.1 flow (direct page jump guidance): search (sees p.23) -> read(page: 23)
    const t1NewCalls = [];
    t1NewCalls.push(measureCall('trim_search_files', { dir: fixtures.pdfDir, query: 'key rotation grace window HSM' },
      await session.callRpc('tools/call', { name: 'trim_search_files', arguments: { dir: fixtures.pdfDir, query: 'key rotation grace window HSM' } })));
    t1NewCalls.push(measureCall('trim_read_excerpt', { path: fixtures.pdfPath, page: 23 },
      await session.callRpc('tools/call', { name: 'trim_read_excerpt', arguments: { path: fixtures.pdfPath, page: 23 } })));

    // Ground-truth verification for Task 1
    for (const calls of [t1OldCalls, t1NewCalls]) {
      const joined = calls.map((c) => c.text).join('\n');
      assert.ok(joined.includes('72 hours for legacy HSM clients'), 'Task 1 answer missing');
      assert.ok(joined.includes('p.23'), 'Task 1 physical page citation missing');
      assert.ok(joined.includes('pages=30') || joined.includes('p.30'), 'Task 1 scanned appendix warning missing');
    }

    // --- Task 2: 600-line TS function declaration read (`reconcileInvoice`) ---
    const baselineCodeTokens = estimateTokens(fixtures.tsContent);

    // v2.10.0 flow (pre-direct-symbol guidance): outline -> range
    const t2OldCalls = [];
    t2OldCalls.push(measureCall('trim_read_excerpt', { path: fixtures.tsPath, mode: 'outline' },
      await session.callRpc('tools/call', { name: 'trim_read_excerpt', arguments: { path: fixtures.tsPath, mode: 'outline' } })));
    t2OldCalls.push(measureCall('trim_read_excerpt', { path: fixtures.tsPath, mode: 'range', startLine: fixtures.tsTargetStart, endLine: fixtures.tsTargetEnd },
      await session.callRpc('tools/call', { name: 'trim_read_excerpt', arguments: { path: fixtures.tsPath, mode: 'range', startLine: fixtures.tsTargetStart, endLine: fixtures.tsTargetEnd } })));

    // v2.10.1 flow (direct symbol jump guidance): symbol
    const t2NewCalls = [];
    t2NewCalls.push(measureCall('trim_read_excerpt', { path: fixtures.tsPath, symbol: 'reconcileInvoice' },
      await session.callRpc('tools/call', { name: 'trim_read_excerpt', arguments: { path: fixtures.tsPath, symbol: 'reconcileInvoice' } })));

    // Ground-truth verification for Task 2
    for (const calls of [t2OldCalls, t2NewCalls]) {
      const joined = calls.map((c) => c.text).join('\n');
      assert.ok(joined.includes('lateFeeBps ?? 250') && joined.includes('graceDays ?? 7'), 'Task 2 answer missing');
      assert.ok(joined.includes(`L${fixtures.tsTargetStart}-L${fixtures.tsTargetEnd}`), 'Task 2 exact line citation missing');
    }

    // --- Task 3: 160-line failing pytest log analysis + exact traceback quote ---
    // Measure TWO actual RPC paths end-to-end (including all tool arguments + responses):
    //   (a) filePath -> refId (server-side disk read before raw text enters context)
    //   (b) inline text -> refId (in-model turn-1 when model pastes raw log as `text` arg)
    const baselineLogTokens = estimateTokens(fixtures.pytestLog);

    const runPytestFilePathFlow = async () => {
      const c1Args = { filePath: fixtures.pytestPath, maxLines: 25 };
      const c1 = measureCall('trim_compress_log', c1Args,
        await session.callRpc('tools/call', { name: 'trim_compress_log', arguments: c1Args }));
      const refId = c1.text.match(/refId=(log-\d+-[0-9a-f]+)/)[1];
      const tbSpan = c1.text.match(/test_divide_zero.*?\[traceback raw L(\d+)-L(\d+)\]/);
      assert.ok(tbSpan, `expected traceback span in pytest filePath output: ${c1.text}`);
      const c2Args = { refId, startLine: Number(tbSpan[1]), endLine: Number(tbSpan[2]) };
      const c2 = measureCall('trim_compress_log', c2Args,
        await session.callRpc('tools/call', { name: 'trim_compress_log', arguments: c2Args }));
      assert.ok(c1.text.includes("ModuleNotFoundError: No module named 'nonexistent_pkg'"));
      assert.ok(c2.text.includes('>       assert result == 4'));
      return [c1, c2];
    };

    const runPytestInlineTextFlow = async () => {
      const c1Args = { text: fixtures.pytestLog, maxLines: 25 };
      const c1 = measureCall('trim_compress_log', c1Args,
        await session.callRpc('tools/call', { name: 'trim_compress_log', arguments: c1Args }));
      const refId = c1.text.match(/refId=(log-\d+-[0-9a-f]+)/)[1];
      const tbSpan = c1.text.match(/test_divide_zero.*?\[traceback raw L(\d+)-L(\d+)\]/);
      assert.ok(tbSpan, `expected traceback span in pytest text output: ${c1.text}`);
      const c2Args = { refId, startLine: Number(tbSpan[1]), endLine: Number(tbSpan[2]) };
      const c2 = measureCall('trim_compress_log', c2Args,
        await session.callRpc('tools/call', { name: 'trim_compress_log', arguments: c2Args }));
      assert.ok(c1.text.includes("ModuleNotFoundError: No module named 'nonexistent_pkg'"));
      assert.ok(c2.text.includes('>       assert result == 4'));
      return [c1, c2];
    };

    const t3FilePathCalls = await runPytestFilePathFlow();
    const t3InlineTextCalls = await runPytestInlineTextFlow();

    // --- Task 4: 18-slide PPTX evidence (Slide 12 table + speaker note + Slide 18 image-only warning) ---
    const baselinePptxTokens = estimateTokens(fixtures.pptxFullText);

    // Multi-step flow (pre-direct-slide): search -> excerpt -> range
    const t4OldCalls = [];
    t4OldCalls.push(measureCall('trim_search_files', { dir: fixtures.pptxDir, query: 'APAC Enterprise ARR 4.82M' },
      await session.callRpc('tools/call', { name: 'trim_search_files', arguments: { dir: fixtures.pptxDir, query: 'APAC Enterprise ARR 4.82M' } })));
    t4OldCalls.push(measureCall('trim_read_excerpt', { path: fixtures.pptxPath, query: 'APAC Enterprise ARR 4.82M', mode: 'excerpt' },
      await session.callRpc('tools/call', { name: 'trim_read_excerpt', arguments: { path: fixtures.pptxPath, query: 'APAC Enterprise ARR 4.82M', mode: 'excerpt' } })));
    const pptxLineMatch = t4OldCalls[0].text.match(/L(\d+)\s+\(Slide 12\):/);
    assert.ok(pptxLineMatch, `expected Slide 12 match in search: ${t4OldCalls[0].text}`);
    const pptxHitLine = Number(pptxLineMatch[1]);
    t4OldCalls.push(measureCall('trim_read_excerpt', { path: fixtures.pptxPath, mode: 'range', startLine: Math.max(1, pptxHitLine - 2), endLine: pptxHitLine + 6 },
      await session.callRpc('tools/call', { name: 'trim_read_excerpt', arguments: { path: fixtures.pptxPath, mode: 'range', startLine: Math.max(1, pptxHitLine - 2), endLine: pptxHitLine + 6 } })));

    // Direct-jump flow (v2.14.x): search (sees Slide 12 + Slide 18 visual warning) -> read(slide: 12)
    const t4NewCalls = [];
    t4NewCalls.push(measureCall('trim_search_files', { dir: fixtures.pptxDir, query: 'APAC Enterprise ARR 4.82M' },
      await session.callRpc('tools/call', { name: 'trim_search_files', arguments: { dir: fixtures.pptxDir, query: 'APAC Enterprise ARR 4.82M' } })));
    t4NewCalls.push(measureCall('trim_read_excerpt', { path: fixtures.pptxPath, slide: 12 },
      await session.callRpc('tools/call', { name: 'trim_read_excerpt', arguments: { path: fixtures.pptxPath, slide: 12 } })));

    // Ground-truth verification for Task 4 (separate search vs. read assertions)
    for (const calls of [t4OldCalls, t4NewCalls]) {
      assert.ok(calls[0].text.includes('(Slide 12)'), `Task 4 search missing Slide 12 citation: ${calls[0].text}`);
      assert.ok(
        /(?:pptx-(?:visual-media|image-only)[^\n]*18|slides=18)/i.test(calls[0].text),
        `Task 4 search missing Slide 18 image-only warning: ${calls[0].text}`
      );
    }
    const t4OldReadText = t4OldCalls.slice(1).map((c) => c.text).join('\n');
    assert.ok(t4OldReadText.includes('$4.82M') && t4OldReadText.includes('118%'), 'Task 4 multi-step read missing table/note answer');
    assert.ok(t4NewCalls[1].text.includes('Slide 12'), 'Task 4 direct slide read missing Slide 12 heading');
    assert.ok(t4NewCalls[1].text.includes('$4.82M') && t4NewCalls[1].text.includes('118%'), 'Task 4 direct slide:12 read missing table/speaker note');
    assert.ok(!/slides=18/i.test(t4NewCalls[1].text), 'Task 4 direct slide:12 read must isolate Slide 18 warning');

    // --- Task 5: 2-sheet XLSX cell-range lookup (Sales!A142:D142 incl. elapsed [h]:mm:ss 36:00:00) ---
    const baselineXlsxTokens = estimateTokens(fixtures.xlsxFullText);

    // Multi-step flow (pre-direct-cellRange): search -> excerpt -> range
    const t5OldCalls = [];
    t5OldCalls.push(measureCall('trim_search_files', { dir: fixtures.xlsxDir, query: 'Seoul-HQ-Flagship 4820000' },
      await session.callRpc('tools/call', { name: 'trim_search_files', arguments: { dir: fixtures.xlsxDir, query: 'Seoul-HQ-Flagship 4820000' } })));
    t5OldCalls.push(measureCall('trim_read_excerpt', { path: fixtures.xlsxPath, query: 'Seoul-HQ-Flagship 4820000', mode: 'excerpt' },
      await session.callRpc('tools/call', { name: 'trim_read_excerpt', arguments: { path: fixtures.xlsxPath, query: 'Seoul-HQ-Flagship 4820000', mode: 'excerpt' } })));
    const xlsxLineMatch = t5OldCalls[0].text.match(/L(\d+)\s+\(Sales![A-Z]+\d+[^)]*\):/);
    assert.ok(xlsxLineMatch, `expected Sales!A142 match in search: ${t5OldCalls[0].text}`);
    const xlsxHitLine = Number(xlsxLineMatch[1]);
    t5OldCalls.push(measureCall('trim_read_excerpt', { path: fixtures.xlsxPath, mode: 'range', startLine: Math.max(1, xlsxHitLine - 2), endLine: xlsxHitLine + 3 },
      await session.callRpc('tools/call', { name: 'trim_read_excerpt', arguments: { path: fixtures.xlsxPath, mode: 'range', startLine: Math.max(1, xlsxHitLine - 2), endLine: xlsxHitLine + 3 } })));

    // Direct-jump flow (v2.14.x): search (sees Sales!A142) -> read(sheet: 'Sales', cellRange: 'A140:D145')
    const t5NewCalls = [];
    t5NewCalls.push(measureCall('trim_search_files', { dir: fixtures.xlsxDir, query: 'Seoul-HQ-Flagship 4820000' },
      await session.callRpc('tools/call', { name: 'trim_search_files', arguments: { dir: fixtures.xlsxDir, query: 'Seoul-HQ-Flagship 4820000' } })));
    t5NewCalls.push(measureCall('trim_read_excerpt', { path: fixtures.xlsxPath, sheet: 'Sales', cellRange: 'A140:D145' },
      await session.callRpc('tools/call', { name: 'trim_read_excerpt', arguments: { path: fixtures.xlsxPath, sheet: 'Sales', cellRange: 'A140:D145' } })));

    // Ground-truth verification for Task 5 (separate search vs. direct cellRange assertions)
    for (const calls of [t5OldCalls, t5NewCalls]) {
      assert.ok(calls[0].text.includes('Sales!A142'), `Task 5 search missing exact Sales!A142 citation: ${calls[0].text}`);
    }
    const t5OldReadText = t5OldCalls.slice(1).map((c) => c.text).join('\n');
    assert.ok(t5OldReadText.includes('Seoul-HQ-Flagship') && t5OldReadText.includes('4820000') && t5OldReadText.includes('36:00:00'), 'Task 5 multi-step read missing answer/duration');
    assert.ok(t5NewCalls[1].text.includes('Sales!A140:D145'), 'Task 5 direct cellRange read missing Sales!A140:D145 header');
    assert.ok(
      t5NewCalls[1].text.includes('Seoul-HQ-Flagship') && t5NewCalls[1].text.includes('4820000') && t5NewCalls[1].text.includes('36:00:00'),
      'Task 5 direct cellRange read missing answer/elapsed duration'
    );

    const sumTokens = (arr) => arr.reduce((a, c) => a + c.estTokens, 0);
    const sumMs = (arr) => Number(arr.reduce((a, c) => a + c.elapsedMs, 0).toFixed(1));

    const tasks = [
      {
        id: 'pdf',
        label: '30-page PDF evidence (p.23 + p.30 scan)',
        referenceEstTokens: baselinePdfTokens,
        v2100Calls: t1OldCalls.length,
        v2100PayloadTokens: sumTokens(t1OldCalls),
        v2100Ms: sumMs(t1OldCalls),
        v2101Calls: t1NewCalls.length,
        v2101PayloadTokens: sumTokens(t1NewCalls),
        v2101Ms: sumMs(t1NewCalls),
        answerOk: true,
        citationOk: true,
      },
      {
        id: 'symbol',
        label: '600-line TS declaration (reconcileInvoice)',
        referenceEstTokens: baselineCodeTokens,
        v2100Calls: t2OldCalls.length,
        v2100PayloadTokens: sumTokens(t2OldCalls),
        v2100Ms: sumMs(t2OldCalls),
        v2101Calls: t2NewCalls.length,
        v2101PayloadTokens: sumTokens(t2NewCalls),
        v2101Ms: sumMs(t2NewCalls),
        answerOk: true,
        citationOk: true,
      },
      {
        id: 'pytest',
        label: '160-line failing pytest (filePath->refId)',
        referenceEstTokens: baselineLogTokens,
        v2100Calls: t3FilePathCalls.length,
        v2100PayloadTokens: sumTokens(t3FilePathCalls),
        v2100InModelTurn1Tokens: sumTokens(t3InlineTextCalls),
        v2100Ms: sumMs(t3FilePathCalls),
        v2101Calls: t3FilePathCalls.length,
        v2101PayloadTokens: sumTokens(t3FilePathCalls),
        v2101InModelTurn1Tokens: sumTokens(t3InlineTextCalls),
        v2101Ms: sumMs(t3FilePathCalls),
        answerOk: true,
        citationOk: true,
      },
      {
        id: 'pptx',
        label: '18-slide PPTX (Slide 12 + Slide 18 image)',
        referenceEstTokens: baselinePptxTokens,
        v2100Calls: t4OldCalls.length,
        v2100PayloadTokens: sumTokens(t4OldCalls),
        v2100Ms: sumMs(t4OldCalls),
        v2101Calls: t4NewCalls.length,
        v2101PayloadTokens: sumTokens(t4NewCalls),
        v2101Ms: sumMs(t4NewCalls),
        answerOk: true,
        citationOk: true,
      },
      {
        id: 'xlsx',
        label: '2-sheet XLSX (Sales!A140:D145 + 36:00:00)',
        referenceEstTokens: baselineXlsxTokens,
        v2100Calls: t5OldCalls.length,
        v2100PayloadTokens: sumTokens(t5OldCalls),
        v2100Ms: sumMs(t5OldCalls),
        v2101Calls: t5NewCalls.length,
        v2101PayloadTokens: sumTokens(t5NewCalls),
        v2101Ms: sumMs(t5NewCalls),
        answerOk: true,
        citationOk: true,
      },
    ];

    const referenceSessionTokens = tasks.reduce((a, t) => a + t.referenceEstTokens, 0);
    const v2100SessionTokens = overheadV2100.totalEstTokens + tasks.reduce((a, t) => a + t.v2100PayloadTokens, 0);
    const v2101SessionTokens = overheadV2101.totalEstTokens + tasks.reduce((a, t) => a + t.v2101PayloadTokens, 0);
    const v2101InModelSessionTokens =
      overheadV2101.totalEstTokens +
      tasks.reduce((a, t) => a + (t.v2101InModelTurn1Tokens !== undefined ? t.v2101InModelTurn1Tokens : t.v2101PayloadTokens), 0);

    return {
      profile: profileName,
      overheadV2100,
      overheadV2101,
      instructionDeltaChars: overheadV2101.instructionsChars - overheadV2100.instructionsChars,
      instructionDeltaEstTokens: overheadV2101.instructionsEstTokens - overheadV2100.instructionsEstTokens,
      tasks,
      sessionTotals: {
        referenceEstTokens: referenceSessionTokens,
        v2100Calls: tasks.reduce((a, t) => a + t.v2100Calls, 0),
        v2100EstTokens: v2100SessionTokens,
        v2100Ms: Number(tasks.reduce((a, t) => a + t.v2100Ms, 0).toFixed(1)),
        v2101Calls: tasks.reduce((a, t) => a + t.v2101Calls, 0),
        v2101EstTokens: v2101SessionTokens,
        v2101InModelTurn1EstTokens: v2101InModelSessionTokens,
        v2101Ms: Number(tasks.reduce((a, t) => a + t.v2101Ms, 0).toFixed(1)),
        savedVsReferencePct: Math.round((1 - v2101SessionTokens / referenceSessionTokens) * 100),
        savedInModelTurn1VsReferencePct: Math.round((1 - v2101InModelSessionTokens / referenceSessionTokens) * 100),
        deltaV2101VsV2100Tokens: v2101SessionTokens - v2100SessionTokens,
      },
    };
  } finally {
    session.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const profIdx = args.indexOf('--profile');
  const requestedProfile = profIdx !== -1 && args[profIdx + 1] ? args[profIdx + 1].toLowerCase() : 'all';
  const profiles = requestedProfile === 'all' ? ['claude', 'antigravity', 'gemini', 'chatgpt'] : [requestedProfile];

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-bench-'));
  try {
    const pdfDir = path.join(tmpDir, 'docs');
    fs.mkdirSync(pdfDir, { recursive: true });
    const pdfBuf = buildBenchmarkPdf();
    const pdfPath = path.join(pdfDir, 'policy-manual.pdf');
    fs.writeFileSync(pdfPath, pdfBuf);
    const extractedPdf = extractDocumentText(pdfBuf, 'policy-manual.pdf', { maxChars: 0 });

    const tsFixture = buildBenchmarkTsFile();
    const tsPath = path.join(tmpDir, 'billing-engine.ts');
    fs.writeFileSync(tsPath, tsFixture.content, 'utf8');

    const pytestLog = buildBenchmarkPytestLog();
    const pytestPath = path.join(tmpDir, 'pytest-ci.log');
    fs.writeFileSync(pytestPath, pytestLog, 'utf8');

    const pptxDir = path.join(tmpDir, 'decks');
    fs.mkdirSync(pptxDir, { recursive: true });
    const pptxBuf = buildBenchmarkPptx();
    const pptxPath = path.join(pptxDir, 'board-deck.pptx');
    fs.writeFileSync(pptxPath, pptxBuf);
    const extractedPptx = extractDocumentText(pptxBuf, 'board-deck.pptx', { maxChars: 0 });

    const xlsxDir = path.join(tmpDir, 'sheets');
    fs.mkdirSync(xlsxDir, { recursive: true });
    const xlsxBuf = buildBenchmarkXlsx();
    const xlsxPath = path.join(xlsxDir, 'q4-financials.xlsx');
    fs.writeFileSync(xlsxPath, xlsxBuf);
    const extractedXlsx = extractDocumentText(xlsxBuf, 'q4-financials.xlsx', { maxChars: 0 });

    const fixtures = {
      pdfDir,
      pdfPath,
      pdfFullText: extractedPdf.text,
      pdfEngine: extractedPdf.engine,
      pdfPages: extractedPdf.pages.length,
      tsPath,
      tsContent: tsFixture.content,
      tsLines: tsFixture.totalLines,
      tsTargetStart: tsFixture.targetStartLine,
      tsTargetEnd: tsFixture.targetEndLine,
      pytestPath,
      pytestLog,
      pytestLines: pytestLog.split('\n').length,
      pptxDir,
      pptxPath,
      pptxFullText: extractedPptx.text,
      pptxSlides: (extractedPptx.slides || []).length,
      xlsxDir,
      xlsxPath,
      xlsxFullText: extractedXlsx.text,
      xlsxSheets: (extractedXlsx.sheets || []).length,
    };

    const results = [];
    for (const p of profiles) {
      results.push(await runProfileBenchmark(p, fixtures, tmpDir));
    }

    const report = {
      version: JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')).version,
      platform: process.platform,
      nodeVersion: process.version,
      pdfEngine: fixtures.pdfEngine,
      tokenEstimator: 'estimateTokens (local estimate: ko*0.75 + other*0.28)',
      fixtureSizes: {
        pdfChars: fixtures.pdfFullText.length,
        pdfPages: fixtures.pdfPages,
        tsChars: fixtures.tsContent.length,
        tsLines: fixtures.tsLines,
        pytestChars: fixtures.pytestLog.length,
        pytestLines: fixtures.pytestLines,
        pptxChars: fixtures.pptxFullText.length,
        pptxSlides: fixtures.pptxSlides,
        xlsxChars: fixtures.xlsxFullText.length,
        xlsxSheets: fixtures.xlsxSheets,
      },
      profiles: results,
    };

    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    console.log(`TRIM Scripted Protocol Benchmark v${report.version} (${report.platform}, Node ${report.nodeVersion}, pdfEngine=${report.pdfEngine})`);
    console.log(`Note: Token figures are local estimates [est.] (${report.tokenEstimator}); compares scripted multi-step vs. direct-jump call paths on the same MCP server.\n`);

    console.log('=== 1. Scripted Multi-Step (v2.10.0) -> Direct-Jump (v2.14.x) (5-task session: PDF, TS, pytest, PPTX, XLSX; incl. instructions + schema) ===');
    for (const r of results) {
      const s = r.sessionTotals;
      console.log(
        `${r.profile.padEnd(12)} | instr: ${r.overheadV2100.instructionsChars}->${r.overheadV2101.instructionsChars} chars (${r.instructionDeltaEstTokens >= 0 ? '+' : ''}${r.instructionDeltaEstTokens} est.tok)` +
        ` | schema: ${r.overheadV2101.schemaEstTokens} est.tok` +
        ` | calls: ${s.v2100Calls}->${s.v2101Calls}` +
        ` | pre-ctx log total: ${s.v2100EstTokens}->${s.v2101EstTokens} (${s.deltaV2101VsV2100Tokens >= 0 ? '+' : ''}${s.deltaV2101VsV2100Tokens}, -${s.savedVsReferencePct}% vs ${s.referenceEstTokens})` +
        ` | in-model log turn-1 total: ${s.v2101InModelTurn1EstTokens} (-${s.savedInModelTurn1VsReferencePct}%) | mcpTime: ${s.v2101Ms}ms`
      );
    }

    const primary = results[0];
    console.log(`\n=== 2. Per-Task Breakdown (${primary.profile} profile, cold 1-task includes full ${primary.overheadV2101.totalEstTokens} est.tok overhead) ===`);
    for (const t of primary.tasks) {
      const coldNew = primary.overheadV2101.totalEstTokens + t.v2101PayloadTokens;
      const coldSavedPct = Math.round((1 - coldNew / t.referenceEstTokens) * 100);
      const amortSavedPct = Math.round((1 - t.v2101PayloadTokens / t.referenceEstTokens) * 100);
      const extraInModel =
        t.v2101InModelTurn1Tokens !== undefined
          ? ` | in-model turn-1 (incl. raw arg): ${t.v2101InModelTurn1Tokens} tok (${t.v2101InModelTurn1Tokens >= t.referenceEstTokens ? '+' : ''}${Math.round(((t.v2101InModelTurn1Tokens - t.referenceEstTokens) / t.referenceEstTokens) * 100)}%)`
          : '';
      console.log(
        `${t.label.padEnd(44)} | full-text ref: ${String(t.referenceEstTokens).padStart(5)} est.tok` +
        ` | multi-step: ${t.v2100Calls} calls / ${String(t.v2100PayloadTokens).padStart(4)} tok` +
        ` | direct-jump: ${t.v2101Calls} calls / ${String(t.v2101PayloadTokens).padStart(4)} tok (${t.v2101Ms}ms)` +
        ` | Tool I/O Savings: -${amortSavedPct}% | cold-1-task: -${coldSavedPct}%${extraInModel} | accuracy: ${t.answerOk && t.citationOk ? 'PASS' : 'FAIL'}`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  buildBenchmarkPdf,
  buildBenchmarkTsFile,
  buildBenchmarkPytestLog,
  buildBenchmarkLargePytestLog,
  buildBenchmarkPptx,
  buildBenchmarkXlsx,
};
