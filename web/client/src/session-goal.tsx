import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Pause, Pencil, Play, Target, Trash2, X } from 'lucide-react';
import { duration, validTime } from './timing';
import './session-goal.css';

type Goal = { objective: string; status: string; createdAt: number; timeUsedSeconds: number };
type Action = 'pause' | 'resume' | 'edit' | 'clear';
type Mode = 'details' | 'edit' | 'clear';
type Props = {
  url: string;
  api: (url: string, options?: RequestInit) => Promise<{ goal: Goal | null }>;
  connected: boolean;
  revision: number;
  capabilities: { update: boolean; clear: boolean };
  reportError: (message: string) => void;
};

const statuses: Record<string, string> = {
  active: '进行中', paused: '已暂停', complete: '已完成',
  blocked: '受阻', usageLimited: '用量受限', budgetLimited: '预算已用尽',
};

export function SessionGoal({ url, api, connected, revision, capabilities, reportError }: Props) {
  const [goal, setGoal] = useState<Goal | null>(null);
  const [synced, setSynced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<Mode>('details');
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const expected = useRef<Goal | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (!connected || busy) return;
    const request = new AbortController();
    api(url, { signal: request.signal }).then(result => {
      if (request.signal.aborted) return;
      setGoal(result.goal);
      setSynced(true);
    }).catch(() => {
      if (!request.signal.aborted) setSynced(false);
    });
    return () => request.abort();
  }, [url, api, connected, revision, busy]);

  if (!goal) return null;
  const enabled = connected && synced && !busy;
  const state = connected && synced ? statuses[goal.status] ?? '状态未知' : '待同步';
  const used = validTime(goal.timeUsedSeconds) ? duration(goal.timeUsedSeconds * 1000) : '—';
  const canResume = ['paused', 'blocked', 'usageLimited'].includes(goal.status);
  const pauseOrResume = goal.status === 'active' ? { action: 'pause' as const, label: '暂停目标', Icon: Pause }
    : canResume ? { action: 'resume' as const, label: '恢复目标', Icon: Play } : null;

  function open(next: Mode) {
    if (!goal) return;
    expected.current = goal;
    if (next === 'edit') setDraft(goal.objective);
    setMode(next);
    setError('');
    if (!dialog.current?.open) dialog.current?.showModal();
  }

  async function mutate(action: Action, snapshot = goal) {
    if (!enabled || !snapshot) return;
    setBusy(true);
    setError('');
    const { createdAt, objective, status } = snapshot;
    try {
      const result = await api(url, {
        method: 'PATCH',
        body: JSON.stringify({ action, expected: { createdAt, objective, status }, ...(action === 'edit' ? { objective: draft } : {}) }),
      });
      setGoal(result.goal);
      if (action === 'edit' || action === 'clear') dialog.current?.close();
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : '目标操作失败，请重试';
      if (dialog.current?.open) setError(message);
      else reportError(message);
    } finally {
      setBusy(false);
    }
  }

  function actions(compact: boolean) {
    return <>
      {capabilities.update && pauseOrResume && <button type="button" disabled={!enabled} aria-label={pauseOrResume.label}
        title={pauseOrResume.label} onClick={() => void mutate(pauseOrResume.action)}>
        <pauseOrResume.Icon size={16}/>{!compact && pauseOrResume.label}
      </button>}
      {capabilities.update && <button type="button" disabled={!enabled} aria-label="编辑目标" title="编辑目标" onClick={() => open('edit')}>
        <Pencil size={16}/>{!compact && '编辑目标'}
      </button>}
      {capabilities.clear && <button type="button" disabled={!enabled} aria-label="终止目标" title="终止目标" onClick={() => open('clear')}>
        <Trash2 size={16}/>{!compact && '终止目标'}
      </button>}
    </>;
  }

  return <div className="session-goal">
    <button type="button" className="session-goal-trigger" aria-label={`目标详情，${state}，累计 ${used}`} aria-haspopup="dialog" onClick={() => open('details')}>
      <Target size={16} aria-hidden="true"/><strong>目标 · {state}</strong><span className="session-goal-objective">{goal.objective}</span>
      <span className="session-goal-time">{used}</span><ChevronDown size={15}/>
    </button>
    <div className="session-goal-shortcuts">{actions(true)}</div>
    <dialog ref={dialog} className="session-goal-dialog" aria-labelledby="session-goal-title">
      <header><h2 id="session-goal-title">{mode === 'edit' ? '编辑目标' : mode === 'clear' ? '终止目标' : '目标详情'}</h2>
        <button type="button" className="icon-button" aria-label="关闭目标详情" onClick={() => dialog.current?.close()}><X size={18}/></button>
      </header>
      {mode === 'details' && <>
        <p className="session-goal-time">{state} · 累计用时 {used}</p>
        <p className="session-goal-description">{goal.objective}</p>
        <div className="session-goal-actions">{actions(false)}</div>
      </>}
      {mode === 'edit' && <textarea aria-label="目标内容" rows={5} value={draft} onChange={event => setDraft(event.target.value)}/>}
      {mode === 'clear' && <p>终止后将从会话中移除此目标，无法恢复。</p>}
      {error && <p role="alert">{error}</p>}
      {mode !== 'details' && <div className="session-goal-actions">
        <button type="button" onClick={() => open('details')}>返回</button>
        <button type="button" className="primary" disabled={!enabled || (mode === 'edit' && !draft.trim())}
          onClick={() => void mutate(mode, expected.current)}>{mode === 'edit' ? '保存' : '确认终止'}</button>
      </div>}
    </dialog>
  </div>;
}
