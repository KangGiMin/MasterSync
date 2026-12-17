import { useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpFromLine,
  Check,
  CircleAlert,
  CodeXml,
  GitBranch,
  Globe2,
  Monitor,
  Settings2,
  Terminal,
  X,
} from "lucide-react";
import type {
  DesktopState,
  SyncPreferences,
  WorkspaceApi,
} from "../desktop/api.js";
import { SettingsModal } from "./SettingsModal.js";
import { BackupHistoryModal } from "./BackupHistoryModal.js";

declare global {
  interface Window {
    workspace?: WorkspaceApi;
  }
}

const statuses = {
  online: {
    title: "연결됨",
    badge: "bg-emerald-400/10 text-emerald-300",
    dot: "bg-emerald-400",
  },
  connecting: {
    title: "연결 중",
    badge: "bg-amber-400/10 text-amber-200",
    dot: "bg-amber-400",
  },
  offline: {
    title: "오프라인",
    badge: "bg-[#322b41] text-[#ded2ed]",
    dot: "bg-[#998cae]",
  },
  "signed-out": {
    title: "로그인 필요",
    badge: "bg-[#322b41] text-[#ded2ed]",
    dot: "bg-[#998cae]",
  },
} as const;

const choices = [
  { key: "tabs", title: "브라우저 탭", Icon: Globe2 },
  { key: "terminals", title: "터미널 경로", Icon: Terminal },
  { key: "editors", title: "VS Code", Icon: CodeXml },
  { key: "gitWip", title: "Git WIP 자동 백업", Icon: GitBranch },
] as const;
const logColors = {
  info: "bg-[#9684b3]",
  success: "bg-emerald-400",
  warning: "bg-amber-400",
  error: "bg-rose-400",
};
const timeOf = (value: string) =>
  new Intl.DateTimeFormat("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));

function Header({
  onSettings,
  onHide,
}: {
  onSettings?: () => void;
  onHide?: () => void;
}) {
  return (
    <header className="titlebar flex h-[49px] shrink-0 items-center justify-between border-b border-[#2c263a] px-4">
      <div className="flex items-center gap-2.5">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg border border-[#7f64bc]/40 bg-[#35264c] text-[#c5afff]">
          <ArrowLeftRight size={15} aria-hidden="true" />
        </span>
        <h1 className="text-[13px] font-semibold tracking-[.01em]">
          Workspace Sync
        </h1>
      </div>
      <div className="flex items-center gap-0.5">
        <button
          className="icon-button"
          onClick={onSettings}
          disabled={!onSettings}
          aria-label="설정"
          title="설정"
        >
          <Settings2 size={16} />
        </button>
        <button
          className="icon-button"
          onClick={onHide}
          disabled={!onHide}
          aria-label="창 닫기"
          title="창 닫기"
        >
          <X size={17} />
        </button>
      </div>
    </header>
  );
}

function Dashboard({ api }: { api: WorkspaceApi }) {
  const [state, setState] = useState<DesktopState>();
  const [bootError, setBootError] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [preferenceError, setPreferenceError] = useState<string>();
  useEffect(() => {
    const unsubscribe = api.subscribe(setState);
    let active = true;
    void api
      .getState()
      .then((initial) => {
        if (active) setState((current) => current ?? initial);
      })
      .catch(() => {
        if (active) setBootError(true);
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [api]);

  if (!state)
    return (
      <div className="app-surface flex h-full flex-col">
        <Header
          onHide={() => {
            void api.hide();
          }}
        />
        <p className="px-5 pt-6 text-sm text-[#a79db9]" role="status">
          {bootError
            ? "에이전트 상태를 읽지 못했습니다."
            : "에이전트에 연결 중…"}
        </p>
      </div>
    );

  const status = statuses[state.connection];
  const busy = !!state.operation.kind;
  const ready =
    state.connection === "online" && state.settings.passphraseConfigured;
  const canBackup = state.connection !== "signed-out" && state.settings.passphraseConfigured;
  const act = (kind: "push" | "pull") => {
    if (kind === "push" ? canBackup : ready) void api[kind]();
    else setSettingsOpen(true);
  };
  async function toggle(key: keyof SyncPreferences, enabled: boolean) {
    setPreferenceError(undefined);
    const result = await api.setPreference(key, enabled);
    if (!result.ok) setPreferenceError(result.message);
  }

  return (
    <div className="app-surface flex h-full flex-col">
      <Header
        onSettings={() => setSettingsOpen(true)}
        onHide={() => {
          void api.hide();
        }}
      />
      <main className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-[18px] pb-3 pt-3.5">
        <section className="panel shrink-0 p-3" aria-label="기기 상태">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#5c467b]/60 bg-[#2b213d] text-[#c1a8fa]">
                <Monitor size={17} />
              </span>
              <div className="min-w-0">
                <p className="text-[10px] font-medium text-[#a79bb9]">
                  이 기기
                </p>
                <p
                  className="truncate text-[14px] font-semibold leading-[19px]"
                  title={state.settings.deviceName}
                >
                  {state.settings.deviceName}
                </p>
              </div>
            </div>
            <span
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-1 text-[10px] font-semibold ${status.badge}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${status.dot}`} />
              {status.title}
            </span>
          </div>
          <div className="mt-2.5 flex items-start gap-2 border-t border-[#2d273f] pt-2.5">
            <p className="shrink-0 pt-0.5 text-[11px] text-[#a99dbb]">
              온라인 기기
            </p>
            <div
              className="flex max-h-10 min-w-0 flex-wrap gap-1 overflow-auto"
              aria-live="polite"
            >
              {state.onlineDevices.length ? (
                state.onlineDevices.map((device) => (
                  <span
                    key={device.deviceId}
                    title={device.deviceName}
                    className="inline-flex max-w-[150px] items-center gap-1.5 rounded-md bg-[#272036] px-2 py-0.5 text-[10px] text-[#ddd0f4]"
                  >
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                    <span className="truncate">{device.deviceName}</span>
                  </span>
                ))
              ) : (
                <span className="pt-0.5 text-[11px] text-[#837893]">
                  연결된 다른 기기 없음
                </span>
              )}
            </div>
          </div>
        </section>

        <section className="grid shrink-0 gap-2" aria-label="동기화 실행">
          <button
            className="action primary"
            disabled={busy}
            onClick={() => act("push")}
          >
            <ArrowUpFromLine size={17} className="shrink-0" />
            <span className="flex-1">현재 환경 즉시 동기화</span>
            <span className="text-[10px] font-bold opacity-75">Push</span>
          </button>
          <button
            className="action secondary"
            disabled={busy}
            onClick={() => act("pull")}
          >
            <ArrowDownToLine size={17} className="shrink-0 text-[#bda5fe]" />
            <span className="flex-1">최근 환경 불러오기</span>
            <span className="text-[10px] text-[#b4a2cb]">Pull</span>
          </button>
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <button type="button" className="text-[#bda9df] hover:text-[#e9dbff] disabled:opacity-50" disabled={!ready || busy}
              onClick={() => setHistoryOpen(true)}>백업 기록</button>
            {state.pendingBackups > 0 && <div className="flex items-center gap-2">
              <span className="text-amber-200" role="status">전송 대기 {state.pendingBackups}개</span>
              <button type="button" className="text-[#bda9df] hover:text-[#e9dbff] disabled:opacity-50" disabled={state.connection !== "online"}
                onClick={() => void api.retryBackups()}>다시 보내기</button>
            </div>}
          </div>
          {!ready && (
            <button
              onClick={() => setSettingsOpen(true)}
              className="justify-self-start px-0.5 text-left text-[11px] text-[#bda9df] hover:text-[#e9dbff]"
            >
              {state.connection === "signed-out"
                ? "로그인 설정 열기"
                : !state.settings.passphraseConfigured
                  ? "마스터 패스프레이즈 설정"
                  : "서버 연결 설정 확인"}
            </button>
          )}
        </section>

        <section
          className="panel shrink-0 px-3 py-2.5"
          aria-labelledby="items-title"
        >
          <h2
            id="items-title"
            className="text-[12px] font-semibold text-[#eee7fb]"
          >
            동기화 항목
          </h2>
          <div className="mt-1 grid grid-cols-2 gap-x-2">
            {choices.map(({ key, title, Icon }) => (
              <label key={key} className="check-option">
                <input
                  type="checkbox"
                  className="peer sr-only"
                  checked={state.settings.preferences[key]}
                  onChange={(event) => {
                    void toggle(key, event.target.checked);
                  }}
                />
                <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded border border-[#615474] text-transparent peer-checked:border-[#a589f6] peer-checked:bg-[#a589f6] peer-checked:text-[#221638] peer-focus-visible:ring-2 peer-focus-visible:ring-[#bd9eff] peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-[#191625]">
                  <Check size={12} strokeWidth={3} />
                </span>
                <Icon
                  size={13}
                  className="shrink-0 text-[#a394bd]"
                  aria-hidden="true"
                />
                <span>{title}</span>
              </label>
            ))}
          </div>
          {preferenceError && (
            <p className="text-[11px] text-rose-300" role="alert">
              {preferenceError}
            </p>
          )}
        </section>

        <section
          className="flex min-h-[100px] flex-1 flex-col px-0.5"
          aria-labelledby="activity-title"
        >
          <div className="mb-1.5 flex items-baseline justify-between gap-2">
            <h2 id="activity-title" className="text-[12px] font-semibold">
              진행 상태
            </h2>
            <span className="truncate text-[11px] text-[#ac9fc1]" role="status">
              {state.operation.phase}{" "}
              <span className="ml-1 tabular-nums">
                {state.operation.progress}%
              </span>
            </span>
          </div>
          <progress
            className="progress-track shrink-0"
            aria-label="복원 및 동기화 진행률"
            value={state.operation.progress}
            max={100}
          />
          <div
            className="mt-2 min-h-0 flex-1 overflow-auto rounded-lg border border-[#2b253a] bg-[#15121e] px-2.5 py-1.5"
            aria-label="알림 로그"
            aria-live="polite"
          >
            {state.logs.length ? (
              <ul className="space-y-1.5">
                {state.logs.map((log) => (
                  <li
                    className="flex gap-1.5 text-[10.5px] leading-[15px]"
                    key={log.id}
                  >
                    <span
                      className={`mt-[4px] h-1.5 w-1.5 shrink-0 rounded-full ${logColors[log.level]}`}
                    />
                    <span className="min-w-0 flex-1 break-words text-[#ddd1ed]">
                      {log.message}
                    </span>
                    <time
                      className="shrink-0 tabular-nums text-[#837794]"
                      dateTime={log.at}
                    >
                      {timeOf(log.at)}
                    </time>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="flex items-center gap-1.5 text-[10.5px] text-[#9b8eaf]">
                <CircleAlert size={12} />
                표시할 알림이 없습니다.
              </p>
            )}
          </div>
        </section>
      </main>
      {settingsOpen && (
        <SettingsModal
          api={api}
          settings={state.settings}
          connected={state.connection !== "signed-out"}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {historyOpen && <BackupHistoryModal api={api} state={state} onClose={() => setHistoryOpen(false)} />}
    </div>
  );
}

const mount = document.querySelector("#root")!;
const fallback: ReactNode = (
  <div className="app-surface h-full">
    <Header />
    <p className="p-5 text-sm text-[#a79db9]">
      Workspace Sync 데스크톱 앱에서 실행하세요.
    </p>
  </div>
);
createRoot(mount).render(
  window.workspace ? <Dashboard api={window.workspace} /> : fallback,
);
