import React, { lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ReplyImage } from './message-image';
import { ProjectLocation, ProjectLocationValue } from './project-location';
import { ElicitationForm } from './elicitation-form';
import { UserInputRequest, type QuestionDraft } from './user-input';
import { parseQuestionReply, pendingQuestions } from '../../user-input.mjs';
import { uploadFile } from './upload';
import { MessageTime, TimeSeparator, TurnTime } from './conversation-time';
import { duration, messageTime, separator, type ItemTiming, type TurnTiming } from './timing';
import { NextPrompt } from './next-prompt';
import { Plus, Folder, FolderOpen, MessageSquare, LoaderCircle, PanelLeftClose, PanelLeftOpen, ArrowUp, Play, Square, ChevronDown, ChevronRight, Files, X, Download, Archive, Trash2, RefreshCw, LogOut, KeyRound, Settings2, ArrowLeft, Check, AlertCircle, Pencil, Terminal, Globe, File, FileText } from 'lucide-react';
import { FileIcon } from './file-icon';
const FilePreview = lazy(() => import('./file-preview'));
import './style.css';
import { ThemeSettings } from './theme-settings';
import { TaskStatus, type TaskSummary } from './task-status';
import { SessionGoal } from './session-goal';
import { NewSessionModelPicker, SessionModelPicker, useModelCatalog, type ModelSettings, type NewSessionModel } from './model-picker';
import './images.css';
import './chat-scroll.css';

type User = { id: string; username: string };
type Session = { id: string; threadId: string; name: string; createdAt: string; updatedAt?: string; running?: boolean; waiting?: boolean };
type Project = { id: string; name: string; cwd: string; sessions: Session[]; deleting?: boolean };
type Item = ItemTiming & { id: string; type: string; text?: string; content?: any[]; command?: string; aggregatedOutput?: string; status?: string; changes?: any[]; turnId?: string; outputDeferred?: boolean };
type Attachment = { data: string; name: string; size: number; image: boolean; transferId?: string };
type ProjectFile = { name: string; directory: boolean; modifiedAt: number | null; size: number | null };
type Dialog = { selected?: ProjectFile[]; type: string; title: string; value?: string; project?: Project; session?: Session; file?: any; relative?: string };
async function api(url: string, options: RequestInit = {}) {
  const request = { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } };
  const read = !options.method || options.method === 'GET';
  let response: Response | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await fetch('/api' + url, request);
      if (!read || ![502, 503, 504].includes(response.status) || attempt === 1) break;
      await response.body?.cancel();
    } catch (error) {
      if (!read || options.signal?.aborted || attempt === 1) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 450));
    options.signal?.throwIfAborted();
  }
  const result = await response.json().catch(() => ({ error: '服务器响应无效' }));
  if (!response.ok) throw Object.assign(new Error(result.error || '请求失败'), { status: response.status });
  return result;
}
const post = (url: string, body: any = {}) => api(url, { method: 'POST', body: JSON.stringify(body) });
function Logo({ small = false }: { small?: boolean }) {
  return <span className={'logo ' + (small ? 'small' : '')} aria-hidden="true">⌘</span>;
}
const compactLayout = '(max-width: 800px)';
const tabTitle = document.title;
const ReplyMarkdown = lazy(() => import('./reply-images').then(module => ({ default: module.ReplyMarkdown })));
const ReturnedImage = lazy(() => import('./reply-images').then(module => ({ default: module.ReturnedImage })));
function mergeProjects(current: Project[], incoming: Project[]) {
  const projects = new Map(current.map(p => [p.id, p]));
  for (const project of incoming) {
    const sessions = new Map(projects.get(project.id)?.sessions.map(s => [s.id, s]));
    for (const session of project.sessions) sessions.set(session.id, session);
    projects.set(project.id, { ...project, sessions: [...sessions.values()] });
  }
  return [...projects.values()];
}
function projectParent(path: string) {
  const windows = /^[a-z]:[\\/]/i.test(path);
  const normalized = windows ? path.replaceAll('\\', '/') : path;
  const separator = normalized.replace(/\/+$/, '').lastIndexOf('/');
  return separator <= 0 ? '/' : normalized.slice(0, windows && separator === 2 ? 3 : separator);
}

