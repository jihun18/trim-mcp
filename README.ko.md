<div align="center">
  <img src="assets/trim-mcp-logo.svg" width="72" height="72" alt="TRIM Token Saver Logo" />
  <h1>trim-mcp (v2.14.2) — 한국어 상세 가이드</h1>
  <p>
    <a href="https://github.com/jihun18/trim-mcp/actions/workflows/ci.yml"><img src="https://github.com/jihun18/trim-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen" alt="Node >= 22" />
    <img src="https://img.shields.io/badge/dependencies-0-blue" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/MCP%20tools-6-purple" alt="6 MCP Tools" />
    <img src="https://img.shields.io/badge/license-MIT-lightgrey" alt="MIT License" />
  </p>
  <p><strong>외부 의존성 0개 · 설정 한 번으로 자동 동작하는 품질 유지형 토큰 절감 MCP 서버 &amp; 인터랙티브 대시보드</strong></p>
  <p><strong>Claude Desktop (무료/Pro)</strong>, <strong>Claude Code</strong>, <strong>Google Antigravity</strong>, <strong>Gemini CLI</strong>, <strong>OpenAI Codex / ChatGPT</strong>, <strong>Cursor</strong> 지원</p>
  <p><a href="README.md">English (README.md)</a> | <strong>한국어 상세 가이드</strong></p>
</div>

---

## 목차

