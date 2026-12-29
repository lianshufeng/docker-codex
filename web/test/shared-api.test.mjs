import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import express from 'express';
import path from 'node:path';
import sharp from 'sharp';
import { sharedApi } from '../server/shared-api.mjs';
import { projectId } from '../server/app-workspace.mjs';
import { chunkBytes, checksum, decodeFrame, encodeFrame } from '../server/file-transport.mjs';

test('reply images support project paths and external absolute paths over RPC and chunk transport', async t => {
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#fff' } }).png().toBuffer();
  const bytes = Buffer.concat([png, Buffer.alloc(chunkBytes)]);
  for (const windows of [false, true]) {
    for (const chunked of [false, true]) {
      await t.test(`${windows ? 'Windows' : 'POSIX'} ${chunked ? 'chunks' : 'RPC'}`, async () => {
        const api = windows ? path.win32 : path.posix;
        const cwd = windows ? 'e:\\工程' : '/workspace/工程';
        const inside = api.join(cwd, '图.png');
        const outside = windows ? 'C:\\Users\\测试\\Temp\\图.png' : '/tmp/测试/图.png';
        const sibling = api.join(api.dirname(cwd), '其他', '图.png');
        const files = new Set([inside, outside, sibling]);
        const bus = new EventEmitter(), reads = [];
        bus.state = { runId: 'test', state: 'ready' };
        bus.ready = () => true;
        bus.rpc = async (method, { path: target }) => {
          if (method === 'fs/getMetadata') {
            if (target.endsWith('missing.png')) throw new Error('not found');
            return { isDirectory: !files.has(target), isFile: files.has(target),
              isSymlink: api.basename(target) === 'link', size: bytes.length };
          }
          assert.equal(method, 'fs/readFile');
          assert.ok(files.has(target), target);
          reads.push(target);
          return { dataBase64: bytes.toString('base64') };
        };
        if (chunked) {
          bus.base = 'test';
          bus.remote = { fileTransfer: { version: 1 } };
          bus.client = new EventEmitter();
          bus.client.publishAsync = async (topic, payload) => {
            const { metadata } = decodeFrame(payload);
            const target = api.join(metadata.root, ...metadata.relative.split('/'));
            assert.ok(files.has(target), target);
            let result, data;
            if (metadata.op === 'open') result = { size: bytes.length, version: 'v1' };
            else {
              assert.equal(metadata.op, 'read');
              assert.equal(metadata.version, 'v1');
              data = bytes.subarray(metadata.offset, metadata.offset + metadata.length);
              result = { sha256: checksum(data) };
              reads.push(target);
            }
            bus.client.emit('message', topic.replace('/request/', '/reply/'), encodeFrame({ result }, data));
          };
        }
        const app = express();
        app.use(sharedApi(bus, {}, () => {}).router);
        app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
        const server = app.listen(0, '127.0.0.1');
        try {
          await new Promise(resolve => server.once('listening', resolve));
          const base = `http://127.0.0.1:${server.address().port}/projects/${projectId(cwd)}`;
          const fileUrl = value => 'file://' + (windows ? '/' : '') + encodeURI(value.replaceAll('\\', '/'));
          for (const value of ['图.png', './图.png', inside, fileUrl(inside), 'sandbox:' + inside,
            outside, fileUrl(outside), 'sandbox:' + outside, sibling]) {
            const query = '?path=' + encodeURIComponent(value);
            const original = await fetch(base + '/image' + query);
            assert.equal(original.status, 200, value);
            assert.deepEqual(Buffer.from(await original.arrayBuffer()), bytes);
            const preview = await fetch(base + '/thumbnail' + query);
            assert.equal(preview.status, 200, value);
            assert.match(preview.headers.get('content-type'), /image\/webp/);
            const dimensions = await sharp(Buffer.from(await preview.arrayBuffer())).metadata();
            assert.equal(dimensions.width, 2);
          }
          assert.ok(reads.includes(outside));
          if (chunked) {
            const response = await fetch(base + '/image?path=' + encodeURIComponent(outside), { headers: { Range: 'bytes=1-10' } });
            assert.equal(response.status, 206);
            assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(1, 11));
          }
          for (const route of ['image', 'thumbnail']) {
            for (const value of ['../图.png', api.join(api.dirname(outside), '.web-private', '图.png'), api.join(api.dirname(outside), 'link', '图.png')]) {
              assert.ok([400, 403].includes((await fetch(`${base}/${route}?path=${encodeURIComponent(value)}`)).status), value);
            }
            assert.equal((await fetch(`${base}/${route}?path=missing.png`)).status, 404);
          }
          assert.equal((await fetch(base + '/download?path=' + encodeURIComponent(outside))).status, 400);
        } finally { await new Promise(resolve => server.close(resolve)); }
      });
    }
  }
});

