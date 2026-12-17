# Workspace Sync 백엔드

Node.js 22.9 이상을 사용한다. 영구 저장에는 PostgreSQL 13 이상을 사용한다. npm 명령은 워크스페이스 루트에서 실행한다.

## 로컬 실행

`npm ci`를 실행한 다음 환경변수 예시를 `packages/server/.env`로 복사하고 `npm run dev:server`를 실행한다. PostgreSQL 없이 테스트하려면 `DATABASE_URL=memory://`를 사용한다. TLS가 없는 개발용 PostgreSQL에는 `postgres://` 주소로 `localhost`, `127.0.0.1`, `[::1]`에 연결한다. 로컬에서 시작 시 DB 연결에 실패하면 인메모리 모드로 전환한다. 인메모리 데이터는 프로세스를 종료하면 사라진다. [환경변수 예시](.env.example)

## 클라우드 배포

Render나 Railway에서 저장소 루트를 서비스 디렉터리로 사용한다. Docker 배포는 루트 `Dockerfile`을 선택한다. Node 환경에서 직접 배포할 때는 아래 명령을 지정한다.

| 설정 | 값 |
| --- | --- |
| Build Command | `npm ci --workspace=packages/shared --workspace=packages/server --include-workspace-root --include=dev --ignore-scripts && npm run build:server` |
| Start Command | `npm run start:server` |
| Health Check Path | `/health` |

