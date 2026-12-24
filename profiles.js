'use strict';

/**
 * Platform-specific optimization profiles for trim-mcp v2.3.
 * Each profile tunes schema verbosity, default char/line budgets, output framing,
 * automatic zero-friction initialize.instructions, and TALE/CONCISON guidance.
 */

const PROFILES = {
  claude: {
    name: 'claude',
    label: 'Claude (Desktop Free/Pro & Claude Code)',
    defaultMaxChars: 3600,
    defaultSearchChars: 3200,
    defaultLogLines: 60,
    outputFormat: 'xml',
    autoInstructions:
      'AUTOMATIC TOKEN SAVING (ALWAYS ON): Explore folders with trim_search_files first. For large files (>200 lines) or PDF/DOCX/PPTX/XLSX/HWPX/HWP/EUC-KR, use trim_read_excerpt: jump straight via page (PDF), slide (PPTX), sheet/cellRange (XLSX), or symbol (JS/TS) when known, else outline/excerpt then range before edits. For verbose logs/diffs/JSON/tsc/eslint/pytest, call trim_compress_log first (pass filePath for log files on disk before reading raw text, or text), and re-read exact raw spans via refId + startLine/endLine when needed. Save trim_checkpoint before long/idle chat handoffs. Strip filler only; never reduce accuracy or completeness.',
    budgetHint:
      'Optimize for Claude rolling quota: keep turns compact, avoid resending long history, and save a trim_checkpoint before switching to a fresh chat.',
    toolDescriptions: {
      trim_read_excerpt:
        'ALWAYS call FIRST for large local files or PDF/DOCX/PPTX/XLSX/HWPX/HWP/EUC-KR. Modes: "excerpt" (BM25 + line numbers), "outline" (~95% smaller map), "range" (lossless startLine-endLine), plus direct PDF page, PPTX slide, XLSX sheet/cellRange, or JS/TS symbol read.',
      trim_search_files:
        'ALWAYS call FIRST for local folder search (code & PDF/DOCX/PPTX/XLSX/HWPX/HWP; skips node_modules/.git) to get ranked file+line snippets or mode="tree".',
      trim_compress_log:
        'ALWAYS call FIRST for verbose logs, git diffs, or repetitive JSON arrays. Pass filePath for log files on disk (compresses server-side without reading raw text into context), text for inline output, or refId + startLine/endLine to inspect exact raw lines.',
      trim_budget_check:
        'Classify task complexity (0-100) and return quality-preserving token budget + 5-min prompt cache advice.',
      trim_checkpoint:
        'Save/load ~100-token handoff state locally so you can start a fresh Claude chat without losing context.',
      trim_dashboard:
        'Open the interactive TRIM Token Saver dashboard (saved tokens, 5-min prompt cache timer, checkpoints).',
    },
  },
  antigravity: {
    name: 'antigravity',
    label: 'Google Antigravity',
    defaultMaxChars: 5600,
    defaultSearchChars: 4500,
    defaultLogLines: 80,
    outputFormat: 'markdown',
    autoInstructions:
      'AUTOMATIC TOKEN SAVING (ALWAYS ON): Use trim_search_files for folders; trim_read_excerpt for large files/PDF/DOCX/PPTX/XLSX/HWPX/HWP (jump directly via page for PDF, slide for PPTX, sheet/cellRange for XLSX, symbol for JS/TS, else outline/excerpt then range); trim_compress_log for verbose logs/diffs/JSON/CLI output (pass filePath for log files before reading raw text, re-read raw details via refId + startLine/endLine); trim_checkpoint for handoffs. Strip filler only; never compromise accuracy.',
    budgetHint:
      'Follow loaded AGENTS.md/SKILL.md rules; combine trim_read_excerpt (PDF/DOCX/HWPX/HWP & BM25) with lossless range reads before edits.',
    toolDescriptions: {
      trim_read_excerpt: 'BM25/outline/range/page/slide/sheet/cellRange/symbol reader for large files, JS/TS code, PDF, DOCX, PPTX, XLSX, HWPX, HWP, EUC-KR.',
      trim_search_files: 'BM25 folder search or file tree across code and binary docs (PDF/DOCX/PPTX/XLSX/HWPX/HWP).',
      trim_compress_log: 'ANSI/stack-trace/git-diff/CLI compressor & lossless JSON compactor (accepts filePath for server-side log reading, text, or refId + startLine/endLine).',
      trim_budget_check: 'Task complexity, TALE/CONCISON budget, and 5-min cache advisor.',
      trim_checkpoint: 'Save/load compact cross-chat task handoff state.',
      trim_dashboard: 'Open TRIM Token Saver live dashboard (savings, 5-min cache, checkpoints).',
    },
  },
  gemini: {
    name: 'gemini',
    label: 'Google Gemini (CLI / API)',
    defaultMaxChars: 7200,
    defaultSearchChars: 5500,
    defaultLogLines: 100,
    outputFormat: 'markdown',
    autoInstructions:
      'AUTOMATIC TOKEN SAVING (ALWAYS ON): Use trim_search_files for folders, trim_read_excerpt for large files/docs (jump directly via page for PDF, slide for PPTX, sheet/cellRange for XLSX, or symbol for JS/TS; else outline/excerpt/range), trim_compress_log for logs/diffs/JSON/CLI output (pass filePath for log files before reading raw text; re-read raw details via refId), and trim_checkpoint for handoffs. Stop circular re-verification once verified (CONCISON); never reduce accuracy.',
    budgetHint:
      'Avoid overthinking/circular verification (CONCISON); focus thinking budget only on the core bottleneck and stop once verified.',
    toolDescriptions: {
      trim_read_excerpt:
        'ALWAYS call FIRST for large local files (code, PDF, DOCX, PPTX, XLSX, HWPX, HWP) via "excerpt" (BM25), "outline" (headings/symbols/slides/sheets), "range" (lossless lines), PDF page, PPTX slide, XLSX sheet/cellRange, or JS/TS symbol.',
      trim_search_files:
        'Search a folder across code and binary documents; returns ranked file+line snippets or mode="tree".',
      trim_compress_log:
        'Compress long logs/traces/git diffs/CLI output or losslessly compact JSON arrays. Pass filePath for log files on disk (server-side before reading raw text), text, or refId + startLine/endLine for exact raw lines.',
      trim_budget_check:
        'Score prompt complexity and return anti-overthinking TALE/Plan-and-Budget + 5-min cache guidance.',
      trim_checkpoint:
        'Save/load compact task handoff state (~100 tokens) across sessions.',
      trim_dashboard:
        'Open the interactive TRIM Token Saver dashboard (saved tokens, 5-min prompt cache status, checkpoints).',
    },
  },
  chatgpt: {
    name: 'chatgpt',
    label: 'OpenAI ChatGPT / Codex CLI',
    defaultMaxChars: 4800,
    defaultSearchChars: 4000,
    defaultLogLines: 75,
    outputFormat: 'markdown',
    autoInstructions:
      'AUTOMATIC TOKEN SAVING (ALWAYS ON): Use trim_search_files for folders; trim_read_excerpt for large files/docs (jump directly via page for PDF, slide for PPTX, sheet/cellRange for XLSX, symbol for JS/TS, else outline/excerpt/range); trim_compress_log for verbose logs/diffs/JSON/CLI output (pass filePath for log files on disk before reading raw text; re-read exact raw ranges via refId); trim_checkpoint for handoffs. Lead with direct answers/code; never drop accuracy.',
    budgetHint:
      'Lead with direct answer/code in concise Markdown; keep full accuracy without verbose preambles or repetitive summaries.',
    toolDescriptions: {
      trim_read_excerpt:
        'ALWAYS call FIRST for large local files (code, MD, PDF, DOCX, PPTX, XLSX, HWPX, HWP) in "excerpt" (BM25), "outline" (~95% smaller), lossless "range", PDF page, PPTX slide, XLSX sheet/cellRange, or JS/TS symbol mode.',
      trim_search_files:
        'Search local directory (skips node_modules/.git) for ranked file+line matches or mode="tree".',
      trim_compress_log:
        'Compress verbose logs, git diffs, CLI output, or JSON arrays. Pass filePath for local log files (compresses server-side without reading raw text first), text for inline output, or refId + startLine/endLine for exact raw lines.',
      trim_budget_check:
        'Score complexity (0-100) and return quality-preserving Markdown token guidance + 5-min cache advice.',
      trim_checkpoint:
        'Save/load compact local handoff checkpoints (~100 tokens) to resume in a fresh session.',
      trim_dashboard:
        'Open the interactive TRIM Token Saver dashboard (saved tokens, 5-min prompt cache status, checkpoints).',
    },
  },
};