test('preview restricts paths and serves active content as inert source', async t => {
  const cwd = '/workspace/预览', bus = new EventEmitter();
  bus.state = { runId: 'preview' };
  const reads = [];
  bus.rpc = async (method, {path: target}) => {
    if (method === 'fs/getMetadata') return { isDirectory: true, isFile: true, isSymlink: target.endsWith('/link') };
    assert.equal(method, 'fs/readFile');
    reads.push(target);
    return { dataBase64: Buffer.from('<script>test</script>').toString('base64') };
  };
  const app = express();
  app.use(sharedApi(bus, {}, () => {}).router);
  app.use((error, req, res, next) => res.sendStatus(error.status || 500));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/projects/${projectId(cwd)}`;
  const preview = file => fetch(base + '/preview?path=' + encodeURIComponent(file));
  for (const file of ['../x.html', '/tmp/x.txt', '.web-private.txt', 'x.zip', 'link/x.png']) {
    assert.ok([400, 403].includes((await preview(file)).status), file);
  }
  assert.deepEqual(reads, []);
  for (const file of ['页面.HTM', 'sub/code.js', 'main.css', 'sample.xml']) {
    const result = await preview(file);
    assert.match(result.headers.get('content-type'), /^text\/plain/);
    assert.equal(result.headers.get('content-disposition'), 'inline');
    assert.match(result.headers.get('content-security-policy'), /sandbox/);
    assert.equal(await result.text(), '<script>test</script>');
  }
  assert.match((await preview('图.svg')).headers.get('content-security-policy'), /default-src 'none'/);
  assert.match((await preview('movie.mp4')).headers.get('content-type'), /^video\/mp4/);
  assert.match((await fetch(base + '/download?path=index.html')).headers.get('content-disposition'), /^attachment/);
});

test('file listing and batch removal validate every target and report partial failure', async t => {
  const cwd = 'E:\\工程', bus = new EventEmitter(), removed = [];
  let active = false;
  bus.state = { runId: 'files' };
  bus.ready = () => true;
  bus.rpc = async (method, params) => {
    if (method === 'thread/list') return { data: active ? [{ id: 'busy', status: { type: 'active' } }] : [] };
    if (method === 'fs/readDirectory') return { entries: ['空.txt', '目录', '.web-hidden'].map(fileName =>
      ({ fileName, isDirectory: fileName === '目录' })) };
    const name = path.win32.basename(params.path);
    if (method === 'fs/getMetadata') {
      assert.ok(!params.path.includes('/'));
      return { isFile: name === '空.txt', isDirectory: name !== '空.txt', isSymlink: name === '链接',
        modifiedAtMs: 1710000000000, size: 0 };
    }
    assert.equal(method, 'fs/remove');
    removed.push([name, params.recursive]);
    if (name === '目录') throw new Error('占用中');
  };
  const app = express();
  app.use(express.json(), sharedApi(bus, {}, () => {}).router);
  app.use((error, req, res, next) => res.sendStatus(error.status || 500));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/projects/${projectId(cwd)}/files`;
  const remove = paths => fetch(url, { method: 'DELETE', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths }) });
  const { files } = await (await fetch(url)).json();
  assert.deepEqual(files.map(file => [file.name, file.size, file.modifiedAt]),
    [['空.txt', 0, 1710000000000], ['目录', null, 1710000000000]]);
  active = true;
  assert.equal((await remove(['空.txt'])).status, 409);
  active = false;
  assert.equal((await remove(['空.txt', '链接'])).status, 403);
  assert.equal((await remove(['空.txt', '../目录'])).status, 400);
  assert.deepEqual(removed, []);
  assert.deepEqual(await (await remove(['目录', '空.txt'])).json(),
    { ok: false, deleted: ['空.txt'], failed: ['目录'] });
  assert.deepEqual(removed, [['目录', true], ['空.txt', false]]);
});

