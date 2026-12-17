import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronDown, Copy, FolderOpen, Plus, Trash2, X } from 'lucide-react';
import { ACCOUNT_PASSWORD_MAX_LENGTH, REGISTRATION_PASSWORD_MIN_LENGTH, type RegisteredDevice } from 'shared/auth';
import type { ActionResult, SettingsView, WorkspaceApi } from '../desktop/api.js';

interface Props {
  api: WorkspaceApi;
  settings: SettingsView;
  connected: boolean;
  onClose(): void;
}

export function SettingsModal({ api, settings, connected, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(settings.deviceName);
  const [roots, setRoots] = useState<Record<string, string>>({ WORK: '', PERSONAL: '', ...settings.workspaceRoots });
  const [alias, setAlias] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [url, setUrl] = useState(settings.serverUrl);
  const [email, setEmail] = useState(settings.email ?? '');
  const [password, setPassword] = useState('');
  const [devices, setDevices] = useState<RegisteredDevice[]>();
  const [targetDevice, setTargetDevice] = useState<RegisteredDevice>();
  const [confirmationPassword, setConfirmationPassword] = useState('');
  const [pending, setPending] = useState<string>();
  const [notice, setNotice] = useState<{ message: string; error?: boolean }>();

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    if (connected) return;
    setDevices(undefined);
    setTargetDevice(undefined);
    setConfirmationPassword('');
  }, [connected]);

  async function action(key: string, operation: () => Promise<ActionResult>, success: () => void) {
    setPending(key);
    setNotice(undefined);
    try {
      const result = await operation();
      if (result.ok) success();
      else setNotice({ message: result.message, error: true });
    } catch { setNotice({ message: '작업을 완료하지 못했습니다.', error: true }); }
    finally { setPending(undefined); }
  }

  function addAlias() {
    const next = alias.trim().replace(/^\$ROOT_/iu, '').toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{0,31}$/u.test(next) || Object.hasOwn(roots, next)) {
      setNotice({ message: '사용 중인 별칭과 다른 영문·숫자·밑줄 별칭을 입력하세요.', error: true });
      return;
    }
    setRoots({ ...roots, [next]: '' });
    setAlias('');
    setNotice(undefined);
  }

  async function chooseFolder(key: string) {
    setPending('folder');
    try {
      const folder = await api.pickFolder();
      if (folder) setRoots((current) => ({ ...current, [key]: folder }));
    } catch { setNotice({ message: '폴더 선택 창을 열지 못했습니다.', error: true }); }
    finally { setPending(undefined); }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void action('save', () => api.saveSettings({
      deviceName: name,
      workspaceRoots: Object.fromEntries(Object.entries(roots).filter(([, directory]) => directory)),
      ...(passphrase ? { passphrase } : {}),
    }), onClose);
  }

  function signIn(register: boolean) {
    void action('account', () => api.signIn({ serverUrl: url, email, password, deviceName: name, register }), () => {
      setPassword('');
      setName(name.trim());
      setNotice({ message: '계정을 연결했습니다.' });
    });
  }

  function loadDevices() {
    void action('devices', async () => {
      const result = await api.registeredDevices();
      if (result.ok) setDevices(result.devices);
      return result;
    }, () => {});
  }

  function revoke(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!targetDevice) return;
    const { deviceId } = targetDevice;
    const password = confirmationPassword;
    setConfirmationPassword('');
    void action('revoke', () => api.revokeDevice({ deviceId, password }), () => {
      setTargetDevice(undefined);
      const revokedAt = new Date().toISOString();
      setDevices((current) => current?.map((device) => device.deviceId === deviceId ? { ...device, revokedAt } : device));
      setNotice({ message: '선택한 기기의 접속을 해제했습니다.' });
    });
  }

  return <dialog ref={dialog} className="settings-dialog" aria-labelledby="settings-title" onCancel={(event) => {
    event.preventDefault();
    if (!pending) onClose();
  }}>
    <div className="flex max-h-[calc(100vh-26px)] flex-col">
      <header className="flex items-center justify-between border-b border-[#362d49] px-4 py-2.5">
        <h2 id="settings-title" className="text-sm font-semibold">설정</h2>
        <button type="button" className="icon-button" disabled={!!pending} onClick={onClose} aria-label="설정 닫기"><X size={16} /></button>
      </header>
      {notice && <p role={notice.error ? 'alert' : 'status'} className={`mx-4 mt-3 shrink-0 break-words rounded-lg border px-2.5 py-2 text-[11px] ${notice.error ? 'border-rose-400/30 bg-rose-400/10 text-rose-200' : 'border-emerald-400/30 bg-emerald-400/10 text-emerald-200'}`}>{notice.message}</p>}
      <div className="overflow-y-auto p-4">
        <form id="desktop-settings-form" onSubmit={save} className="space-y-3.5">
          <label className="block space-y-1 text-[11px] text-[#d2c4e8]">
            기기 이름
            <input className="input" value={name} onChange={(event) => setName(event.target.value)} required maxLength={128} disabled={!!settings.deviceId || !!pending} />
          </label>

          <fieldset className="space-y-2" disabled={!!pending}>
            <legend className="mb-1.5 text-[12px] font-semibold">워크스페이스 폴더 매핑</legend>
            {Object.entries(roots).map(([key, directory]) => <div key={key} className="flex items-center gap-1.5 rounded-lg border border-[#352d47] bg-[#161220] p-1.5">
              <div className="min-w-0 flex-1 pl-1">
                <p className="truncate font-mono text-[10px] font-semibold text-[#d9c5ff]">$ROOT_{key}</p>
                <p className="truncate text-[10px] text-[#aa9aba]" title={directory}>{directory || '폴더 미지정'}</p>
              </div>
              <button className="small-button" type="button" onClick={() => { void chooseFolder(key); }} aria-label={`$ROOT_${key} 폴더 선택`}>
                <FolderOpen size={13} /> 선택
              </button>
              <button className="icon-button !h-7 !w-6" type="button" onClick={() => setRoots((current) => {
                const next = { ...current }; delete next[key]; return next;
              })} aria-label={`$ROOT_${key} 제거`}><Trash2 size={12} /></button>
            </div>)}
            <div className="flex gap-1.5">
              <input className="input" value={alias} onChange={(event) => setAlias(event.target.value)} placeholder="예: CLIENT" aria-label="새 별칭"
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addAlias(); } }} maxLength={32} />
              <button className="small-button" type="button" onClick={addAlias} disabled={!alias.trim()}><Plus size={13} /> 별칭 추가</button>
            </div>
          </fieldset>

          <label className="block space-y-1 text-[11px] text-[#d2c4e8]">
            마스터 패스프레이즈
            <input className="input" type="password" autoComplete="new-password" value={passphrase} maxLength={1024}
              onChange={(event) => setPassphrase(event.target.value)} disabled={!!pending}
              placeholder={settings.passphraseConfigured ? '설정됨 · 변경할 때만 입력' : '모든 기기에서 같은 패스프레이즈 입력'} />
          </label>
        </form>

        <section className="mt-4 border-t border-[#362d49] pt-3" aria-labelledby="account-title">
          <div className="mb-2 flex items-center justify-between gap-2"><h3 id="account-title" className="text-xs font-semibold">서버 계정</h3>
            {connected && <button type="button" className="small-button" disabled={!!pending} onClick={() => {
              void action('account', () => api.signOut(), () => setNotice({ message: '로그아웃했습니다.' }));
            }}>로그아웃</button>}
          </div>
          {connected ? <p className="truncate text-[11px] text-[#baadcd]">{settings.email} · {settings.serverUrl}</p> :
            <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); signIn(false); }}>
              <label className="block space-y-1 text-[11px] text-[#d2c4e8]">서버 주소
                <input className="input" type="url" value={url} required disabled={!!pending} onChange={(event) => setUrl(event.target.value)} />
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="block space-y-1 text-[11px] text-[#d2c4e8]">이메일
                  <input className="input" type="email" autoComplete="username" value={email} required disabled={!!pending} onChange={(event) => setEmail(event.target.value)} />
                </label>
                <label className="block space-y-1 text-[11px] text-[#d2c4e8]">계정 비밀번호
                  <input className="input" type="password" autoComplete="current-password" value={password} maxLength={ACCOUNT_PASSWORD_MAX_LENGTH} required disabled={!!pending}
                    placeholder={`가입 시 ${REGISTRATION_PASSWORD_MIN_LENGTH}자 이상`} onChange={(event) => setPassword(event.target.value)} />
                </label>
              </div>
              <div className="flex gap-2">
                <button className="small-button" type="submit" disabled={!!pending}>{pending === 'account' ? '처리 중…' : '로그인'}</button>
                <button className="small-button" type="button" disabled={!!pending || !email || !password} onClick={() => signIn(true)}>계정 만들기</button>
              </div>
            </form>}
          {connected && <details className="mt-3 space-y-2 text-[11px]" onToggle={(event) => {
            if (event.currentTarget.open && !pending) loadDevices();
          }}>
            <summary className="cursor-pointer text-[#d4c2ef]">등록 기기 관리</summary>
            {pending === 'devices' && <p role="status" className="text-[#baadcd]">등록 기기를 불러오는 중…</p>}
            {devices?.length === 0 && <p className="text-[#baadcd]">등록된 기기가 없습니다.</p>}
            {devices && <ul className="space-y-1.5">
              {devices.map((device) => <li key={device.deviceId} className="flex items-center justify-between gap-2 rounded-lg border border-[#352d47] p-2">
                <div className="min-w-0">
                  <p className="truncate font-semibold" title={device.deviceName}>{device.deviceName}</p>
                  <p className="text-[10px] text-[#baadcd]">{device.osType === 'win32' ? 'Windows' : 'macOS'} · 최근 인증 {new Date(device.lastSeenAt).toLocaleString('ko-KR')}</p>
                </div>
                {device.deviceId === settings.deviceId ? <span className="shrink-0 text-[#baadcd]">이 기기</span>
                  : device.revokedAt ? <span className="shrink-0 text-[#baadcd]">접속 해제됨</span>
                    : <button className="small-button shrink-0" type="button" disabled={!!pending} onClick={() => {
                      setTargetDevice(device);
                      setConfirmationPassword('');
                    }}>접속 해제</button>}
              </li>)}
            </ul>}
            {targetDevice && <form className="space-y-2 rounded-lg border border-rose-400/30 p-2" onSubmit={revoke}>
              <label className="block space-y-1">{targetDevice.deviceName}의 접속을 해제하려면 계정 비밀번호를 입력하세요.
                <input className="input" type="password" autoComplete="current-password" value={confirmationPassword}
                  required maxLength={ACCOUNT_PASSWORD_MAX_LENGTH} disabled={!!pending} onChange={(event) => setConfirmationPassword(event.target.value)} />
              </label>
              <div className="flex gap-2">
                <button className="small-button !border-rose-400/50 !text-rose-200" type="submit" disabled={!!pending || !confirmationPassword}>접속 해제 확인</button>
                <button className="small-button" type="button" disabled={!!pending} onClick={() => {
                  setTargetDevice(undefined);
                  setConfirmationPassword('');
                }}>취소</button>
              </div>
            </form>}
            <button className="small-button" type="button" disabled={!!pending} onClick={loadDevices}>기기 목록 새로고침</button>
          </details>}
        </section>

        <details className="mt-3 border-t border-[#362d49] pt-3 text-[11px]">
          <summary className="flex cursor-pointer list-none items-center gap-1 text-[#d4c2ef]"><ChevronDown size={13} /> 브라우저 확장 연결</summary>
          <p className="mb-2 mt-1.5 text-[#a99bbc]">토큰을 복사해 Workspace Sync 브라우저 확장 설정에 붙여 넣으세요.</p>
          <button className="small-button" type="button" disabled={!!pending} onClick={() => {
            void action('copy', () => api.copyBridgeToken(), () => setNotice({ message: '로컬 확장 연결 토큰을 복사했습니다.' }));
          }}><Copy size={12} /> 토큰 복사</button>
        </details>
      </div>
      <footer className="flex shrink-0 justify-end gap-2 border-t border-[#362d49] p-3">
        <button className="small-button" type="button" onClick={onClose} disabled={!!pending}>닫기</button>
        <button className="small-button !border-[#a589f6] !bg-[#a589f6] !text-[#1b102c] hover:!bg-[#ba9efa]" type="submit" form="desktop-settings-form" disabled={!!pending}>
          {pending === 'save' ? '저장 중…' : '로컬 설정 저장'}
        </button>
      </footer>
    </div>
  </dialog>;
}
