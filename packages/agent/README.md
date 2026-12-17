# Workspace Sync 데스크톱 에이전트

프로젝트 루트에서 `npm ci`와 `npm run dev:agent`를 실행한다. Electron 팝업은 400×580이며, 창을 닫은 뒤에도 Windows 트레이 또는 macOS 메뉴 막대에서 동작한다. `Ctrl+Shift+S` 또는 `Cmd+Shift+S`로 선택 항목을 즉시 백업한다. 앱을 종료하려면 트레이 메뉴의 **종료**를 사용한다.

설정에서 동기화 서버 계정을 연결하고 모든 기기에 같은 마스터 패스프레이즈를 지정한다. 서버 기본 주소는 `http://127.0.0.1:3000`이며 외부 서버는 HTTPS 주소를 사용한다. **워크스페이스 폴더 매핑**에서 기기별 폴더를 선택하고 **로컬 설정 저장**을 누른다. 매핑과 동기화 항목은 Electron 사용자 데이터 폴더의 `config.json`에 저장된다. 패스프레이즈, 갱신 토큰, 확장 연결 토큰은 OS 보안 저장소로 암호화해 보관한다. 보안 저장소를 사용할 수 없을 때는 해당 값을 실행 중에만 유지한다. [서버 실행 안내](../server/README.md) · [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)

브라우저 확장에는 데스크톱 설정의 **토큰 복사**로 얻은 값을 입력한다. Git WIP는 기본적으로 꺼져 있다. 켜면 매핑된 폴더 및 열린 터미널·프로젝트에서 확인된 저장소에 대해 Git 백업을 준비하며, WIP 변경사항은 해당 저장소의 `origin`으로 푸시될 수 있다.

## 대기 중인 백업과 이전 버전 복원

로그인한 기기에서는 서버에 연결되지 않은 상태에서도 현재 환경을 백업할 수 있다. 에이전트는 암호문을 사용자 데이터 폴더의 대기열에 저장하며, 같은 서버와 기기 세션이 연결되면 오래된 항목부터 전송한다. 앱을 다시 시작해도 대기열이 유지된다. **다시 보내기**는 대기 중인 암호문을 전송하며, 대기열은 서버·기기 조합당 최대 20개다.

**백업 기록**을 열면 서버가 보관 중인 최근 백업의 저장 시각과 출처 기기를 확인할 수 있다. 원하는 항목의 **복원**을 누르면 해당 스냅샷을 내려받고 현재 선택한 동기화 항목을 복원한다. 기록 조회와 복원에는 업데이트된 동기화 서버 연결이 필요하다.

## 분실 기기 접속 해제

사용 가능한 기기에서 로그인한 뒤 **설정 → 서버 계정 → 등록 기기 관리**를 연다. 접속을 끊을 기기를 선택하고 계정 비밀번호로 확인한다. 오프라인 기기도 해제할 수 있다. 해당 기기가 만든 기존 백업은 다른 기기에서 불러올 수 있다.

접속 해제는 서버 권한만 종료한다. 분실 기기에 남아 있는 파일, 이미 내려받은 데이터, 로컬 마스터 패스프레이즈에는 영향을 주지 않는다. 서버에 닿지 않아 로그아웃의 서버 세션 종료를 확인하지 못하면 등록 기기 관리에서 해당 기기의 접속을 해제할 수 있다.

## 독립 실행 브라우저 브릿지

### 실행

