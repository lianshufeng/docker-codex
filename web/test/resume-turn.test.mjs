import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import express from 'express';
import { projectId } from '../server/app-workspace.mjs';
import { sharedApi } from '../server/shared-api.mjs';

test('resuming an interrupted turn starts one empty turn and rejects stale requests', async () => {
  const bus = new EventEmitter(), cwd = '/workspace/续跑', starts = [];
  let latest = { id: 'interrupted', status: 'interrupted' };
  let legacy = false;
  bus.state = { runId: 'run', state: 'ready' };
  bus.ready = () => true;
  bus.supports = () => true;
  bus.rpc = async (method, params) => {
    if (method === 'thread/read') return { thread: { id: params.threadId, cwd, status: { type: 'idle' },
      ...(params.includeTurns ? { turns: [{ id: 'older', status: 'completed' }, latest] } : {}) } };
    if (method === 'thread/turns/list') {
      assert.equal(params.itemsView, 'notLoaded');
      if (legacy) throw new Error('list_turns is not supported yet');
      return { data: [latest] };
    }
    assert.equal(method, 'turn/start');
    starts.push(params);
    latest = { id: 'resumed', status: 'completed' };
    bus.emit('notification', { method: 'turn/completed', params: { threadId: params.threadId, turn: latest } }, 'run');
    return { turn: latest };
  };
  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.user = { id: req.get('x-user') };
    next();
  }, sharedApi(bus, {}, () => {}).router);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const route = `http://127.0.0.1:${server.address().port}/projects/${projectId(cwd)}/sessions/thread`;
  const send = (body, user = 'one') => fetch(route + '/messages', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user': user }, body: JSON.stringify(body) });
  try {
    const timing = await (await fetch(route + '/history?view=timing')).json();
    assert.deepEqual(timing.turns, [latest]);
    assert.equal((await send({ text: '' })).status, 400);
    assert.equal((await send({ resumeTurnId: latest.id, text: '新消息' })).status, 400);
    assert.equal((await send({ resumeTurnId: latest.id, steer: true })).status, 400);
    assert.equal((await send({ resumeTurnId: 'older' })).status, 409);
    legacy = true;
    const legacyTiming = await (await fetch(route + '/history?view=timing')).json();
    assert.deepEqual(legacyTiming.turns, [latest, { id: 'older', status: 'completed' }]);
    const request = { resumeTurnId: latest.id, requestId: '1'.repeat(32) };
    const responses = await Promise.all([send(request), send(request, 'two')]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
    const winner = responses[0].ok ? 'one' : 'two';
    assert.deepEqual(starts, [{ threadId: 'thread', input: [] }]);
    assert.deepEqual(await (await send(request, winner)).json(), { turnId: 'resumed', duplicate: true });
    assert.equal((await send({ resumeTurnId: 'resumed' })).status, 409);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