플랫폼 서비스 설정에서 다음 환경변수를 지정한다. 서버는 `0.0.0.0:$PORT`에서 요청을 받는다. [Render 웹 서비스](https://render.com/docs/web-services) · [Railway 헬스 체크](https://docs.railway.com/deployments/healthchecks)

| 환경변수 | 값 |
| --- | --- |
| `NODE_ENV` | `production` · Docker 이미지의 기본값이며, 프로덕션에서 DB 연결 실패 시 서버는 시작 오류를 반환한다. |
| `DATABASE_URL` | Supabase의 Connect 화면에서 복사한 `postgresql://` 주소. 배포 환경이 IPv4만 지원하면 Session pooler의 `5432` 주소를 사용한다. [Supabase PostgreSQL 연결](https://supabase.com/docs/guides/database/connecting-to-postgres) |
| `DATABASE_SSL_CA` | 선택 사항. Supabase의 Database Settings → SSL Configuration에서 다운로드한 CA 인증서의 PEM 본문을 설정한다. 여러 줄 또는 줄바꿈을 `\n`으로 표현한 한 줄을 사용할 수 있다. [Supabase 인증서 설정](https://supabase.com/docs/guides/platform/ssl-enforcement) |
| `JWT_SECRET` | 환경별로 고정한 최소 32바이트의 무작위 값. `node -p "require('node:crypto').randomBytes(32).toString('hex')"`로 생성할 수 있다. |
| `PORT` | 플랫폼이 제공하는 포트. Docker 이미지에서 기본값은 `3000`이다. |

프로덕션과 원격 PostgreSQL 연결은 TLS를 사용하며 인증서 체인과 접속 호스트 이름을 검증한다. 기본값은 Node.js의 신뢰 저장소이며 `DATABASE_SSL_CA`를 지정하면 해당 CA를 사용한다. URL의 `sslmode`, `ssl`, `sslrootcert` 등 SSL 쿼리 옵션을 제거하고 애플리케이션에서 이 정책을 적용한다. 연결이 인증서 오류로 거부되면 접속 주소와 CA 인증서를 확인한다. [Node.js TLS](https://nodejs.org/api/tls.html#tlsconnectoptions-callback) · [node-postgres TLS 설정](https://node-postgres.com/features/ssl)

서버는 리스너를 열기 전에 [스키마 DDL](db/schema.sql)을 실행한다. 연결 역할에는 `workspace_sync` 스키마 및 테이블을 생성할 수 있는 권한이 필요하다. 시작 로그에서 `[Storage Mode: PostgreSQL]`을 확인할 수 있다. 기존 레코드는 유지되며, 초기화에 실패하면 시작이 중단된다.

HTTPS를 종료하는 프록시가 `/socket.io/`의 WebSocket 업그레이드와 HTTP 폴링을 같은 서버로 전달하도록 설정한다. Fastify는 프록시의 `X-Forwarded-*` 헤더를 신뢰하며 HTTP와 Socket.IO는 요청의 Origin을 반영한다. 배포는 Socket.IO 세션과 온라인 기기 목록을 공유하는 단일 인스턴스로 시작한다. [Socket.IO 리버스 프록시](https://socket.io/docs/v4/reverse-proxy)

## HTTP API

| 메서드 및 경로 | JSON 요청과 응답 |
| --- | --- |
| `GET /health` | 사용 중인 저장소가 정상이면 `200`과 `{"status":"ok"}`를 반환한다. PostgreSQL 모드에서 연결에 실패하면 `503`과 `{"status":"unavailable"}`을 반환한다. |
| `POST /auth/register` | `email`, `password`로 계정을 만들고 `userId`를 반환한다. 데스크톱은 `deviceName`과 `osType`(`win32` 또는 `darwin`)도 보내며, 실제 기기 등록은 로그인 요청에서 공개키와 함께 이루어진다. 비밀번호는 12~128자로 제한하고 개별 솔트를 사용한 scrypt 해시로 저장한다. |
| `POST /auth/login` | `email`, `password`와 기존 `deviceId` 또는 신규 `device`를 보낸다. 신규 기기는 `deviceName`, `osType`(`win32` 또는 `darwin`), PEM SPKI 형식의 `publicKey`를 포함한다. 응답은 `deviceId`, `accessToken`, `refreshToken`, `accessExpiresIn`, `refreshExpiresIn`을 포함한다. |
| `POST /auth/refresh` | `deviceId`, `refreshToken`으로 두 토큰을 갱신한다. 갱신 성공 시 새 Refresh Token을 저장한다. |
| `POST /auth/logout` | `deviceId`, `refreshToken`으로 해당 세션을 종료한다. 같은 요청을 반복해도 `204`를 반환한다. |
| `GET /auth/devices` | Access Token으로 계정의 등록 기기 목록을 조회한다. 오프라인 기기도 포함하며 `lastSeenAt`과 `revokedAt`을 반환한다. |
| `POST /auth/devices/:deviceId/revoke` | Access Token과 계정 `password`로 해당 계정의 다른 기기 접속을 해제한다. 성공 시 `204`를 반환한다. 현재 기기는 `/auth/logout`으로 로그아웃한다. |
| `POST /snapshots` | `Authorization: Bearer <accessToken>`과 `encryptedPayload`, `iv`, `authTag`를 보낸다. 서버는 Access Token의 기기를 출처로 기록하고 `id`, `createdAt`을 반환한다. |
| `GET /snapshots` | Access Token을 사용해 계정의 스냅샷을 최신순으로 최대 10개 조회한다. 응답은 `snapshots`, `nextCursor`를 포함한다. 다음 페이지는 `?before=<nextCursor>`로 조회한다. |
| `GET /snapshots/history` | 계정의 보관 중인 스냅샷 최대 20개의 `id`, `sourceDeviceId`, `createdAt`을 반환한다. |
| `GET /snapshots/:id` | 지정한 스냅샷의 식별자와 암호화 봉투를 반환한다. 계정에서 해당 백업을 조회할 수 없으면 `404`를 반환한다. |

Access Token은 15분, Refresh Token은 발급 또는 갱신 시점부터 30일 동안 유효하다. 기기마다 최신 Refresh Token의 SHA-256 해시 하나를 저장한다. 기존 Refresh Token은 갱신이나 재로그인 시 교체된다. 기기 바인딩은 토큰, 요청 및 DB 세션의 기기 ID와 계정 소유권을 확인해 적용한다. 공개키는 기기 등록 정보로 저장한다.

두 토큰은 같은 서버 세션 ID에 묶인다. 갱신은 세션 ID를 유지하며 비밀번호로 다시 로그인하면 새 세션 ID를 만든다. 로그아웃, 재로그인, 기기 접속 해제 후 종료된 세션의 토큰은 만료 전에도 사용할 수 없다. 서버는 해당 인스턴스에서 종료된 세션의 Socket.IO 연결을 끊는다. 접속을 해제한 기기의 기존 등록 ID는 재사용할 수 없으며 해당 기기가 만든 백업은 보존된다. [OWASP 세션 관리](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)

기존 DB에는 서버 시작 시 필요한 열이 자동 추가된다. 이전 토큰으로 로그인 중이던 사용자는 업데이트 후 비밀번호로 한 번 다시 로그인해야 한다.

인증 요청의 입력 검증에 실패하면 `400`과 `{ "error": "invalid_request", "message": "비밀번호는 12자 이상이어야 합니다." }`처럼 구체적인 오류 메시지를 반환한다.

## 실시간 동기화

Socket.IO 클라이언트는 `/sync` 네임스페이스에 `auth: { token: accessToken }`으로 연결한다. 전송 경로는 기본값인 `/socket.io/`를 사용한다. 서버가 토큰에서 사용자와 기기를 확인해 `user_${userId}` 룸을 선택한다. 연결이 만료되면 갱신으로 발급받은 Access Token으로 다시 연결한다. 이벤트 타입은 `shared/realtime`에서 가져올 수 있다.

| 이벤트 | 동작 |
| --- | --- |
| `devices:presence` | 첫 연결과 연결·종료 시 해당 계정의 온라인 기기 목록을 전달한다. 같은 기기의 여러 연결은 한 항목으로 표시한다. 항목에는 `deviceId`, `deviceName`, `osType`이 있다. |
| `snapshot:push` | `encryptedPayload`, `iv`, `authTag` 봉투를 전송한다. 확인 응답의 `data`에는 `id`, `sourceDeviceId`, `createdAt`이 있다. HTTP와 소켓 모두 계정별 최근 20개만 보관하며, 보관 중인 동일 기기의 같은 암호문은 재시도 시 기존 저장 결과를 반환한다. |
| `snapshot:available` | 저장이 커밋된 뒤 같은 계정의 다른 기기에 `id`, `sourceDeviceId`, `createdAt`을 전달한다. |
| `snapshot:pull_latest` | 데이터 인자 없이 확인 콜백을 전달한다. 응답의 `data`에는 가장 최근 스냅샷의 암호화 봉투와 식별자가 있으며, 저장된 항목이 없으면 `null`이다. |

확인 응답은 `{ ok: true, data }` 또는 `{ ok: false, error }` 형식이다. 확인 콜백을 전달하지 않은 요청에서 오류가 발생하면 요청 소켓에 `sync:error`를 보낸다. 온라인 목록과 알림은 기본 Socket.IO 어댑터를 쓰는 단일 서버 인스턴스 범위에서 관리한다. [Socket.IO 룸](https://socket.io/docs/v4/rooms/)

## 클라이언트 암호화

클라이언트는 `shared/crypto`의 `encryptWorkspaceSnapshot(snapshot, masterPassphrase)`를 호출하고 반환된 봉투를 전송한다. 수신 기기는 조회 응답에서 `encryptedPayload`, `iv`, `authTag`를 꺼내 `decryptWorkspaceSnapshot(envelope, masterPassphrase)`에 전달한다. 계정 비밀번호는 로그인에 사용하며 마스터 패스프레이즈는 각 기기에서만 입력한다.

클라이언트는 `shared/path-normalizer`의 `PathNormalizer`로 `terminals[].portableCwd`와 `editors[].projects[].portablePath`를 변환한다. `$UNMAPPED/` 결과는 원본 경로가 포함된 로컬 진단용 값이다. `tabs[].url`의 웹 주소는 HTTP 또는 HTTPS 형식을 사용하며, 로컬 파일 주소는 `file:$ROOT_WORK/notes.md`처럼 직렬화한다. URL 파라미터나 `lastCommand`에 포함된 경로도 수집 단계에서 Portable Path로 변환한다. 명령을 안전하게 변환할 수 없으면 `lastCommand`를 `null`로 기록한다. 복호화 함수는 새 `WorkspaceSnapshot`과 이전 스냅샷 구조를 모두 읽는다.

버전 1 봉투의 세 값은 패딩 없는 Base64URL이다. `encryptedPayload`는 버전 1바이트, 무작위 솔트 16바이트, 암호문 순서로 구성된다. 기기는 스냅샷마다 PBKDF2-HMAC-SHA-256을 600,000회 반복해 AES-256 키를 파생시키고, 12바이트 논스와 16바이트 인증 태그로 AES-GCM을 적용한다. 버전과 솔트는 인증 데이터에 포함한다. 스냅샷 JSON은 UTF-8 기준 최대 1 MiB다. [Node.js Web Crypto API](https://nodejs.org/api/webcrypto.html)

`npm run typecheck`, `npm run build`, `npm test`로 검증한다. 통합 테스트는 PGlite의 임베디드 PostgreSQL에 DDL을 적용하고 로컬 HTTP 및 Socket.IO 연결로 검증한다.