1. 프로젝트 루트에서 `npm ci`와 `npm run build`를 실행한다.
2. `node -p "require('node:crypto').randomBytes(32).toString('base64url')"`로 로컬 토큰을 생성하고 [에이전트 환경변수 예시](.env.example)를 `packages/agent/.env`로 복사해 `BROWSER_BRIDGE_TOKEN`에 저장한다.
3. `npm run start:bridge --workspace=packages/agent`로 `127.0.0.1:49152` 브릿지를 실행한다. Electron 앱은 같은 포트에 브릿지를 내장한다.
4. Chrome의 `chrome://extensions` 또는 Edge의 `edge://extensions`에서 개발자 모드를 켜고 `packages/extension/dist`를 압축해제된 확장으로 로드한다. 확장 옵션에 같은 토큰을 저장한다. 서비스 워커는 Chromium 116 이상의 WebSocket keepalive 동작을 사용한다. [Chrome 서비스 워커 문서](https://developer.chrome.com/docs/extensions/how-to/web-platform/websockets)

브릿지는 확장 프로그램 Origin과 상호 HMAC 토큰 인증을 검사한다. 로컬 토큰은 에이전트 환경변수와 브라우저의 로컬 확장 저장소에 보관한다. 확장 프로그램은 연결 상태를 확인하고, 종료된 연결을 점진적 지연으로 다시 시도한다.

## 에이전트 연동

- `BrowserBridge.collectTabs()`의 `tabs`를 `WorkspaceSnapshot.tabs`에 넣는다. 결과의 `source`는 `extension`, `cdp`, `unavailable` 중 하나다.
- `BrowserBridge.restoreTabs(snapshot.tabs)`는 열린 탭, 이미 열린 탭, 실패한 탭의 수를 반환한다. 확장은 저장된 창마다 한 창을 배정하고, 같은 URL의 여러 탭도 원래 창의 탭 개수·순서·고정·활성 상태에 따라 복원한다. 이미 열려 있는 창은 일치하는 구성이 확인되면 재사용하고, 부분적으로 일치하는 창은 대응 관계가 하나로 정해질 때만 재사용한다. 브라우저 확장이 여러 프로필에 연결돼 있으면 확장 옵션에서 사용할 프로필 하나만 연결한다. 응답이 유실된 복원은 호출자에게 오류를 돌려준다. [Chrome 탭 API](https://developer.chrome.com/docs/extensions/reference/api/tabs)
- 로컬 `file:` 탭을 동기화하려면 데스크톱 설정에서 기기별 별칭 매핑을 지정한다. 독립 실행 브릿지는 `BROWSER_BRIDGE_ROOTS`를 사용한다. 확장 상세 설정에서 파일 URL 액세스를 허용한다. 에이전트는 복원 시 파일과 루트의 실제 경로를 비교한다. 일반 웹 탭은 HTTP 및 HTTPS 주소를 사용한다.
- 일반 웹 URL에 로컬 절대 경로가 감지되면 해당 탭을 백업에서 제외한다. 제목에서만 감지되면 제목을 비우고 탭은 저장한다. 퍼센트 인코딩된 경로도 검사하며, 쿼리에서 로컬 경로와 구분하기 어려운 `/`로 시작하는 값을 포함한 탭은 제외될 수 있다. 이전 백업을 복원할 때도 경로가 감지된 웹 URL은 열지 않는다.

## 폴백

확장 프로그램을 사용할 수 없으면 에이전트는 `http://localhost:9222/json`에서 로컬 CDP 탭을 조회하고 `/json/new`로 새 탭을 연다. CDP 스냅샷은 URL 목록을 단일 그룹으로 저장한다. 화면에서는 이 폴백을 **URL 복원 · 창 구성 제한**으로 표시한다. CDP는 사용자가 별도로 켠 디버깅 프로필에서만 사용한다. [DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/) · [Chrome 디버깅 프로필 안내](https://developer.chrome.com/blog/remote-debugging-port)

CDP도 사용할 수 없으면 Windows의 PowerShell `Start-Process` 또는 macOS의 `/usr/bin/open`으로 웹 URL을 기본 브라우저에 연다. 이 방식의 중복 확인은 복원 요청 내부에 적용되며, 기존 탭을 조회하는 기능은 확장 프로그램과 CDP에 있다.

## 터미널 및 VS Code 어댑터

`agent/adapters`의 `createWorkspaceAdapters(localRoots)`로 현재 OS의 수집·복원 어댑터를 생성한다. `capture.capture()`의 `snapshot`은 `WorkspaceSnapshot`의 `terminals`, `editors`에 합칠 수 있다. 모듈별 캡처 오류는 `issues`에서 확인한다. UI는 `restore.on('path-mapping-needed', listener)`로 누락 매핑, 존재하지 않는 폴더, 루트 밖으로 연결되는 경로를 표시한다. `restore.restore(snapshot)`은 시작, 건너뜀, 실패 건수를 반환한다. 캡처와 복원에 같은 프로세스 큐를 사용하며 프로세스 시작 사이에 최소 300ms를 둔다.

- Windows는 같은 사용자 세션의 WMI 프로세스 트리와 읽기 가능한 프로세스의 OS CWD를 사용한다. Windows Terminal에는 `wt.exe -w 0 new-tab -d`로 순차 복원한다. CWD 읽기 권한이 없는 프로세스는 개별 캡처 실패로 처리하며, PowerShell의 프로바이더 위치와 OS 프로세스 CWD는 다를 수 있다. [Win32_Process](https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-process) · [Windows Terminal CLI](https://learn.microsoft.com/en-us/windows/terminal/command-line-arguments)
- macOS는 iTerm2 및 Terminal.app에서 TTY를 받아 같은 사용자의 쉘 PID와 연결한다. `lsof`로 확인한 CWD를 복원할 때 iTerm2가 설치되어 있으면 우선 사용한다. Terminal.app에서 기존 창에 탭을 추가하려면 에이전트 실행 환경에 Apple Events 자동화와 System Events 키 입력을 위한 손쉬운 사용 권한이 필요하다. [iTerm2 AppleScript](https://iterm2.com/documentation-scripting.html)
- VS Code는 로컬 `globalStorage/storage.json`에 저장된 창 상태를 읽고, 여러 폴더가 포함된 `.code-workspace`도 해석한다. 저장 시점에 따라 창 정보가 실제 상태보다 오래될 수 있다. 터미널 스냅샷은 확인한 Git 브랜치를 포함하며 `lastCommand`는 `null`로 유지한다. [VS Code 창 상태 구현](https://github.com/microsoft/vscode/blob/main/src/vs/platform/windows/electron-main/windowsStateHandler.ts)

## Git 작업 상태

`agent/git`에서 `new GitSyncManager({ deviceName, autoPushWip })`를 생성한다. `prepareGitSnapshot(localPath)`는 Git 작업 트리의 루트나 하위 폴더를 받으며, Git 저장소 밖에서는 `null`을 반환한다. 결과를 `WorkspaceSnapshot.git`에 `{ portablePath, metadata }` 형태로 넣고, 기존 `shared/crypto` 흐름으로 암호화한다. 네트워크 원격 주소에서 인증 정보와 쿼리는 제거되며, 로컬 파일 경로를 사용하는 원격은 `repoUrl: null`로 표현한다.

변경이 있을 때는 실제 인덱스의 복사본으로 `wip/sync-<deviceName>-<timestamp>` 브랜치를 만든다. `.gitignore`에 포함되지 않는 비추적 파일과 작업 트리 내용을 WIP 커밋에 담고, 내용이 다른 스테이징 버전은 부모 커밋에 보존한다. `autoPushWip`의 기본값은 `false`다. `true`인 경우 대상이 하나이고 조회용 `origin`과 일치할 때만 새 원격 WIP 브랜치를 게시한다. 푸시 실패 또는 WIP로 표현할 수 없는 하위 저장소 변경은 `git-sync-warning` 이벤트로 전달한다. [Git commit-tree](https://git-scm.com/docs/git-commit-tree) · [Git push](https://git-scm.com/docs/git-push)

데스크톱에서는 암호화 스냅샷과 푸시할 WIP를 먼저 로컬 대기열 한 항목으로 저장한다. 연결되면 각 WIP 브랜치가 `origin`에서 캡처 당시 커밋을 가리키는지 확인한 뒤 스냅샷을 전송한다. Git 또는 스냅샷 전송이 실패하면 대기 항목을 남기며, 다음 시도에는 같은 브랜치와 암호문을 사용한다. 매핑이나 `origin`이 바뀌어 대기 중이면 원래 설정을 복구하고 다시 전송할 수 있다. `origin`이 없는 저장소의 WIP는 로컬 브랜치에 보관한다. [Git ls-remote](https://git-scm.com/docs/git-ls-remote)

`restoreGitState(localPath, metadata)`는 타겟 작업 트리가 깨끗한지 확인하고 필요한 원격 참조를 가져온 다음 다시 검사한다. 이미 있는 브랜치가 다른 커밋을 가리키거나 체크아웃이 무시된 파일을 덮어쓸 경우 `git-conflict` 이벤트와 `blocked` 결과를 반환한다. 게시되지 않은 WIP는 해당 브랜치나 커밋이 타겟에 있을 때 복원할 수 있다. 복원된 WIP의 내용은 해당 브랜치에 커밋된 상태로 열린다. [Git fetch](https://git-scm.com/docs/git-fetch) · [Git switch](https://git-scm.com/docs/git-switch)
