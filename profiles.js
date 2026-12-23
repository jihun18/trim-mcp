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
      'AUTOMATIC TOKEN SAVING (ALWAYS ON — DO NOT WAIT FOR USER TO ASK): For large local files (>200 lines) or PDF/DOCX/HWPX/HWP/EUC-KR docs, ALWAYS call trim_read_excerpt (mode="outline" or "excerpt" first, then lossless "range" before edits). For folders, call trim_search_files first. For long logs (>50 lines) or repetitive JSON, call trim_compress_log first. When a chat grows long or >5 min idle, proactively save trim_checkpoint(action="save") so the user can resume cleanly in a fresh chat. Strip greetings/filler only; NEVER reduce reasoning depth, accuracy, or code completeness.',
    budgetHint:
      'Optimize for Claude rolling quota: keep turns compact, avoid resending long history, and save a trim_checkpoint before switching to a fresh chat.',
    toolDescriptions: {
      trim_read_excerpt:
        'ALWAYS call FIRST for large local files or PDF/DOCX/HWPX/HWP/EUC-KR. Modes: "excerpt" (BM25 + line numbers), "outline" (~95% smaller map), "range" (lossless startLine-endLine), plus direct PDF page or JS/TS symbol read.',
      trim_search_files:
        'ALWAYS call FIRST for local folder search (code & PDF/DOCX/HWPX/HWP; skips node_modules/.git) to get ranked file+line snippets or mode="tree".',
      trim_compress_log:
        'ALWAYS call FIRST for verbose logs, git diffs, or repetitive JSON arrays. Returns a session refId so you can inspect exact raw lines via refId + startLine/endLine.',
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
      'AUTOMATIC TOKEN SAVING (ALWAYS ON): Proactively use trim_read_excerpt (outline/excerpt/range) for large files and PDF/DOCX/HWPX/HWP/EUC-KR docs, trim_search_files for BM25/doc folder search, trim_compress_log for verbose logs/JSON, and trim_checkpoint for cross-chat handoffs—without waiting for the user to ask. Strip filler only; never compromise accuracy or deliverable quality.',
    budgetHint:
      'Follow loaded AGENTS.md/SKILL.md rules; combine trim_read_excerpt (PDF/DOCX/HWPX/HWP & BM25) with lossless range reads before edits.',
    toolDescriptions: {
      trim_read_excerpt: 'BM25/outline/range/page/symbol reader for large files, JS/TS code, PDF, DOCX, HWPX, HWP, EUC-KR.',
      trim_search_files: 'BM25 folder search or file tree across code and binary docs (PDF/DOCX/HWPX/HWP).',
      trim_compress_log: 'ANSI/stack-trace/git-diff compressor & lossless JSON compactor with session refId raw line-range re-read.',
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
      'AUTOMATIC TOKEN SAVING (ALWAYS ON): Proactively call trim_read_excerpt, trim_search_files, trim_compress_log, and trim_checkpoint before dumping large files or logs into context. Stop circular re-verification once verified (CONCISON); never reduce factual or code accuracy.',
    budgetHint:
      'Avoid overthinking/circular verification (CONCISON); focus thinking budget only on the core bottleneck and stop once verified.',
    toolDescriptions: {
      trim_read_excerpt:
        'ALWAYS call FIRST for large local files (code, PDF, DOCX, HWPX, HWP) via "excerpt" (BM25), "outline" (headings/symbols), "range" (lossless lines), PDF page, or JS/TS symbol.',
      trim_search_files:
        'Search a folder across code and binary documents; returns ranked file+line snippets or mode="tree".',
      trim_compress_log:
        'Compress long logs/traces/git diffs or losslessly compact JSON arrays; returns a session refId to re-read exact raw lines (refId + startLine/endLine).',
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
      'AUTOMATIC TOKEN SAVING (ALWAYS ON): Automatically call trim_read_excerpt (outline/excerpt/range) for large files & PDF/DOCX/HWPX/HWP, trim_search_files for folders, trim_compress_log for verbose logs/JSON, and trim_checkpoint for long-session handoffs without waiting for the user to ask. Lead with direct answers/code; never drop accuracy.',
    budgetHint:
      'Lead with direct answer/code in concise Markdown; keep full accuracy without verbose preambles or repetitive summaries.',
    toolDescriptions: {
      trim_read_excerpt:
        'ALWAYS call FIRST for large local files (code, MD, PDF, DOCX, HWPX, HWP) in "excerpt" (BM25), "outline" (~95% smaller), lossless "range", PDF page, or JS/TS symbol mode.',
      trim_search_files:
        'Search local directory (skips node_modules/.git) for ranked file+line matches or mode="tree".',
      trim_compress_log:
        'Compress verbose logs, git diffs, or JSON arrays; returns a session refId to re-read exact raw lines via refId + startLine/endLine.',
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
