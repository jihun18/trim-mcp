# Contributing to `trim-mcp`

Thank you for your interest in contributing to `trim-mcp`!

## Requirements

- **Node.js `>= 22.0.0`**
- **Zero external runtime dependencies**: Keep `dependencies` empty in `package.json` and use Node.js built-ins only.

## Local Verification

Run the automated test suite before opening a pull request:

```bash
npm test
```

Additional checks when relevant:

```bash
# Reproducible local MCP stdio benchmark
npm run bench

# Build the standalone Claude Desktop .mcpb bundle
npm run build:mcpb

# Inspect the npm tarball file list
npm pack --dry-run
```

## Reporting Bugs

Please open a GitHub issue with:

1. `trim-mcp` version (or commit SHA), OS, and `node -v`
2. Host AI client (e.g., Claude Desktop, Claude Code, Antigravity, Codex, Gemini CLI, Cursor)
3. Minimal reproduction steps (command/tool arguments and sanitized sample file or log)
4. Expected vs. actual output (including any warning tags emitted by `trim-mcp`)

## Pull Requests

- Keep changes focused and add or update unit/E2E tests in `trim-mcp.test.js`.
- If you change user-facing behavior or CLI flags, update `README.md` (and `README.ko.md` if applicable).
- Preserve existing security guardrails (`--root` / `realpath` boundary checks, decompression limits, and honest partial/OCR/unverified warnings).
