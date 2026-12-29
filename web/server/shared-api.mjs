import express from 'express';
import { previewKind } from '../preview.mjs';
import { externalUrl, formFields, validField } from '../elicitation.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import sharp from 'sharp';
import { FileTransport, chunkBytes, checksum } from './file-transport.mjs';
import { Locks, HttpError, requireValue, displayName } from './storage.mjs';
import { decodeImages, decodeFiles } from './images.mjs';
import { absolute, childPath, isTemporaryProjectPath, projectId, projectOf, sessionOf, listThreadPage, listThreads, checkedPath, imageLocation, projectOptions, linuxProjectPath } from './app-workspace.mjs';
import { historyPage } from './history-page.mjs';
import { projectCatalog } from './project-catalog.mjs';
import { modelCatalog } from './model-catalog.mjs';
import { taskStatus } from './task-status.mjs';
import { normalizeAnswers, parseQuestionReply, pendingQuestions, questionKey, questionReply } from '../user-input.mjs';

export function sharedApi(bus, config, broadcast) {
  const router = express.Router(), locks = new Locks(), admissions = new Locks();
  const transport = bus.client ? new FileTransport(bus) : null;
  const context = new AsyncLocalStorage();
  // A multi-step HTTP operation must never continue writing to a different endpoint.
  bus = new Proxy(bus, { get(target, key) {
    const value = Reflect.get(target, key);
    if (key === 'rpc' || key === 'publish') return (...args) => {
      const request = context.getStore();
      if (request && request.runId !== target.state.runId) return Promise.reject(new HttpError(503, '执行端连接已变化，请重新查询后操作'));
      return value.apply(target, args);
    };
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  router.use((req, res, next) => context.run({ runId: bus.state.runId }, next));
  const reservations = new Map(), approvals = new Map(), submitted = new Map(), answeredQuestions = new Map(), deletingProjects = new Set();
  const asyncQuestions = new Map();
  const pendingSuggestions = new Set();
  const waiting = t => Boolean(t.status?.activeFlags?.includes('waitingOnUserInput'));
  const listedSession = t => ({ ...sessionOf(t), running: t.status?.type === 'active' || reservations.has(t.id), waiting: waiting(t) });
  const catalogPage = projectCatalog(bus, listedSession);
  const models = modelCatalog(bus, config.modelProviders);
  const metrics = taskStatus((sessionId, summary) => broadcast(null, { type: 'task-status', sessionId, summary }));
  const goalCapabilities = () => ({
    read: bus.supports('thread/goal/get'), update: bus.supports('thread/goal/set'), clear: bus.supports('thread/goal/clear'),
  });
  const capabilities = () => ({ steer: bus.supports('turn/steer'), plan: bus.supports('config/read') && bus.supports('turn/start'),
    models: models.supported(), goals: goalCapabilities(), nextPrompt: bus.supports('thread/sample'),
    renameThread: bus.supports('thread/name/set'), archiveThread: bus.supports('thread/archive'), deleteProject: bus.supports('thread/delete'),
    files: bus.supports('fs/readDirectory') && bus.supports('fs/readFile'), shared: true,
    fileTransfer: transport?.limits(), maxFileBytes: transport?.limits() ? transport.limits().maxFileBytes : null });
  const status = () => ({ connected: bus.ready(), state: bus.state.state, runId: bus.state.runId,
    activeTasks: reservations.size, maxConcurrentTasks: null, capabilities: capabilities() });
  let runId, metricsRunId;
  bus.on('status', () => {
    if (bus.ready()) {
      if (metricsRunId !== bus.state.runId) metrics.clear();
      metricsRunId = bus.state.runId;
    } else metrics.disconnected();
    if (runId !== bus.state.runId || !bus.ready()) { reservations.clear(); approvals.clear(); answeredQuestions.clear(); asyncQuestions.clear(); }
    runId = bus.state.runId;
    broadcast(null, { type: 'status', ...status() });
  });
  bus.on('notification', (message, generation) => {
    if (generation !== bus.state.runId) return;
    const params = message.params || {}, id = params.threadId || params.thread?.id;
    if (message.method === 'serverRequest/resolved') approvals.delete(String(params.requestId));
    if (!id) return;
    if (['thread/goal/updated', 'thread/goal/cleared'].includes(message.method)) {
      broadcast(null, { type: 'goal-changed', sessionId: id });
      return;
    }
    metrics.event(id, message.method, params);
    if (message.method === 'turn/started') reservations.set(id, params.turn.id);
    if (message.method === 'turn/completed') {
      reservations.delete(id);
      for (const [key, approval] of approvals) {
        if (approval.params?.threadId !== id) continue;
        if (approval.params.turnId != null && approval.params.turnId !== params.turn.id ||
          approval.method === 'mcpServer/elicitation/request' && approval.params.turnId == null) continue;
        approvals.delete(key);
      }
    }
    if (message.id !== undefined) approvals.set(String(message.id), message);
    broadcast(null, { type: 'rpc', sessionId: id, payload: message });
    if (message.method === 'item/completed' && (params.item?.questions?.length || params.item?.type === 'userMessage')) {
      const questions = asyncQuestions.get(id) ?? new Set();
      if (params.item.questions?.length) {
        params.item.questions.forEach((question, index) => questions.add(questionKey(params.item.id, index)));
      } else {
        const text = params.item.content?.filter(part => part.type === 'text').map(part => part.text).join('\n');
        const replies = parseQuestionReply(text);
        if (replies) for (const reply of replies) questions.delete(reply.questionItemId);
        else questions.clear();
      }
      if (questions.size) asyncQuestions.set(id, questions);
      else asyncQuestions.delete(id);
      broadcast(null, { type: 'question-activity', sessionId: id, async: Boolean(questions.size) });
    }
    if (['item/tool/requestUserInput', 'serverRequest/resolved', 'turn/completed'].includes(message.method) ||
      message.method === 'thread/status/changed' && params.status?.type === 'active') {
      const statusWaiting = params.status?.activeFlags?.includes('waitingOnUserInput');
      const pending = [...approvals.values()].some(request => request.method === 'item/tool/requestUserInput' && request.params.threadId === id);
      broadcast(null, { type: 'question-activity', sessionId: id, waiting: statusWaiting ?? pending });
    }
    if (['thread/started', 'thread/name/updated', 'thread/archived', 'thread/unarchived', 'thread/deleted'].includes(message.method)) {
      const created = message.method === 'thread/started' && params.thread?.cwd;
      const project = created ? { ...projectOf(params.thread.cwd), sessions: [sessionOf(params.thread)] } : undefined;
      broadcast(null, { type: 'projects-changed', project,
        removed: ['thread/archived', 'thread/deleted'].includes(message.method) ? id : undefined });
    }
  });
  function root(req) {
    const decoded = Buffer.from(req.params.pid, 'base64url').toString('utf8');
    requireValue(projectId(decoded) === req.params.pid, '目录标识无效');
    return absolute(decoded);
  }
  router.use('/projects/:pid', (req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) && deletingProjects.has(req.params.pid)) {
      return next(new HttpError(409, '项目正在删除，请稍后重试'));
    }
    next();
  });
  const reading = new Map();
  async function thread(req) {
    const threadId = req.params.sid;
    const key = JSON.stringify([context.getStore().runId, threadId]);
    let request = req.method === 'GET' && reading.get(key);
    if (!request) {
      request = bus.rpc('thread/read', { threadId });
      if (req.method === 'GET') {
        request = request.finally(() => reading.delete(key));
        reading.set(key, request);
      }
    }
    const result = await request;
    if (projectId(result.thread.cwd) !== req.params.pid) throw new HttpError(404, '会话不在此目录');
    return result.thread;
  }
  function resumeThread(t, timeout) {
    return bus.rpc('thread/resume', { threadId: t.id, excludeTurns: true,
      ...(t.modelProvider ? { modelProvider: t.modelProvider } : {}), ...(t.model ? { model: t.model } : {}),
      ...(t.reasoningEffort ? { config: { model_reasoning_effort: t.reasoningEffort } } : {}) }, timeout);
  }
  async function pendingForThread(t) {
    if (bus.remote?.pendingRequests && bus.remote.runId) {
      const snapshot = await bus.rpc('bridge/pendingRequests', { runId: bus.remote.runId, threadId: t.id }, 5000);
      return snapshot.requests;
    }
    if (waiting(t) && ![...approvals.values()].some(request => request.params?.threadId === t.id)) {
      // A running thread can replay pending requests to its attached client on resume.
      await resumeThread(t, 5000).catch(error => {
        if (error.status === 503) throw error;
      });
    }
    return [...approvals.values()].filter(request => request.params?.threadId === t.id);
  }
  async function turns(id, cursor) {
    try { return await bus.rpc('thread/turns/list', { threadId: id, limit: 20, itemsView: 'full', sortDirection: 'desc', ...(cursor ? { cursor } : {}) }); }
    catch (error) { if (/not materialized yet/.test(error.message)) return { data: [], nextCursor: null }; throw error; }
  }
  async function turnSummaries(threadId, limit, cursor, itemsView = 'notLoaded') {
    const params = { threadId, limit, itemsView, sortDirection: 'desc', ...(cursor ? { cursor } : {}) };
    try { return await bus.rpc('thread/turns/list', params); }
    catch (error) {
      if (/not materialized yet|rollout .* is empty/i.test(error.message)) return { data: [], nextCursor: null };
      if (itemsView === 'notLoaded' && /paginated_threads.*not supported|notLoaded|itemsView.*(?:unsupported|invalid)/i.test(error.message)) {
        return turnSummaries(threadId, limit, cursor, 'summary');
      }
      if (cursor || (error.rpcCode !== -32601 && !/list_turns is not supported|unknown method|method not found/i.test(error.message))) throw error;
    }
    try {
      const { thread } = await bus.rpc('thread/read', { threadId, includeTurns: true });
      const data = (thread.turns || []).slice().reverse();
      return { data: limit === 1 ? data.slice(0, 1) : data, nextCursor: null };
    } catch (error) {
      if (/not materialized yet|rollout .* is empty|list_turns is not supported/i.test(error.message)) return { data: [], nextCursor: null };
      throw error;
    }
  }
  async function idle(cwd) {
    const threads = await listThreads(bus, { cwd });
    if (threads.some(t => t.status?.type === 'active' || reservations.has(t.id))) throw new HttpError(409, '目录中有任务运行，请先停止任务');
  }
  async function transfer(req, operation, data) {
    if (!transport) throw new HttpError(409, '文件服务不可用');
    const generation = context.getStore().runId;
    if (generation !== bus.state.runId) throw new HttpError(503, '执行端已变化，请重试');
    return transport.request({ root: root(req), ...operation }, data);
  }
  router.post('/projects/:pid/uploads', async (req, res) => {
    const cwd = root(req), size = req.body.size;
    if (!transport?.limits()) throw new HttpError(409, '执行端需要升级大文件传输服务');
    requireValue(Number.isSafeInteger(size) && size >= 0, '附件大小无效');
    requireValue(typeof req.body.threadId === 'string', '请选择会话');
    const { thread: owner } = await bus.rpc('thread/read', { threadId: req.body.threadId });
    requireValue(projectId(owner.cwd) === req.params.pid, '会话不在此目录');
    const name = String(req.body.name || '').normalize('NFC').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^[. ]+|[. ]+$/g, '');
    requireValue(name && Buffer.byteLength(name) <= 180 && !name.startsWith('.web-'), '附件名称无效');
    const image = Boolean(req.body.image) || /\.(png|jpe?g|gif|webp)$/i.test(name);
    const attachment = await checkedPath(bus, cwd, 'attachments', { allowMissing: true });
    if (!attachment.stat) await bus.rpc('fs/createDirectory', { path: attachment.target, recursive: true });
    const transferId = req.body.transferId || randomUUID();
    requireValue(typeof transferId === 'string' && /^[a-f0-9-]{36}$/.test(transferId), '上传标识无效');
    const relative = `attachments/${transferId}-${name}`;
    const receipt = await transfer(req, { op: 'begin', transferId, relative, name, size, image });
    res.status(201).json({ transferId, ...receipt, chunkBytes });
  });
  router.get('/projects/:pid/uploads/:upload', async (req, res) => {
    res.json(await transfer(req, { op: 'status', transferId: req.params.upload }));
  });
  router.put('/projects/:pid/uploads/:upload', express.raw({ type: 'application/octet-stream', limit: chunkBytes }), async (req, res) => {
    requireValue(Buffer.isBuffer(req.body), '文件块无效');
    const offset = Number(req.query.offset);
    requireValue(Number.isSafeInteger(offset) && offset >= 0, '文件块偏移无效');
    const sha256 = checksum(req.body);
    requireValue(!req.headers['x-chunk-sha256'] || sha256 === req.headers['x-chunk-sha256'], '文件块校验失败');
    res.json(await transfer(req, { op: 'write', transferId: req.params.upload, offset, sha256 }, req.body));
  });
  router.post('/projects/:pid/uploads/:upload/finish', async (req, res) => {
    res.json(await transfer(req, { op: 'finish', transferId: req.params.upload, sha256: req.body.sha256 }));
  });
  router.delete('/projects/:pid/uploads/:upload', async (req, res) => {
    res.json(await transfer(req, { op: 'abort', transferId: req.params.upload }));
  });
  router.get('/status', (req, res) => res.json(status()));
  router.get('/models', async (req, res) => res.json(await models.options()));
  router.get('/projects/:pid/models', async (req, res) => res.json(await models.options(null, root(req))));
  router.get('/projects', async (req, res) => {
    const paged = req.query.view === 'page';
    const selected = typeof req.query.selected === 'string' ? req.query.selected : '';
    const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : '';
    const pageCursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    if (req.query.view === 'catalog') return res.json(await catalogPage(pageCursor, req.user?.id));
    const page = paged ? await listThreadPage(bus, { limit: 30, sortKey: 'updated_at',
      cursor: pageCursor, ...(query ? { searchTerm: query } : {}) }) : null;
    const threads = (page ? page.data.slice(0, 30) : await listThreads(bus))
      .filter(thread => !thread.ephemeral && !isTemporaryProjectPath(thread.cwd));
    if (page && !pageCursor && !query && selected && !threads.some(t => t.id === selected)) {
      try {
        const { thread: saved } = await bus.rpc('thread/read', { threadId: selected });
        if (!saved.archived && !/[\\/]archived_sessions[\\/]/.test(saved.path || '')) threads.push(saved);
      } catch (error) {
        if (!/not found|not loaded|no (?:rollout|thread)|invalid.*(?:id|uuid)/i.test(error.message)) throw error;
      }
    }
    // Empty in-memory threads are not necessarily materialized on disk yet.
    if (!paged && bus.supports('thread/loaded/list')) {
      let cursor;
      do {
        const page = await bus.rpc('thread/loaded/list', cursor ? { cursor } : {});
        for (const id of page.data) if (!threads.some(t => t.id === id)) {
          try {
            const result = await bus.rpc('thread/read', { threadId: id });
            threads.push(result.thread);
          } catch (error) {
            // The thread may be deleted between the loaded-list snapshot and this read.
            if (error.message !== `thread not loaded: ${id}`) throw error;
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    const groups = new Map();
    for (const t of threads) {
      if (!t.cwd) continue;
      const p = projectOf(t.cwd);
      if (!groups.has(p.id)) groups.set(p.id, p);
      groups.get(p.id).sessions.push(listedSession(t));
    }
    const projects = [...groups.values()];
    for (const p of projects) p.sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    res.json({ projects, nextCursor: page?.nextCursor ?? null });
  });
  router.get('/projects/:pid/sessions', async (req, res) => {
    const canonical = root(req);
    const cwd = req.query.cwd ?? canonical;
    requireValue(projectId(cwd) === req.params.pid, '目录标识无效');
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    const generation = bus.state?.runId;
    const page = await listThreadPage(bus, { cwd, sortKey: 'updated_at', limit: 20, cursor });
    if (generation !== bus.state?.runId) throw new HttpError(503, '执行端连接已变化，请刷新列表');
    if (cursor && page.nextCursor === cursor) throw new HttpError(502, '执行端重复返回同一个会话分页游标');
    const sessions = page.data.filter(t => t.cwd && projectId(t.cwd) === req.params.pid).map(listedSession);
    res.json({ sessions, nextCursor: page.nextCursor ?? null });
  });
  async function create(cwd, name, settings) {
    if (deletingProjects.has(projectId(cwd))) throw new HttpError(409, '项目正在删除，请稍后重试');
    return locks.run(`project:${projectId(cwd)}`, () => createThread(cwd, name, settings));
  }
  async function createThread(cwd, name, settings) {
    const requestedName = name ? displayName(name) : undefined;
    if (requestedName && !bus.supports('thread/name/set')) throw new HttpError(409, '当前连接尚未支持修改会话名称，请更新桌面连接服务，或不填写名称创建会话');
    const selected = settings === undefined ? null : await models.selection(settings, cwd);
    const { thread: created, model, reasoningEffort, modelProvider } = await bus.rpc('thread/start', { cwd, sandbox: config.sandbox, approvalPolicy: config.approvalPolicy,
      ...(selected ? { model: selected.model, modelProvider: selected.provider,
        ...(selected.effort ? { config: { model_reasoning_effort: selected.effort } } : {}) } : {}) });
    if (projectId(created.cwd) !== projectId(cwd)) throw new HttpError(502, '执行端工作目录不匹配');
    const nameFromServer = model || created.model;
    metrics.created(created.id, nameFromServer ? { name: nameFromServer, effort: reasoningEffort ?? created.reasoningEffort,
      provider: modelProvider ?? created.modelProvider, source: 'session' } : undefined);
    let warning;
    if (requestedName) {
      try { await bus.rpc('thread/name/set', { threadId: created.id, name: requestedName }); }
      catch (error) {
        // The thread already exists. Return it so a naming failure cannot cause duplicate creation.
        warning = `会话已创建，名称暂未保存：${error.message}`;
      }
    }
    broadcast(null, { type: 'projects-changed' });
    return { thread: { ...created, ...(!warning && requestedName ? { name: requestedName } : {}) }, warning };
  }
  router.post('/projects', async (req, res) => {
    let cwd;
    if (req.body.path) {
      cwd = absolute(req.body.path);
      if (deletingProjects.has(projectId(cwd))) throw new HttpError(409, '项目正在删除，请稍后重试');
    }
    else {
      cwd = linuxProjectPath(req.body.name);
      if (deletingProjects.has(projectId(cwd))) throw new HttpError(409, '项目正在删除，请稍后重试');
      const options = await projectOptions(bus);
      requireValue(options.platform === 'linux', '请选择项目文件夹');
      await locks.run(cwd, async () => {
        const { stat } = await checkedPath(bus, cwd, '', { allowMissing: true });
        if (!stat) await bus.rpc('fs/createDirectory', { path: cwd, recursive: false });
      });
    }
    if (bus.supports('fs/getMetadata')) {
      const { stat } = await checkedPath(bus, cwd);
      requireValue(stat.isDirectory, '请选择已有目录');
    }
    const { thread: t } = await create(cwd, undefined, req.body.modelSettings);
    res.status(201).json({ project: { ...projectOf(t.cwd), sessions: [sessionOf(t)] } });
  });
  router.get('/project-options', async (req, res) => res.json(await projectOptions(bus)));
  router.get('/directories', async (req, res) => {
    const cwd = absolute(String(req.query.path || ''));
    const { stat } = await checkedPath(bus, cwd);
    requireValue(stat.isDirectory, '请选择文件夹');
    const result = await bus.rpc('fs/readDirectory', { path: cwd });
    const api = /^[a-z]:/i.test(cwd) ? path.win32 : path.posix;
    res.json({ path: cwd, parent: api.dirname(cwd) === cwd ? null : api.dirname(cwd),
      entries: result.entries.filter(e => e.isDirectory && !e.fileName.startsWith('.web-'))
        .map(e => ({ ...e, path: api.join(cwd, e.fileName) })) });
  });
  router.post('/directories', async (req, res) => {
    const cwd = absolute(req.body.path);
    await checkedPath(bus, cwd, '', { allowMissing: true });
    await bus.rpc('fs/createDirectory', { path: cwd, recursive: false }); res.status(201).json({ path: cwd });
  });
  router.patch('/projects/:pid', (req, res) => { throw new HttpError(409, '项目按目录分组，请直接修改会话名称'); });
  router.delete('/projects/:pid', async (req, res) => {
    const cwd = root(req), pid = req.params.pid;
    if (!bus.supports('thread/delete')) throw new HttpError(409, '执行端不支持永久删除会话，请更新连接服务');
    await locks.run(`project:${pid}`, async () => {
      deletingProjects.add(pid);
      const removed = new Set();
      try {
        const candidates = new Map();
        // Include archived sessions and all source kinds, not just the visible page.
        const sourceKinds = ['cli', 'vscode', 'appServer', 'exec', 'unknown', 'subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther'];
        // Windows project IDs are case-insensitive; upstream cwd filters are exact.
        const scope = /^[a-z]:/i.test(cwd) ? {} : { cwd };
        for (const archived of [false, true]) {
          for (const t of await listThreads(bus, { ...scope, archived, sourceKinds })) {
            if (t.cwd && projectId(t.cwd) === pid) candidates.set(t.id, t);
          }
        }
        if (bus.supports('thread/loaded/list')) {
          const cursors = new Set();
          let cursor;
          do {
            const page = await bus.rpc('thread/loaded/list', cursor ? { cursor } : {});
            for (const id of page.data) {
              if (candidates.has(id)) continue;
              try {
                const { thread: t } = await bus.rpc('thread/read', { threadId: id });
                if (t.cwd && projectId(t.cwd) === pid) candidates.set(t.id, t);
              } catch (error) { if (!/not found|not loaded/i.test(error.message)) throw error; }
            }
            cursor = page.nextCursor;
            if (cursor && cursors.has(cursor)) throw new HttpError(502, '执行端重复返回同一个分页游标');
            cursors.add(cursor);
          } while (cursor);
        }
        // thread/delete also deletes descendants. Refuse cross-project cascades.
        const descendants = new Map(), children = new Set();
        for (const id of candidates.keys()) {
          const nested = [];
          for (const archived of [false, true]) {
            nested.push(...await listThreads(bus, { ancestorThreadId: id, archived, sourceKinds }));
          }
          for (const t of nested) {
            if (t.id === id) throw new HttpError(502, '执行端未正确过滤派生会话，请更新连接服务');
            if (!t.cwd || projectId(t.cwd) !== pid) throw new HttpError(409, '存在属于其他项目的派生会话，请先单独处理');
            candidates.set(t.id, t); children.add(t.id);
          }
          descendants.set(id, nested.map(t => t.id));
        }
        const ids = [...candidates.keys()].sort();
        const locked = index => index < ids.length ? locks.run(ids[index], () => locked(index + 1)) : erase();
        async function erase() {
          // Check every session before the first irreversible request.
          for (const id of ids) {
            const { thread: t } = await bus.rpc('thread/read', { threadId: id });
            if (!t.cwd || projectId(t.cwd) !== pid) throw new HttpError(409, '会话所属项目已变化，请刷新后重试');
            if (t.status?.type === 'active' || reservations.has(id)) throw new HttpError(409, '项目中有会话正在执行，请先停止任务');
            if (t.ephemeral) throw new HttpError(409, '项目中存在临时会话，执行端不支持删除');
          }
          for (const id of ids.filter(id => !children.has(id))) {
            await bus.rpc('thread/delete', { threadId: id });
            for (const deleted of [id, ...(descendants.get(id) || [])]) {
              removed.add(deleted);
              broadcast(null, { type: 'projects-changed', removed: deleted });
            }
          }
        }
        await locked(0);
        broadcast(null, { type: 'projects-changed', removedProject: pid });
        res.json({ ok: true, deleted: [...removed] });
      } catch (error) {
        throw new HttpError(error.status || 502, `项目删除未完成，已删除 ${removed.size} 个会话；${error.message}。请刷新后重试`);
      } finally {
        deletingProjects.delete(pid);
        broadcast(null, { type: 'projects-changed' });
      }
    });
  });
  router.post('/projects/:pid/sessions', async (req, res) => {
    const created = await create(root(req), req.body.name, req.body.modelSettings);
    res.status(201).json({ session: sessionOf(created.thread), ...(created.warning ? { warning: created.warning } : {}) });
  });
  router.patch('/projects/:pid/sessions/:sid', async (req, res) => {
    const name = displayName(req.body.name);
    await locks.run(req.params.sid, async () => {
      await thread(req);
      await bus.rpc('thread/name/set', { threadId: req.params.sid, name });
      const result = await thread(req);
      if (result.name !== name) throw new HttpError(502, '会话名称未保存到执行端，请刷新后重试');
      broadcast(null, { type: 'projects-changed' }); res.json({ ok: true, session: sessionOf(result) });
    });
  });
  async function archiveSession(req, res) {
    await locks.run(req.params.sid, async () => {
      let t;
      try { t = await thread(req); }
      catch (error) {
        if (!/thread not loaded/.test(error.message)) throw error;
        t = (await listThreads(bus, { cwd: root(req) })).find(candidate => candidate.id === req.params.sid);
        if (!t) throw new HttpError(404, '会话不在此目录');
      }
      if (t && (t.status?.type === 'active' || reservations.has(t.id))) throw new HttpError(409, '会话正在执行，请先停止');
      await bus.rpc('thread/archive', { threadId: req.params.sid });
      broadcast(null, { type: 'projects-changed' }); res.json({ ok: true });
    });
  }
  router.post('/projects/:pid/sessions/:sid/archive', archiveSession);
  // Older pages may still submit DELETE. They receive the same archive behavior.
  router.delete('/projects/:pid/sessions/:sid', archiveSession);
  router.get('/projects/:pid/sessions/:sid/models', async (req, res) => {
    const t = await thread(req), catalog = await models.options(t);
    const { model: name, effort, provider } = catalog.current;
    if (context.getStore().runId === bus.state.runId) metrics.configured(t.id, { name, effort, provider, source: 'session' });
    res.json(catalog);
  });
  router.get('/projects/:pid/sessions/:sid/history', async (req, res) => {
    const t = await thread(req), cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    const pending = () => pendingForThread(t);
    if (req.query.view === 'items') {
      const [page, requests] = await Promise.all([
        historyPage(bus, t.id, cursor, { itemId: typeof req.query.output === 'string' ? req.query.output : undefined,
          turnId: typeof req.query.turn === 'string' ? req.query.turn : undefined }),
        req.query.output || (cursor && req.query.older === '1') ? undefined : pending(),
      ]);
      return res.json({ ...page, active: t.status?.type === 'active' || reservations.has(t.id), approvals: requests });
    }
    if (req.query.view === 'timing') {
      const result = await turnSummaries(t.id, 50, cursor);
      return res.json({ turns: result.data.map(({ id, status, startedAt, completedAt, durationMs }) => ({ id, status, startedAt, completedAt, durationMs })),
        nextCursor: result.nextCursor ?? null });
    }
    const result = await turns(t.id, cursor);
    const activeTurn = result.data.find(turn => turn.status === 'inProgress');
    const running = t.status?.type === 'active' || activeTurn;
    if (!running && result.data.some(turn => turn.id === reservations.get(t.id) && turn.status !== 'inProgress')) reservations.delete(t.id);
    res.json({ turns: result.data,
      nextCursor: result.nextCursor, active: running ? activeTurn?.id || reservations.get(t.id) || 'unknown' : reservations.get(t.id) || null,
      approvals: await pending(), status: t.status });
  });
  router.post('/projects/:pid/sessions/:sid/next-prompt', async (req, res) => {
    const turnId = req.body?.turnId;
    requireValue(typeof turnId === 'string' && turnId.length > 0 && turnId.length <= 256, '轮次标识无效');
    if (!bus.supports('thread/sample')) throw new HttpError(409, '当前执行端不支持生成下一步建议');
    const key = JSON.stringify([context.getStore().runId, req.params.sid]);
    if (pendingSuggestions.has(key)) throw new HttpError(409, '正在生成下一步建议，请稍候');
    pendingSuggestions.add(key);
    const changed = () => new HttpError(409, '会话已变化，请在最新一轮成功结束后生成建议');
    try {
      const t = await thread(req);
      const ensureLatest = async () => {
        const { data: [latest] } = await turnSummaries(t.id, 1);
        if (latest?.id !== turnId || latest.status !== 'completed' || reservations.has(t.id) ||
          deletingProjects.has(req.params.pid)) throw changed();
      };
      if (t.status?.type === 'active') throw changed();
      await ensureLatest();
      if (t.status?.type === 'notLoaded') await resumeThread(t, 15_000);
      let sample;
      try {
        sample = await bus.rpc('thread/sample', {
          threadId: t.id, expectedTurnId: turnId,
          prompt: '根据当前会话刚完成的一轮，用用户的口吻写一条具体、可直接发送的下一步请求。使用和会话一致的语言，引用相关细节。只输出这一条请求，不执行任务。',
          threadSource: 'composer_predictions', turnTrigger: 'composer_predictions',
        }, 90_000);
      } catch (error) {
        if (error.rpcCode === -32601 || /requires experimentalApi/i.test(error.message)) {
          throw new HttpError(409, '当前执行端不支持生成下一步建议');
        }
        if (error.status === 504) throw new HttpError(504, '生成建议超时，请重试');
        if (error.status === 503) throw error;
        await ensureLatest();
        throw new HttpError(502, '生成建议失败，请重试');
      }
      await ensureLatest();
      if (sample.sourceTurnId !== turnId) throw changed();
      res.json({ turnId, text: typeof sample.text === 'string' ? sample.text.trim() : '' });
    } finally {
      pendingSuggestions.delete(key);
    }
  });
  router.post('/projects/:pid/sessions/:sid/messages', express.json({ limit: Number.MAX_SAFE_INTEGER }), async (req, res) => {
    const requestId = req.body.requestId;
    requireValue(requestId === undefined || (typeof requestId === 'string' && /^[a-f0-9]{32}$/i.test(requestId)), '消息请求标识无效');
    const settings = req.body.modelSettings;
    const { resumeTurnId } = req.body;
    const settingsKey = JSON.stringify([settings?.model, settings?.effort, settings?.provider, req.body.plan, resumeTurnId]);
    const key = requestId && JSON.stringify([req.user?.id, req.params.sid, requestId]);
    const remember = result => {
      if (!key) return;
      const now = Date.now();
      for (const [id, receipt] of submitted) if (receipt.expires <= now) submitted.delete(id);
      if (submitted.size >= 2048) submitted.delete(submitted.keys().next().value);
      submitted.set(key, { result, settingsKey, expires: now + 15 * 60_000 });
    };
    let text = req.body.text || '';
    const { questionId, answer } = req.body;
    if (questionId !== undefined) {
      requireValue(typeof questionId === 'string' && questionId && Buffer.byteLength(questionId) <= 512 &&
        typeof answer === 'string' && answer.trim() && answer.length <= 16000, '问题标识或回答无效');
    }
    const images = decodeImages(req.body.images), files = decodeFiles(req.body.files);
    const attachments = req.body.attachments || [];
    requireValue(Array.isArray(attachments), '附件引用无效');
    const hasContent = typeof text === 'string' && (text.trim() || images.length || files.length || attachments.length);
    if (resumeTurnId !== undefined) {
      requireValue(typeof resumeTurnId === 'string' && resumeTurnId && resumeTurnId.length <= 512 &&
        typeof text === 'string' && !hasContent && questionId === undefined && !req.body.steer, '请单独提交继续任务请求');
    } else {
      requireValue(typeof text === 'string' && (questionId || hasContent), '请输入消息或附件');
    }
    await locks.run(req.params.sid, async () => {
      let t = await thread(req);
      const receipt = key && submitted.get(key);
      if (receipt && receipt.expires > Date.now()) {
        if (receipt.settingsKey !== settingsKey) throw new HttpError(409, '此请求已使用其他模型设置提交');
        if (!receipt.result) throw new HttpError(503, '上一条消息的发送结果待确认，请查看会话历史');
        return res.json({ ...receipt.result, duplicate: true });
      }
      const answeredKey = questionId && JSON.stringify([t.id, questionId]);
      if (questionId) requireValue(!text && !req.body.steer && !images.length && !files.length && !attachments.length, '请单独提交问题回答');
      function rememberQuestion() {
        if (!answeredKey) return;
        const now = Date.now();
        for (const [id, expires] of answeredQuestions) if (expires <= now) answeredQuestions.delete(id);
        answeredQuestions.set(answeredKey, now + 15 * 60_000);
      }
      async function validateQuestion() {
        if (answeredQuestions.get(answeredKey) > Date.now()) throw new HttpError(409, '此问题已提交，请刷新查看结果');
        const items = [];
        const visited = new Set();
        let cursor;
        do {
          if (visited.has(cursor)) throw new HttpError(502, '执行端重复返回历史游标');
          visited.add(cursor);
          const page = await historyPage(bus, t.id, cursor);
          items.unshift(...page.items.slice().reverse());
          cursor = page.items.some(item => item.type === 'userMessage' && !parseQuestionReply((item.content || [])
            .filter(part => part.type === 'text').map(part => part.text).join('\n'))) ? null : page.nextCursor;
        } while (cursor);
        const question = pendingQuestions(items).find(question => question.id === questionId);
        if (!question) throw new HttpError(409, '此问题已结束或不可回答');
        return questionReply(question, answer.trim());
      }
      if (questionId) text = await validateQuestion();
      const steer = req.body.steer || questionId && (t.status?.type === 'active' || reservations.has(t.id));
      requireValue(settings === undefined || !steer && !questionId, '模型设置只能用于新消息');
      if (!steer && (t.status?.type === 'active' || reservations.has(t.id))) throw new HttpError(409, '会话正在执行');
      if (steer && !bus.supports('turn/steer')) throw new HttpError(409, '执行端不支持追加要求');
      if (resumeTurnId !== undefined) {
        const { data: [latest] } = await turnSummaries(t.id, 1);
        if (latest?.id !== resumeTurnId || latest.status !== 'interrupted') throw new HttpError(409, '最近一轮已变化，无法继续此任务');
      }
      const selected = settings === undefined ? null : await models.selection(settings, t.cwd, t);
      const content = text.trim() ? [{ type: 'text', text }] : [];
      for (const transferId of attachments) {
        const receipt = await transfer(req, { op: 'status', transferId });
        requireValue(receipt.complete, '附件尚未上传完成');
        const location = await checkedPath(bus, t.cwd, receipt.relative);
        requireValue(location.stat.isFile, '附件已删除');
        content.push(receipt.image ? { type: 'localImage', path: location.target }
          : { type: 'text', text: `附件：${JSON.stringify({ name: receipt.name, path: receipt.relative })}` });
      }
      if (images.length || files.length) {
        const api = /^[a-z]:/i.test(t.cwd) ? path.win32 : path.posix;
        const attachment = await checkedPath(bus, t.cwd, 'attachments', { allowMissing: true });
        if (!attachment.stat) await bus.rpc('fs/createDirectory', { path: attachment.target, recursive: true });
        await checkedPath(bus, t.cwd, 'attachments');
        for (const f of [...images.map(i => ({ ...i, name: `图片.${i.extension}`, image: true })), ...files]) {
          const relative = `attachments/${randomUUID()}-${f.name}`;
          const saved = await checkedPath(bus, t.cwd, relative, { allowMissing: true });
          await bus.rpc('fs/writeFile', { path: saved.target, dataBase64: f.bytes.toString('base64') });
          content.push(f.image ? { type: 'localImage', path: api.join(t.cwd, relative) }
            : { type: 'text', text: `附件：${JSON.stringify({ name: f.name, path: relative })}` });
        }
      }
      if (steer) {
        const history = await turns(t.id), activeTurn = history.data.find(x => x.status === 'inProgress');
        const turnId = activeTurn?.id || reservations.get(t.id);
        if (turnId && turnId !== 'pending') {
          remember(null);
          rememberQuestion();
          try {
            await bus.rpc('turn/steer', { threadId: t.id, expectedTurnId: turnId, input: content });
            const result = { turnId, steered: true };
            remember(result);
            return res.json(result);
          } catch (error) {
            if ([503, 504].includes(error.status)) throw error;
            submitted.delete(key);
            if (answeredKey) answeredQuestions.delete(answeredKey);
            // Only a definite rejection for an ended turn permits a fresh submission.
            if (!questionId || !/no active turn|active turn.*(?:ended|completed)|expected turn.*(?:mismatch|does not match)|turn.*is not active/i.test(error.message)) throw error;
          }
        } else if (!questionId) {
          throw new HttpError(409, '没有可追加的活动任务');
        }
        t = await thread(req);
        if (t.status?.type === 'active') throw new HttpError(409, '任务状态已变化，请重试提交回答');
        if (turnId && turnId !== 'pending' && reservations.get(t.id) === turnId) reservations.delete(t.id);
        content[0].text = await validateQuestion();
      }
      await admissions.run('tasks', async () => {
        if (reservations.has(t.id) || t.status?.type === 'active') throw new HttpError(409, '会话正在执行');
        reservations.set(t.id, 'pending');
      });
      let recordRequest;
      try {
        const resumed = t.status?.type === 'notLoaded' ? await resumeThread(t) : null;
        if (resumed) t = resumed.thread;
        let overrides = selected ? { model: selected.model, ...(selected.effort ? { effort: selected.effort } : {}) } : {};
        if (typeof req.body.plan === 'boolean') {
          const { model, effort } = selected || await models.planDefaults(t, resumed);
          overrides = { collaborationMode: { mode: req.body.plan ? 'plan' : 'default', settings: {
            model, reasoning_effort: effort, developer_instructions: null } } };
        }
        remember(null);
        rememberQuestion();
        const requested = overrides.model || overrides.collaborationMode?.settings.model;
        const name = requested || resumed?.model || t.model;
        recordRequest = metrics.requesting(t.id, name ? { name, source: requested ? 'request' : 'session',
          effort: overrides.effort ?? overrides.collaborationMode?.settings.reasoning_effort ?? resumed?.reasoningEffort ?? t.reasoningEffort,
          provider: selected?.provider ?? resumed?.modelProvider ?? t.modelProvider } : undefined);
        const { turn } = await bus.rpc('turn/start', { threadId: t.id, input: content, ...overrides });
        recordRequest(turn.id);
        if (reservations.has(t.id)) reservations.set(t.id, turn.id);
        const result = { turnId: turn.id };
        remember(result);
        res.json(result);
      } catch (error) {
        recordRequest?.(undefined, [503, 504].includes(error.status));
        if (![503, 504].includes(error.status)) {
          reservations.delete(t.id); submitted.delete(key);
          if (answeredKey) answeredQuestions.delete(answeredKey);
        }
        throw error;
      }
    });
  });
  const goalPath = '/projects/:pid/sessions/:sid/goal';
  const readGoal = threadId => bus.rpc('thread/goal/get', { threadId }, 5000);
  router.get(goalPath, async (req, res) => {
    const t = await thread(req);
    if (goalCapabilities().read) {
      try { return res.json(await readGoal(t.id)); }
      catch (error) {
        if (error.rpcCode !== -32601 && !/goals? feature is disabled/i.test(error.message)) throw error;
      }
    }
    res.json({ goal: null });
  });
  router.patch(goalPath, async (req, res) => {
    const { action, objective, expected } = req.body ?? {};
    requireValue(['pause', 'resume', 'edit', 'clear'].includes(action), '目标操作无效');
    if (action === 'edit') requireValue(typeof objective === 'string' && objective.trim(), '请输入目标内容');
    const supported = goalCapabilities();
    if (!supported.read || !(action === 'clear' ? supported.clear : supported.update)) {
      throw new HttpError(501, '当前执行端不支持此目标操作');
    }
    await locks.run(req.params.sid, async () => {
      const t = await thread(req);
      const { goal } = await readGoal(t.id);
      if (!goal || !expected || ['createdAt', 'objective', 'status'].some(key => goal[key] !== expected[key])) {
        throw new HttpError(409, '目标已变化，请重新查看后操作');
      }
      if (action === 'clear') {
        await bus.rpc('thread/goal/clear', { threadId: t.id, origin: 'user' }, 5000);
        res.json({ goal: null });
      } else {
        if (action === 'resume' && t.status?.type === 'notLoaded') await resumeThread(t, 10000);
        const changes = action === 'edit' ? { objective: objective.trim() } : { status: action === 'pause' ? 'paused' : 'active' };
        res.json(await bus.rpc('thread/goal/set', { threadId: t.id, origin: 'user', ...changes }, 5000));
      }
      broadcast(null, { type: 'goal-changed', sessionId: t.id });
    });
  });
  router.post('/projects/:pid/sessions/:sid/stop', async (req, res) => {
    const t = await thread(req), result = await turnSummaries(t.id, 20);
    const turn = result.data.find(x => x.status === 'inProgress');
    if (turn) await bus.rpc('turn/interrupt', { threadId: t.id, turnId: turn.id });
    res.json({ ok: true });
  });
  router.post('/projects/:pid/sessions/:sid/approval', async (req, res) => {
    if (req.body.runId !== undefined && req.body.runId !== bus.state.runId) throw new HttpError(409, '执行端已变化，请重新查看问题');
    const t = await thread(req), key = String(req.body.requestId);
    await locks.run(`response:${key}`, async () => {
      const pending = (await pendingForThread(t)).find(request => String(request.id) === key);
      if (!pending) {
        throw new HttpError(404, '此请求已结束');
      }
      let result;
      if (pending.method === 'item/tool/requestUserInput') {
        try { result = { answers: normalizeAnswers(pending.params.questions, req.body.answers) }; }
        catch (error) { throw new HttpError(400, error.message); }
      } else if (pending.method === 'mcpServer/elicitation/request') {
        const { action, content } = req.body;
        requireValue(['accept', 'decline', 'cancel'].includes(action), '表单操作无效');
        result = { action, content: null, _meta: null };
        if (action === 'accept' && ['form', 'openai/form'].includes(pending.params.mode)) {
          const fields = formFields(pending.params.requestedSchema);
          requireValue(fields, '此表单包含暂不支持的题型');
          requireValue(content && typeof content === 'object' && !Array.isArray(content) &&
            Object.keys(content).every(name => fields.some(field => field.name === name)), '表单字段无效');
          for (const field of fields) {
            const present = Object.hasOwn(content, field.name);
            requireValue(present ? validField(field, content[field.name]) : !field.required,
              `请检查「${field.title || field.name}」的答案`);
          }
          result.content = content;
        } else if (action === 'accept') {
          requireValue(pending.params.mode === 'url' && externalUrl(pending.params.url), '外部链接无效');
        }
      } else if (pending.method === 'item/permissions/requestApproval') {
        requireValue(['accept', 'decline'].includes(req.body.decision), '审批决定无效');
        result = { permissions: req.body.decision === 'accept' ? pending.params.permissions : {}, scope: 'turn' };
      } else {
        requireValue(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(pending.method), '此请求类型暂不支持');
        requireValue(['accept', 'decline', 'cancel'].includes(req.body.decision), '审批决定无效');
        result = { decision: req.body.decision };
      }
      await bus.publish({ id: pending.id, result });
      approvals.delete(key);
      broadcast(null, { type: 'rpc', sessionId: t.id,
        payload: { method: 'serverRequest/resolved', params: { threadId: t.id, requestId: pending.id } } });
      if (pending.method === 'item/tool/requestUserInput') {
        const waiting = [...approvals.values()].some(request => request.method === pending.method && request.params.threadId === t.id);
        broadcast(null, { type: 'question-activity', sessionId: t.id, waiting });
      }
    });
    res.json({ ok: true });
  });
  router.get('/projects/:pid/files', async (req, res) => {
    const { target, stat } = await checkedPath(bus, root(req), String(req.query.path || ''));
    requireValue(stat.isDirectory, '不是目录');
    const { entries } = await bus.rpc('fs/readDirectory', { path: target });
    const files = entries.filter(e => !/^\.web-/i.test(e.fileName)).map(e => ({
      name: e.fileName, directory: e.isDirectory, size: null, modifiedAt: null
    }));
    const queue = files.values();
    async function loadMetadata() {
      for (const file of queue) {
        if (res.destroyed) return;
        try {
          const metadata = await bus.rpc('fs/getMetadata', { path: childPath(target, file.name) });
          if (metadata.isSymlink) continue;
          file.modifiedAt = metadata.modifiedAtMs ?? null;
          if (!metadata.isFile) continue;
          if (Number.isSafeInteger(metadata.size)) file.size = metadata.size;
          else if (transport?.limits()) {
            const relative = [req.query.path, file.name].filter(Boolean).join('/');
            file.size = (await transfer(req, { op: 'open', relative })).size;
          }
        } catch (error) {
          if (error.status === 503 || error.status === 504 || !bus.ready()) throw error;
          // A disappearing or inaccessible entry must not hide its siblings.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(files.length, 6) }, loadMetadata));
    res.json({ files });
  });
  async function download(req, res, mode = 'download') {
    const image = mode === 'image';
    const value = String(req.query.path || '');
    const location = image ? imageLocation(root(req), value) : { root: root(req), relative: value };
    const { root: directory, relative } = location;
    const { target, stat } = await checkedPath(bus, directory, relative, { allowRoot: false });
    requireValue(stat.isFile, '请选择文件');
    const name = relative.split('/').at(-1);
    const kind = previewKind(name);
    if (mode === 'preview') requireValue(kind !== 'unknown', '暂不支持预览此格式');
    function headers() {
      if (mode === 'preview') {
        // Active documents are always served as plain source. Only the isolated viewer renders HTML.
        const binary = ['image', 'video', 'audio', 'pdf'].includes(kind);
        res.type(binary ? path.extname(name) : 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', 'inline');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Content-Security-Policy', kind === 'pdf' ? "frame-ancestors 'self'" :
          "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'");
      } else if (image) {
        requireValue(/\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(relative), '图片格式无效');
        res.type(path.extname(relative));
      } else res.attachment(name);
    }
    if (transport?.limits()) {
      const file = await transfer(req, { op: 'open', root: directory, relative });
      let start = 0, end = file.size - 1;
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('ETag', `"${file.version}"`);
      if (req.headers.range && (!req.headers['if-range'] || req.headers['if-range'] === `"${file.version}"`)) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        if (match && (match[1] || match[2])) {
          start = match[1] ? Number(match[1]) : Math.max(0, file.size - Number(match[2]));
          end = match[1] && match[2] ? Math.min(Number(match[2]), end) : end;
        } else start = -1;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= file.size) {
          return res.status(416).setHeader('Content-Range', `bytes */${file.size}`).end();
        }
        res.status(206); res.setHeader('Content-Range', `bytes ${start}-${end}/${file.size}`);
      }
      headers();
      res.setHeader('Content-Length', Math.max(0, end - start + 1));
      if (req.method === 'HEAD') return res.end();
      for (let offset = start; offset <= end && !res.destroyed; offset += chunkBytes) {
        const result = await transfer(req, { op: 'read', root: directory, relative, offset, length: Math.min(chunkBytes, end - offset + 1), version: file.version });
        requireValue(result.data.length === Math.min(chunkBytes, end - offset + 1) && checksum(result.data) === result.sha256, '下载块校验失败');
        if (!res.write(result.data)) await new Promise(resolve => {
          const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
          res.once('drain', done); res.once('close', done);
        });
      }
      return res.end();
    }
    const { dataBase64 } = await bus.rpc('fs/readFile', { path: target });
    const bytes = Buffer.from(dataBase64, 'base64');
    headers();
    res.send(bytes);
  }
  async function thumbnail(req, res) {
    const { root: directory, relative } = imageLocation(root(req), String(req.query.path || ''));
    requireValue(/\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(relative), '图片格式无效');
    const { target, stat } = await checkedPath(bus, directory, relative, { allowRoot: false });
    requireValue(stat.isFile, '请选择文件');
    const maxBytes = 12 * 1024 * 1024;
    let bytes;
    if (transport?.limits()) {
      const file = await transfer(req, { op: 'open', root: directory, relative });
      if (file.size > maxBytes) throw new HttpError(413, '图片过大，请直接查看原图');
      const chunks = [];
      for (let offset = 0; offset < file.size; offset += chunkBytes) {
        if (res.destroyed) return;
        const length = Math.min(chunkBytes, file.size - offset);
        const part = await transfer(req, { op: 'read', root: directory, relative, offset, length, version: file.version });
        requireValue(part.data.length === length && checksum(part.data) === part.sha256, '下载块校验失败');
        chunks.push(part.data);
      }
      bytes = Buffer.concat(chunks);
    } else {
      if (!Number.isSafeInteger(stat.size) || stat.size > maxBytes) throw new HttpError(413, '图片过大，请直接查看原图');
      const { dataBase64 } = await bus.rpc('fs/readFile', { path: target });
      bytes = Buffer.from(dataBase64, 'base64');
      if (bytes.length > maxBytes) throw new HttpError(413, '图片过大，请直接查看原图');
    }
    const raster = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ||
      ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) ||
      (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') ||
      (bytes.toString('ascii', 4, 8) === 'ftyp' && ['avif', 'avis'].includes(bytes.toString('ascii', 8, 12)));
    if (!raster) throw new HttpError(415, '无法生成缩略图，请直接查看原图');
    let preview;
    try {
      const image = sharp(bytes, { limitInputPixels: 16_000_000, pages: 1 });
      const { format } = await image.metadata();
      if (!['png', 'jpeg', 'gif', 'webp', 'heif'].includes(format)) throw new Error();
      preview = await image.rotate().resize({ width: 480, height: 360, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 65 }).toBuffer();
    } catch { throw new HttpError(415, '无法生成缩略图，请直接查看原图'); }
    res.type('webp').send(preview);
  }
  router.get('/projects/:pid/download', (req, res) => download(req, res));
  router.get('/projects/:pid/image', (req, res) => download(req, res, 'image'));
  router.get('/projects/:pid/preview', (req, res) => download(req, res, 'preview'));
  router.get('/projects/:pid/thumbnail', thumbnail);
  router.delete('/projects/:pid/files', async (req, res) => {
    await admissions.run('tasks', async () => {
      await idle(root(req));
      if (req.body?.paths !== undefined) {
        const { paths } = req.body;
        requireValue(Array.isArray(paths) && paths.length && new Set(paths).size === paths.length, '删除列表无效');
        const targets = [];
        for (const value of paths) {
          requireValue(typeof value === 'string' && value.split('/').every(Boolean) &&
            path.posix.dirname(value) === path.posix.dirname(paths[0]), '只能选择同一目录下的项目');
          const { target, stat } = await checkedPath(bus, root(req), value, { allowRoot: false });
          targets.push({ target, value, directory: stat.isDirectory });
        }
        const deleted = [], failed = [];
        for (const { target, value, directory } of targets) {
          try {
            await bus.rpc('fs/remove', { path: target, recursive: directory, force: false });
            deleted.push(value);
          } catch (error) {
            if (error.status === 503 || !bus.ready()) {
              failed.push(...paths.slice(deleted.length + failed.length));
              break;
            }
            failed.push(value);
          }
        }
        return res.json({ ok: !failed.length, deleted, failed });
      }
      const { target } = await checkedPath(bus, root(req), String(req.query.path || ''), { allowRoot: false });
      await bus.rpc('fs/remove', { path: target, recursive: true, force: false }); res.json({ ok: true });
    });
  });
  return { router, status, taskSnapshot: metrics.snapshot };
}
