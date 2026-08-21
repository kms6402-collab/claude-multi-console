# Claude Multi Console

Claude Code CLI를 하나의 GUI 프로그램에서 여러 개의 세션(탭 / 분할 창)으로 실행하고 관리할 수 있는 멀티 콘솔입니다. Electron + [node-pty](https://github.com/microsoft/node-pty) + [xterm.js](https://xtermjs.org/)로 만들어졌으며, 각 창은 실제 PTY(ConPTY) 위에서 동작하는 독립된 `claude` CLI 세션입니다.

## 주요 기능

- **탭으로 여러 세션 전환**: 탭마다 독립된 `claude` 세션이 실행됩니다.
- **세션별 작업 디렉토리 지정**: 새 세션을 만들 때 프로젝트 폴더를 선택할 수 있습니다.
- **세션 이름 지정 및 목록 관리**: 사이드바에서 실행 중인 모든 세션을 한눈에 보고, 이름을 바꾸거나 종료할 수 있습니다.
- **분할 화면(split pane)**: 한 탭 안에서 세션을 좌우/상하로 분할해 동시에 볼 수 있습니다.
- **프로필 저장**: 자주 쓰는 이름 + 작업 디렉토리 조합을 프로필로 저장해 바로 실행할 수 있습니다.

## 실행

```bash
npm install
npm start
```

## 배포용 빌드 (Windows, portable exe)

```bash
npm run icon   # build/icon.ico, renderer/assets/badge.png 생성
npm run dist   # release/ 아래에 portable exe 생성
```

## 구조

- `main.js` — Electron 메인 프로세스. node-pty로 각 세션(PTY)을 생성/관리하고, 프로필을 `userData`에 JSON으로 저장합니다.
- `renderer/` — 탭 · 분할 창 · 사이드바 UI (xterm.js 기반 터미널).
- `scripts/make-icon.js` — 외부 이미지 파일 없이 코드로 앱 아이콘을 생성하는 스크립트.