test('paged projects fetch one upstream page and restore the selected session separately', async () => {
  const bus = new EventEmitter();
  bus.state = { runId: 'test', state: 'ready' };
  const cwd = '/workspace/test', calls = [];
  bus.rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/read') return { thread: { id: params.threadId, cwd } };
    return { data: Array.from({ length: 30 }, (_, i) => ({ id: String(i), cwd })), nextCursor: 'next' };
  };
  const app = express();
  app.use(sharedApi(bus, {}, () => {}).router);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/projects?view=page`;
    const first = await (await fetch(base + '&selected=saved')).json();
    assert.equal(first.nextCursor, 'next');
    assert.equal(first.projects[0].sessions.length, 31);
    assert.ok(first.projects[0].sessions.some(s => s.id === 'saved'));
    assert.deepEqual(calls.map(call => call.method), ['thread/list', 'thread/read']);
    assert.equal(calls[0].params.limit, 30);
    await fetch(base + '&cursor=next&q=' + encodeURIComponent('中文'));
    assert.equal(calls[2].params.cursor, 'next');
    assert.equal(calls[2].params.searchTerm, '中文');
    assert.equal(calls.length, 3);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('project catalog pages ten distinct directories independently of session pagination', async () => {
  const bus = new EventEmitter();
  bus.state = { runId: 'test' };
  bus.supports = () => false;
  const thread = (i, suffix = '') => ({ id: i + suffix, cwd: '/workspace/项目-' + String(i).padStart(2, '0') });
  const upstream = [];
  bus.rpc = async (method, params) => {
    assert.equal(method, 'thread/list');
    if (params.cwd) {
      assert.equal(params.cwd, thread(0).cwd);
      return { data: [thread(0), thread(0, '-second'), thread(1)], nextCursor: null };
    }
    upstream.push(params.cursor);
    return params.cursor
      ? { data: [thread(0, '-second'), ...Array.from({ length: 10 }, (_, i) => thread(i + 13))], nextCursor: null }
      : { data: Array.from({ length: 13 }, (_, i) => thread(i)), nextCursor: 'more-threads' };
  };
  const app = express();
  app.use(sharedApi(bus, {}, () => {}).router);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/projects?view=catalog`;
    const first = await (await fetch(base)).json();
    assert.deepEqual(upstream, [undefined]);
    const nextUrl = base + '&cursor=' + encodeURIComponent(first.nextCursor);
    const second = await (await fetch(nextUrl)).json();
    assert.deepEqual(await (await fetch(nextUrl)).json(), second);
    assert.deepEqual(upstream, [undefined, 'more-threads']);
    const last = await (await fetch(base + '&cursor=' + encodeURIComponent(second.nextCursor))).json();
    assert.deepEqual([first.projects.length, second.projects.length, last.projects.length], [10, 10, 3]);
    assert.deepEqual(upstream, [undefined, 'more-threads']);
    const sessionsUrl = new URL(`/projects/${first.projects[0].id}/sessions`, base);
    const { sessions } = await (await fetch(sessionsUrl)).json();
    assert.deepEqual(sessions.map(s => s.id), ['0', '0-second']);
    assert.equal(new Set([...first.projects, ...second.projects, ...last.projects].map(p => p.id)).size, 23);
    assert.equal(last.nextCursor, null);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('project catalog follows app-server projects and omits unassigned temporary directories', async () => {
  const bus = new EventEmitter();
  bus.state = { runId: 'official' };
  bus.supports = method => method === 'project/list';
  const officialRoot = 'C:\\Users\\测试\\Documents\\Codex\\正式项目';
  const calls = [];
  bus.rpc = async (method, params) => {
    calls.push([method, params]);
    assert.equal(method, 'project/list');
    return params.cursor ? { data: [], nextCursor: null } :
      { data: [{ id: 'official-id', name: '正式项目', roots: [{ path: officialRoot }] }], nextCursor: 'second' };
  };
  const app = express();
  app.use(sharedApi(bus, {}, () => {}).router);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const result = await (await fetch(`http://127.0.0.1:${server.address().port}/projects?view=catalog`)).json();
    assert.deepEqual(result.projects.map(project => [project.name, project.sessions]), [['正式项目', []]]);
    assert.deepEqual(calls, [['project/list', { limit: 10 }]]);
    const next = await fetch(`http://127.0.0.1:${server.address().port}/projects?view=catalog&cursor=${result.nextCursor}`);
    assert.equal((await next.json()).nextCursor, null);
    assert.deepEqual(calls[1], ['project/list', { limit: 10, cursor: 'second' }]);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('legacy project catalog filters only the Codex temporary directory shape', async () => {
  const bus = new EventEmitter();
  bus.state = { runId: 'legacy' };
  bus.supports = () => false;
  const temporary = 'C:\\Users\\测试\\Documents\\Codex\\2026-12-18\\new-chat';
  const custom = 'C:\\Users\\测试\\Documents\\Codex\\我的项目\\new-chat';
  bus.rpc = async method => {
    assert.equal(method, 'thread/list');
    return { data: [
      { id: 'temporary-thread', cwd: temporary },
      { id: 'custom-thread', cwd: custom },
    ], nextCursor: null };
  };
  const app = express();
  app.use(sharedApi(bus, {}, () => {}).router);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const result = await (await fetch(`http://127.0.0.1:${server.address().port}/projects?view=catalog`)).json();
    assert.deepEqual(result.projects.map(project => project.name), ['new-chat']);
    assert.equal(result.projects[0].cwd, custom);
    const initial = await (await fetch(`http://127.0.0.1:${server.address().port}/projects?view=page`)).json();
    assert.deepEqual(initial.projects.map(project => project.name), ['new-chat']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('overlapping history reads share metadata, validate each directory and skip older approvals', async t => {
  const bus = new EventEmitter(), cwd = '/workspace/历史';
  bus.state = { runId: 'history' };
  bus.remote = { runId: 'bridge', pendingRequests: true };
  const both = Promise.withResolvers(), pending = Promise.withResolvers();
  let reads = 0, snapshots = 0, pages = 0, arrived = 0;
  bus.rpc = async method => {
    if (method === 'thread/read') {
      reads++;
      await both.promise;
      return { thread: { id: 'test', cwd } };
    }
    if (method === 'bridge/pendingRequests') {
      snapshots++;
      pending.resolve();
      return { requests: [] };
    }
    assert.equal(method, 'thread/items/list');
    pages++;
    await pending.promise;
    return { data: [], nextCursor: 'older' };
  };
  const app = express();
  app.use((req, res, next) => { next(); if (++arrived === 2) both.resolve(); });
  app.use(sharedApi(bus, {}, () => {}).router);
  app.use((error, req, res, next) => res.sendStatus(error.status || 500));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { both.resolve(); pending.resolve(); server.close(); });
  const get = (root, query = '') => fetch(`http://127.0.0.1:${server.address().port}/projects/${projectId(root)}/sessions/test/history?view=items${query}`,
    { signal: AbortSignal.timeout(3000) });
  const [ok, denied] = await Promise.all([get(cwd), get('/workspace/其他')]);
  assert.equal(denied.status, 404);
  assert.deepEqual([reads, pages, snapshots], [1, 1, 1]);
  const { nextCursor } = await ok.json();
  assert.equal((await get(cwd, '&older=1&cursor=' + nextCursor)).status, 200);
  assert.deepEqual([reads, pages, snapshots], [2, 2, 1]);
});

test('expanded project reads one session page at a time and passes the upstream cursor', async () => {
  const bus = new EventEmitter();
  bus.state = { runId: 'test' };
  bus.supports = () => false;
  const cwd = 'E:\\工作目录\\项目';
  const threads = Array.from({ length: 45 }, (_, i) => ({ id: String(i), cwd, updatedAt: 45 - i }));
  const cursors = [];
  bus.rpc = async (method, params) => {
    assert.equal(method, 'thread/list');
    assert.equal(params.cwd, cwd);
    assert.equal(params.sortKey, 'updated_at');
    assert.equal(params.limit, 20);
    cursors.push(params.cursor);
    const start = Number(params.cursor || 0), end = start + params.limit;
    return { data: threads.slice(start, end), nextCursor: end < threads.length ? String(end) : null };
  };
  const app = express();
  app.use(sharedApi(bus, {}, () => {}).router);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const url = new URL(`http://127.0.0.1:${server.address().port}/projects/${projectId(cwd)}/sessions`);
    url.searchParams.set('cwd', cwd);
    const received = [];
    for (const size of [20, 20, 5]) {
      const { sessions, nextCursor } = await (await fetch(url)).json();
      assert.equal(sessions.length, size);
      received.push(...sessions.map(s => s.id));
      assert.deepEqual(cursors, [undefined, '20', '40'].slice(0, Math.ceil(received.length / 20)));
      assert.equal(nextCursor, received.length < threads.length ? String(received.length) : null);
      if (nextCursor) url.searchParams.set('cursor', nextCursor);
    }
    assert.deepEqual(received, threads.map(t => t.id));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('retrying an accepted message does not start or steer a second turn', async () => {
  const bus = new EventEmitter();
  bus.state = { runId: 'test', state: 'ready' };
  bus.ready = () => true;
  const cwd = '/workspace/test', calls = [];
  bus.rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/read') return { thread: { id: params.threadId, cwd, status: { type: 'idle' } } };
    if (method === 'config/read') return { config: { model: 'test-model' } };
    if (method === 'turn/start') return { turn: { id: 'turn' } };
    assert.fail(method);
  };
  const app = express();
  app.use(sharedApi(bus, {}, () => {}).router);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}/projects/${projectId(cwd)}/sessions/thread/messages`;
    const send = steer => fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: '0'.repeat(32), text: '中文', steer, plan: true }) });
    assert.deepEqual(await (await send(false)).json(), { turnId: 'turn' });
    assert.deepEqual(await (await send(true)).json(), { turnId: 'turn', duplicate: true });
    const starts = calls.filter(call => call.method === 'turn/start');
    assert.equal(starts.length, 1);
    assert.deepEqual(starts[0].params.collaborationMode, { mode: 'plan', settings: {
      model: 'test-model', reasoning_effort: null, developer_instructions: null } });
    assert.equal(calls.some(call => call.method === 'turn/steer'), false);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('interactive requests validate answers and forward the response for each protocol', async () => {
  const bus = new EventEmitter();
  bus.state = { runId: 'test', state: 'ready' };
  bus.ready = () => true;
  const cwd = '/workspace/test', published = [];
  bus.rpc = async (method, { threadId }) => {
    assert.equal(method, 'thread/read');
    return { thread: { id: threadId, cwd } };
  };
  bus.publish = async payload => { published.push(payload); };
  const app = express();
  app.use(express.json(), sharedApi(bus, {}, () => {}).router);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const submit = (threadId, body) => fetch(
      `http://127.0.0.1:${server.address().port}/projects/${projectId(cwd)}/sessions/${threadId}/approval`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const ask = (id, questions) => bus.emit('notification', {
      id, method: 'item/tool/requestUserInput', params: { threadId: 'target', questions }
    }, bus.state.runId);
    const color = { id: 'color', options: [{ label: '蓝色' }] };
    ask(1, [color]);
    assert.equal((await submit('other', { requestId: 1, answers: { color: '蓝色' } })).status, 404);
    assert.equal((await submit('target', { requestId: 1, answers: { color: '红色' } })).status, 400);
    assert.equal((await submit('target', { requestId: 1, answers: { color: '蓝色' } })).status, 200);
    ask(2, [color, { id: 'size', options: [{ label: '小' }], isOther: true }]);
    assert.equal((await submit('target', { requestId: 2, answers: { unexpected: '蓝色' } })).status, 400);
    const response = { requestId: 2, answers: { color: '蓝色', size: '大' } };
    const attempts = await Promise.all([submit('target', response), submit('target', response)]);
    assert.deepEqual(attempts.map(result => result.status).sort(), [200, 404]);
    const elicit = (id, params) => bus.emit('notification', {
      id, method: 'mcpServer/elicitation/request', params: { threadId: 'target', turnId: null, ...params }
    }, bus.state.runId);
    elicit(3, { mode: 'form', requestedSchema: { type: 'object', required: ['colors', 'count', 'enabled'], properties: {
      colors: { type: 'array', minItems: 2, items: { anyOf: [{ const: 'blue', title: '蓝色' }, { const: 'red', title: '红色' }] } },
      count: { type: 'integer', minimum: 1 }, enabled: { type: 'boolean' }, email: { type: 'string', format: 'email' }
    } } });
    bus.emit('notification', { method: 'turn/completed', params: {
      threadId: 'target', turn: { id: 'unrelated' }
    } }, bus.state.runId);
    const content = { colors: ['blue', 'red'], count: 2, enabled: false };
    for (const invalid of [{ colors: ['blue', 'blue'] }, { count: 1.5 }, { email: 'bad' }, { unexpected: true }]) {
      assert.equal((await submit('target', { requestId: 3, action: 'accept', content: { ...content, ...invalid } })).status, 400);
    }
    assert.equal((await submit('target', { requestId: 3, action: 'accept', content })).status, 200);
    elicit(4, { mode: 'form', requestedSchema: { type: 'object', properties: { nested: { type: 'object' } } } });
    assert.equal((await submit('target', { requestId: 4, action: 'accept', content: {} })).status, 400);
    assert.equal((await submit('target', { requestId: 4, action: 'cancel' })).status, 200);
    elicit(5, { mode: 'url', url: 'javascript:alert(1)' });
    assert.equal((await submit('target', { requestId: 5, action: 'accept' })).status, 400);
    assert.equal((await submit('target', { requestId: 5, action: 'decline' })).status, 200);
    elicit(6, { mode: 'url', url: 'https://example.com/' });
    assert.equal((await submit('target', { requestId: 6, action: 'accept' })).status, 200);
    elicit(7, { mode: 'openai/form', requestedSchema: { type: 'object', required: ['name'],
      properties: { name: { type: 'string' } } } });
    assert.equal((await submit('target', { requestId: 7, action: 'accept', content: { name: '中文' } })).status, 200);
    ask(8, [{ id: 'text', options: null }]);
    assert.equal((await submit('target', { requestId: 8, answers: { text: '自由输入' } })).status, 200);
    ask(9, [color]);
    bus.emit('notification', { method: 'serverRequest/resolved', params: { threadId: 'target', requestId: '9' } }, bus.state.runId);
    assert.equal((await submit('target', { requestId: 9, answers: { color: '蓝色' } })).status, 404);
    ask(10, [color, { id: 'note', options: null, isSecret: true }]);
    const structured = { color: { answers: ['蓝色', 'user_note: 补充'] }, note: { answers: [] } };
    assert.equal((await submit('target', { requestId: 10, runId: 'stale', answers: structured })).status, 409);
    assert.equal((await submit('target', { requestId: 10, runId: bus.state.runId, answers: structured })).status, 200);
    ask(11, [color]);
    assert.equal((await submit('target', { requestId: 11, answers: {} })).status, 200);
    assert.deepEqual(published, [
      { id: 1, result: { answers: { color: { answers: ['蓝色'] } } } },
      { id: 2, result: { answers: { color: { answers: ['蓝色'] }, size: { answers: ['大'] } } } },
      { id: 3, result: { action: 'accept', content, _meta: null } },
      { id: 4, result: { action: 'cancel', content: null, _meta: null } },
      { id: 5, result: { action: 'decline', content: null, _meta: null } },
      { id: 6, result: { action: 'accept', content: null, _meta: null } },
      { id: 7, result: { action: 'accept', content: { name: '中文' }, _meta: null } },
      { id: 8, result: { answers: { text: { answers: ['自由输入'] } } } },
      { id: 10, result: { answers: structured } },
      { id: 11, result: { answers: {} } }
    ]);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('a multi-step file operation stops if the MQTT endpoint changes mid-request', async () => {
  const bus = new EventEmitter(); bus.state = { runId: 'first', state: 'ready' };
  bus.ready = () => true; bus.supports = () => true;
  const methods = [];
  bus.rpc = async method => { methods.push(method); bus.state.runId = 'second'; return { isDirectory: true }; };
  const app = express(); app.use(express.json());
  app.use(sharedApi(bus, {}, () => {}).router);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/directories`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: '/data/new' }) });
    assert.equal(response.status, 503);
    assert.deepEqual(methods, ['fs/getMetadata']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('Linux project names create one remote child directory and reuse an existing folder', async () => {
  const bus = new EventEmitter(); bus.state = { runId: 'linux', state: 'ready' };
  bus.ready = () => true; bus.supports = () => true;
  const calls = [], directories = new Set(['/', '/workspace']);
  bus.rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === 'fs/getMetadata') {
      if (!directories.has(params.path)) throw new Error('No such file or directory (os error 2)');
      return { isDirectory: true };
    }
    if (method === 'fs/createDirectory') { directories.add(params.path); return {}; }
    if (method === 'thread/start') return { thread: { id: 'remote-id', cwd: params.cwd } };
    throw new Error('unexpected RPC ' + method);
  };
  const app = express(); app.use(express.json()); app.use(sharedApi(bus, {}, () => {}).router);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const create = name => fetch(`http://127.0.0.1:${server.address().port}/projects`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
    assert.equal((await create('../escape')).status, 400);
    assert.equal(calls.length, 0);
    const first = await create('中文项目');
    assert.equal(first.status, 201);
    assert.equal((await first.json()).project.cwd, '/workspace/中文项目');
    assert.equal((await create('中文项目')).status, 201);
    assert.equal(calls.filter(call => call.method === 'fs/createDirectory').length, 1);
    assert.ok(calls.filter(call => call.method === 'thread/start').every(call => call.params.cwd === '/workspace/中文项目'));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('legacy bridge creates unnamed threads and naming failures return the already created thread', async () => {
  const bus = new EventEmitter();
  bus.state = { runId: 'desktop', state: 'ready' };
  bus.ready = () => true;
  let naming = false, failNaming = false, starts = 0;
  const cwd = 'E:\\测试工程';
  const saved = new Map();
  bus.supports = method => method !== 'thread/name/set' || naming;
  bus.rpc = async (method, params) => {
    if (method === 'thread/start') {
      const thread = { id: `thread-${++starts}`, cwd };
      saved.set(thread.id, thread);
      return { thread: { ...thread } };
    }
    if (method === 'thread/read') return { thread: { ...saved.get(params.threadId) } };
    if (method === 'thread/name/set') {
      if (failNaming) throw new Error('name temporarily unavailable');
      saved.get(params.threadId).name = params.name;
      return {};
    }
    throw new Error('Unexpected RPC ' + method);
  };
  const app = express();
  app.use(express.json());
  app.use(sharedApi(bus, {}, () => {}).router);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/projects/${projectId(cwd)}/sessions`;
    const send = (url, method, body) => fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await send(base, 'POST', { name: 'unsupported' })).status, 409);
    assert.equal(starts, 0);
    const unnamed = await send(base, 'POST', {});
    assert.equal(unnamed.status, 201);
    assert.equal((await unnamed.json()).session.name, '新会话');
    naming = true;
    failNaming = true;
    const partial = await send(base, 'POST', { name: '需要保留会话' });
    assert.equal(partial.status, 201);
    const result = await partial.json();
    assert.equal(result.session.id, 'thread-2');
    assert.equal(result.session.name, '新会话');
    assert.match(result.warning, /会话已创建/);
    assert.equal(starts, 2);
    failNaming = false;
    const renamed = await send(`${base}/thread-2`, 'PATCH', { name: '改名成功' });
    assert.equal(renamed.status, 200);
    assert.equal((await renamed.json()).session.name, '改名成功');
    assert.equal(saved.get('thread-2').name, '改名成功');
    assert.equal((await send(base, 'POST', { name: ' ' })).status, 400);
    assert.equal(starts, 2);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
