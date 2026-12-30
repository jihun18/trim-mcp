# Security Policy

## Supported Versions

Security fixes are applied to the latest `main` branch and the most recent minor release (`v2.x`).

## Reporting a Vulnerability

Because `trim-mcp` parses untrusted local documents (PDF, ZIP/OOXML, OLE2 HWP) and reads local files under `--root` / `TRIM_ALLOWED_ROOTS` boundaries, please **do not** report security vulnerabilities through public GitHub issues.

Instead, report vulnerabilities privately through **GitHub Private Vulnerability Reporting**:

- https://github.com/jihun18/trim-mcp/security/advisories/new

### What to Include

- Affected version / commit SHA and OS + Node.js version
- Vulnerability type (e.g., path traversal / symlink escape, ZIP/decompression bomb, command injection, parser crash/DoS, config corruption)
- Minimal reproduction steps or sanitized sample input
- Expected vs. actual behavior

We aim to acknowledge reports within **72 hours** and coordinate a fix before public disclosure.
