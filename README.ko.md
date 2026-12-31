<div align="center">
  <img src="assets/trim-mcp-logo.svg" width="72" height="72" alt="TRIM Token Saver Logo" />
  <h1>trim-mcp (v2.14.7) — 한국어 상세 가이드</h1>
  <p>
    <a href="https://github.com/jihun18/trim-mcp/actions/workflows/ci.yml"><img src="https://github.com/jihun18/trim-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://www.npmjs.com/package/trim-mcp"><img src="https://img.shields.io/npm/v/trim-mcp?color=cb3837" alt="npm version" /></a>
    <a href="https://github.com/jihun18/trim-mcp/releases/latest"><img src="https://img.shields.io/badge/Claude%20Desktop-.mcpb%20%EB%8B%A4%EC%9A%B4%EB%A1%9C%EB%93%9C-blueviolet" alt="Download .mcpb" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen" alt="Node >= 22" />
    <img src="https://img.shields.io/badge/dependencies-0-blue" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/MCP%20tools-6-purple" alt="6 MCP Tools" />
    <img src="https://img.shields.io/badge/tests-76%20passing-brightgreen" alt="76 Tests Passing" />
    <img src="https://img.shields.io/badge/license-MIT-lightgrey" alt="MIT License" />
  </p>
  <p><strong>외부 의존성 0개 · 로컬 문서(PDF·PPTX·XLSX·DOCX·HWP/HWPX), 코드, 로그의 정밀 근거 추적 &amp; 토큰 절감 MCP 서버 + 인터랙티브 대시보드</strong></p>
  <p><strong>Claude Desktop (무료/Pro)</strong>, <strong>Claude Code</strong>, <strong>Google Antigravity</strong>, <strong>Gemini CLI</strong>, <strong>OpenAI Codex / ChatGPT</strong>, <strong>Cursor</strong> 지원</p>
  <p><a href="README.md">English (README.md)</a> | <strong>한국어 상세 가이드</strong></p>
</div>

---

## 목차

