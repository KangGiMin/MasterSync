# MasterSync

MasterSync는 Windows와 macOS 기기 사이에서 브라우저 탭, 터미널 작업 폴더, VS Code 프로젝트를 백업하고 복원하는 데스크톱 앱입니다. 현재 환경을 스냅샷으로 저장한 뒤 다른 기기에서 최근 스냅샷을 불러올 수 있습니다.

- 트레이에서 기기 연결 상태를 확인하고, Windows의 `Ctrl+Shift+S` 또는 macOS의 `Cmd+Shift+S`로 즉시 백업합니다.
- 기기마다 다른 로컬 폴더를 `$ROOT_WORK` 같은 별칭에 연결합니다. 예를 들어 Windows의 `D:\Projects\app`과 macOS의 `/Users/kim/dev/app`을 동일한 `$ROOT_WORK/app`으로 표현할 수 있습니다.
- 에이전트는 마스터 패스프레이즈에서 키를 파생하고 스냅샷을 AES-256-GCM으로 암호화한 뒤 서버로 보냅니다. 서버는 사용자당 최근 20개 스냅샷을 보관합니다.

## 빠른 시작

Node.js 22.9 이상과 npm이 필요합니다. 데스크톱 앱은 Windows와 macOS를 지원하며, 브라우저 확장은 Chromium 116 이상의 Chrome 또는 Edge에서 사용할 수 있습니다.

```sh
git clone https://github.com/KangGiMin/MasterSync.git
cd MasterSync
npm ci
node -p "require('node:crypto').randomBytes(32).toString('hex')"
```

`packages/server/.env.example`을 `packages/server/.env`로 복사합니다. `JWT_SECRET`에는 위 명령에서 생성된 값을 넣고, PostgreSQL 없이 시작하려면 `DATABASE_URL=memory://`, `PORT=3000`으로 설정합니다. 인메모리 계정과 스냅샷은 서버를 종료하면 사라집니다. [환경변수 예시](packages/server/.env.example)

저장소 루트에서 서버를 실행합니다.

```sh
npm run dev:server
```

다른 터미널에서 데스크톱 에이전트를 실행합니다.

```sh
npm run dev:agent
```

1. 에이전트 **설정**에서 서버 주소 `http://127.0.0.1:3000`을 입력하고 계정을 만듭니다. 가입 비밀번호는 12자 이상이어야 합니다.
2. **워크스페이스 폴더 매핑**에서 사용할 별칭과 폴더를 고릅니다. **마스터 패스프레이즈**를 입력하고 **로컬 설정 저장**을 누릅니다.
3. **현재 환경 즉시 동기화**로 백업하고 **최근 환경 불러오기**로 복원합니다. 다른 기기에서는 같은 서버 주소, 계정, 마스터 패스프레이즈를 사용하고 같은 별칭에 그 기기의 폴더를 지정합니다. 여러 기기에서 사용할 서버 주소는 각 기기에서 접근할 수 있는 HTTPS 주소로 설정합니다.

Git 작업 상태도 백업하려면 **Git WIP 자동 백업**을 켭니다. 기본값은 꺼짐이며, 켜면 변경사항을 담은 WIP 브랜치가 해당 Git 저장소의 `origin`으로 푸시될 수 있습니다. [에이전트 상세 설정](packages/agent/README.md)

### Chrome·Edge 확장 연결

```sh
npm run build --workspace=packages/extension
```

Chrome의 `chrome://extensions` 또는 Edge의 `edge://extensions`에서 개발자 모드를 켭니다. **압축 해제된 확장 프로그램 로드**에서 `packages/extension/dist`를 선택합니다. 에이전트 설정의 **브라우저 확장 연결**에서 토큰을 복사해 **Workspace Sync Bridge** 확장 옵션에 붙여 넣습니다.

## 클라우드 배포

Render나 Railway에서 저장소 루트의 `Dockerfile`을 사용하거나 Node 서비스에서 `npm run build:server`와 `npm run start:server`를 사용합니다. 배포 환경에 `NODE_ENV=production`, Supabase의 `DATABASE_URL`, `JWT_SECRET`을 설정합니다. 서버는 시작 시 PostgreSQL 스키마를 준비하고 플랫폼이 제공하는 `PORT`에서 요청을 받습니다. 헬스 체크 경로는 `/health`입니다. [Dockerfile](Dockerfile) · [빌드 명령과 Supabase 연결 설정](packages/server/README.md#클라우드-배포)

## 저장소 구조

| 패키지 | 역할 |
| --- | --- |
| [`packages/agent`](packages/agent) | Electron·React 데스크톱 앱, OS별 수집·복원, Git 작업 상태 동기화 |
| [`packages/extension`](packages/extension) | Chrome·Edge 확장과 로컬 브라우저 브릿지 연동 |
| [`packages/server`](packages/server) | Fastify API, Socket.IO, 기기 인증, 암호화 스냅샷 저장 |
| [`packages/shared`](packages/shared) | 공통 데이터 타입, 이식 가능한 경로, 스냅샷 암호화 |

## 개발 및 검증

```sh
npm run typecheck
npm run build
npm test
```

[개발 규칙과 플랫폼별 검증 범위](AGENTS.md) · [서버 API와 Socket.IO 이벤트](packages/server/README.md#http-api)
