# AI Agent Installation Guide (`trim-mcp`)

For **Antigravity**, **Claude Code**, **OpenAI Codex CLI**, **Gemini CLI**, **Cursor**, and any agent that can run local shell commands.  
Zero `npm install` required, zero model API calls during setup, and zero modifications to host app binaries.

## Rules for AI Agents Installing This Repo

1. Read `README.md` and this file first; verify `package.json` (`name: "trim-mcp"`).
2. Clone or update `https://github.com/jihun18/trim-mcp.git` into a local directory (e.g., `~/.trim-mcp-src`) if not already downloaded.
3. Run the unified installer:
   - **Windows**: `powershell -NoProfile -ExecutionPolicy Bypass -File ./install.ps1 -Target auto`
   - **macOS / Linux**: `bash ./install.sh --target auto`
   - *(Or specify `-Target claude-desktop`, `claude-code`, `antigravity`, `gemini`, `codex`, `cursor`, or `all`.)*
4. **Safety Guardrails**:
   - Preserve all other plugins, MCP servers, accounts, and chat histories (the installer automatically creates `.bak` backups and merges only the `trim` entry + marked `<!-- trim-mcp:start -->` rule block).
   - **Do NOT force-close** the running AI client hosting the current session; simply tell the user to restart once if needed.
   - Verify `~/.trim-mcp/.trim-install.json` version and report the exact installed profile & path.

---

## Copy-Paste Prompts for Users

### 한국어 (복사해서 사용 중인 AI에게 붙여넣기)
> https://github.com/jihun18/trim-mcp 를 설치해서 내 현재 AI 환경에 맞게 적용해줘. 먼저 README와 `docs/INSTALL_AGENT.md`를 읽고, 제공된 통합 설치기(`install.ps1` / `install.sh`)로 자동 감지 설치해줘. 기존 플러그인·MCP·계정·대화 기록은 건드리지 말고, 실행 중인 앱을 강제 종료하지 마. 설치 후 버전과 적용된 프로필을 알려줘.

### English (Copy & paste to your AI)
> Please install https://github.com/jihun18/trim-mcp for my current AI environment. Read `README.md` and `docs/INSTALL_AGENT.md` first, then run the bundled installer (`install.ps1` or `install.sh`) with `--target auto`. Keep all existing plugins, MCP servers, accounts, and chats intact, and do not force-close the running client. Report the installed version and active profile when finished.

---

## Uninstall

- **Windows**: `powershell -NoProfile -ExecutionPolicy Bypass -File ./uninstall.ps1 -Target auto`
- **macOS / Linux**: `bash ./uninstall.sh --target auto`

Removes only the `trim` MCP entry and the marked `<!-- trim-mcp:start --> ... <!-- trim-mcp:end -->` auto-rule block, leaving all user configs and chats untouched.