1. [trim-mcp란? (왜 만들었나)](#1-trim-mcp란-왜-만들었나)
2. [지원 AI 환경 및 자동 프로파일](#2-지원-ai-환경-및-자동-프로파일)
3. [설치 및 삭제 방법](#3-설치-및-삭제-방법)
4. [핵심 기능 상세 설명](#4-핵심-기능-상세-설명)
   - [4.1 문서 정밀 탐색 및 원본 위치 인용 (PDF · PPTX · XLSX · DOCX · HWPX · HWP)](#41-문서-정밀-탐색-및-원본-위치-인용)
   - [4.2 JS/TS 코드 심볼 직접 읽기](#42-jsts-코드-심볼-직접-읽기)
   - [4.3 로그 서버 측 압축 및 무손실 원문 복원 (`filePath` + `refId`)](#43-로그-서버-측-압축-및-무손실-원문-복원)
   - [4.4 인터랙티브 MCP App 대시보드 (한/영 전환 · 앱별 집계 · 품질 보호)](#44-인터랙티브-mcp-app-대시보드)
   - [4.5 새 채팅 이어받기 체크포인트 &amp; 5분 프롬프트 캐시 안내](#45-새-채팅-이어받기-체크포인트--5분-프롬프트-캐시-안내)
5. [MCP 도구 6종 상세 레퍼런스](#5-mcp-도구-6종-상세-레퍼런스)
6. [CLI 옵션 · 환경변수 · 보안 경계](#6-cli-옵션--환경변수--보안-경계)
7. [벤치마크 및 실사용 검증 결과](#7-벤치마크-및-실사용-검증-결과)
8. [자주 묻는 질문 (FAQ)](#8-자주-묻는-질문-faq)
9. [테스트 · 변경 이력 · 라이선스](#9-테스트--변경-이력--라이선스)

---

## 1. `trim-mcp`란? (왜 만들었나)

AI 코딩·문서 도구를 쓰다 보면 토큰을 가장 많이 낭비하는 원인은 **대화의 본질이 아니라 불필요한 컨텍스트 전체 전송**입니다.

- 수십 페이지짜리 PDF·PPTX·Excel·한글 문서에서 조항 하나만 찾고 싶은데 파일 전체를 통째로 읽는 경우
- 600줄짜리 소스 파일에서 함수 하나만 수정하면 되는데 파일 전체를 매번 불러오는 경우
- 수백 줄짜리 `pytest`·`tsc`·`eslint` 실패 로그를 통째로 AI에 넘기는 경우
- 길어진 대화를 계속 이어가다 이전 메시지 전체가 매 턴마다 재전송되는 경우

`trim-mcp`는 이 문제를 **결과물 품질을 떨어뜨리지 않으면서** 해결하기 위해 설계되었습니다.

| 설계 원칙 | 상세 내용 |
|---|---|
| **2차 LLM 요약 금지 (무손실·결정론적)** | 임의의 요약 모델로 내용을 뭉개지 않습니다. 필요한 **원본 페이지(`p.N`)·슬라이드(`Slide N`)·셀(`시트!셀`)·함수(`symbol`)·원문 줄 범위(`range`/`refId`)**를 그대로 꺼내 보여줍니다. |
| **투명한 누락·경고 표시** | 스캔 PDF 페이지, 이미지가 포함된 PPTX 슬라이드, 부분 파싱, 암호화 문서, 스캔 상한 도달 등을 숨기지 않고 AI와 사용자에게 명시합니다. "0건"을 잘못 신뢰하는 문제를 막습니다. |
| **제로 의존성 (`node_modules` 0개)** | Node.js 22+ 내장 모듈만으로 동작합니다. `npm install` 없이 즉시 실행되며, 공급망·설치 충돌 부담이 없습니다. |
| **모델 노출 도구 6개 고정** | 도구가 너무 많으면 매 턴 스키마 토큰 자체가 낭비됩니다. 핵심 도구 6개만 노출하고, 대시보드 새로고침·초기화 같은 UI 조작은 모델 토큰 0 소모(`visibility: ["app"]`)로 분리했습니다. |
| **한 번 설치로 자동 유도** | MCP `initialize.instructions`와 마커 기반 전역 규칙(`CLAUDE.md` / `GEMINI.md` / `AGENTS.md`)을 자동 설정해, 매번 "TRIM 써줘"라고 말하지 않아도 AI가 필요한 순간에 스스로 호출합니다. |

---

## 2. 지원 AI 환경 및 자동 프로파일

`trim-mcp`는 설치 시점(`install.js`)과 실행 시점(MCP `initialize.clientInfo`) 모두에서 사용 중인 AI 클라이언트를 자동 감지해 출력 형식과 기본 발췌 길이를 최적화합니다.

| 프로파일 (`--profile`) | 대상 AI 클라이언트 | 기본 발췌 길이 | 출력 형식 | 자동 사용 유도 방식 |
|---|---|---:|---|---|
| **`claude`** | Claude Desktop (무료/Pro), Claude Code, Cursor | `3,600`자 | XML (`<trim_...>`) | MCP `initialize.instructions` + `~/.claude/CLAUDE.md` |
| **`antigravity`** | Google Antigravity | `5,600`자 | 컴팩트 Markdown | 플러그인 `rules/AGENTS.md` + `SKILL.md` + 사이드바 대시보드 |
| **`gemini`** | Gemini CLI / API 에이전트 | `7,200`자 | 컴팩트 Markdown | MCP `initialize.instructions` + `~/.gemini/GEMINI.md` |
| **`chatgpt`** | OpenAI Codex CLI / ChatGPT | `4,800`자 | 컴팩트 Markdown | MCP `initialize.instructions` + `~/.codex/AGENTS.md` |
| **`auto`** *(기본값)* | 모든 MCP 클라이언트 | 자동 적응 | 자동 적응 | `initialize.clientInfo`로 호스트 AI 자동 감지 |

---

## 3. 설치 및 삭제 방법

### 방법 A: 사용 중인 AI에게 한 줄 복붙으로 자동 설치 (가장 간편함)

아래 문장을 Claude Code, Antigravity, Codex, Gemini CLI, Cursor 등 사용 중인 AI에 그대로 붙여넣으면 됩니다. (상세 에이전트 안전 규칙: [docs/INSTALL_AGENT.md](docs/INSTALL_AGENT.md))

> `https://github.com/jihun18/trim-mcp 를 설치해서 내 현재 AI 환경에 맞게 적용해줘. 먼저 README와 docs/INSTALL_AGENT.md를 읽고, 제공된 통합 설치기(install.ps1 / install.sh)로 자동 감지 설치해줘. 기존 플러그인·MCP·계정·대화 기록은 건드리지 말고, 실행 중인 앱을 강제 종료하지 마. 설치 후 버전과 적용된 프로필을 알려줘.`

### 방법 B: 터미널에서 직접 설치

**사전 요구사항**: Node.js `>= 22.0.0` (선택 사항: PDF 정밀 추출용 Poppler `pdftotext`가 설치되어 있으면 자동 연동, 없어도 내장 JS 엔진으로 동작)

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

- `-Target` / `--target`에 `auto` 대신 특정 환경을 지정할 수 있습니다: `claude-desktop`, `claude-code`, `antigravity`, `gemini`, `codex`, `cursor`, `all`
- 설치기는 기존 설정 파일을 `.bak`으로 백업한 뒤 `trim` MCP 항목과 `<!-- trim-mcp:start --> ... <!-- trim-mcp:end -->` 규칙 블록만 안전하게 병합합니다. 다른 플러그인·MCP·대화 기록은 건드리지 않습니다.

### 삭제 (Uninstall)

**Windows (PowerShell):**
```powershell
& "$HOME\.trim-mcp-src\uninstall.ps1" -Target auto
```

**macOS / Linux:**
```bash
bash "$HOME/.trim-mcp-src/uninstall.sh" --target auto
```

`trim` MCP 항목과 `<!-- trim-mcp:start -->` 마커 블록만 제거하며, 사용자의 다른 설정과 대화 내용은 그대로 남습니다.

---

## 4. 핵심 기능 상세 설명

### 4.1 문서 정밀 탐색 및 원본 위치 인용

`trim-mcp`는 외부 패키지 없이 순수 Node.js로 **PDF, PPTX, XLSX, DOCX, HWPX, HWP** 문서를 읽고, `mtime` 기반 캐시로 반복 조회 비용을 줄입니다.

#### 1) PDF (이원화 엔진 + 페이지별 상태 판정)
- **엔진 자동 선택 (`TRIM_PDF_ENGINE=auto|pdftotext|builtin`)**:
  - 시스템에 Poppler `pdftotext`가 있으면 자동으로 활용해 레이아웃·다단·복합 폰트 텍스트를 정밀 추출합니다.
  - Poppler가 없는 환경에서도 내장 JS PDF 파서가 자동 동작하며, 한글 `ToUnicode CMap`, Standard-14 인코딩·AFM 글리프 폭, `/Filter` 체인(`/ASCII85Decode`, `/ASCIIHexDecode`, `/RunLengthDecode`, `/FlateDecode`), 압축 객체 스트림(`/ObjStm`)을 지원합니다.
- **물리 페이지 번호(`p.N`) 인용 및 직접 이동**:
  - `trim_search_files`가 검색어와 함께 원본 물리 페이지 번호(표지·빈 페이지 포함 1-based `p.14`)를 반환합니다.
  - AI는 중간 탐색 없이 `trim_read_excerpt(path, page: 14)`로 해당 페이지만 원문 그대로 엽니다.
- **페이지별 5단계 신뢰 상태**:
  - `ok` (정상 추출) · `empty` (실제 빈 페이지 — 미사용 이미지 리소스만 있는 빈 페이지 오탐 방지) · `ocr-needed` (스캔본·바닥글만 있는 스캔·분할 스캔 포함) · `partial` (일부 스트림 오류·처리 상한 도달) · `failed` (페이지 해석 불가)
  - 스캔 부록이 섞인 PDF에서 검색 결과가 0건이어도 `"p.30 스캔 본문은 검색되지 않았습니다"`처럼 확인되지 않은 페이지를 반드시 함께 알립니다.

#### 2) PowerPoint (`.pptx`)
- `ppt/presentation.xml` + `_rels`를 해석해 **실제 슬라이드 순서(`## Slide N`)**대로 추출합니다.
- **표(DrawingML Table)**를 탭 구분(TSV) 형태로 보존하며, **발표자 노트(Speaker Notes)**도 함께 추출합니다(슬라이드 번호 자리 표시자 `sldNum` 도형만 정확히 제외해 노트가 유실되지 않습니다).
- `trim_search_files` 결과에 **`Slide N` 인용**을 포함하고, **`trim_read_excerpt(path, slide: N)`**으로 해당 슬라이드만 본문·표·발표자 노트까지 바로 엽니다(정상 슬라이드에는 다른 슬라이드의 시각 자료 경고가 붙지 않으며, 위치 미확인 문서 경고만 보존됩니다).
- **시각 자료 투명 안내**:
  - 이미지만 있는 슬라이드는 빈 슬라이드로 오해하지 않도록 `추출 가능한 텍스트 없음 · 시각 확인 필요`(`pptx-image-only-slides`)로 표시합니다.
  - 제목 텍스트와 차트/이미지가 함께 있는 혼합 슬라이드도 텍스트를 보존하면서 시각 자료 확인 안내(`pptx-visual-media-slides`)를 함께 제공합니다.

#### 3) Excel (`.xlsx`)
- `xl/workbook.xml` + `_rels`를 해석해 **실제 시트 이름과 순서(`## Sheet: 시트명`)**대로 추출합니다.
- **원본 행·셀 주소 보존 및 직접 읽기**: 각 행에 `[R10] B10=72000` 형태로 셀 좌표를 유지하고, `trim_search_files` 결과에 **`시트명!셀주소`(예: `매출!B10`, `매출!C10`)** 인용을 제공합니다. **`trim_read_excerpt(path, sheet, cellRange)`**로 단일 셀(`B10`), 범위(`A8:C12`), 행/열 범위(`10:20`, `A:C`), 시트 포함 표기(`매출!A8:C12`, `'Q1 Sales'!B10`)를 직접 읽으며, `maxChars` 초과 시 최초 열·종료 행 범위를 유지한 이어 읽기 안내(단일 행 초과 시 열 축소 안내)를 제공합니다.
- **날짜 · 시각 · 경과 시간 정밀 구분 (`xl/styles.xml`)**:
  - 1900 / 1904 날짜 체계와 내장·사용자 지정 `numFmt`를 해석합니다.
  - 달력 날짜(`46379` → `2026-12-23`), 시각(`mm:ss` 내장 45 → `30:00`, `mmss.0` 내장 47 → `30:00.0`), 누적 경과 시간(`[h]:mm:ss` 내장 46 → `36:00:00`, `[m]:ss` → `90:00`, `[s]`)을 서로 혼동하지 않고 정확히 변환합니다.
- 공유 문자열(`sharedStrings.xml`, CJK 후리가나 `<rPh>` 제거), 인라인 문자열, 수식 결과, 미계산 수식(`=SUM(...)`), 불리언, 오류 값을 보존합니다.

#### 4) Word (`.docx`) · 한글 (`.hwpx`, `.hwp`) · 인코딩
- `.docx` / `.hwpx` / `.hwp` 본문·표를 파싱하며, 한국어 구형 파일의 `EUC-KR` / `CP949` 인코딩을 자동 처리합니다.
- 암호화된 OLE2 기반 Office 문서는 빈 텍스트로 조용히 넘기지 않고 `encrypted-office-document` 경고를 반환합니다.

---

### 4.2 JS/TS 코드 심볼 직접 읽기

코드 파일에서 수정·분석 대상 함수나 클래스 이름을 알고 있다면 `trim_read_excerpt(path, symbol: "함수명")`으로 **선언 원문과 정확한 줄 범위만 한 번에** 읽습니다.

- 외부 파서 없이 동작하는 전용 JS/TS 렉서 내장
- TypeScript 제네릭, 함수 오버로드, 인라인 객체 반환 타입(`(): { a: number }`), 후행 세미콜론, 제어문(`if`/`for await`/라벨 블록) 직후 정규식 리터럴(`/}/`), 템플릿 리터럴 안의 중괄호를 안전하게 처리해 함수가 중간에 잘리지 않습니다.
- 파일 안에 같은 이름의 심볼이 여러 개 있으면 상위 스코프와 줄 번호가 포함된 후보 목록을 반환해 정확한 대상을 고를 수 있습니다.

---

### 4.3 로그 서버 측 압축 및 무손실 원문 복원

테스트 실패나 빌드 에러 로그를 AI에 바로 붙여넣거나 셸로 통째로 읽으면 수천~수만 토큰이 한 번에 소모됩니다. `trim-mcp`는 이를 **2단계 무손실 흐름**으로 바꿉니다.

1. **서버 측 압축 (`trim_compress_log(filePath)`)**:
   - AI가 로그 원문을 셸로 먼저 읽지 않고 **파일 경로(`filePath`)만 서버에 전달**합니다.
   - 서버가 디스크에서 직접 로그를 읽어(최대 20 MiB, 바이너리 차단, `--root` 경계 및 심볼릭 링크 검사, UTF-16LE/EUC-KR/CRLF 보존) 핵심 진단만 추려 반환합니다.
   - 지원 압축기: **`pytest`**(수집 오류·실패·`xpassed`/`xfailed` 구분 및 `_ _ _ _` 프레임 구분선 처리), **`tsc`**, **`eslint`**(규칙 ID 없는 경고 포함 및 집계 교차검증), **`git diff`**(한글 C-quote 경로 지원), **반복 구조 JSON 배열**, **ANSI 중복 라인**.
   - 여러 도구가 섞인 로그나 일부 파싱 누락이 감지되면 `partial parse`를 명시해 오류를 조용히 버리지 않습니다.
2. **원문 무손실 재조회 (`refId`)**:
   - 압축 응답에는 세션 메모리 캐시 키(`refId`, 항목당 2 MiB 상한)와 실패·traceback의 원본 줄 번호 범위가 함께 반환됩니다.
   - AI가 상세 스택트레이스나 코드 프레임이 필요할 때만 `trim_compress_log(refId, startLine, endLine)`을 호출하면, **원본 줄바꿈(LF/CRLF)과 ANSI 코드까지 1바이트도 바꾸지 않고** 해당 구간만 반환합니다.
   - 한 줄이 24,000자를 넘는 초장문 JSON 로그도 서로게이트 안전 경계와 `charOffset` + `endLine` 이어 읽기로 끝까지 원문 복원이 가능합니다.

---

### 4.4 인터랙티브 MCP App 대시보드

`trim_dashboard` 호출(또는 Antigravity의 `TRIM Saver` 패널)로 열리는 실시간 웹 UI(`ui://trim/dashboard.html`)입니다. 대시보드 내부의 새로고침·체크포인트 삭제·통계 초기화 버튼은 앱 전용 도구로 동작하므로 **모델 토큰을 전혀 쓰지 않습니다(0 토큰)**.

- **한국어 / English 실시간 전환**: 호스트 언어를 자동 감지하며 우측 상단 `EN / 한국어` 버튼으로 즉시 전환됩니다.
- **작업 단위 순절감 집계 (중복 계상 방지)**:
  - 로그 압축 뒤 `refId`로 원문을 다시 읽거나, 같은 파일의 여러 페이지를 이어서 읽더라도 **원본 크기는 작업당 1회만 집계**하고 모든 후속 출력 크기를 합산해 실제 순절감량을 보여줍니다.
  - 출력이 원본보다 늘어난 작업도 0으로 가리지 않고 전체 순절감 합계에 반영합니다.
- **앱별 절감 현황 (`Savings by AI App`)**:
  - 로컬 통계 파일(`~/.trim-mcp/stats.jsonl`)을 모든 AI 앱이 공유하면서, **Codex / ChatGPT · Antigravity · Claude · Gemini**별 작업 수와 순절감 토큰을 구분해 보여줍니다.
- **품질 보호 현황 (`Quality Guardrail`)**:
  - 임의 점수가 아닌 실제 기록 기반으로 **원문 범위 읽기**, **로그 원문 복원(`refId`)**, **무손실 구조 압축**, **감지된 누락·스캔 경고 건수 및 최근 경고 목록**을 표시합니다.
- **프로젝트 지침 파일 토큰 진단**:
  - `trim_dashboard(dir: "프로젝트경로")`를 호출하면 `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules` 등 발견된 지침 파일별 추정 토큰을 보여줍니다. 깊이·크기·개수·권한(`EACCES`) 제한으로 읽지 못한 항목이 있으면 `"일부 파일 미집계"` 사유를 함께 표시합니다.
- **2단계 통계 초기화**: 실수로 통계가 지워지지 않도록 초기화 클릭 후 인라인 확인 단계를 거칩니다.

---

### 4.5 새 채팅 이어받기 체크포인트 & 5분 프롬프트 캐시 안내

- **`trim_checkpoint`**: 대화가 길어졌을 때 목표(`goal`), 결정사항(`decisions`), 관련 파일(`files`), 다음 작업(`next`)을 ~100토큰 분량으로 저장해 새 채팅에서 `load` 한 번으로 맥락을 이어받습니다.
- **로컬 5분 활동 타이머**: 마지막 TRIM 호출로부터 경과 시간을 대시보드에 표시해, 프롬프트 캐시가 살아있는 5분 이내에는 같은 대화를 이어가고 만료 후에는 체크포인트로 새 채팅을 시작할지 판단하는 데 도움을 줍니다 *(로컬 추정 타이머이며 API 과금과 별개)*.

---

## 5. MCP 도구 6종 상세 레퍼런스

### 모델 노출 도구 (6개)

| 도구 이름 | 주요 인자 | 역할 및 사용 시점 |
|---|---|---|
| **`trim_read_excerpt`** | `path`, `query?`, `mode?` (`excerpt`\|`outline`\|`range`), `startLine?`, `endLine?`, `page?`, `slide?`, `sheet?`, `cellRange?`, `symbol?`, `maxChars?` | 문서·코드 정밀 읽기. PDF는 `page`, PPTX는 `slide`, XLSX는 `sheet`/`cellRange`, JS/TS 선언은 `symbol`로 직행하며, 수정 전 원문 확인은 `mode: "range"` 사용. |
| **`trim_search_files`** | `dir`, `query?`, `mode?` (`search`\|`tree`), `extensions?`, `maxResults?`, `maxFiles?`, `offset?`, `maxChars?` | 폴더 구조 탐색(`tree`) 및 문서·코드 통합 검색(`search`). PDF `p.N`, PPTX `Slide N`, XLSX `시트!셀` 인용과 스캔/시각자료/부분 읽기 경고를 함께 반환. |
| **`trim_compress_log`** | `text?`, `filePath?`, `maxLines?`, `refId?`, `startLine?`, `endLine?`, `charOffset?`, `maxChars?` | `text`·`filePath`·`refId` 중 정확히 하나만 지정. 로컬 로그 파일은 `filePath`로 서버 측 압축 후, 필요한 구간만 `refId`로 원문 그대로 재조회. |
| **`trim_budget_check`** | `prompt`, `concise?` | 작업 난이도별 출력 분량(TALE) 예산 및 5분 프롬프트 캐시 조언 반환. |
| **`trim_checkpoint`** | `action` (`save`\|`load`\|`list`\|`delete`), `id?`, `goal?`, `decisions?`, `files?`, `next?`, `notes?` | 새 채팅 인계용 경량 체크포인트 저장·복원·목록·삭제. |
| **`trim_dashboard`** | `dir?` | 실시간 MCP App 대시보드(`ui://trim/dashboard.html`) 열기. `dir` 지정 시 해당 프로젝트의 지침 파일 토큰 진단 포함. |

### 앱 전용 0토큰 도구 (`visibility: ["app"]`) 및 프롬프트

- **앱 전용 도구**: `trim_app_refresh`, `trim_app_delete_checkpoint`, `trim_app_clear_stats`
- **MCP 프롬프트**: `trim-dashboard`, `trim-handoff`

---

## 6. CLI 옵션 · 환경변수 · 보안 경계

### CLI 플래그 (`node mcp-server.js ...`)

| 옵션 | 설명 |
|---|---|
| `--profile auto\|claude\|antigravity\|gemini\|chatgpt` | 사용할 플랫폼 프로파일 지정 (기본 `auto`) |
| `--root <경로>` | 접근 허용 루트 디렉터리 지정 (여러 번 반복 지정 가능) |

### 환경변수

| 환경변수 | 기본값 | 설명 |
|---|---|---|
| `TRIM_PROFILE` | `auto` | 플랫폼 프로파일 지정 |
| `TRIM_ALLOWED_ROOTS` | *(미설정 시 제한 없음)* | 경로 구분자(`;` Windows / `:` POSIX)로 구분된 접근 허용 루트 목록 |
| `TRIM_PDF_ENGINE` | `auto` | PDF 추출 엔진 선택 (`auto`: Poppler 우선 + 내장 폴백, `pdftotext`, `builtin`) |
| `TRIM_STATS_FILE` | `~/.trim-mcp/stats.jsonl` | 절감 통계 JSONL 저장 경로 |

### 보안 및 안정성 가드레일

- **경로 경계 검사**: `--root` 또는 `TRIM_ALLOWED_ROOTS`가 설정되면 심볼릭 링크(`realpath`)를 포함한 허용 루트 밖 파일·디렉터리 접근을 차단합니다.
- **크기·압축 해제 상한**: 로그 `filePath` 읽기 20 MiB 상한, `refId` 원문 캐시 항목당 2 MiB 상한, PDF/ZIP 압축 해제 바이트 상한 및 Form XObject 깊이 상한을 적용하며, 상한 도달 시 조용히 자르지 않고 반드시 경고를 반환합니다.
- **임시 파일 권한 보호**: 외부 PDF 엔진용 임시 파일은 제한된 권한의 전용 임시 디렉터리에 생성하고, 성공·실패와 무관하게 즉시 정리합니다.
- **안전한 설정 파일 병합**: TOML/JSON 설정 수정 시 주석·들여쓰기를 보존하고 `.orig.bak` 백업을 생성합니다.

---

## 7. 벤치마크 및 실사용 검증 결과

### 로컬 스크립트 벤치마크 (`v2.10.1`, `npm run bench`)

작업당 대표 샘플 1건씩(30페이지 PDF `p.23` 근거 + `p.30` 스캔 경고, 599줄 TS 모듈 `symbol`, 160줄 `pytest` 실패 로그 + `refId` traceback 복원)을 대상으로 `initialize.instructions`와 6개 도구 스키마 비용까지 **모두 포함**해 측정했습니다. (`[est.]` 로컬 추정 토큰; 세부 프로파일별 수치와 측정 한계는 [docs/BENCHMARK.md](docs/BENCHMARK.md) 참고)

| 3종 작업 세션 (`claude` 프로파일, 스크립트 경로) | 정답·인용 정확도 | 호출 수 | 사전 컨텍스트 로그 경로 `[est.]` | 1턴 원문 포함 로그 경로 `[est.]` *(원문 인자 포함)* |
|---|---:|---:|---:|---:|
| **전체 텍스트 전달 기준** *(PDF 전체 + TS 전체 + 로그 원문 가정)* | 3/3 통과 | — | 24,516 tok | 24,516 tok |
| **TRIM `v2.10.0` 다단계 경로** (`search`→`excerpt`→`range`, `outline`→`range`, `compress`→`refId`) | 3/3 통과 | 7회 | 4,377 tok *(-82%)* | 8,263 tok *(-66%)* |
| **TRIM `v2.10.1` 직접 이동 경로** (`search`→`page`, `symbol`, `compress`→`refId`) | **3/3 통과** | **5회** | **2,879 tok (-88%)** | **6,765 tok (-72%)** |

### 실제 호스트 실사용 검증 (OpenAI Codex, `v2.12.0`)

- **조건**: 150줄짜리 `pytest` 실패 로그(`7,008자`)에 대해 도구 이름을 전혀 언급하지 않은 일반 한국어 질문 수행
- **실제 호출 기록**: **셸 원문 읽기 0회** → **`trim_compress_log(filePath)` 1회 (`339자`)** → **필요한 traceback만 `refId` 복원 1회 (`765자`)**
- **결과**: 총 전달 문자 **`7,008자 → 1,104자 (-84%)`**, 응답 시간 **`22초 → 16초`**, 실패·오류 건수 및 traceback 줄 번호 100% 일치

---

## 8. 자주 묻는 질문 (FAQ)

**Q. 파일이나 로그 없이 일반 채팅만 할 때도 토큰이 줄어드나요?**  
A. 일반 잡담의 1회성 토큰을 줄이지는 않습니다. `trim-mcp`의 핵심 절감은 **문서(PDF/PPTX/XLSX/DOCX/HWP), 코드 파일, 긴 빌드·테스트 로그를 읽는 작업**에서 발생합니다. 다만 대화가 길어졌을 때는 `trim_checkpoint`로 핵심 상태만 저장해 새 채팅으로 넘어가면 누적 재전송 토큰을 크게 줄일 수 있습니다.

**Q. Antigravity와 Codex에서 둘 다 쓰면 대시보드 통계가 따로 노나요?**  
A. 아닙니다. 모든 클라이언트가 로컬 `~/.trim-mcp/stats.jsonl`에 기록을 공유하므로 어느 앱에서 대시보드를 열든 전체 누적 절감량을 함께 볼 수 있고, **앱별 절감 현황** 패널에서 Codex/ChatGPT·Antigravity·Claude·Gemini 각 앱의 절감량을 구분해 확인할 수 있습니다.

**Q. 스캔된 PDF나 이미지 위주 PPTX는 내용이 누락되지 않나요?**  
A. 텍스트 레이어가 없는 스캔 페이지나 이미지 슬라이드를 빈 페이지로 속이지 않습니다. 읽을 수 있는 텍스트는 모두 추출해 보여주고, 확인되지 않은 페이지 번호(`p.N`)나 슬라이드 번호(`Slide N`)를 경고로 명확히 표시해 사용자가 OCR이나 시각 확인으로 이어갈 수 있게 합니다.

**Q. 대시보드의 절감 토큰 숫자는 실제 API 과금 토큰과 완전히 똑같나요?**  
A. 아닙니다. 호스트 앱마다 토크나이저가 다르기 때문에 대시보드 수치는 로컬 추정치(`문자 수 × 0.35` 기준)로 표시되며, 실측(파일·로그 문자 차이)과 추정(검색·체크포인트 휴리스틱)을 구분해 안내합니다.

---

## 9. 테스트 · 변경 이력 · 라이선스

69개 자동화 테스트가 PDF 엔진(`auto`/Poppler & `builtin`), OOXML(`DOCX`/`PPTX`/`XLSX` 및 `slide`·`sheet`/`cellRange` 직접 읽기) 및 `HWPX`/`HWP` 파서, JS/TS 심볼 렉서, CLI 로그 압축 및 `refId` 원문 복원, `filePath` 보안 가드, 대시보드 작업별·앱별 순절감 집계를 검증하며, GitHub Actions CI에서 **Linux (Node 22/24) + Windows (Node 22)** 3개 환경으로 매 커밋 자동 실행됩니다.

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