function ProjectSessions({ project, createdIds, onPage, renderSession, children }: {
  project: Project;
  createdIds: Set<string>;
  onPage: (project: Project) => void;
  renderSession: (session: Session) => React.ReactNode;
  children: React.ReactNode;
}) {
  const [ids, setIds] = useState<string[]>(() => project.sessions.slice(0, 20).map(s => s.id));
  const [cursor, setCursor] = useState<string | null>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const seenCursors = useRef(new Set<string>());
  const latest = useRef({ project, onPage });
  latest.current = { project, onPage };

  async function loadPage(after?: string) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { id, cwd } = latest.current.project;
    const params = new URLSearchParams({ cwd });
    if (after) params.set('cursor', after);
    setLoading(true);
    setError('');
    try {
      const { sessions, nextCursor }: { sessions: Session[]; nextCursor: string | null } =
        await api(`/projects/${id}/sessions?${params}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (nextCursor && seenCursors.current.has(nextCursor)) throw new Error('会话分页位置重复，请重试');
      if (nextCursor) seenCursors.current.add(nextCursor);
      latest.current.onPage({ ...latest.current.project, sessions });
      setIds(current => [...new Set([...(after ? current : []), ...sessions.map(session => session.id)])]);
      setCursor(nextCursor);
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '加载会话失败');
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
      }
    }
  }
  useEffect(() => {
    void loadPage();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, []);

  const sessions = new Map(project.sessions.map(session => [session.id, session]));
  const created = project.sessions.filter(session => createdIds.has(session.id) && !ids.includes(session.id))
    .sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt));
  const visible = [...created, ...ids.flatMap(id => sessions.get(id) ?? [])];
  return <div className="sessions" aria-busy={loading}>
    {visible.map(renderSession)}
    {error && <div className="inline-error" role="alert">{error}</div>}
    {(loading || error || cursor) && <button className="load-more-sessions" disabled={loading}
      onClick={() => void loadPage(cursor || undefined)}>
      {loading ? '正在加载…' : error ? '重试加载会话' : '加载更多会话'} <ChevronDown size={13}/>
    </button>}
    {children}
  </div>;
}
function SessionIndicator({ running, waiting, unread, size }: { running: boolean; waiting: boolean; unread: boolean; size: number }) {
  if (waiting) return <MessageSquare size={size} className="question-waiting" role="img" aria-label="等待回答"><title>等待回答</title></MessageSquare>;
  if (running) return <LoaderCircle size={size} className="session-spinner" role="img" aria-label="正在执行"><title>正在执行</title></LoaderCircle>;
  if (unread) return <span className="session-unread" role="img" aria-label="已结束，未查看" title="已结束，未查看"/>;
  return <MessageSquare size={size} aria-hidden="true"/>;
}
function App() {
  const [user, setUser] = useState<User | null>(null), [boot, setBoot] = useState(true);
  const [allowRegistration, setAllowRegistration] = useState(false);
  const [mode, setMode] = useState('login'), [username, setUsername] = useState(''), [password, setPassword] = useState('');
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<{ sessionId: string; turnId: string; message: string } | null>(null);
  const [projects, setProjects] = useState<Project[]>([]), [pid, setPid] = useState(''), [sid, setSid] = useState('');
  const [createdSessionIds, setCreatedSessionIds] = useState(() => new Set<string>());
  const [turnActivity, setTurnActivity] = useState<Map<string, { running: boolean; version: number }>>(() => new Map());
  const turnVersion = useRef(0);
  const [unread, setUnread] = useState<{ userId: string; sessions: Set<string> } | null>(null);
  const [tabUnread, setTabUnread] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({}), [desktopSidebar, setDesktopSidebar] = useState(true), [filePanel, setFilePanel] = useState(false);
  const [isMobile, setIsMobile] = useState(() => window.matchMedia(compactLayout).matches);
  const [mobileSidebar, setMobileSidebar] = useState(false);
  const app = useRef<HTMLDivElement>(null);
  const [sessionQuery, setSessionQuery] = useState(''), [recentLimit, setRecentLimit] = useState(8);
  const [projectCursor, setProjectCursor] = useState<string | null>(null), [searchCursor, setSearchCursor] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<Project[]>([]);
  const [projectLoading, setProjectLoading] = useState(false), [searchLoading, setSearchLoading] = useState(false);
  const [catalogIds, setCatalogIds] = useState<string[]>([]);
  const [recentThreadIds, setRecentThreadIds] = useState<Set<string>>(() => new Set());
  const [catalogCursor, setCatalogCursor] = useState<string | null>();
  const [catalogLoading, setCatalogLoading] = useState(false);
  const sidebar = isMobile ? mobileSidebar : desktopSidebar;
  const drawerOpen = isMobile && (sidebar || (filePanel && Boolean(pid)));
  const [status, setStatus] = useState<any>({ connected: false, state: 'connecting' });
  const [goalRevision, setGoalRevision] = useState(0);
  const [items, setItems] = useState<Item[]>([]), [running, setRunning] = useState(false), [loadingHistory, setLoadingHistory] = useState(false), [cursor, setCursor] = useState<string | null>(null);
  const [turnTimes, setTurnTimes] = useState<{ sid: string; turns: Record<string, TurnTiming> }>({ sid: '', turns: {} });
  const [taskSummary, setTaskSummary] = useState<{ sid: string; runId?: string; summary: TaskSummary | null }>();
  const [latestTurn, setLatestTurn] = useState<{ sid: string; runId?: string; id: string; status: string } | null>(null);
  const turnEventVersion = useRef(0);
  const [approvals, setApprovals] = useState<any[]>([]), [filePath, setFilePath] = useState('');
  const [files, setFiles] = useState<ProjectFile[]>([]), [loadingFiles, setLoadingFiles] = useState(false);
  const [fileSelection, setFileSelection] = useState<string[]>([]), [fileMultiSelect, setFileMultiSelect] = useState(false);
  const [preview, setPreview] = useState('');
  const [batchNotice, setBatchNotice] = useState('');
  const selectedNames = new Set(fileSelection);
  const selectedFiles = files.filter(file => selectedNames.has(file.name));
  const selectedBytes = selectedFiles.reduce((sum, file) => sum + (file.size ?? 0), 0);
  const folders = files.filter(file => file.directory).length;
  function exitSelection() { setBatchNotice(''); setFileMultiSelect(false); setFileSelection([]); }

  const drafts = useRef(new Map<string, string>());
  const seenSuggestionTurns = useRef(new Map<string, string>());
  const questionDrafts = useRef(new Map<string, QuestionDraft>());
  const [questionActivity, setQuestionActivity] = useState(new Map<string, { waiting?: boolean; async?: boolean }>());
  const [questionHistory, setQuestionHistory] = useState('');
  const [, setQuestionRevision] = useState(0);
  function questionDraft(key: string) {
    let draft = questionDrafts.current.get(key);
    if (!draft) { draft = { index: 0, answers: new Map() }; questionDrafts.current.set(key, draft); }
    return draft;
  }
  const pendingSend = useRef(new Map<string, { fingerprint: string; requestId: string }>());
  const [dialog, setDialog] = useState<Dialog | null>(null), [dialogValue, setDialogValue] = useState(''), [oldPassword, setOldPassword] = useState('');
  useEffect(() => {
    if (!fileMultiSelect || dialog) return;
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') exitSelection();
    }
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [fileMultiSelect, dialog]);
  const [projectLocation, setProjectLocation] = useState<ProjectLocationValue | null>(null);
  const [menu, setMenu] = useState(false), [socketConnected, setSocketConnected] = useState(false);
  const [images, setImages] = useState<Attachment[]>([]);
  const [planMode, setPlanMode] = useState<boolean | undefined>(undefined);
  const modelDrafts = useRef(new Map<string, ModelSettings>());
  const [, modelDraftChanged] = useState(0);
  const [newSessionModel, setNewSessionModel] = useState<NewSessionModel>();
  const fileInput = useRef<HTMLInputElement>(null);
  const drawer = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!drawerOpen || preview || !user || dialog) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    drawer.current?.querySelector<HTMLButtonElement>('button')?.focus();
    function trapFocus(event: KeyboardEvent) {
      if (event.key !== 'Tab' || !drawer.current) return;
      const controls = Array.from(drawer.current.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled)'));
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
    document.addEventListener('keydown', trapFocus);
    return () => { document.removeEventListener('keydown', trapFocus); previousFocus?.focus(); };
  }, [drawerOpen, preview, sidebar, user?.id, dialog]);
  const [readingFiles, setReadingFiles] = useState(false);
  const reading = useRef(false);
  const [uploadProgress, setUploadProgress] = useState('');
  const imageVersion = useRef(0);
  const selection = useRef({ pid, sid }); selection.current = { pid, sid };
  const historyVersion = useRef(0), liveVersion = useRef(0), fileVersion = useRef(0), scroll = useRef<HTMLDivElement>(null);
  const historyRequest = useRef<AbortController | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const followLatest = useRef(true), prependOffset = useRef<number | null>(null);
  const previousScrollTop = useRef(0);
  const [awayFromBottom, setAwayFromBottom] = useState(false), [newMessages, setNewMessages] = useState(false);
  const historyCursor = useRef<string | null>(null);
  const newerCursor = useRef<string | null>(null);
  const hasHistory = useRef(false);
  const approvalVersion = useRef(0);
  const project = projects.find(p => p.id === pid), session = project?.sessions.find(s => s.id === sid);
  const sessionUrl = (p = pid, s = sid) => `/projects/${p}/sessions/${s}`;
  const canPickModel = Boolean(user && status.capabilities?.models);
  const catalogGeneration = user ? `${user.id}:${status.runId}` : undefined;
  const modelDraftKey = JSON.stringify([catalogGeneration, sid]);
  const modelDraft = modelDrafts.current.get(modelDraftKey);
  function setModelDraft(value?: ModelSettings) {
    if (value) modelDrafts.current.set(modelDraftKey, value);
    else modelDrafts.current.delete(modelDraftKey);
    modelDraftChanged(revision => revision + 1);
  }
  const sessionModels = useModelCatalog(api, sessionUrl() + '/models',
    canPickModel && Boolean(session) && status.connected && socketConnected, catalogGeneration, running);
  const creatingSession = dialog?.type === 'project' || dialog?.type === 'session';
  const creationModels = useModelCatalog(api, dialog?.project ? `/projects/${dialog.project.id}/models` : '/models',
    canPickModel && creatingSession && status.connected && socketConnected, catalogGeneration);
  useEffect(() => { modelDrafts.current.clear(); setNewSessionModel(undefined); }, [catalogGeneration]);
  useEffect(() => {
    const media = window.matchMedia(compactLayout);
    const update = () => { setIsMobile(media.matches); setMobileSidebar(false); setFilePanel(false); };
    if (media.addEventListener) {
      media.addEventListener('change', update);
      return () => media.removeEventListener('change', update);
    }
    media.addListener(update);
    return () => media.removeListener(update);
  }, []);
  useLayoutEffect(() => {
    const element = app.current, viewport = window.visualViewport;
    if (!isMobile || !element || !viewport) return;
    const resize = () => {
      if (viewport.scale === 1) {
        element.style.setProperty('--mobile-viewport-height', Math.min(window.innerHeight, viewport.height) + 'px');
      } else element.style.removeProperty('--mobile-viewport-height');
    };
    resize();
    viewport.addEventListener('resize', resize);
    window.addEventListener('resize', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      window.removeEventListener('resize', resize);
      element.style.removeProperty('--mobile-viewport-height');
    };
  }, [isMobile, user, boot]);
  function setSidebar(open: boolean) {
    if (isMobile) { setMobileSidebar(open); if (open) setFilePanel(false); }
    else setDesktopSidebar(open);
    if (!open) setMenu(false);
  }
  function closeDrawer() { setSidebar(false); setFilePanel(false); }
  function toggleFiles() {
    if (isMobile) setSidebar(false);
    setFilePanel(!filePanel);
  }
  const projectsVersion = useRef(0);
  const projectRequest = useRef<AbortController | null>(null);
  const removedDuringProjectRequest = useRef(new Set<string>());
  async function refreshProjects(selected = selection.current.sid, more?: string, merge = false) {
    if (merge && projectRequest.current) return;
    projectRequest.current?.abort();
    const request = new AbortController();
    projectRequest.current = request;
    const removed = new Set<string>();
    removedDuringProjectRequest.current = removed;
    const version = ++projectsVersion.current;
    const turnAt = turnVersion.current;
    const params = new URLSearchParams({ view: 'page', selected });
    if (more) params.set('cursor', more);
    setProjectLoading(true);
    try {
    const result = await api('/projects?' + params, { signal: request.signal });
      if (request.signal.aborted || version !== projectsVersion.current) return;
      const projects = (result.projects as Project[]).flatMap(project => {
        const sessions = project.sessions.filter(session => !removed.has(session.id));
        return sessions.length ? [{ ...project, sessions }] : [];
      });
      setProjects(current => mergeProjects(current, projects));
      if (!merge || more) setProjectCursor(result.nextCursor ?? null);
      const received = new Set(projects.flatMap(project => project.sessions.map(session => session.id)));
      setRecentThreadIds(current => new Set([...current, ...received]));
      setTurnActivity(current => {
        return new Map([...current].filter(([id, activity]) => !received.has(id) || activity.version > turnAt));
      });
      return projects;
    } catch (error) {
      if (!request.signal.aborted) throw error;
      return;
    } finally {
      if (projectRequest.current === request) {
        projectRequest.current = null;
        setProjectLoading(false);
      }
    }
  }
  const catalogRequest = useRef<AbortController | null>(null);
  async function loadProjectCatalog(cursor?: string) {
    catalogRequest.current?.abort();
    const request = new AbortController();
    catalogRequest.current = request;
    const params = new URLSearchParams({ view: 'catalog' });
    if (cursor) params.set('cursor', cursor);
    setCatalogLoading(true);
    try {
      const result = await api('/projects?' + params, { signal: request.signal });
      if (request.signal.aborted) return;
      setProjects(current => mergeProjects(current, result.projects));
      const ids = (result.projects as Project[]).map(p => p.id);
      setCatalogIds(current => [...new Set([...current, ...ids])]);
      setCatalogCursor(result.nextCursor ?? null);
    } catch (e: any) {
      if (request.signal.aborted) return;
      if (cursor && e.status === 409) {
        setCatalogIds([]); setCatalogCursor(undefined);
        void loadProjectCatalog();
      } else setError(e.message);
    }
    finally { if (!request.signal.aborted) setCatalogLoading(false); }
  }
  const searchRequest = useRef<AbortController | null>(null);
  async function searchProjects(query: string, more?: string) {
    searchRequest.current?.abort();
    const request = new AbortController();
    searchRequest.current = request;
    const params = new URLSearchParams({ view: 'page', q: query });
    if (more) params.set('cursor', more);
    setSearchLoading(true);
    try {
      const result = await api('/projects?' + params, { signal: request.signal });
      if (!request.signal.aborted) {
        setSearchResults(current => more ? mergeProjects(current, result.projects) : result.projects);
        setSearchCursor(result.nextCursor);
      }
    } catch (e: any) { if (!request.signal.aborted) setError(e.message); }
    finally { if (!request.signal.aborted) setSearchLoading(false); }
  }
  useEffect(() => {
    const query = sessionQuery.trim();
    setSearchResults([]); setSearchCursor(null); setSearchLoading(false);
    if (!query || !user) return;
    const timer = setTimeout(() => void searchProjects(query), 300);
    return () => { clearTimeout(timer); searchRequest.current?.abort(); };
  }, [sessionQuery, user?.id]);
  function markRead(sessionId: string) {
    setUnread(current => {
      if (!current?.sessions.has(sessionId)) return current;
      const sessions = new Set(current.sessions);
      sessions.delete(sessionId);
      return { ...current, sessions };
    });
  }
  function sessionIndicator(session: Session, size: number) {
    return <SessionIndicator size={size}
      waiting={Boolean(status.connected && socketConnected && (
        (questionActivity.get(session.id)?.waiting ?? session.waiting) || questionActivity.get(session.id)?.async))}
      running={Boolean(status.connected && socketConnected && (turnActivity.get(session.id)?.running ?? session.running))}
      unread={Boolean(unread && unread.userId === user?.id && unread.sessions.has(session.id))}/>;
  }
  function selectSession(projectId: string, sessionId: string) {
    selection.current = { pid: projectId, sid: sessionId };
    markRead(sessionId);
    setPid(projectId); setSid(sessionId); setSessionQuery(''); setRecentLimit(8);
    if (isMobile) setSidebar(false);
  }
  function sessionActivity(session: Session) { return Date.parse(session.updatedAt || session.createdAt) || 0; }
  async function loadHistory(older = false, catchUp = false) {
    const selected = selection.current; if (!selected.sid) return;
    if (older && !historyCursor.current) return;
    if (historyRequest.current) return;
    const request = new AbortController();
    historyRequest.current = request;
    const version = ++historyVersion.current, liveAt = liveVersion.current;
    const approvalsAt = approvalVersion.current;
    const incremental = !older && catchUp && newerCursor.current;
    let refreshLatest = false;
    setLoadingHistory(true);
    try {
      const query = new URLSearchParams({ view: 'items' });
      if (older && historyCursor.current) {
        query.set('cursor', historyCursor.current);
        query.set('older', '1');
      }
      if (incremental) query.set('cursor', incremental);
      const url = sessionUrl(selected.pid, selected.sid) + '/history?';
      let result;
      let incoming: Item[] = [];
      if (incremental) {
        const visited = new Set<string>();
        do {
          const token = query.get('cursor')!;
          if (visited.has(token)) throw new Error('执行端重复返回同一个历史游标');
          visited.add(token);
          result = await api(url + query, { signal: request.signal });
          incoming.push(...result.items);
          if (result.nextCursor) query.set('cursor', result.nextCursor);
        } while (result.nextCursor);
      } else {
        result = await api(url + query, { signal: request.signal });
        incoming = [...result.items].reverse();
      }
      if (version !== historyVersion.current || selected.sid !== selection.current.sid) return;
      if (older && scroll.current && !followLatest.current) prependOffset.current = scroll.current.scrollHeight - scroll.current.scrollTop;
      setItems(current => {
        const incomingIds = new Set(incoming.map(item => item.id));
        const currentById = new Map(current.map(item => [item.id, item]));
        if (older) return [...incoming.filter(item => !currentById.has(item.id)), ...current];
        if (incremental) {
          const merged = new Map(currentById);
          for (const item of incoming) if (liveVersion.current === liveAt || !merged.has(item.id)) merged.set(item.id, item);
          return [...merged.values()];
        }
        const page = liveVersion.current !== liveAt ? incoming.map(item => currentById.get(item.id) ?? item) : incoming;
        const first = current.findIndex(item => incomingIds.has(item.id));
        if (first >= 0) {
          const prefix = current.slice(0, first);
          const tail = liveVersion.current !== liveAt ? current.slice(first).filter(item => !incomingIds.has(item.id)) : [];
          return [...prefix, ...page, ...tail];
        }
        return liveVersion.current !== liveAt ? [...page, ...current] : page;
      });
      if (older || !hasHistory.current) {
        historyCursor.current = result.nextCursor || null;
        setCursor(historyCursor.current);
      }
      if (!older && result.newerCursor) newerCursor.current = result.newerCursor;
      hasHistory.current = true;
      if (liveVersion.current === liveAt) setRunning(Boolean(result.active));
      if (approvalVersion.current === approvalsAt && !older) setApprovals(result.approvals || []);
      if (!older) setQuestionHistory(selected.sid);
      if (!older && !result.active && liveVersion.current === liveAt) {
        setRetry(current => current?.sessionId === selected.sid ? null : current);
      }
    } catch (e: any) {
      if (!request.signal.aborted && version === historyVersion.current && selected.sid === selection.current.sid) {
        if (incremental && [400, 409, 502].includes(e.status)) {
          newerCursor.current = null;
          refreshLatest = true;
        } else setError(e.message);
      }
    } finally {
      if (historyRequest.current === request) historyRequest.current = null;
      if (version === historyVersion.current) setLoadingHistory(false);
      if (refreshLatest) void loadHistory();
    }
  }
  async function refreshFiles() {
    if (!pid) return; const version = ++fileVersion.current;
    setLoadingFiles(true);
    try {
      const result = await api(`/projects/${pid}/files?path=${encodeURIComponent(filePath)}`);
      if (version !== fileVersion.current) return;
      const names = new Set(result.files.map((file: ProjectFile) => file.name));
      setFiles(result.files.sort(compareFiles));
      setFileSelection(current => current.filter(name => names.has(name)));
    } catch (e: any) { if (version === fileVersion.current) setError(e.message); }
    finally { if (version === fileVersion.current) setLoadingFiles(false); }
  }
  useEffect(() => {
    const session = api('/me').then(result => { setUser(result.user); setStatus(result.status); });
    const settings = api('/auth/config').then(result => setAllowRegistration(result.allowRegistration === true));
    Promise.allSettled([session, settings]).then(() => setBoot(false));
  }, []);
  useEffect(() => {
    setTabUnread(false);
    if (!user) return;
    drafts.current.clear();
    seenSuggestionTurns.current.clear();
    pendingSend.current.clear();
    const userId = user.id;
    let savedSelection: { pid?: string; sid?: string } = {};
    try { savedSelection = JSON.parse(localStorage.getItem('codex-selection-' + user.id) || '{}') ?? {}; } catch {}
    const unreadKey = 'codex-unread-' + user.id;
    let savedUnread: string[] = [];
    try { savedUnread = JSON.parse(localStorage.getItem(unreadKey) || '[]'); } catch {}
    setUnread({ userId: user.id, sessions: new Set(Array.isArray(savedUnread) ? savedUnread : []) });
    setTurnActivity(new Map());
    setCatalogIds([]); setCatalogCursor(undefined); setRecentThreadIds(new Set());
    questionDrafts.current.clear(); setQuestionHistory(''); setQuestionActivity(new Map());
    setProjects([]); setCreatedSessionIds(new Set()); setItems([]); setApprovals([]); setRetry(null); setPid(''); setSid(''); setSessionQuery(''); setRecentLimit(8);
    let disposed = false, socket: WebSocket, timer: ReturnType<typeof setTimeout>;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined, reconnects = 0, previousRun: string | undefined;
    let ready = false;
    let deltaFrame = 0;
    const deltas = new Map<string, { turnId: string; text: string }>();
    function flushDeltas() {
      if (deltaFrame) cancelAnimationFrame(deltaFrame);
      deltaFrame = 0;
      if (!deltas.size) return;
      const updates = new Map(deltas); deltas.clear();
      setItems(current => {
        const ids = new Set(current.map(item => item.id));
        const next = current.map(item => {
          const delta = updates.get(item.id);
          if (!delta) return item;
          return { ...item, text: (item.text || '') + delta.text };
        });
        for (const [id, delta] of updates) if (!ids.has(id)) next.push({ id, type: 'agentMessage', ...delta });
        return next;
      });
    }
    function scheduleProjects() {
      clearTimeout(refreshTimer);
      if (disposed || document.hidden || !ready) return;
      refreshTimer = setTimeout(() => {
        if (disposed || document.hidden || !ready) return;
        if (projectRequest.current) { scheduleProjects(); return; }
        if (!initialListLoaded) void loadInitialProjects();
        else void refreshProjects('', undefined, true).catch(() => {
          // 后台补查失败时，保留列表并等待下一次触发。
        });
      }, 350);
    }
    let initialListLoaded = false, initialListLoading = false;
    async function loadInitialProjects() {
      if (initialListLoaded || initialListLoading) return;
      initialListLoading = true;
      try {
        const list = await refreshProjects(typeof savedSelection.sid === 'string' ? savedSelection.sid : '');
        if (disposed || !list) return;
        initialListLoaded = true;
        const saved = savedSelection;
        const p = list.find(v => v.id === saved.pid) || list[0];
        if (p) { setPid(p.id); setSid(p.sessions.find(s => s.id === saved.sid)?.id || p.sessions[0]?.id || ''); }
      } catch (e: any) { if (!disposed) setError(e.message); }
      finally { initialListLoading = false; }
    }
    function connect() {
      socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/events?view=thread`);
      socketRef.current = socket;
      let subscribedRun: string | undefined;
      socket.onopen = () => { reconnects = 0; setSocketConnected(true); };
      socket.onmessage = event => {
        if (disposed) return;
        let data: any; try { data = JSON.parse(event.data); } catch { return; }
        if (data.type === 'auth-expired') { setUser(null); setItems([]); return; }
        if (data.type === 'session-activity') {
          setProjects(current => current.map(project => project.id === data.projectId ? {
            ...project,
            sessions: project.sessions.map(session => session.id === data.sessionId && (!session.updatedAt || session.updatedAt < data.updatedAt)
              ? { ...session, updatedAt: data.updatedAt } : session),
          } : project));
          return;
        }
        if (data.type === 'projects-changed') {
          if (data.removedProject) {
            projectRequest.current?.abort(); catalogRequest.current?.abort(); searchRequest.current?.abort();
            projectsVersion.current++;
            setProjects(current => current.filter(p => p.id !== data.removedProject));
            setSearchResults(current => current.filter(p => p.id !== data.removedProject));
            setCatalogIds(current => current.filter(id => id !== data.removedProject));
            if (selection.current.pid === data.removedProject) { historyVersion.current++; setPid(''); setSid(''); setFilePanel(false); }
            void loadProjectCatalog();
          }
          if (data.project) {
            const project: Project = data.project;
            setProjects(current => mergeProjects(current, [project]));
            setCreatedSessionIds(current => new Set([...current, ...project.sessions.map(session => session.id)]));
            setRecentThreadIds(current => new Set([...current, ...project.sessions.map(session => session.id)]));
            return;
          }
          if (data.removed) {
            if (projectRequest.current) removedDuringProjectRequest.current.add(data.removed);
            setRecentThreadIds(current => new Set([...current].filter(id => id !== data.removed)));
            if (selection.current.sid === data.removed) { historyVersion.current++; setSid(''); }
            setSearchResults(current => current.flatMap(p => {
              const sessions = p.sessions.filter(s => s.id !== data.removed);
              return sessions.length ? [{ ...p, sessions }] : [];
            }));
            setProjects(current => current.flatMap(p => {
              const sessions = p.sessions.filter(s => s.id !== data.removed);
              return sessions.length ? [{ ...p, sessions }] : [];
            }));
          }
          scheduleProjects(); return;
        }
        if (data.type === 'status') {
          setStatus(data);
          const recovered = !ready && data.connected;
          ready = data.connected;
          if (!ready) clearTimeout(refreshTimer);
          if (data.connected) {
            const changed = previousRun !== undefined && previousRun !== data.runId;
            if (changed) {
              setApprovals([]); setQuestionHistory(''); setQuestionActivity(new Map());
              setProjects([]); setCatalogIds([]); setCatalogCursor(undefined); setRecentThreadIds(new Set());
              setCreatedSessionIds(new Set());
              void loadProjectCatalog();
              historyRequest.current?.abort(); historyRequest.current = null;
              hasHistory.current = false; historyCursor.current = null; setCursor(null);
              newerCursor.current = null;
              void refreshProjects().catch(e => setError(e.message));
            }
            if (recovered && !changed) {
              if (previousRun !== undefined) scheduleProjects();
              else {
                void loadInitialProjects();
                void loadProjectCatalog();
              }
            }
            previousRun = data.runId;
            if (subscribedRun !== data.runId) {
              subscribedRun = data.runId;
              socket.send(JSON.stringify({ type: 'subscribe', threadId: selection.current.sid }));
            }
          } else {
            subscribedRun = undefined;
            setLatestTurn(null);
          }
          return;
        }
        if (data.type === 'subscribed') {
          if (data.threadId && data.threadId === selection.current.sid) {
            setTaskSummary({ sid: data.threadId, runId: subscribedRun, summary: data.summary ?? null });
            setGoalRevision(value => value + 1);
            void loadHistory(false, true);
          }
          return;
        }
        if (data.type === 'task-status') {
          if (data.sessionId === selection.current.sid) setTaskSummary({ sid: data.sessionId, runId: subscribedRun, summary: data.summary });
          return;
        }
        if (data.type === 'goal-changed') {
          if (data.sessionId === selection.current.sid) setGoalRevision(value => value + 1);
          return;
        }
        if (data.type === 'question-activity') {
          setQuestionActivity(current => {
            const previous = current.get(data.sessionId);
            return new Map(current).set(data.sessionId, {
              waiting: data.waiting ?? previous?.waiting, async: data.async ?? previous?.async,
            });
          });
          return;
        }
        if (data.type !== 'rpc' && data.type !== 'turn-activity') return;
        const { method, params = {}, id } = data.payload ?? {};
        if (data.type === 'turn-activity' || method === 'turn/started' || method === 'turn/completed') {
          const version = ++turnVersion.current;
          const running = data.type === 'turn-activity' ? data.running : method === 'turn/started';
          setTurnActivity(current => new Map(current).set(data.sessionId, { running, version }));
          if (!running) {
            const updatedAt = new Date().toISOString();
            setProjects(current => current.map(p => p.sessions.some(s => s.id === data.sessionId)
              ? { ...p, sessions: p.sessions.map(s => s.id === data.sessionId ? { ...s, updatedAt } : s) } : p));
          }
          if (!running && (data.sessionId !== selection.current.sid || document.hidden)) {
            setUnread(current => current?.userId === userId
              ? { ...current, sessions: new Set(current.sessions).add(data.sessionId) } : current);
            if (document.hidden) setTabUnread(true);
          }
        }
        if (data.type !== 'rpc' || data.sessionId !== selection.current.sid) return;
        liveVersion.current++;
        if (method === 'error' && params.willRetry === true) {
          const attempt = /^Reconnecting\.{3}\s*(\d+\/\d+)$/.exec(params.error?.message ?? params.message ?? '')?.[1];
          setRetry({ sessionId: data.sessionId, turnId: params.turnId,
            message: attempt ? `正在重连… ${attempt}` : '连接中断，正在重试…' });
        } else if (method === 'error' || method === 'turn/completed' ||
          (method?.startsWith('item/') && (method.endsWith('/delta') || method === 'item/started' || method === 'item/completed'))) {
          const turnId = params.turnId ?? params.turn?.id;
          setRetry(current => current && current.sessionId === data.sessionId && current.turnId === turnId ? null : current);
        }
        if (id !== undefined || method === 'serverRequest/resolved' || method === 'turn/completed') approvalVersion.current++;
        if (id !== undefined) setApprovals(current => [...current.filter(a => String(a.id) !== String(id)), data.payload]);
        if (method === 'serverRequest/resolved') {
          questionDrafts.current.delete(JSON.stringify([subscribedRun, data.sessionId, params.requestId]));
          setApprovals(current => current.filter(a => String(a.id) !== String(params.requestId)));
        }
        if ((method === 'turn/started' || method === 'turn/completed') && params.turn) {
          const { id, status, startedAt, completedAt, durationMs } = params.turn;
          turnEventVersion.current++;
          setLatestTurn({ sid: data.sessionId, runId: subscribedRun, id, status });
          setTurnTimes(current => {
            const turns = current.sid === data.sessionId ? current.turns : {}, previous = turns[id];
            return { sid: data.sessionId, turns: { ...turns,
              [id]: { id, status, startedAt: startedAt ?? previous?.startedAt,
                completedAt: completedAt ?? previous?.completedAt, durationMs: durationMs ?? previous?.durationMs },
            } };
          });
        }
        if (method === 'turn/started') setRunning(true);
        if (method === 'turn/completed') {
          flushDeltas();
          setRunning(false);
          setApprovals(current => current.filter(request =>
            request.params?.turnId != null && request.params.turnId !== params.turn.id ||
            request.method === 'mcpServer/elicitation/request' && request.params.turnId == null));
          if (params.turn.error) setError(params.turn.error.message);
          if (!hasHistory.current) void loadHistory();
        }
        if (method === 'error' && params.willRetry !== true) setError(params.error?.message || params.message || '任务发生错误');
        if ((method === 'item/started' || method === 'item/completed') && params.item) {
          flushDeltas();
          const item = { ...params.item, turnId: params.turnId,
            startedAtMs: params.startedAtMs ?? params.item.startedAtMs,
            completedAtMs: params.completedAtMs ?? params.item.completedAtMs };
          setItems(current => { const index = current.findIndex(i => i.id === item.id); if (index < 0) return [...current, item]; return current.map((i, n) => n === index
            ? { ...i, ...item, startedAtMs: item.startedAtMs ?? i.startedAtMs, completedAtMs: item.completedAtMs ?? i.completedAtMs } : i); });
        }
        if (method === 'item/agentMessage/delta') {
          deltas.set(params.itemId, { turnId: params.turnId, text: (deltas.get(params.itemId)?.text || '') + params.delta });
          if (!deltaFrame) {
            const selected = selection.current.sid;
            deltaFrame = requestAnimationFrame(() => {
              if (selection.current.sid === selected) flushDeltas();
              else { deltaFrame = 0; deltas.clear(); }
            });
          }
        }
        if (method === 'item/commandExecution/outputDelta') setItems(current => current.map(i => i.id === params.itemId ? { ...i, aggregatedOutput: ((i.aggregatedOutput || '') + params.delta) } : i));
      };
      socket.onclose = event => {
        if (disposed) return;
        ready = false;
        clearTimeout(refreshTimer);
        setSocketConnected(false); setQuestionHistory(''); setLatestTurn(null);
        historyRequest.current?.abort(); historyRequest.current = null;
        if (event.code === 1008) { setUser(null); setItems([]); return; }
        timer = setTimeout(connect, Math.min(1000 * 2 ** reconnects++, 15000));
      };
      socket.onerror = () => socket.close();
    }
    function reconnectOnline() {
      clearTimeout(timer);
      if (socket?.readyState === WebSocket.CLOSED) connect();
    }
    function disconnectOffline() { socket?.close(); }
    const pollProjects = setInterval(scheduleProjects, 30_000);
    document.addEventListener('visibilitychange', scheduleProjects);
    window.addEventListener('focus', scheduleProjects);
    window.addEventListener('pageshow', scheduleProjects);
    window.addEventListener('online', reconnectOnline);
    window.addEventListener('offline', disconnectOffline);
    connect(); return () => {
      disposed = true; clearTimeout(timer); clearTimeout(refreshTimer);
      clearInterval(pollProjects);
      document.removeEventListener('visibilitychange', scheduleProjects);
      window.removeEventListener('focus', scheduleProjects);
      window.removeEventListener('pageshow', scheduleProjects);
      window.removeEventListener('online', reconnectOnline);
      window.removeEventListener('offline', disconnectOffline);
      if (deltaFrame) cancelAnimationFrame(deltaFrame);
      projectRequest.current?.abort(); catalogRequest.current?.abort(); historyRequest.current?.abort(); socket?.close(); socketRef.current = null;
    };
  }, [user?.id]);
  useEffect(() => {
    if (unread && unread.userId === user?.id) {
      localStorage.setItem('codex-unread-' + unread.userId, JSON.stringify([...unread.sessions]));
    }
  }, [unread, user?.id]);
  useEffect(() => {
    document.title = tabUnread ? `● ${tabTitle}` : tabTitle;
    document.getElementById('tab-icon')?.setAttribute('href', tabUnread ? '/favicon-unread.svg' : '/favicon.svg');
  }, [tabUnread]);
  useEffect(() => {
    const viewSession = () => {
      if (document.hidden) return;
      setTabUnread(false);
      if (sid && unread?.userId === user?.id) markRead(sid);
    };
    viewSession();
    document.addEventListener('visibilitychange', viewSession);
    return () => document.removeEventListener('visibilitychange', viewSession);
  }, [sid, unread?.userId, user?.id]);
  useEffect(() => {
    historyRequest.current?.abort(); historyRequest.current = null;
    hasHistory.current = false; historyCursor.current = null;
    newerCursor.current = null;
    setPlanMode(undefined);
    setLatestTurn(null);
    followLatest.current = true; prependOffset.current = null;
    previousScrollTop.current = 0;
    setAwayFromBottom(false); setNewMessages(false);
    historyVersion.current++; fileVersion.current++; imageVersion.current++; setImages([]); setItems([]); setCursor(null); setRunning(false); setApprovals([]); setQuestionHistory(''); setRetry(null); setFilePath('');
    if (user) localStorage.setItem('codex-selection-' + user.id, JSON.stringify({ pid, sid }));
    if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(JSON.stringify({ type: 'subscribe', threadId: sid }));
    if (sid) void loadHistory();
    else setLoadingHistory(false);
  }, [pid, sid]);
  const timingIds = [...new Set(items.map(item => item.turnId).filter(Boolean))].join(',');
  useEffect(() => {
    if (!sid || questionHistory !== sid || !socketConnected || !status.connected) return;
    const request = new AbortController(), selected = { pid, sid }, liveAt = liveVersion.current;
    const turnAt = turnEventVersion.current, runId = status.runId;
    void (async () => {
      const known = turnTimes.sid === sid ? turnTimes.turns : {};
      const pending = new Set(timingIds.split(',').filter(id => id && (!known[id] || known[id].status === 'inProgress'))), visited = new Set<string>();
      let cursor: string | undefined;
      do {
        const query = new URLSearchParams({ view: 'timing' });
        if (cursor) query.set('cursor', cursor);
        const result = await api(sessionUrl(selected.pid, selected.sid) + '/history?' + query, { signal: request.signal });
        if (request.signal.aborted || selection.current.sid !== selected.sid) return;
        if (!cursor && turnEventVersion.current === turnAt) {
          const latest = result.turns[0];
          setLatestTurn(latest ? { sid: selected.sid, runId, id: latest.id, status: latest.status } : null);
        }
        setTurnTimes(current => {
          const turns = { ...(current.sid === selected.sid ? current.turns : {}) };
          for (const turn of result.turns as TurnTiming[]) {
            if (liveVersion.current === liveAt || !turns[turn.id]) turns[turn.id] = turn;
          }
          return { sid: selected.sid, turns };
        });
        for (const turn of result.turns) pending.delete(turn.id);
        cursor = result.nextCursor || undefined;
        if (cursor && visited.has(cursor)) throw new Error('执行端重复返回同一个轮次游标');
        if (cursor) visited.add(cursor);
      } while (cursor && pending.size);
    })().catch(() => { /* 旧执行端不支持时间元数据时保留正文，不补造时间。 */ });
    return () => request.abort();
  }, [pid, sid, questionHistory, timingIds, socketConnected, status.connected, status.runId, running]);
  useLayoutEffect(() => {
    fileVersion.current++;
    setFiles([]); exitSelection(); setPreview('');
    setDialog(current => current?.type.startsWith('delete-file') ? null : current);
  }, [filePanel, pid, filePath]);
  useEffect(() => { if (filePanel && pid) refreshFiles(); }, [filePanel, pid, sid, filePath, running]);
  function onChatScroll() {
    const viewport = scroll.current;
    if (!viewport) return;
    const scrollingUp = viewport.scrollTop < previousScrollTop.current;
    previousScrollTop.current = viewport.scrollTop;
    followLatest.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 72;
    setAwayFromBottom(!followLatest.current);
    if (followLatest.current) setNewMessages(false);
    if (scrollingUp && viewport.scrollTop <= 160 && historyCursor.current && !historyRequest.current) void loadHistory(true);
  }
  function jumpToLatest() {
    followLatest.current = true; setAwayFromBottom(false); setNewMessages(false);
    const viewport = scroll.current;
    if (viewport) viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' });
  }
  useLayoutEffect(() => {
    const viewport = scroll.current;
    if (!viewport) return;
    if (prependOffset.current !== null) {
      viewport.scrollTo({ top: viewport.scrollHeight - prependOffset.current, behavior: 'instant' });
      prependOffset.current = null;
    } else if (followLatest.current) viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' });
    else if (items.length || approvals.length) setNewMessages(true);
    previousScrollTop.current = viewport.scrollTop;
  }, [items.length, items.at(-1)?.text, approvals.length, running, cursor, turnTimes]);
  async function authenticate(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      if (mode === 'register') await post('/auth/register', { username, password });
      const result = await post('/auth/login', { username, password }); setUser(result.user); setPassword('');
    } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  }
  function openDialog(value: Dialog) { setNotice(''); setProjectLocation(null); setNewSessionModel(undefined); setDialog(value); setDialogValue(value.value || ''); setOldPassword(''); setMenu(false); setError(''); }
  async function confirmDialog(event: React.FormEvent) {
    event.preventDefault(); if (!dialog) return; setBusy(true); setError('');
    try {
      const p = dialog.project;
      if (dialog.type === 'project') {
        if (!projectLocation) return;
        const { project: created } = await post('/projects', { ...projectLocation, modelSettings: newSessionModel });
        setCreatedSessionIds(current => new Set([...current, ...created.sessions.map((session: Session) => session.id)]));
        setRecentThreadIds(current => new Set([...current, ...created.sessions.map((session: Session) => session.id)]));
        setCatalogIds(current => [created.id, ...current.filter(id => id !== created.id)]);
        setProjects(current => {
          const existing = current.find(project => project.id === created.id);
          const sessions = [...created.sessions, ...(existing?.sessions ?? []).filter(session => !created.sessions.some((added: Session) => added.id === session.id))];
          return [{ ...created, sessions }, ...current.filter(project => project.id !== created.id)];
        });
        selectSession(created.id, created.sessions[0]?.id || '');
        void refreshProjects().catch(e => setError(e.message));
      } else if (dialog.type === 'session' && p) {
        const result = await post(`/projects/${p.id}/sessions`, {
          name: status.capabilities?.renameThread === false ? undefined : dialogValue || '新会话', modelSettings: newSessionModel,
        });
        setCreatedSessionIds(current => new Set([...current, result.session.id]));
        setRecentThreadIds(current => new Set([...current, result.session.id]));
        setProjects(current => current.map(project => project.id === p.id
          ? { ...project, sessions: [result.session, ...project.sessions.filter(session => session.id !== result.session.id)] } : project));
        setPid(p.id); setSid(result.session.id); setDialog(null); if (isMobile) setSidebar(false);
        void refreshProjects().catch(e => setError(e.message));
        if (result.warning) setError(result.warning);
      } else if (dialog.type === 'rename-project' && p) {
        await api(`/projects/${p.id}`, { method: 'PATCH', body: JSON.stringify({ name: dialogValue }) }); await refreshProjects();
      } else if (dialog.type === 'rename-session' && p && dialog.session) {
        await api(sessionUrl(p.id, dialog.session.id), { method: 'PATCH', body: JSON.stringify({ name: dialogValue }) }); await refreshProjects();
      } else if (dialog.type === 'delete-project' && p) {
        await api(`/projects/${p.id}`, { method: 'DELETE' });
        projectRequest.current?.abort(); catalogRequest.current?.abort();
        projectsVersion.current++;
        setProjects(current => current.filter(project => project.id !== p.id));
        setSearchResults(current => current.filter(project => project.id !== p.id));
        setCatalogIds(current => current.filter(id => id !== p.id));
        setCatalogCursor(undefined);
        void loadProjectCatalog();
        if (selection.current.pid === p.id) { historyVersion.current++; setPid(''); setSid(''); setFilePanel(false); }
        void refreshProjects().catch(e => setError(e.message));
      } else if (dialog.type === 'archive-session' && p && dialog.session) {
        const archivedId = dialog.session.id;
        await post(sessionUrl(p.id, archivedId) + '/archive');
        if (selection.current.sid === archivedId) {
          historyVersion.current++;
          setSid('');
          setError('');
        }
        setProjects(current => current.flatMap(project => {
          if (project.id !== p.id) return [project];
          const sessions = project.sessions.filter(session => session.id !== archivedId);
          return sessions.length ? [{ ...project, sessions }] : [];
        }));
        void refreshProjects().catch(e => setError(e.message));
      } else if (dialog.type === 'delete-files' && p && dialog.selected) {
        const paths = dialog.selected.map(file => [filePath, file.name].filter(Boolean).join('/'));
        const result = await api(`/projects/${p.id}/files`, { method: 'DELETE', body: JSON.stringify({ paths }) });
        if (selection.current.pid !== p.id) return;
        if (result.failed.length) {
          const failed = new Set(result.failed);
          const names = dialog.selected.filter((_, i) => failed.has(paths[i])).map(file => file.name);
          setFileSelection(names);
          setBatchNotice(`已删除 ${result.deleted.length} 项，${names.length} 项未确认删除，请核对后重试。`);
        } else exitSelection();
        await refreshFiles();
      } else if (dialog.type === 'delete-file' && p && dialog.relative) {
        await api(`/projects/${p.id}/files?path=${encodeURIComponent(dialog.relative)}`, { method: 'DELETE' }); await refreshFiles();
      } else if (dialog.type === 'password') {
        await post('/auth/password', { oldPassword, newPassword: dialogValue }); setUser(null); setItems([]); setNotice('密码已修改，请重新登录');
      }
      setDialog(null);
    } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  }
  async function addFiles(selected: File[]) {
    if (!selected.length || busy || reading.current || !session) return;
    reading.current = true; setReadingFiles(true); setError('');
    const version = imageVersion.current;
    try {
      if (selected.some(file => file.type.startsWith('image/') && !['image/png','image/jpeg','image/webp','image/gif'].includes(file.type))) throw new Error('图片格式不受支持');
      const added: Attachment[] = [];
      for (const file of selected) {
        const image = file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(file.name);
        if (status.capabilities?.fileTransfer) {
          const receipt = await uploadFile(pid, session.id, file, image, percent => setUploadProgress(`${file.name} · ${percent}%`));
          if (version !== imageVersion.current) return;
          const preview = image ? URL.createObjectURL(file) : '';
          added.push({ data: preview, name: file.name, size: file.size, image, transferId: receipt.transferId });
        } else added.push(await new Promise<Attachment>((resolve, reject) => {
        const reader = new FileReader(); reader.onload = () => resolve({ data: String(reader.result), name: file.name, size: file.size, image: file.type.startsWith('image/') }); reader.onerror = () => reject(new Error('文件读取失败')); reader.readAsDataURL(file);
        }));
      }
      if (version !== imageVersion.current) return;
      setImages(current => [...current, ...added]);
    } catch (e: any) { setError(e.message); } finally { reading.current = false; setReadingFiles(false); setUploadProgress(''); }
  }
  async function pasteImages(event: React.ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.items).filter(item => item.type.startsWith('image/')).map(item => item.getAsFile()).filter((file): file is File => Boolean(file));
    if (!files.length) return;
    event.preventDefault();
    await addFiles(files);
  }
  async function send(event: React.FormEvent, message: string, clearMessage: () => void, steer = false, resumeTurnId?: string) {
    event.preventDefault(); if ((!message.trim() && !images.length && !resumeTurnId) || !session || busy || reading.current) return; setBusy(true); setError('');
    const selected = selection.current.sid;
    imageVersion.current++;
    const liveAt = liveVersion.current;
    const payload = { text: message, files: images.filter(file => !file.transferId),
      attachments: images.filter(file => file.transferId).map(file => file.transferId), steer, plan: steer ? undefined : planMode,
      modelSettings: steer || !canPickModel ? undefined : modelDraft, resumeTurnId };
    const fingerprint = JSON.stringify([message, payload.attachments, images.map(file => [file.name, file.size, file.data.length]),
      payload.plan, payload.modelSettings, steer, resumeTurnId]);
    const previous = pendingSend.current.get(selected);
    const requestId = previous?.fingerprint === fingerprint ? previous.requestId
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    pendingSend.current.set(selected, { fingerprint, requestId });
    try {
      const result = await post(sessionUrl() + '/messages', { ...payload, requestId });
      pendingSend.current.delete(selected);
      if (!steer) {
        setModelDraft(undefined);
        if (selection.current.sid === selected) sessionModels.refresh(false);
      }
      drafts.current.delete(selected);
      if (selection.current.sid === selected) {
        clearMessage(); setImages([]);
        if (result.duplicate) void loadHistory(false, true);
        else if (liveVersion.current === liveAt) setRunning(true);
        if (filePanel) await refreshFiles();
      }
    }
    catch (e: any) {
      if (e instanceof TypeError) {
        setError('发送结果待确认，草稿已保留。连接恢复后请查看会话。');
        void loadHistory(false, true);
      } else setError(e.message);
    } finally { setBusy(false); }
  }
  async function stop() { try { await post(sessionUrl() + '/stop'); } catch (e: any) { setError(e.message); } }
  const connected = status.connected && socketConnected;
  const waitingForAnswer = approvals.some(request => request.method === 'item/tool/requestUserInput' && request.params.isBlocking !== false);
  const asyncQuestions = useMemo(() => pendingQuestions(items), [items]);
  const pendingAsync = asyncQuestions.filter(question => !questionDrafts.current.get(JSON.stringify([sid, question.id]))?.submitted);
  const canSteer = status.capabilities?.steer !== false;
  const canArchiveThread = status.capabilities?.archiveThread !== false;
  const canDeleteProject = status.capabilities?.deleteProject === true;
  const canRenameThread = status.capabilities?.renameThread !== false;
  const canFiles = status.capabilities?.files !== false;
  const query = sessionQuery.trim().toLocaleLowerCase();
  const projectsById = new Map(projects.map(p => [p.id, p]));
  const matchingProjects = query ? mergeProjects(searchResults, projects.filter(project => project.name.toLocaleLowerCase().includes(query)))
    : catalogIds.flatMap(id => projectsById.get(id) ?? []);
  const projectNameCounts = new Map<string, number>();
  for (const p of matchingProjects) projectNameCounts.set(p.name, (projectNameCounts.get(p.name) ?? 0) + 1);
  const recentSessions = useMemo(() => (query ? mergeProjects(searchResults, projects.flatMap(project => {
    const sessions = project.sessions.filter(session => (project.name + ' ' + session.name).toLocaleLowerCase().includes(query));
    return sessions.length ? [{ ...project, sessions }] : [];
  })) : projects).flatMap(project => project.sessions.filter(session => query || recentThreadIds.has(session.id)).map(session => ({ project, session })))
    .sort((a, b) => sessionActivity(b.session) - sessionActivity(a.session) || a.session.id.localeCompare(b.session.id)), [projects, query, recentThreadIds, searchResults]);
  function selectResult(p: Project, s: Session) {
    setProjects(current => mergeProjects(current, [{ ...p, sessions: [s] }]));
    selectSession(p.id, s.id);
  }
  const pageLoading = query ? searchLoading : projectLoading;
  const sessionCursor = query ? searchCursor : projectCursor;
  function loadNextSessionPage() {
    if (pageLoading) return;
    if (query && searchCursor) void searchProjects(sessionQuery.trim(), searchCursor);
    else if (!query && projectCursor) void refreshProjects('', projectCursor).catch(e => setError(e.message));
  }
  function moreSessions() {
    setRecentLimit(value => value + 20);
    if (recentSessions.length <= recentLimit) loadNextSessionPage();
  }
  if (boot) return <div className="boot"><Logo/><span>正在连接工作空间…</span></div>;
  if (!user) return <main className="auth-page"><div className="auth-brand"><Logo/><strong>AI 助手</strong><span>Workspace</span></div><div className="auth-intro"><div className="eyebrow">YOUR IDEAS, IN MOTION</div><h1>从一个想法，<br/>到一个完成的项目。</h1><p>与你的 AI 助手 协作，让调研、文档和日常工作<br/>在一个专属空间里完成。</p><div className="auth-features"><span><Globe size={18}/> 浏览器调研</span><span><FileText size={18}/> 文档与报告</span><span><Terminal size={18}/> 代码与自动化</span></div><div className="auth-example"><span className="tiny-label">一个工作空间，无限可能</span><p>“整理最新资料，生成一份调研报告”</p><div><span className="dot"/> AI 助手 已准备好</div></div></div><section className="auth-card"><h2>{mode === 'login' ? '欢迎回来' : '创建你的账号'}</h2><p>{mode === 'login' ? '登录后继续共享项目与对话' : '登录后共享执行端工作空间'}</p><form onSubmit={authenticate}><label>账号<input name="username" autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} required minLength={3} maxLength={40} placeholder="输入账号"/></label><label>密码<input name="password" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} value={password} onChange={e => setPassword(e.target.value)} required minLength={8} maxLength={128} placeholder="至少 8 个字符"/></label>{error && <div role="alert" className="inline-error">{error}</div>}{notice && <div className="notice">{notice}</div>}<button className="primary auth-submit" disabled={busy}>{busy ? '正在处理…' : mode === 'login' ? '登录' : '注册并登录'}<ArrowUp size={17}/></button></form>{allowRegistration && <div className="auth-switch">{mode === 'login' ? '还没有账号？' : '已经有账号？'}<button onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setError(''); }}>{mode === 'login' ? '创建账号' : '返回登录'}</button></div>}<p className="auth-footnote">你的项目、对话与文件，始终有序。</p></section><div className="auth-theme"><ThemeSettings/></div><div className="auth-footer">AI ASSISTANT WORKSPACE <span>一个轻量、专注的协作空间</span></div></main>;
  return <div ref={app} className={'app ' + (!sidebar ? 'sidebar-hidden' : '')} onKeyDown={event => { if (event.key === 'Escape') {
    if (dialog) { if (!busy) setDialog(null); }
    else if (drawerOpen && !preview && !fileMultiSelect) closeDrawer();
  } }}>
    {drawerOpen && <div className="mobile-backdrop" aria-hidden="true" onClick={closeDrawer}/>}
    {sidebar && <aside className="sidebar" aria-label="项目与会话" ref={isMobile ? drawer : undefined}><div className="sidebar-top"><div className="brand"><Logo small/><strong>AI 助手</strong></div><button className="icon-button" title="收起侧栏" aria-label="收起侧栏" onClick={() => setSidebar(false)}><PanelLeftClose size={18}/></button></div><button className="new-project" onClick={() => openDialog({ type: 'project', title: '新建项目' })}><Plus size={18}/> 新建项目</button><label className="sidebar-search"><span>搜索项目或会话</span><input type="search" aria-label="搜索项目或会话" placeholder="搜索项目或会话…" value={sessionQuery} onChange={event => { setSessionQuery(event.target.value); setRecentLimit(8); }}/></label><nav className="project-tree" aria-label="会话导航">
      <div className="section-label">{query ? '搜索结果' : '最近会话'} <span>{recentSessions.length}</span></div>
      <div className="recent-sessions">{recentSessions.slice(0, recentLimit).map(({ project: p, session: s }) => <button key={s.id} className={'recent-session '+(sid===s.id?'active':'')} onClick={() => selectResult(p,s)} title={s.name+' · '+p.cwd}>{sessionIndicator(s,15)}<span><strong>{s.name}</strong><small>{p.name}</small></span></button>)}
      {recentSessions.length===0 && <p className="sidebar-empty">{query ? (matchingProjects.length ? '匹配的项目下暂无会话' : '没有找到匹配的会话') : '新建会话后会显示在这里'}</p>}
      {(recentSessions.length>recentLimit || sessionCursor) && <button className="load-more-sessions" disabled={pageLoading} onClick={moreSessions}>查看更多会话 <ChevronDown size={13}/></button>}</div>
      {(!query || matchingProjects.length > 0) && <div className="section-label project-section-label">项目 <span>{matchingProjects.length}</span></div>}{!query && projects.length === 0 && <p className="sidebar-empty">创建一个项目<br/>开始整理你的想法</p>}{matchingProjects.map(p => <div className="project-group" key={p.id}><div className={'project-row '+(pid===p.id?'selected-project':'')}><button className="project-label" title={p.cwd} onClick={() => { if (query) { setPid(p.id); setSid(p.sessions[0]?.id || ''); setCollapsed(v => ({...v,[p.id]:false})); setSessionQuery(''); setRecentLimit(8); return; } if (!isMobile || pid !== p.id) { setPid(p.id); setSid(p.sessions[0]?.id || ''); } setCollapsed(v => ({...v,[p.id]:!(v[p.id] ?? (pid!==p.id))})); }}>{(collapsed[p.id] ?? (pid!==p.id)) ? <ChevronRight size={13}/> : <ChevronDown size={13}/>}<Folder size={16}/><span>{p.name}{(projectNameCounts.get(p.name) ?? 0) > 1 && <small className="project-parent">{projectParent(p.cwd)}</small>}</span></button><div className="row-actions"><button title="创建会话" onClick={() => openDialog({type:'session',title:'创建会话',project:p})}><Plus size={14}/></button><button disabled title="目录分组名称由执行端路径决定" onClick={() => openDialog({type:'rename-project',title:'重命名项目',value:p.name,project:p})}><Pencil size={13}/></button><button disabled={busy||!connected||!canDeleteProject} title={canDeleteProject?"删除项目及全部会话":"更新执行端连接服务后可删除项目"} onClick={() => openDialog({type:'delete-project',title:'删除项目',project:p})}><Trash2 size={13}/></button></div></div>{!query && !(collapsed[p.id] ?? (pid!==p.id)) && <ProjectSessions key={status.runId} project={p} createdIds={createdSessionIds}
        onPage={page => {
          setProjects(current => mergeProjects(current, [page]));
          if (selection.current.pid === page.id && !selection.current.sid && page.sessions.length) setSid(page.sessions[0].id);
        }}
        renderSession={s => <div className={'session-row '+(sid===s.id?'active':'')} key={s.id}><button onClick={() => selectSession(p.id,s.id)}>{sessionIndicator(s,14)}<span>{s.name}</span></button><div className="row-actions"><button title={canRenameThread?"重命名会话":"更新桌面连接服务后可修改名称"} disabled={!canRenameThread} onClick={() => openDialog({type:'rename-session',title:'重命名会话',value:s.name,project:p,session:s})}><Pencil size={12}/></button><button title="归档会话" disabled={!canArchiveThread} onClick={() => openDialog({type:'archive-session',title:'归档会话',project:p,session:s})}><Archive size={12}/></button></div></div>}>
        <button className="add-session" onClick={() => openDialog({type:'session',title:'创建会话',project:p})}><Plus size={13}/> 新会话</button>
      </ProjectSessions>}</div>)}
      {query ? searchCursor && <button className="load-more-sessions" disabled={searchLoading} onClick={loadNextSessionPage}>加载更多搜索结果 <ChevronDown size={13}/></button>
        : catalogCursor !== null && <button className="load-more-sessions" disabled={catalogLoading} onClick={() => void loadProjectCatalog(catalogCursor)}>{catalogLoading ? '正在加载…' : '加载更多项目'} <ChevronDown size={13}/></button>}
      </nav><div className="sidebar-bottom"><div className="connection"><span className={'dot '+(!connected?'offline':'')}/>{connected?'AI 助手 已连接':'正在等待连接'}<span className="mqtt-label">MQTT</span></div><button className="user-button" onClick={() => setMenu(!menu)}><span className="avatar">{user.username[0].toUpperCase()}</span><span>{user.username}<small>共享工作空间</small></span><Settings2 size={16}/></button>{menu && <div className="user-menu"><ThemeSettings/><button onClick={() => openDialog({type:'password',title:'修改密码'})}><KeyRound size={16}/> 修改密码</button><button onClick={async () => { await post('/auth/logout'); setUser(null); setItems([]); }}><LogOut size={16}/> 退出登录</button></div>}</div></aside>}
    <main className="main" inert={drawerOpen}><header className="main-header"><div className="breadcrumb">{!sidebar && <button className="icon-button" onClick={() => setSidebar(true)} title="展开侧栏" aria-label="展开侧栏"><PanelLeftOpen size={19}/></button>}<span>{project?.name || '工作空间'}</span>{session && <><ChevronRight size={13}/><strong>{session.name}</strong></>}</div><button className={'file-toggle '+(filePanel?'selected':'')} onClick={toggleFiles} disabled={!project||!canFiles} aria-expanded={filePanel}><Files size={16}/> 文件</button></header>
    {error && <div role="alert" className="error-banner"><AlertCircle size={16}/><span>{error}</span><button onClick={() => setError('')} aria-label="关闭错误"><X size={15}/></button></div>}
    {!error && retry && retry.sessionId === sid && <div role="status" className="error-banner"><AlertCircle size={16}/><span>{retry.message}</span><button onClick={() => setRetry(null)} aria-label="关闭重连提示"><X size={15}/></button></div>}
    <div className="chat-region"><div className="chat-scroll" ref={scroll} onScroll={onChatScroll}>{!session ? <div className="welcome"><Logo/><div className="eyebrow">LET’S BUILD SOMETHING</div><h1>{project ? '让这个项目，向前一步。' : '今天，想完成什么？'}</h1><p>{project ? '新建一个会话，开始与你的 AI 助手 协作。' : '从一个项目开始，把想法变成实际成果。'}</p><button className="primary" onClick={() => openDialog(project ? {type:'session',title:'创建会话',project} : {type:'project',title:'新建项目'})}><Plus size={17}/>{project?'新建会话':'选择工作目录'}</button><div className="suggestions"><div><Globe/><strong>探索与调研</strong><span>浏览公开资料，整理关键发现</span></div><div><FileText/><strong>文档与报告</strong><span>生成可下载的办公文件</span></div><div><Terminal/><strong>构建与自动化</strong><span>让重复工作自动完成</span></div></div></div> : <div className="conversation">{cursor && <div className="history-more" role="status">{loadingHistory ? '正在加载历史消息…' : ''}</div>}{loadingHistory && items.length===0 && <div className="history-loading">正在加载会话…</div>}{items.length===0 && !loadingHistory && <div className="session-welcome"><Logo/><h2>从这里开始</h2><p>描述你想完成的任务，AI 助手 将在这个项目里工作。</p></div>}<TimedItems items={items} projectId={pid} threadId={sid} lowData={isMobile} turns={turnTimes.sid === sid ? turnTimes.turns : {}} connected={connected}/>{running && !waitingForAnswer && <div className="working"><span className="pulse"/>{turnTimes.sid === sid && Object.values(turnTimes.turns).some(turn => turn.status === 'inProgress') ? Object.values(turnTimes.turns).filter(turn => turn.status === 'inProgress').slice(-1).map(turn => <TurnTime key={turn.id} turn={turn} connected={connected}/>) : ' AI 助手 正在工作'}<span className="working-hint">{canSteer ? '可以追加要求或停止任务' : '可以停止任务'}</span></div>}{approvals.map(a => a.method === 'mcpServer/elicitation/request' ? <ElicitationForm key={JSON.stringify([sid, a.id])} request={a.params} respond={async answer => {
      await post(sessionUrl()+'/approval', {requestId:a.id, ...answer});
      if (selection.current.sid === sid) setApprovals(current => current.filter(request => request !== a));
    }}/> : a.method === 'item/tool/requestUserInput' ? (() => {
      const key = JSON.stringify([status.runId, sid, a.id]);
      return <UserInputRequest key={key} draft={questionDraft(key)} questions={a.params.questions || []}
        blocking={a.params.isBlocking !== false} disabled={!connected || questionHistory !== sid}
        onSubmit={async answers => {
          await post(sessionUrl() + '/approval', { runId: status.runId, requestId: a.id, answers });
          questionDrafts.current.delete(key);
          if (selection.current.sid === sid) setApprovals(current => current.filter(request => request !== a));
        }}/>;
    })() : <div className="approval" key={String(a.id)}><strong>AI 助手 需要你的确认</strong><p>{a.params?.reason || a.params?.command || a.method}</p>{a.method === 'item/permissions/requestApproval' && <pre className="permission-request">{JSON.stringify(a.params.permissions, null, 2)}</pre>}{['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'].includes(a.method) ? <div>{['accept','decline'].map(decision => <button key={decision} onClick={async () => { try { await post(sessionUrl()+'/approval',{requestId:a.id,decision}); setApprovals(v=>v.filter(x=>x.id!==a.id)); }catch(e:any){setError(e.message)} }}>{decision==='accept'?'允许':'拒绝'}</button>)}</div> : <p>此请求类型暂不支持，请停止任务后调整要求。</p>}</div>)}{pendingAsync.map(question => {
      const key = JSON.stringify([sid, question.id]);
      const draft = questionDraft(key);
      return <UserInputRequest key={key} draft={draft} blocking={false} disabled={!connected || questionHistory !== sid}
        questions={[{ id: question.id, header: '', question: question.title, isOther: true,
          options: question.options.map(label => ({ label })) }]}
        onSkip={() => { draft.submitted = true; draft.answers.clear(); setQuestionRevision(value => value + 1); }}
        onSubmit={async answers => {
          const answer = answers[question.id].answers[0];
          if (draft.requestId && draft.answer !== answer) throw new Error('上一条回答结果待确认，请先刷新查看问题状态。');
          draft.answer = answer;
          const requestId = draft.requestId ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
          try { await post(sessionUrl() + '/messages', { questionId: question.id, answer, requestId }); }
          catch (e: any) { if (e.status && ![503, 504].includes(e.status)) draft.requestId = undefined; throw e; }
          draft.submitted = true; draft.answers.clear(); setQuestionRevision(value => value + 1);
        }}/>;
    })}</div>}</div>
    {session && awayFromBottom && <button type="button" className="jump-latest" onClick={jumpToLatest} aria-label="回到最新消息" title="回到最新消息"><ChevronDown size={19}/>{newMessages && <span>有新消息</span>}</button>}</div>
    <ComposerDraft key={sid} drafts={drafts.current} sessionId={sid} isMobile={isMobile}>{(message, setMessage, input) => {
      const hasContent = Boolean(message.trim() || images.length);
      const currentTurn = latestTurn?.sid === sid && latestTurn.runId === status.runId ? latestTurn : null;
      const resumeTurnId = !hasContent && !running && currentTurn?.status === 'interrupted' ? currentTurn.id : undefined;
      const suggestionTurn = session && connected && !running && !busy && !waitingForAnswer && status.capabilities?.nextPrompt &&
        currentTurn?.status === 'completed' ? currentTurn.id : undefined;
      const canSubmit = Boolean((hasContent || resumeTurnId) && session && connected && !busy && !readingFiles && !waitingForAnswer && (!running || canSteer));
      const submit = (event: React.FormEvent) => {
        event.preventDefault();
        if (canSubmit) void send(event, message, () => setMessage(''), running, resumeTurnId);
      };
      return <NextPrompt scope={suggestionTurn ? JSON.stringify([sid, status.runId, suggestionTurn]) : null}
        sessionId={sid} seenTurns={seenSuggestionTurns.current} isMobile={isMobile} message={message} setMessage={setMessage}
        generate={signal => api(sessionUrl() + '/next-prompt', { method: 'POST', body: JSON.stringify({ turnId: suggestionTurn }), signal })}>
        {(suggestionButton, suggestionFeedback) => <div className="composer-wrap">{uploadProgress && <div className="notice" role="status">正在上传 {uploadProgress}，失败后重新选择文件可续传</div>}
      {session && status.capabilities?.goals?.read && <SessionGoal key={JSON.stringify([pid, sid, status.runId])}
        url={sessionUrl() + '/goal'} api={api} connected={connected} revision={goalRevision} capabilities={status.capabilities.goals} reportError={setError}/>}
      <form className="composer" onSubmit={submit}>
    <div className="composer-extra">{session && <TaskStatus key={sid} summary={taskSummary?.sid === sid && taskSummary.runId === status.runId ? taskSummary.summary : null} running={running} connected={connected} waiting={approvals.some(request => request.params?.isBlocking !== false)}/>}
    {images.length > 0 && <div className="image-attachments">{images.map((file,index) => <div className="image-attachment" key={index} title={`${file.name} · ${formatBytes(file.size)}`}>{file.image ? <img src={file.data} alt={`待发送图片 ${index+1}`}/> : <div className="file-attachment"><FileText size={22}/><span>{file.name}<small>{formatBytes(file.size)}</small></span></div>}<button type="button" aria-label={`移除${file.image ? '图片' : '附件'} ${index+1}`} disabled={busy} onClick={() => setImages(current => current.filter((_,i) => i !== index))}><X size={14}/></button></div>)}</div>}
    </div>
    {suggestionFeedback}
    <textarea ref={input} aria-label="发送消息" value={message} onChange={e => setMessage(e.target.value)} onPaste={pasteImages} placeholder={waitingForAnswer ? '请先在问题卡片中回答' : session ? '描述任务，或粘贴图片…' : '先创建一个项目和会话'} disabled={!session||busy||waitingForAnswer} onKeyDown={e => {if(!isMobile&&e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){submit(e)}}}/><div className="composer-bottom"><div className="composer-settings">{status.capabilities?.plan && session ? <button type="button" className="mode-button" disabled={running || busy} aria-pressed={planMode === true} onClick={() => setPlanMode(value => !value)}>{planMode ? '计划模式' : '普通模式'}</button> : <><span className="dot"/> AI 助手</>}{canPickModel && session && <SessionModelPicker {...sessionModels} disabled={!connected || running || busy} value={modelDraft} onChange={setModelDraft}/>}</div><div><input ref={fileInput} type="file" multiple hidden onChange={e => { addFiles(Array.from(e.target.files || [])); e.currentTarget.value = ''; }}/><button type="button" className="icon-button" title="添加文件（支持分块上传和断点续传）" aria-label="添加文件" disabled={!session||busy||readingFiles||!canFiles} onClick={() => fileInput.current?.click()}><Plus size={18}/></button>{suggestionButton}<span className="enter-hint">{running?(canSteer?'追加到当前任务':'等待当前任务完成'):resumeTurnId?'Enter 继续任务':'Enter 发送 · Shift + Enter 换行'}</span>{running && <button type="button" className="stop-button" title="停止任务" aria-label="停止任务" onClick={stop}><Square size={14} fill="currentColor"/></button>}<button type="submit" className="send-button" aria-label={resumeTurnId?'继续任务':running?'追加要求':'发送消息'} title={resumeTurnId?'继续任务':undefined} disabled={!canSubmit}>{resumeTurnId?<Play size={18}/>:<ArrowUp size={18}/>}</button></div></div></form><div className="composer-note">AI 助手 可能会出错，请核对重要信息。<span>所有登录用户共享当前执行端</span></div></div>}
      </NextPrompt>;
    }}</ComposerDraft></main>
    {preview && project && <Suspense fallback={<div className="modal-backdrop" role="status">正在打开预览…</div>}>
      <FilePreview projectId={pid} folder={filePath} files={files.filter(file => !file.directory)}
        name={preview} select={setPreview} formatBytes={formatBytes}/>
    </Suspense>}
    {filePanel && project && <aside className="file-panel" aria-label="项目文件" ref={isMobile ? drawer : undefined}>
      <div className="file-header"><strong>项目文件</strong><div>
        <button disabled={(!files.length && !fileMultiSelect) || busy} onClick={() => fileMultiSelect ? exitSelection() : setFileMultiSelect(true)}>{fileMultiSelect?'取消':'多选'}</button>
        <button title="刷新文件" disabled={loadingFiles} onClick={refreshFiles}><RefreshCw className={loadingFiles?'session-spinner':''} size={15}/></button>
        <button title="关闭文件" onClick={() => setFilePanel(false)}><X size={17}/></button>
      </div></div>
      <div className="file-path"><button disabled={!filePath} onClick={() => setFilePath(filePath.split('/').slice(0,-1).join('/'))}><ArrowLeft size={14}/></button><span>{filePath || project.name}</span></div>
      {fileMultiSelect && <div className="file-select-bar"><label><input type="checkbox" ref={input => { if (input) input.indeterminate = selectedFiles.length > 0 && selectedFiles.length < files.length; }} checked={files.length>0 && fileSelection.length===files.length} onChange={e=>setFileSelection(e.target.checked ? files.map(f=>f.name) : [])}/> 全选</label><span>已选择 {fileSelection.length} 项</span></div>}
      {!loadingFiles && files.length===0 && <div className="file-empty"><FolderOpen size={30}/><p>文件夹是空的</p><span>AI 助手 生成的文件会出现在这里</span></div>}
      <div className="file-list">{files.map(file => {
        const relative=[filePath,file.name].filter(Boolean).join('/'), selected=selectedNames.has(file.name);
        const toggle=()=>setFileSelection(current=>current.includes(file.name)?current.filter(name=>name!==file.name):[...current,file.name]);
        return <div className={'file-row '+(selected?'file-selected':'')} key={file.name} onClick={fileMultiSelect ? toggle : undefined}>
          {fileMultiSelect && <input type="checkbox" aria-label={'选择 '+file.name} checked={selected} onClick={e => e.stopPropagation()} onChange={toggle}/>}
          <button className="file-name" tabIndex={fileMultiSelect ? -1 : 0} onClick={() => !fileMultiSelect && (file.directory ? setFilePath(relative) : setPreview(file.name))} title={file.name}>{file.directory?<Folder size={17}/>:<FileIcon name={file.name}/>}<span>{file.name}<small>{file.directory?'文件夹':formatBytes(file.size)}</small></span></button>
          {!fileMultiSelect && <div>{!file.directory && <a title="下载文件" aria-label={'下载 '+file.name} href={`/api/projects/${pid}/download?path=${encodeURIComponent(relative)}`}><Download size={15}/></a>}<button title={file.directory?'删除文件夹':'删除文件'} disabled={busy||running} aria-label={'删除 '+file.name} onClick={() => openDialog({type:'delete-file',title:file.directory?'删除文件夹':'删除文件',project,file,relative})}><Trash2 size={14}/></button></div>}
        </div>;
      })}</div>
      {fileMultiSelect && batchNotice && <div className="error-banner" role="alert"><span>{batchNotice}</span>
        <button aria-label="关闭删除提示" onClick={() => setBatchNotice('')}><X size={15}/></button></div>}
      {fileMultiSelect ? <div className="file-batch-footer">
        <span aria-live="polite">{selectedFiles.some(f => !f.directory && f.size == null) ? '部分大小未知' : '文件合计 ' + formatBytes(selectedBytes)}</span>
        <button className="danger" disabled={busy || running || !connected || loadingFiles || !selectedFiles.length}
          onClick={() => openDialog({type:'delete-files', title:'批量删除', project, selected:selectedFiles})}>
          <Trash2 size={14}/>删除 {selectedFiles.length} 项
        </button>
      </div> : <div className="files-foot">{loadingFiles ? '正在读取…' : `${files.length-folders} 个文件 · ${folders} 个文件夹`}</div>}
      {fileMultiSelect && selectedFiles.some(f => f.directory) && <small className="folder-note">合计不含文件夹内容</small>}
    </aside>}
    {dialog && <div className="modal-backdrop" onMouseDown={e => {if(e.target===e.currentTarget&&!busy)setDialog(null)}}><section className="modal" role="dialog" aria-modal="true" aria-label={dialog.title}><div className="modal-title"><h2>{dialog.title}</h2><button className="icon-button" disabled={busy} onClick={() => setDialog(null)}><X size={18}/></button></div><form onSubmit={confirmDialog}>{dialog.selected ? <BatchWarning files={dialog.selected}/> : dialog.type==='archive-session' ? <p className="delete-warning">确定归档「{dialog.session?.name}」？会话将从共享列表移除，历史、目录和文件会保留。</p> : dialog.type.startsWith('delete') ? <p className="delete-warning">确定删除「{dialog.file?.name || dialog.session?.name || dialog.project?.name}」？{dialog.type==='delete-project'?'将永久删除该项目下全部会话（含已归档会话及派生子会话），所有登录用户都会受到影响，历史无法恢复。目录和文件保留。':dialog.file?.directory?'将删除该文件夹及全部内容，无法恢复。':'此操作不可恢复。'}</p> : <>{dialog.type==='password' && <label>原密码<input type="password" value={oldPassword} onChange={e=>setOldPassword(e.target.value)} required autoComplete="current-password"/></label>}{dialog.type==='project' ? <ProjectLocation request={api} onChange={setProjectLocation}/> : dialog.type==='session'&&!canRenameThread ? <p className="delete-warning">将在当前项目中创建新会话。当前桌面连接服务尚未支持自定义名称，更新后可修改名称。</p> : <label>{dialog.type==='password'?'新密码':'名称'}<input autoFocus value={dialogValue} type={dialog.type==='password'?'password':'text'} onChange={e=>setDialogValue(e.target.value)} placeholder={dialog.type==='password'?'至少 8 个字符':'输入名称'} required minLength={dialog.type==='password'?8:1} maxLength={dialog.type==='password'?128:undefined} autoComplete={dialog.type==='password'?'new-password':'off'}/></label>}</>}{canPickModel && creatingSession && <NewSessionModelPicker {...creationModels} disabled={!connected || busy} value={newSessionModel} onChange={setNewSessionModel}/>}{dialog.type==='project' && notice && <div className="notice">{notice}</div>}{error && <div className="inline-error">{error}</div>}<div className="modal-buttons"><button type="button" className="secondary" disabled={busy} onClick={()=>setDialog(null)}>取消</button><button className={dialog.type.startsWith('delete')?'danger':'primary'} disabled={busy||(dialog.selected && (running || !connected))||(dialog.type==='project'&&!projectLocation)}>{busy?'正在处理…':dialog.type==='archive-session'?'确认归档':dialog.type.startsWith('delete')?'确认删除':'确定'}</button></div></form></section></div>}
  </div>;
}
function ComposerDraft({ drafts, sessionId, isMobile, children }: {
  drafts: Map<string, string>; sessionId: string; isMobile: boolean;
  children: (message: string, setMessage: (value: string) => void, input: React.Ref<HTMLTextAreaElement>) => React.ReactNode;
}) {
  const [message, setMessage] = useState(() => drafts.get(sessionId) || '');
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = input.current;
    if (!isMobile || !element || CSS.supports('field-sizing', 'content')) return;
    const resize = () => {
      const scrollTop = element.scrollTop;
      element.style.setProperty('--composer-text-height', '0px');
      element.style.setProperty('--composer-text-height', element.scrollHeight + 'px');
      element.scrollTop = scrollTop;
    };
    resize();
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('resize', resize);
      element.style.removeProperty('--composer-text-height');
    };
  }, [isMobile, message]);
  return children(message, value => {
    if (value) drafts.set(sessionId, value);
    else drafts.delete(sessionId);
    setMessage(value);
  }, input);
}
function BatchWarning({files}: {files: ProjectFile[]}) {
  const folders = files.filter(file => file.directory).length;
  return <div className="delete-warning">
    确定删除 {files.length - folders} 个文件和 {folders} 个文件夹？
    <ul className="delete-list">{files.map(file => <li key={file.name}>{file.name}{file.directory && '/'}</li>)}</ul>
    {folders > 0 && '所选文件夹内的全部内容也会被删除。'}所有登录用户都会受到影响，删除后无法恢复。
  </div>;
}
function compareFiles(a: ProjectFile, b: ProjectFile) {
  return Number(a.directory) - Number(b.directory) ||
    (b.modifiedAt ?? -Infinity) - (a.modifiedAt ?? -Infinity) ||
    a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
}
function formatBytes(value: number | null) {
  if (value == null) return '大小未知';
  if (value < 1024) return value + ' B';
  const unit = Math.min(4, Math.floor(Math.log2(value) / 10));
  return (value / 1024 ** unit).toFixed(1) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][unit];
}
function MessageImages({content,projectId}:{content:any[];projectId:string}) {
  return <div className="message-images">{content.filter(c => c.type === 'localImage' || c.type === 'image').map((image,index) => {
    const local = typeof image.path === 'string' ? image.path : '';
    const src = local ? `/api/projects/${projectId}/image?path=${encodeURIComponent(local)}` : /^data:image\/(png|jpeg|webp|gif);base64,/.test(image.url || '') ? image.url : '';
    return src ? <MessageImage key={src} src={src} index={index}/> : <span key={index}>[图片]</span>;
  })}</div>;
}
function MessageImage({src, index}:{src:string; index:number}) {
  return <ReplyImage src={src} alt={`消息图片 ${index + 1}`}/>;
}
function MessageFile({name, relative, projectId}:{name:string; relative:string; projectId:string}) {
  const [error, setError] = useState('');
  const url = `/api/projects/${projectId}/download?path=${encodeURIComponent(relative)}`;
  async function download(event: React.MouseEvent) {
    event.preventDefault(); setError('');
    try {
      const response = await fetch(url, { method: 'HEAD' });
      if (!response.ok) throw new Error(response.status === 404 ? '文件不存在或已删除' : '文件下载失败');
      const link = document.createElement('a'); link.href = url; link.download = name; link.click();
    } catch (e: any) { setError(e.message); }
  }
  return <span className="message-file"><File size={16}/><a href={url} onClick={download}>{name}</a>{error && <small role="alert">{error}</small>}</span>;
}
function UserMessage({content, projectId, time}:{content:any[]; projectId:string; time?:number}) {
  const text = content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  const replies = parseQuestionReply(text);
  if (replies) return <div className="user-message"><div>{replies.map((reply, i) =>
    <p className="question-answer" key={i}><span>{reply.question}</span>{reply.answer}</p>)}<MessageTime value={time}/></div></div>;
  return <div className="user-message"><div><MessageImages content={content} projectId={projectId}/>{text.split('\n').map((line:string, index:number) => {
    if (line.startsWith('附件：')) {
      try {
        const file = JSON.parse(line.slice(3));
        if (typeof file.name === 'string' && typeof file.path === 'string' && /^attachments\/(?:\d{8}\/)?[^/\\]+$/.test(file.path)) return <MessageFile key={index} name={file.name} relative={file.path} projectId={projectId}/>;
      } catch { /* 普通消息中的同名文本按原样显示。 */ }
    }
    return <React.Fragment key={index}>{line}{'\n'}</React.Fragment>;
  })}<MessageTime value={time}/></div></div>;
}
function DeferredOutput({ item, projectId, threadId }: { item: Item; projectId: string; threadId: string }) {
  const [output, setOutput] = useState<string | null>(null), [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  async function load() {
    if (loading || !item.turnId) return;
    setLoading(true); setError('');
    try {
      const query = new URLSearchParams({ view: 'items', turn: item.turnId, output: item.id });
      const result = await api(`/projects/${projectId}/sessions/${threadId}/history?${query}`);
      setOutput(result.output);
    } catch (e: any) { setError(e.message); }
    finally { setLoading(false); }
  }
  return output === null ? <div className="tool-output">
    <button type="button" className="secondary" onClick={load} disabled={loading}>{loading ? '正在加载…' : '加载完整输出'}</button>
    {error && <p role="alert">{error}</p>}
  </div> : <pre className="tool-output">{output}</pre>;
}

function TimedItems({ items, turns, connected, ...props }: { items: Item[]; turns: Record<string, TurnTiming>; connected: boolean; projectId: string; threadId: string; lowData: boolean }) {
  let previous: number | undefined;
  const last = new Map(items.map((item, i) => [item.turnId, i]));
  return <>{items.map((item, i) => {
    const time = ['userMessage', 'agentMessage'].includes(item.type) ? messageTime(item) : undefined;
    const divide = time !== undefined && separator(time, previous);
    if (time !== undefined) previous = time;
    const turn = item.turnId ? turns[item.turnId] : undefined;
    return <React.Fragment key={item.id}>
      {divide && <TimeSeparator value={time!}/>}
      <ChatItem item={item} {...props}/>
      {turn && turn.status !== 'inProgress' && last.get(item.turnId) === i && <TurnTime turn={turn} connected={connected}/>}
    </React.Fragment>;
  })}</>;
}
const ChatItem = memo(function ChatItem({item, projectId, threadId, lowData}:{item:Item; projectId:string; threadId:string; lowData:boolean}) {
  if(item.type==='reasoning')return null;
  if(item.type==='userMessage')return <UserMessage content={item.content || []} projectId={projectId} time={messageTime(item)}/>;
  if(item.type==='agentMessage') {
    const label = <><Logo small/><span>AI 助手</span><MessageTime value={messageTime(item)}/></>;
    return <article className="agent-message">
      <Suspense fallback={<><div className="agent-label">{label}</div><div className="markdown plain-reply">{item.text}</div></>}>
        <ReplyMarkdown text={item.text || ''} projectId={projectId} lowData={lowData} label={label}/>
      </Suspense>
    </article>;
  }
  if(item.type==='imageView')return <Suspense fallback={<span>正在加载图片…</span>}><ReturnedImage value={(item as Item & {path:string}).path} projectId={projectId} lowData={lowData}/></Suspense>;
  if(item.type==='commandExecution')return <details className="tool-item"><summary><Terminal size={14}/><span>{item.status==='inProgress'?'正在执行命令':'执行命令'}</span><small>{item.status==='completed'?'完成':item.status==='inProgress'?'运行中':item.status}</small>{typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs >= 0 && <small className="tool-duration">{duration(item.durationMs,true)}</small>}<ChevronDown size={13}/></summary><pre>{item.command}</pre>{item.outputDeferred ? <DeferredOutput item={item} projectId={projectId} threadId={threadId}/> : item.aggregatedOutput && <pre className="tool-output">{item.aggregatedOutput}</pre>}</details>;
  if(item.type==='fileChange')return <details className="tool-item"><summary><FileText size={14}/><span>文件修改</span><ChevronDown size={13}/></summary><pre>{JSON.stringify(item.changes,null,2)}</pre></details>;
  return <div className="other-event"><Check size={13}/>{item.type}</div>;
});
createRoot(document.getElementById('root')!).render(<App/>);