1. [핵심 흐름 한눈에 보기 (검색 → 좌표 직행 읽기 → 근거 + 경고)](#1-핵심-흐름-한눈에-보기)
2. [trim-mcp의 설계 철학](#2-trim-mcp의-설계-철학)
3. [지원 AI 환경 및 자동 프로파일](#3-지원-ai-환경-및-자동-프로파일)
4. [설치 및 삭제 방법](#4-설치-및-삭제-방법)
5. [핵심 기능 상세 설명](#5-핵심-기능-상세-설명)
   - [5.1 문서 정밀 탐색 및 좌표 직행 읽기 (PDF · PPTX · XLSX · DOCX · HWPX · HWP)](#51-문서-정밀-탐색-및-좌표-직행-읽기)
   - [5.2 JS/TS 코드 심볼 직접 읽기](#52-jsts-코드-심볼-직접-읽기)
   - [5.3 로그 서버 측 압축 및 무손실 원문 복원 (`filePath` + `refId`)](#53-로그-서버-측-압축-및-무손실-원문-복원)
   - [5.4 인터랙티브 MCP App 대시보드 (한/영 전환 · 앱별 집계 · 품질 보호)](#54-인터랙티브-mcp-app-대시보드)
   - [5.5 새 채팅 이어받기 체크포인트 &amp; 5분 프롬프트 캐시 안내](#55-새-채팅-이어받기-체크포인트--5분-프롬프트-캐시-안내)
6. [MCP 도구 6종 상세 레퍼런스](#6-mcp-도구-6종-상세-레퍼런스)
7. [CLI 옵션 · 환경변수 · 보안 경계](#7-cli-옵션--환경변수--보안-경계)
8. [벤치마크 및 실사용 검증 결과](#8-벤치마크-및-실사용-검증-결과)
9. [자주 묻는 질문 (FAQ)](#9-자주-묻는-질문-faq)
10. [테스트 · 변경 이력 · 라이선스](#10-테스트--변경-이력--라이선스)

---

## 1. 핵심 흐름 한눈에 보기

`trim-mcp`는 파일 전체를 모델에 밀어 넣거나 2차 LLM으로 임의 요약하지 않습니다.  
**혼합 폴더에서 근거 좌표를 먼저 찾고, 해당 좌표만 원문 그대로 바로 열어보며, 확인하지 못한 영역(스캔·시각자료·누락 슬라이드·행 상한)은 숨기지 않고 경고**합니다.

| 대상 | 1단계: 위치 탐색 | 2단계: 좌표 직행 읽기 | 품질·누락 가드레일 |
|---|---|---|---|
| **PDF** | `trim_search_files` → `p.14` | `trim_read_excerpt(page: 14)` | Poppler `pdftotext` 자동 연동 + 순수 JS 폴백(`ToUnicode CMap`, `/ObjStm`, 복합 필터); 페이지별 `ok`/`empty`/`ocr-needed`/`partial`/`failed` |
| **PowerPoint (`.pptx`)** | `trim_search_files` → `Slide 2` | `trim_read_excerpt(slide: 2)` | 발표 순서 보존, 표(TSV)·발표자 노트 추출; 슬라이드별 시각/이미지/실패 경고 격리 및 `.rels` 누락 시 `pptx-slide-order-unverified` 가드 |
| **Excel (`.xlsx`)** | `trim_search_files` → `매출!B10` | `trim_read_excerpt(sheet, cellRange)` | 단일 셀·범위·행/열·따옴표 시트명 지원; 최초 열·종료 행 보존 이어 읽기(`next`), 단일 행 초과 시 열 축소 안내, 엄격 `maxChars` 상한, 날짜/시각/경과시간 구분, 정상 빈 범위 vs `xlsx-row-limit` 구분 |
| **DOCX · HWPX · HWP** | `trim_search_files` → `L42` | `mode: "outline"` / `"excerpt"` / `"range"` | 순수 Node OOXML·한글(`.hwpx`/`.hwp`)·`EUC-KR`/`CP949` 파싱, 암호화 Office 감지, `mtime` 캐시 |
| **JS / TS 코드** | `trim_search_files` | `trim_read_excerpt(symbol: "함수명")` | 제로 의존성 JS/TS 렉서(제네릭·오버로드·정규식/템플릿 안전); 동명 심볼 시 상위 스코프·줄 범위 후보 안내 |
| **로그 · Diff · JSON** | `trim_compress_log(filePath)` | `refId` + `startLine`/`endLine` | 원문이 모델에 들어가기 전에 서버에서 직접 압축(최대 20 MiB); `pytest`/`tsc`/`eslint`/`git diff`/JSON 결정론적 압축 + LF/CRLF/ANSI 100% 원문 복원 |

---

## 2. `trim-mcp`의 설계 철학

| 설계 원칙 | 상세 내용 |
|---|---|
| **2차 LLM 요약 금지 (무손실·결정론적)** | 임의의 요약 모델로 내용을 뭉개지 않고, 필요한 **원본 페이지(`p.N`)·슬라이드(`Slide N`)·셀 범위(`시트!A8:C12`)·함수(`symbol`)·원문 줄 범위(`range`/`refId`)**를 그대로 반환합니다. |
| **투명한 누락·경고 표시** | 스캔 PDF, 이미지·차트가 있는 PPTX 슬라이드, 누락된 슬라이드 데이터, 발표 순서 미확인(`.rels` 누락), Excel 행 상한, ZIP 손상, 암호화 문서를 숨기지 않고 경고로 알립니다. |
| **제로 의존성 (`node_modules` 0개)** | Node.js 22+ 내장 모듈만으로 동작합니다. `npm install` 없이 즉시 실행됩니다. |
| **모델 노출 도구 6개 고정** | 매 턴 소비되는 도구 스키마 토큰을 최소화하기 위해 모델 노출 도구를 6개로 유지하고, 대시보드 새로고침·초기화는 0토큰 앱 전용 도구(`visibility: ["app"]`)로 분리했습니다. |
| **한 번 설치로 자동 유도** | MCP `initialize.instructions`와 마커 기반 전역 규칙(`CLAUDE.md` / `GEMINI.md` / `AGENTS.md`)을 자동 설정해 Claude Desktop처럼 규칙 파일이 없는 환경에서도 동작합니다. |

---

## 3. 지원 AI 환경 및 자동 프로파일

`trim-mcp`는 설치 시점(`install.js`)과 실행 시점(MCP `initialize.clientInfo`) 모두에서 호스트 AI를 자동 감지해 출력 형식과 기본 발췌 길이를 맞춥니다.

| 프로파일 (`--profile`) | 대상 AI 클라이언트 | 기본 발췌 길이 | 출력 형식 | 자동 사용 유도 방식 |
|---|---|---:|---|---|
| **`claude`** | Claude Desktop (무료/Pro), Claude Code, Cursor | `3,600`자 | XML (`<trim_...>`) | MCP `initialize.instructions` + `~/.claude/CLAUDE.md` |
| **`antigravity`** | Google Antigravity | `5,600`자 | 컴팩트 Markdown | 플러그인 `rules/AGENTS.md` + `SKILL.md` + 사이드바 대시보드 |
| **`gemini`** | Gemini CLI / API 에이전트 | `7,200`자 | 컴팩트 Markdown | MCP `initialize.instructions` + `~/.gemini/GEMINI.md` |
| **`chatgpt`** | OpenAI Codex CLI / ChatGPT | `4,800`자 | 컴팩트 Markdown | MCP `initialize.instructions` + `~/.codex/AGENTS.md` |
| **`auto`** *(기본값)* | 모든 MCP 클라이언트 | 자동 적응 | 자동 적응 | `initialize.clientInfo`로 호스트 AI 자동 감지 |

---

## 대시보드 미리보기

<p align="center">
  <img src="assets/dashboard-preview.png" width="760" alt="TRIM Token Saver 인터랙티브 MCP App 대시보드 미리보기 (도구 호출, TRIM 응답 본문 문자 수, 원문 재조회, 경고 전달, PDF p.23 + p.30 스캔 경고, Excel Sales!A140:D145, 로그 요약 + refId 원문 재조회)" />
  <br />
  <sub><em>샘플 데이터 · 직접 기록된 로컬 집계 (<code>ui://trim/dashboard.html</code>) — 도구 호출·TRIM 응답 본문 문자 수·측정된 파일·로그 입력 대비 비율(폴더 검색/체크포인트 제외), PDF <code>p.23</code> + <code>p.30</code> 스캔 경고, Excel <code>Sales!A140:D145</code>, 로그 요약 → <code>refId</code> 원문 재조회 이력 예시</em></sub>
</p>

---

## 4. 설치 및 삭제 방법

### 방법 0: Claude Desktop 원클릭 설치 (`.mcpb` 번들)

1. GitHub Releases에서 [**`trim-mcp.mcpb`**](https://github.com/jihun18/trim-mcp/releases/latest/download/trim-mcp.mcpb) 파일을 다운로드합니다 *(Node.js `>= 22.0.0` 필요)*.
2. **Claude Desktop**에서 **`설정 → 데스크톱 앱 → 확장 프로그램 → 관리 → 고급 설정 → 확장 프로그램 설치…`**를 눌러 `trim-mcp.mcpb`를 선택합니다 *(또는 Claude Desktop 메인 창에 파일을 드래그하세요. 참고: `플러그인 업로드` 메뉴는 `.skill`/`.plugin` 전용입니다)*.
3. *(권장)* 설치된 **TRIM Token Saver → 설정**에서 로컬 읽기 전용 도구(`trim_read_excerpt`, `trim_search_files`, `trim_compress_log`, `trim_budget_check`, `trim_dashboard`)를 **`항상 허용`**으로 두면 승인 팝업 없이 자동 동작합니다.
4. 새 채팅에서 **`trim-dashboard`** 프롬프트나 *"트림 대시보드 열어줘"*를 입력하면 채팅창 안에 인터랙티브 대시보드가 열립니다. *(Antigravity · Claude Desktop · Codex는 모두 `~/.trim-mcp/stats.jsonl`을 실시간 공유합니다.)*

*(참고: 로컬에서 직접 번들을 만들려면 `npm run build:mcpb`를 실행하면 됩니다. 공식 스토어 서명이 없는 로컬 `.mcpb`에는 Claude Desktop 보안 정책상 `알 수 없는 개발자`가 표시됩니다.)*

### 방법 A: 사용 중인 AI에게 한 줄 복붙으로 자동 설치

아래 문장을 Claude Code, Antigravity, Codex, Gemini CLI, Cursor 등 사용 중인 AI에 그대로 붙여넣으면 됩니다. (상세 에이전트 안전 규칙: [docs/INSTALL_AGENT.md](docs/INSTALL_AGENT.md))

> `https://github.com/jihun18/trim-mcp 를 설치해서 내 현재 AI 환경에 맞게 적용해줘. 먼저 README와 docs/INSTALL_AGENT.md를 읽고, 제공된 통합 설치기(install.ps1 / install.sh)로 자동 감지 설치해줘. 기존 플러그인·MCP·계정·대화 기록은 건드리지 말고, 실행 중인 앱을 강제 종료하지 마. 설치 후 버전과 적용된 프로필을 알려줘.`

### 방법 B: npm / `npx`로 설치 (Codex CLI · Claude Code · Cursor · Gemini CLI)

*(Claude Desktop은 위의 **방법 0 `.mcpb` 번들**을 사용하세요.)* npm 지원 호스트는 목적에 따라 아래 두 경로를 구분해 사용합니다.

1. **버전 고정 `npx`로 MCP 서버 직접 실행** — MCP 설정 파일에 바로 등록할 때 사용합니다(`trim-mcp-install` 실행용 아님):
   ```bash
   # OpenAI Codex CLI
   codex mcp add trim -- npx -y trim-mcp@2.14.7 --profile chatgpt

   # Claude Code
   claude mcp add trim -- npx -y trim-mcp@2.14.7 --profile claude
   ```
   JSON MCP 설정(`.cursor/mcp.json`, `~/.gemini/settings.json`) 예시:
   ```json
   {
     "mcpServers": {
       "trim": {
         "command": "npx",
         "args": ["-y", "trim-mcp@2.14.7", "--profile", "auto"]
       }
     }
   }
   ```
   *(Windows JSON 호스트에서 `.cmd` 심(shim)을 직접 실행하지 못하는 경우 `"command": "cmd"`, `"args": ["/c", "npx", "-y", "trim-mcp@2.14.7", "--profile", "auto"]`를 사용하거나, 아래 전역 설치 방식을 사용하면 설정에 `node` 경로가 직접 기록됩니다. 참고: `npx` 방식은 MCP 서버만 등록하므로 Codex CLI처럼 셸/Python 접근이 열려 있는 환경에서 도구 이름 없이 TRIM을 자동 우선 선택하게 하려면 아래 전역 설치 + `trim-mcp-install`로 규칙 파일까지 함께 등록하는 것을 권장합니다.)*

2. **전역 설치 후 통합 설치기(`trim-mcp-install`) 실행 (자동 우선 선택 권장)** — MCP 설정과 자동 사용 규칙(`CLAUDE.md`/`AGENTS.md`/`GEMINI.md`)을 함께 등록할 때 사용합니다:
   ```bash
   npm install -g trim-mcp@2.14.7
   trim-mcp-install --target auto
   ```
   *(주의: `trim-mcp-install`은 반드시 **전역 설치 후** 실행하세요. `npx`로 `trim-mcp-install`을 실행하면 임시 `_npx` 캐시 경로가 호스트 설정 파일에 기록될 수 있습니다.)*

### 방법 C: GitHub 소스에서 터미널로 직접 설치

**사전 요구사항**: Node.js `>= 22.0.0` *(선택: Poppler `pdftotext`가 설치되어 있으면 PDF 추출에 자동 활용, 없어도 내장 JS 파서로 동작)*

**Windows (PowerShell):**
```powershell
git clone https://github.com/jihun18/trim-mcp.git "$HOME\.trim-mcp-src"
& "$HOME\.trim-mcp-src\install.ps1" -Target auto
```

**macOS / Linux:**
```bash
git clone https://github.com/jihun18/trim-mcp.git "$HOME/.trim-mcp-src"
bash "$HOME/.trim-mcp-src/install.sh" --target auto
```

- `-Target` / `--target`: `auto`, `claude-desktop`, `claude-code`, `antigravity`, `gemini`, `codex`, `cursor`, `all`
- Windows 설치기는 최신 Claude Desktop v19+ (`%LOCALAPPDATA%\Claude-Data\claude_*`), 구형 MSIX (`%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude`), 클래식 `%APPDATA%\Claude` 경로를 우선순위에 따라 자동 감지합니다.
- 기존 설정은 `.bak` / `.orig.bak`으로 백업한 뒤 `trim` 항목과 `<!-- trim-mcp:start --> ... <!-- trim-mcp:end -->` 규칙 블록만 안전하게 병합합니다.

### 삭제 (Uninstall)

```powershell
# Windows (PowerShell)
& "$HOME\.trim-mcp-src\uninstall.ps1" -Target auto
```
```bash
# macOS / Linux
bash "$HOME/.trim-mcp-src/uninstall.sh" --target auto
```

### 설치 직후 바로 체험해 보기 (복붙 예제 2가지)

도구 이름을 언급하지 말고 자연어로 바로 질문한 뒤, **`트림 대시보드 열어줘`**로 절감 효과를 확인해 보세요:

1. **문서 근거 찾기 & 정확한 좌표 인용 (PDF · PPTX · XLSX · DOCX · HWP):**
   > `./docs 폴더에서 관련 조항(또는 매출 수치)을 찾아 정확한 PDF 페이지·슬라이드·엑셀 셀을 인용해 줘. 스캔 페이지나 이미지 때문에 못 읽은 부분이 있으면 같이 알려줘.`
   - *동작:* `trim_search_files`로 `p.N`·`Slide N`·`Sheet!Cell`과 스캔/이미지 경고를 찾은 뒤 `trim_read_excerpt`로 해당 위치만 바로 읽습니다.
2. **긴 로그 실패 원인 분석 & traceback 원문 재조회:**
   > `./ci-test.log 에서 실패 원인을 정리하고, 실패한 테스트의 정확한 traceback 원문 줄만 보여줘.`
   - *동작:* `trim_compress_log(filePath)`로 디스크에서 로그를 먼저 압축한 뒤, 필요한 traceback 구간만 `refId`로 원문 그대로 복원합니다.

---

## 5. 핵심 기능 상세 설명

### 5.1 문서 정밀 탐색 및 좌표 직행 읽기

외부 패키지 없이 순수 Node.js로 **PDF, PPTX, XLSX, DOCX, HWPX, HWP**를 파싱하며 `mtime`+크기 LRU 캐시로 반복 조회를 가속합니다.

#### 1) PDF (이원화 엔진 + 물리 페이지 `page` 직행)
- **엔진 자동 선택 (`TRIM_PDF_ENGINE=auto|pdftotext|builtin`)**: Poppler `pdftotext`가 있으면 우선 사용하고, 없으면 한글 `ToUnicode CMap`·Standard-14 AFM 글리프 폭·`/Filter` 체인·`/ObjStm`을 지원하는 내장 JS 엔진으로 자동 폴백합니다.
- **물리 페이지 인용 및 직행**: `trim_search_files`가 1-based 물리 페이지(`p.14`)를 반환하고, `trim_read_excerpt(path, page: 14)`로 해당 페이지만 즉시 읽습니다.
- **페이지별 5단계 상태**: `ok` · `empty` (미사용 이미지 리소스만 있는 빈 페이지 오탐 방지) · `ocr-needed` (바닥글만 있는 스캔·분할 스캔 포함) · `partial` · `failed`.

#### 2) PowerPoint (`.pptx`) (발표 순서 보존 + `slide` 직행 + 손상 가드)
- `ppt/presentation.xml` + `_rels`를 해석해 **실제 발표 순서(`## Slide N`)**대로 본문·표(TSV)·발표자 노트(`sldNum` 자리 표시자 도형만 정확히 제외)를 추출합니다.
- `trim_search_files`의 `Slide N` 인용을 그대로 **`trim_read_excerpt(path, slide: N)`**에 넘겨 해당 슬라이드만 바로 읽을 수 있습니다.
- **슬라이드별 경고 격리**: 정상 슬라이드(`status=ok`)를 열었을 때 다른 슬라이드의 이미지/시각 경고가 번지지 않으며, `zip-entry-corrupt` 등 위치 미확인 문서 경고는 그대로 보존합니다.
- **손상 PPTX 슬라이드 번호 보호 (`v2.14.1`–`v2.14.2`)**:
  - 3장짜리 PPTX에서 2번 슬라이드 데이터가 누락되면 2번 자리에 `status=failed`(`pptx-failed-slides:slides=2`)를 표시하고, 원래 3번 슬라이드는 `Slide 3` 번호를 유지합니다.
  - `.rels` 또는 `presentation.xml`까지 누락되어 발표 순서를 검증할 수 없는 경우 `pptx-slide-order-unverified` 경고를 남기고, 추정한 슬라이드 번호를 확정 인용(`(Slide 2)`)하지 않으며 `slide: N` 직행 읽기 대신 `outline`/`excerpt`/`range`로 안전하게 안내합니다.

#### 3) Excel (`.xlsx`) (`sheet`·`cellRange` 직행 + 범위 보존 이어 읽기)
- `xl/workbook.xml` + `_rels`로 시트 이름·순서를 유지하고, `trim_search_files` 결과에 **`시트명!셀주소`(예: `매출!B10`, `매출!C10`)** 인용을 제공합니다.
- **`trim_read_excerpt(path, sheet, cellRange)`**:
  - 단일 셀(`B10`), 직사각형 범위(`A8:C12`), 행/열 범위(`10:20`, `A:C`), 시트 포함 및 따옴표 표기(`매출!A8:C12`, `'Q1 Sales'!B10`), 시트 전체 미리보기(`sheet` 단독)를 모두 지원합니다.
  - 다중 시트 파일에서 시트명을 생략하면 임의 추측 대신 사용 가능한 시트 목록을 오류로 안내합니다.
- **범위 보존 이어 읽기 & 엄격 `maxChars` 상한 (`v2.14.0`–`v2.14.1`)**:
  - `매출!A8:C12`를 읽다가 `maxChars`에 도달하면 `next: sheet="매출", cellRange="A10:C12"`처럼 최초 시트·열 범위·종료 행을 모두 보존해 안내합니다.
  - 한 행 자체가 `maxChars`를 넘으면 같은 행을 반복 요청하는 힌트 대신 잘림과 열 범위 축소 안내(`narrow columns`)를 표시하며, 헤더·안내 문구까지 포함해 `maxChars` 상한을 엄격히 지킵니다.
- **날짜 · 시각 · 경과 시간 구분 (`xl/styles.xml`)**: 달력 날짜(`46379` → `2026-12-23`), 시각(`mm:ss` 내장 45 → `30:00`, `mmss.0` 내장 47 → `30:00.0`), 누적 경과 시간(`[h]:mm:ss` 내장 46 → `36:00:00`, `[m]:ss` → `90:00`, `[s]`)을 정확히 구분합니다.
- **정상 빈 범위 vs 미확인 범위 구분**: 존재하는 시트의 빈 셀은 경고 없는 정상 빈 결과(`truncated: false`)로, 시트별 `xlsx-row-limit` 또는 ZIP 오류로 확인하지 못한 범위는 `truncated: true`와 경고로 구분합니다.

#### 4) Word (`.docx`) · 한글 (`.hwpx`, `.hwp`) · 인코딩
- `.docx`/`.hwpx`/`.hwp` 본문·표 추출, `EUC-KR`/`CP949` 자동 디코딩, 암호화 OLE2 Office 문서(`encrypted-office-document`) 감지를 지원합니다.

---

### 5.2 JS/TS 코드 심볼 직접 읽기

`trim_read_excerpt(path, symbol: "함수명")`으로 이름 있는 함수·클래스 선언 원문과 정확한 줄 범위만 한 번에 읽습니다. TypeScript 제네릭, 함수 오버로드, 인라인 객체 반환 타입, 후행 세미콜론, 제어문(`if`/`for await`/라벨 블록) 직후 정규식 리터럴, 템플릿 리터럴을 안전하게 처리하며, 동명 심볼이 여러 개면 상위 스코프와 줄 범위 후보 목록을 반환합니다.

---

### 5.3 로그 서버 측 압축 및 무손실 원문 복원

1. **서버 측 압축 (`trim_compress_log(filePath)`)**: AI가 셸로 원문을 먼저 읽지 않고 파일 경로만 넘기면 서버가 디스크에서 직접 읽어(20 MiB 상한, 바이너리 차단, `--root`/심볼릭 링크 검사, UTF-16LE/EUC-KR/CRLF 보존) `pytest`·`tsc`·`eslint`·`git diff`·JSON 배열·ANSI 로그를 결정론적으로 압축합니다.
2. **원문 무손실 복원 (`refId`)**: 필요한 traceback이나 오류 구간만 `trim_compress_log(refId, startLine, endLine)`으로 요청하면 **원본 줄바꿈(LF/CRLF)과 ANSI 코드 그대로** 복원됩니다(24,000자 초과 긴 줄은 `charOffset` + `endLine`으로 이어 읽기).

---

### 5.4 인터랙티브 MCP App 대시보드

`trim_dashboard` 호출(또는 Antigravity의 `TRIM Saver` 패널)로 열리는 실시간 UI(`ui://trim/dashboard.html`)입니다. 내부 새로고침·초기화 버튼은 **모델 토큰 0 소모**로 동작하며, 추정 토큰 환산 대신 **TRIM이 직접 기록한 로컬 사실 지표**를 중심으로 표시합니다.

- **한국어 / English 실시간 전환 (`EN / 한국어`)** 및 중앙 정렬 2열 반응형 벤토 레이아웃
- **대표 지표 4종**: **도구 호출**, **TRIM 응답 본문 문자 수**(`refId` 원문 재조회 포함, MCP 래퍼 제외), **원문 재조회**, **경고 전달**
- **측정된 파일·로그 입력 대비 응답 분량**: 파일·로그 입력(직접 붙여넣은 로그 포함, PDF·Office는 추출 텍스트 전체 기준 작업당 1회)만 원본 대비 비율로 비교하고, 원본 크기를 가정할 수 없는 폴더 검색과 체크포인트는 호출·저장 건수만 분리 집계
- **도구별·앱별 기록 (`Activity by Tool` / `Activity by AI App`)**: 공유 `~/.trim-mcp/stats.jsonl`에서 Codex/ChatGPT·Antigravity·Claude·Gemini별 호출·응답 분량을 분리 표시
- **확인된 읽기·경고 및 최근 작업 기록**: 마지막 활동 시각(`lastTs`) 기준으로 정렬해 `PDF p.23 읽음 · p.30 스캔으로 본문 미확인`, `Excel Sales!A140:D145 읽음`, `로그 요약 339자 · 원문 재조회 765자` 같은 실제 좌표·경고만 표시
- **프로젝트 지침 파일 토큰 진단**(`trim_dashboard(dir)`), **2단계 통계 초기화 확인**, **로컬 5분 활동 타이머**

---

### 5.5 새 채팅 이어받기 체크포인트 & 5분 프롬프트 캐시 안내

대화가 길어지거나 5분 프롬프트 캐시가 식었을 때 `trim_checkpoint(action: "save")`로 목표·결정사항·파일·다음 작업을 ~100토큰으로 저장해 새 채팅에서 `load` 한 번으로 이어받을 수 있습니다.

---

## 6. MCP 도구 6종 상세 레퍼런스

| 도구 이름 | 주요 인자 | 역할 및 사용 시점 |
|---|---|---|
| **`trim_read_excerpt`** | `path`, `query?`, `mode?` (`excerpt`\|`outline`\|`range`), `startLine?`, `endLine?`, `page?`, `slide?`, `sheet?`, `cellRange?`, `symbol?`, `maxChars?` | 문서·코드 정밀 읽기. PDF `page`, PPTX `slide`, XLSX `sheet`/`cellRange`, JS/TS `symbol` 직행 지원. |
| **`trim_search_files`** | `dir`, `query?`, `mode?` (`search`\|`tree`), `extensions?`, `maxResults?`, `maxFiles?`, `offset?`, `maxChars?` | 폴더 구조(`tree`) 및 코드·문서 통합 검색(`search`). PDF `p.N`, PPTX `Slide N`, XLSX `시트!셀` 인용 및 누락·스캔·시각 경고 반환. |
| **`trim_compress_log`** | `text?`, `filePath?`, `maxLines?`, `includeFailureLines?`, `includeTracebacks?`, `refId?`, `startLine?`, `endLine?`, `charOffset?`, `maxChars?` | `text`·`filePath`·`refId` 중 하나만 지정. 로컬 로그는 `filePath`로 서버 측 압축(소수 실패 시 `>`·`E` 원문 기본 포함, 전체 traceback 요청 시 `includeTracebacks: true` 선택) 후 필요 시 `refId`로 원문 복원. |
| **`trim_budget_check`** | `prompt`, `concise?` | 작업 난이도별 출력 분량(TALE) 예산 및 5분 프롬프트 캐시 조언 반환. |
| **`trim_checkpoint`** | `action` (`save`\|`load`\|`list`\|`delete`), `id?`, `goal?`, `decisions?`, `files?`, `next?`, `notes?` | 새 채팅 인계용 ~100토큰 체크포인트 저장·복원·목록·삭제. |
| **`trim_dashboard`** | `dir?` | 실시간 MCP App 대시보드(`ui://trim/dashboard.html`) 열기 및 선택적 프로젝트 지침 파일 토큰 진단. |

- **앱 전용 0토큰 도구 (`visibility: ["app"]`)**: `trim_app_refresh`, `trim_app_delete_checkpoint`, `trim_app_clear_stats`
- **MCP 프롬프트**: `trim-dashboard`, `trim-handoff`

---

## 7. CLI 옵션 · 환경변수 · 보안 경계

| 구분 | 이름 | 설명 |
|---|---|---|
| CLI 플래그 | `--profile auto\|claude\|antigravity\|gemini\|chatgpt` | 플랫폼 프로파일 지정 (기본 `auto`) |
| CLI 플래그 | `--root <경로>` | 접근 허용 루트 디렉터리 지정 (반복 가능, `realpath` 심볼릭 링크 검사) |
| 환경변수 | `TRIM_PROFILE` | 플랫폼 프로파일 지정 |
| 환경변수 | `TRIM_ALLOWED_ROOTS` | 경로 구분자(`;` Windows / `:` POSIX)로 구분된 허용 루트 목록 |
| 환경변수 | `TRIM_PDF_ENGINE` | `auto` (Poppler 우선 + 내장 폴백) / `pdftotext` / `builtin` |
| 환경변수 | `TRIM_STATS_FILE` | 활동 기록 JSONL 저장 경로 (기본 `~/.trim-mcp/stats.jsonl`) |

---

## 8. 벤치마크 및 실사용 검증 결과

### 로컬 스크립트 벤치마크 (`v2.14.7`, `npm run bench`)

30페이지 PDF `p.23` 근거 + `p.30` 스캔 경고, 599줄 TS 모듈 `symbol`, 160줄 `pytest` 실패 로그 + `refId` 복원, **18슬라이드 PPTX `Slide 12` 표·발표자 메모 + `Slide 18` 이미지 경고**, **2시트 XLSX `Sales!A140:D145` + `36:00:00` 경과 시간**을 대상으로 `initialize.instructions`와 6개 도구 스키마 비용까지 **모두 포함**해 측정했습니다. (세부 내용: [docs/BENCHMARK.md](docs/BENCHMARK.md))

| 5종 작업 세션 (`claude` 프로파일, 스크립트 경로) | 정답·인용·경고 정확도 | 호출 수 | `filePath` 로그 경로 `[est.]` | 인라인 `text` 로그 1턴 경로 `[est.]` *(원문 인자 포함)* |
|---|---:|---:|---:|---:|
| **전체 텍스트 전달 기준** *(PDF·PPTX·XLSX·TS 전체 + 로그 원문 가정)* | 5/5 통과 | — | 37,649 tok | 37,649 tok |
| **TRIM `v2.10.0` 다단계 경로** (`search`→`excerpt`→`range`, `outline`→`range`, `compress`→`refId`) | 5/5 통과 | 13회 | 6,875 tok *(-82%)* | 10,726 tok *(-72%)* |
| **TRIM `v2.14.7` 직접 이동 경로** (`search`→`page`/`slide`/`cellRange`, `symbol`, `filePath`→`refId`) | **5/5 통과** | **9회** | **4,468 tok (원본 대비 -88% · 다단계 대비 -35%)** | **8,319 tok (-78%)** |

### 실제 호스트 실사용 검증 및 실측 API A/B (도구 이름 미언급 자연어 질문)

- **실측 API A/B (`scripts/live-ab-bench.js`, Windows — Codex CLI & Antigravity CLI)**:
  - **PDF·XLSX**: 양쪽 모두 성공한 작업에서 실제 제공자 과금 API 토큰이 **18~46% 감소**(Codex PDF `-46%`, Codex XLSX `-18%`, Antigravity PDF `-28%`)했고, Antigravity XLSX는 **Baseline 실패 → TRIM 성공**으로 개선됐습니다.
  - **CLI `pytest` 실패 줄 인용 & 전체 traceback (3회 중앙값)**: `v2.14.7`에서 소수 실패의 원문 `>`·`E` 줄을 첫 호출에 기본 포함해 실패 줄 인용 **12/12회에서 `refId` 재조회를 제거**(`v2.14.6` 대비 Codex `-25%`, Antigravity `-9~11%`, 셸 기본 경로 대비 중앙값 `-1%`~`+5%`)했고, 전체 traceback은 선택 옵션 `includeTracebacks: true`로 Antigravity에서 **3/3회 재조회 없이 셸 대비 `-3%` (`38.6s → 27.0s`)**, Codex에서 `v2.14.6` 대비 **`-23%`** (셸 대비 `+8%`)를 기록했습니다. 세부 표는 [docs/BENCHMARK.md](docs/BENCHMARK.md#3-live-real-api-ab-measurements-scriptslive-ab-benchjs-windows)를 참고하세요.
- **OpenAI Codex (전역 설치 + `AGENTS.md`, Windows)**: 실제 한국어 Excel 업무 파일에서 도구 이름 없이 질문했을 때 `trim_read_excerpt`를 자동 선택해 여러 시트의 근거 셀 범위를 인용하고 원문 날짜 오타를 그대로 식별했습니다. *(별도 `AGENTS.md` 없이 `npx`로만 등록한 격리 `CODEX_HOME`에서는 셸/Python 접근이 열려 있을 때 PowerShell·`openpyxl`로 폴백해, 셸 호스트에서는 `trim-mcp-install` + `AGENTS.md` 경로를 권장합니다.)*
- **Claude Desktop (무료 플랜, `.mcpb` `v2.14.2`, Windows)**: 한 세션에서 3종 자연어 작업(혼합 PDF·PPTX·XLSX 근거 + 스캔/이미지 경고, TS `reconcileInvoice` 심볼 읽기, 150줄 `pytest` 로그 원문 복원)을 모두 TRIM 자동 호출로 완료하고 정확히 인용(`p.23` + `p.30` 스캔 경고, `Slide 2` 표·발표자 메모 + `Slide 3` 이미지 경고, `매출!B10`/`C10`·`운영시간!B2` `36:00:00`, 238~250행 심볼, traceback 원문), 인라인 대시보드 기준 **원본 약 `36.4K` → 총 전송 약 `6,972` 추정 토큰 (`-81%`, 5.2배 압축)** 기록 *(단일 세션 로컬 추정치이며 API 실제 과금과 별개)*

---

## 9. 자주 묻는 질문 (FAQ)

**Q. 코딩이나 작업을 했는데 TRIM 대시보드 기록이 안 올라갈 때는 왜 그런가요?**
A. AI가 `trim_*` MCP 도구 대신 호스트의 기본 내장 도구(`read_file`, `run_command` 등)를 직접 호출하면 TRIM 서버를 거치지 않으므로 대시보드에 집계되지 않습니다. 특히 Antigravity처럼 MCP 도구가 지연 로드(Lazy)되는 환경에서 소규모 구간 읽기를 내장 도구로 수행할 때 자주 발생합니다. 반면 **PDF·PPTX·XLSX·DOCX·HWP/HWPX 문서 탐색, 큰 코드베이스 검색·`symbol` 읽기, 긴 로그 파일(`filePath`) 압축, 체크포인트 저장**에서 `trim_*` 도구가 호출되면 대시보드에 바로 기록됩니다.

**Q. 일반 채팅만 할 때도 토큰이 줄어드나요?**  
A. 파일·로그 없이 오가는 1회성 일반 대화 자체를 줄이지는 않습니다. 다만 대화가 길어졌을 때 `trim_checkpoint`로 ~100토큰 요약만 넘겨 새 채팅을 시작하면 이전 대화 전체 재전송 비용을 크게 아낄 수 있습니다.

**Q. Antigravity와 Codex에서 둘 다 쓰면 대시보드 통계가 합쳐지나요?**  
A. 네. 모든 클라이언트가 `~/.trim-mcp/stats.jsonl`을 공유하므로 어느 앱에서 대시보드를 열든 전체 호출·응답 분량과 **앱별 기록**을 함께 확인할 수 있습니다.

**Q. 스캔 PDF나 손상 PPTX는 내용이 조용히 누락되지 않나요?**  
A. 누락을 숨기지 않습니다. 스캔 페이지(`ocr-needed`), 이미지/혼합 슬라이드, 누락 슬라이드(`pptx-failed-slides`), 순서 미확인 PPTX(`pptx-slide-order-unverified`), Excel 행 상한(`xlsx-row-limit`)을 경고로 명시해 잘못된 근거 인용을 방지합니다.

---

## 10. 테스트 · 변경 이력 · 라이선스

73개 자동화 테스트가 PDF 엔진(`auto`/Poppler & `builtin`), OOXML(`DOCX`/`PPTX`/`XLSX` 및 `slide`·`sheet`/`cellRange` 직접 읽기·손상 슬라이드·순서 미확인 가드·엄격 `maxChars` 상한) 및 `HWPX`/`HWP` 파서, JS/TS 심볼 렉서, CLI 로그 압축 및 `refId` 원문 복원, `filePath` 보안 가드, 대시보드 작업별·앱별 순절감 집계, Windows Claude Desktop v19/MSIX 설치 경로, `.mcpb` 번들 빌드·단독 부팅 E2E를 검증하며, GitHub Actions CI(**Linux Node 22/24 + Windows Node 22**)로 매 커밋 자동 실행됩니다.

```bash
# 전체 테스트 실행
node --test trim-mcp.test.js

# 로컬 벤치마크 실행
npm run bench
```

- 전체 릴리스 변경 이력: [CHANGELOG.md](CHANGELOG.md)
- 벤치마크 상세 리포트: [docs/BENCHMARK.md](docs/BENCHMARK.md)
- AI 에이전트 설치 가이드: [docs/INSTALL_AGENT.md](docs/INSTALL_AGENT.md)
- 라이선스: **MIT**
