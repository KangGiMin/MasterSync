import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { SnapshotNotice } from 'shared/realtime';
import type { DesktopState, WorkspaceApi } from '../desktop/api.js';

const timestamp = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium', timeStyle: 'medium' });

interface Props {
  api: WorkspaceApi;
  state: DesktopState;
  onClose(): void;
}

export function BackupHistoryModal({ api, state, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [snapshots, setSnapshots] = useState<SnapshotNotice[]>();
  const [message, setMessage] = useState<string>();
  const [activeId, setActiveId] = useState<string>();
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    let current = true;
    void api.backupHistory().then((result) => {
      if (!current) return;
      if (result.ok) setSnapshots(result.snapshots);
      else setMessage(result.message);
    }).catch(() => { if (current) setMessage('백업 기록을 불러오지 못했습니다.'); });
    return () => { current = false; };
  }, [api, revision]);

  async function restore(id: string) {
    setActiveId(id);
    setMessage(undefined);
    try {
      const result = await api.pull(id);
      if (result.ok) onClose();
      else setMessage(result.message);
    } catch { setMessage('선택한 백업을 복원하지 못했습니다.'); }
    finally { setActiveId(undefined); }
  }

  return (
    <dialog ref={dialog} className="settings-dialog p-4" aria-labelledby="backup-history-title" onCancel={(event) => {
      event.preventDefault();
      if (!activeId) onClose();
    }}>
      <header className="mb-3 flex items-center justify-between">
        <h2 id="backup-history-title" className="text-sm font-semibold">백업 기록</h2>
        <button type="button" className="icon-button" aria-label="백업 기록 닫기" disabled={!!activeId} onClick={onClose}><X size={15} /></button>
      </header>
      {message && <p role="alert" className="mb-2 break-words text-xs text-rose-200">{message}</p>}
      {!snapshots && !message && <p role="status" className="text-xs text-[#b4a2cb]">백업 기록을 불러오는 중…</p>}
      {snapshots?.length === 0 && <p className="text-xs text-[#b4a2cb]">저장된 백업이 없습니다.</p>}
      {!!snapshots?.length && (
        <ul className="max-h-[370px] space-y-1.5 overflow-auto" aria-label="저장된 백업">
          {snapshots.map(({ id, sourceDeviceId, createdAt }) => {
            const device = sourceDeviceId === state.settings.deviceId ? state.settings.deviceName :
              state.onlineDevices.find(({ deviceId }) => deviceId === sourceDeviceId)?.deviceName ?? `기기 ${sourceDeviceId.slice(0, 8)}`;
            return <li key={id} className="flex items-center justify-between gap-2 rounded-md bg-[#282138] p-2">
              <div className="min-w-0 text-[11px]">
                <time dateTime={createdAt}>{timestamp.format(new Date(createdAt))}</time>
                <p className="truncate text-[#ad9fba]" title={device}>{device}</p>
              </div>
              <button type="button" className="secondary rounded px-2 py-1 text-[11px]" disabled={!!activeId || !!state.operation.kind}
                onClick={() => void restore(id)}>{activeId === id ? '복원 중…' : '복원'}</button>
            </li>;
          })}
        </ul>
      )}
      {message && <button type="button" className="mt-2 text-xs text-[#c5adf4]" onClick={() => {
        setMessage(undefined);
        setSnapshots(undefined);
        setRevision(revision + 1);
      }}>기록 새로고침</button>}
    </dialog>
  );
}
