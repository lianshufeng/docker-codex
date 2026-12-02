import React, { useEffect, useId, useRef, useState } from 'react';
import { Activity, Check, ChevronDown, Circle, X } from 'lucide-react';
import './task-status.css';

type ReplyRate = { value: number; unit: 'tokens' | 'characters' };
export type TaskSummary = {
  turnId: string;
  status: string;
  partial?: boolean;
  plan: { step: string; status: string }[];
  model?: { name: string; source: 'request' | 'session'; provider?: string; effort?: string };
  reroute?: { fromModel: string; toModel: string; reason?: unknown };
  tools: { completed: number; running: number; failed: number; skipped: number };
  usage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningOutputTokens: number; totalTokens: number };
  contextWindow?: number;
  rate?: ReplyRate | null;
  rateRemainingMs?: number;
  lastRate?: ReplyRate;
};

const states: Record<string, string> = { completed: '已完成', failed: '失败', interrupted: '已停止', inProgress: '进行中', unknown: '状态待同步' };
const efforts: Record<string, string> = { none: '关闭思考', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };
const count = new Intl.NumberFormat('zh-CN');
const compactCount = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const emptyTools = { completed: 0, running: 0, failed: 0, skipped: 0 };

export function TaskStatus({ summary, running, connected, waiting }: {
  summary: TaskSummary | null; running: boolean; connected: boolean; waiting: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null), dialog = useRef<HTMLDialogElement>(null);
  const metricsId = useId();
  const [speed, setSpeed] = useState<ReplyRate | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    setSpeed(summary?.rate ?? null);
    if (!summary?.rate) return;
    const timer = window.setTimeout(() => setSpeed(null), summary.rateRemainingMs ?? 4000);
    return () => clearTimeout(timer);
  }, [summary]);
  useEffect(() => {
    if (!expanded) return;
    const dismissOutside = (event: PointerEvent) => {
      const panel = dialog.current;
      if (panel && !panel.matches(':modal') && event.target instanceof Node &&
        !panel.contains(event.target) && !trigger.current?.contains(event.target)) panel.close();
    };
    const dismissWithEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !dialog.current?.matches(':modal')) {
        dialog.current?.close();
        trigger.current?.focus();
      }
    };
    window.addEventListener('pointerdown', dismissOutside);
    window.addEventListener('keydown', dismissWithEscape);
    return () => {
      window.removeEventListener('pointerdown', dismissOutside);
      window.removeEventListener('keydown', dismissWithEscape);
    };
  }, [expanded]);

  const plan = summary?.plan ?? [], done = plan.filter(step => step.status === 'completed').length;
  const tools = summary?.tools ?? emptyTools;
  const toolCount = tools.completed + tools.running + tools.failed + tools.skipped;
  const model = summary?.reroute?.toModel ?? summary?.model?.name;
  const active = running || summary?.status === 'inProgress';
  const status = !connected && active ? '同步中' : active && waiting ? '等待确认' :
    active && tools.running ? '执行工具' : active ? '处理中' : summary ? states[summary.status] ?? summary.status : '暂无任务';
  const progress = active && (!connected || waiting) || summary?.status === 'failed' || summary?.status === 'interrupted' ? status :
    plan.length ? `${done}/${plan.length} 项` : active && toolCount ? `工具 ${toolCount} 次` : summary || active ? status : '待开始';
  const usage = summary?.usage;
  const cache = usage && usage.inputTokens > 0 ? `${Math.round(100 * usage.cachedInputTokens / usage.inputTokens)}%` : undefined;
  const usageLabel = usage ? `${usage.totalTokens < 10000 ? count.format(usage.totalTokens) : compactCount.format(usage.totalTokens).toLowerCase()} Token` : '—';
  const shownSpeed = connected && active && !waiting && !tools.running ? speed : !active ? summary?.lastRate : null;

  function open() {
    const bounds = trigger.current?.getBoundingClientRect(), panel = dialog.current;
    if (!bounds || !panel) return;
    if (panel.open) { panel.close(); return; }
    panel.style.setProperty('--task-bottom', `${window.innerHeight - bounds.top + 8}px`);
    panel.style.setProperty('--task-space', `${Math.max(0, bounds.top - 20)}px`);
    panel.style.setProperty('--task-right', `${Math.max(12, window.innerWidth - bounds.right)}px`);
    if (window.matchMedia('(max-width: 800px)').matches) panel.showModal();
    else panel.show();
    setExpanded(true);
  }

  return <div className="task-status">
    <button ref={trigger} type="button" className="task-status-trigger" aria-label="任务状态" aria-describedby={metricsId} aria-haspopup="dialog" aria-expanded={expanded} onClick={open}>
      <span id={metricsId} className="task-status-summary">
        <span className="task-status-progress"><Activity size={15} aria-hidden="true"/><span className="task-status-progress-label">进度</span> <strong>{progress}</strong></span>
        <span className="task-status-consumption" title={usage ? `${count.format(usage.totalTokens)} Token` : undefined}>本轮 <strong>{usageLabel}</strong></span>
        <span>缓存 <strong>{cache ?? '—'}</strong></span>
      </span>
      <ChevronDown className="task-status-chevron" size={14} aria-hidden="true"/>
    </button>
    <dialog ref={dialog} className="task-status-dialog" aria-label="本轮任务详情" onClick={event => {
      if (event.target === event.currentTarget) event.currentTarget.close();
    }} onClose={() => setExpanded(false)}>
      <section className="task-status-details">
        <header><div><h2>本轮任务</h2><p>{status}{summary?.partial && ' · 部分数据'}</p></div>
          <button type="button" className="icon-button" aria-label="关闭任务详情" onClick={() => dialog.current?.close()}><X size={18}/></button>
        </header>
        <div className="task-status-metrics">
          <div><span>{summary?.reroute ? '执行端报告模型' : summary?.model?.source === 'request' ? '请求模型' : '会话模型'}</span>
            <strong>{model || '暂无数据'}</strong>{summary?.model?.effort && <small>配置思考强度 {efforts[summary.model.effort] || summary.model.effort}</small>}
            {summary?.model?.provider && <small>服务商 {summary.model.provider}</small>}
            {summary?.reroute && <small>由 {summary.reroute.fromModel} 改派{typeof summary.reroute.reason === 'string' && `（${summary.reroute.reason}）`}</small>}</div>
          <div><span>回复速度估算</span><strong>{shownSpeed ? `≈${count.format(shownSpeed.value)} ${shownSpeed.unit === 'tokens' ? 'Token/s' : '字符/s'}` : '暂无数据'}</strong>
            {!active && shownSpeed && <small>最近一次有效采样</small>}</div>
          <div><span>输入缓存占比</span><strong>{cache ?? '暂无数据'}</strong>{usage && usage.inputTokens > 0 && <small>{count.format(usage.cachedInputTokens)} / {count.format(usage.inputTokens)} Token</small>}</div>
        </div>
        {plan.length > 0 && <div className="task-status-plan"><div><strong>计划进度</strong><span>{done} / {plan.length} 项</span></div>
          <progress value={done} max={plan.length} aria-label="计划步骤完成数"/>
          <ol>{plan.map((step, index) => <li key={index}>
            {step.status === 'completed' ? <Check size={15}/> : step.status === 'inProgress' ? <Activity size={15}/> : <Circle size={13}/>}
            <span>{step.step}</span><small>{step.status === 'pending' ? '待办' : states[step.status]}</small>
          </li>)}</ol>
        </div>}
        {toolCount > 0 && <p className="task-status-counts">工具调用 · 已完成 {tools.completed} · 执行中 {tools.running}{tools.failed > 0 && ` · 失败 ${tools.failed}`}{tools.skipped > 0 && ` · 未完成 ${tools.skipped}`}</p>}
        {(usage || summary?.contextWindow) && <dl className="task-status-tokens">
          {usage && <><dt>本轮总计</dt><dd>{count.format(usage.totalTokens)} Token</dd><dt>输入 / 输出</dt><dd>{count.format(usage.inputTokens)} / {count.format(usage.outputTokens)}</dd><dt>推理输出</dt><dd>{count.format(usage.reasoningOutputTokens)}</dd></>}
          {summary?.contextWindow && <><dt>上下文窗口上限</dt><dd>{count.format(summary.contextWindow)} Token</dd></>}
        </dl>}
      </section>
    </dialog>
  </div>;
}