function normalizeProfileName(name) {
  const raw = String(name || '').trim().toLowerCase();
  if (!raw || raw === 'auto') return 'auto';
  if (raw.includes('claude') || raw.includes('anthropic')) return 'claude';
  if (raw.includes('antigravity') || raw === 'agy') return 'antigravity';
  if (raw.includes('gemini') || raw.includes('google')) return 'gemini';
  if (raw.includes('chatgpt') || raw.includes('openai') || raw.includes('codex')) return 'chatgpt';
  if (raw.includes('cursor')) return 'claude';
  return 'auto';
}

function detectProfileFromClientInfo(clientInfo) {
  if (!clientInfo || typeof clientInfo !== 'object') return null;
  const combined = `${clientInfo.name || ''} ${clientInfo.title || ''}`.trim();
  const detected = normalizeProfileName(combined);
  return detected === 'auto' ? null : detected;
}

function getProfile(name) {
  const key = normalizeProfileName(name);
  if (key !== 'auto' && PROFILES[key]) return PROFILES[key];
  return {
    name: 'auto',
    label: 'Auto (Adaptive)',
    defaultMaxChars: 4800,
    defaultSearchChars: 4500,
    defaultLogLines: 80,
    outputFormat: 'markdown',
    autoInstructions: PROFILES.claude.autoInstructions,
    budgetHint: PROFILES.chatgpt.budgetHint,
    toolDescriptions: PROFILES.chatgpt.toolDescriptions,
  };
}

function formatToolOutput(profile, kind, metaText, bodyText) {
  if (profile && profile.outputFormat === 'xml') {
    return `<trim_${kind} meta="${String(metaText).replace(/"/g, "'")}">\n${bodyText}\n</trim_${kind}>`;
  }
  return `[${metaText}]\n\n${bodyText}`;
}

module.exports = {
  PROFILES,
  normalizeProfileName,
  detectProfileFromClientInfo,
  getProfile,
  formatToolOutput,
};
