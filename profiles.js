'use strict';

/**
 * Platform-specific optimization profiles for trim-mcp.
 * Each profile tunes schema verbosity, default char/line budgets, output framing,
 * and TALE/CONCISON guidance for the host AI without duplicating core logic.
 */

const PROFILES = {
  claude: {
    name: 'claude',
    label: 'Claude (Desktop Free/Pro & Claude Code)',
    defaultMaxChars: 3600,
    defaultSearchChars: 3200,
    defaultLogLines: 60,
    outputFormat: 'xml',
    budgetHint:
      'Optimize for Claude rolling quota: keep turns compact, avoid resending long history, and save a trim_checkpoint before switching to a fresh chat.',
    toolDescriptions: {
      trim_read_excerpt:
        'Read local code/docs/PDF/DOCX/HWPX/HWP with minimal tokens. Modes: "excerpt" (BM25 + line numbers), "outline" (~95% smaller map), "range" (lossless startLine-endLine).',
      trim_search_files:
        'Search local folder (code & PDF/DOCX/HWPX/HWP; skips node_modules/.git) for ranked file+line snippets, or mode="tree".',
      trim_compress_log:
        'Compress logs/stack traces (strips ANSI, folds node_modules, keeps errors/test summaries) or losslessly compact JSON arrays.',
      trim_budget_check:
        'Classify task complexity (0-100) and return quality-preserving token budget guidance.',
      trim_checkpoint:
        'Save/load ~100-token handoff state locally so you can start a fresh Claude chat without losing context.',
    },
  },
  antigravity: {
    name: 'antigravity',
    label: 'Google Antigravity',
    defaultMaxChars: 5600,
    defaultSearchChars: 4500,
    defaultLogLines: 80,
    outputFormat: 'markdown',
    budgetHint:
      'Follow loaded AGENTS.md/SKILL.md rules; combine trim_read_excerpt (PDF/DOCX/HWPX/HWP & BM25) with lossless range reads before edits.',
    // Ultra-short schema descriptions since Antigravity loads AGENTS.md & SKILL.md natively
    toolDescriptions: {
      trim_read_excerpt: 'BM25/outline/range reader for large files, code, PDF, DOCX, HWPX, HWP, EUC-KR.',
      trim_search_files: 'BM25 folder search or file tree across code and binary docs (PDF/DOCX/HWPX/HWP).',
      trim_compress_log: 'ANSI/stack-trace log compressor and lossless JSON array compactor.',
      trim_budget_check: 'Task complexity & TALE/CONCISON token budget advisor.',
      trim_checkpoint: 'Save/load compact cross-chat task handoff state.',
    },
  },
  gemini: {
    name: 'gemini',
    label: 'Google Gemini (CLI / API)',
    defaultMaxChars: 7200,
    defaultSearchChars: 5500,
    defaultLogLines: 100,
    outputFormat: 'markdown',
    budgetHint:
      'Avoid overthinking/circular verification (CONCISON); focus thinking budget only on the core bottleneck and stop once verified.',
    toolDescriptions: {
      trim_read_excerpt:
        'Read local files (code, PDF, DOCX, HWPX, HWP) via "excerpt" (BM25), "outline" (headings/symbols), or "range" (lossless lines).',
      trim_search_files:
        'Search a folder across code and binary documents; returns ranked file+line snippets or mode="tree".',
      trim_compress_log:
        'Compress long logs/traces (keeps errors & test summaries) or losslessly compact JSON arrays.',
      trim_budget_check:
        'Score prompt complexity and return anti-overthinking TALE/Plan-and-Budget guidance.',
      trim_checkpoint:
        'Save/load compact task handoff state (~100 tokens) across sessions.',
    },
  },
  chatgpt: {
    name: 'chatgpt',
    label: 'OpenAI ChatGPT / Codex CLI',
    defaultMaxChars: 4800,
    defaultSearchChars: 4000,
    defaultLogLines: 75,
    outputFormat: 'markdown',
    budgetHint:
      'Lead with direct answer/code in concise Markdown; keep full accuracy without verbose preambles or repetitive summaries.',
    toolDescriptions: {
      trim_read_excerpt:
        'Read local files (code, MD, PDF, DOCX, HWPX, HWP) in "excerpt" (BM25), "outline" (~95% smaller), or lossless "range" mode.',
      trim_search_files:
        'Search local directory (skips node_modules/.git) for ranked file+line matches or mode="tree".',
      trim_compress_log:
        'Strip ANSI, fold node_modules stack frames, preserve errors/test summaries, or losslessly compact JSON arrays.',
      trim_budget_check:
        'Score complexity (0-100) and return quality-preserving Markdown token guidance.',
      trim_checkpoint:
        'Save/load compact local handoff checkpoints (~100 tokens) to resume in a fresh session.',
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
  // Balanced fallback before clientInfo detection
  return {
    name: 'auto',
    label: 'Auto (Adaptive)',
    defaultMaxChars: 4800,
    defaultSearchChars: 4500,
    defaultLogLines: 80,
    outputFormat: 'markdown',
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
