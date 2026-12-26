import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import express from 'express';
import { projectId } from '../server/app-workspace.mjs';
import { sharedApi } from '../server/shared-api.mjs';

test('samples only the latest successful turn, prevents overlap, and rejects stale results', async t => {
  const bus = new EventEmitter(), cwd = '/workspace/建议', calls = [];
  let latest = { id: 'first', status: 'completed' };
  let enabled = true, loaded = false;
  let sampleStarted;
  let finishSample;
  bus.state = { runId: 'run', state: 'ready' };
  bus.supports = () => enabled;
  bus.rpc = async (method, params) => {
    if (method === 'thread/read') return { thread: { id: 'thread', cwd, status: { type: loaded ? 'idle' : 'notLoaded' } } };
    if (method === 'thread/turns/list') return { data: [latest] };
    if (method === 'thread/resume') { loaded = true; return {}; }
    assert.equal(method, 'thread/sample');
    assert.equal(params.threadId, 'thread');
    assert.equal(params.expectedTurnId, latest.id);
    assert.equal(loaded, true);
    calls.push(params);
    sampleStarted?.();
    return new Promise(resolve => { finishSample = text => resolve({ sourceTurnId: params.expectedTurnId, text }); });
  };
  const app = express();
  app.use(express.json(), sharedApi(bus, {}, () => {}).router);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const send = (turnId, project = cwd) => fetch(
    `http://127.0.0.1:${server.address().port}/projects/${projectId(project)}/sessions/thread/next-prompt`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ turnId, prompt: '不应传给模型' }) },
  );
  assert.equal((await send('stale')).status, 409);
  assert.equal((await send('first', '/workspace/其他')).status, 404);
  enabled = false;
  assert.equal((await send('first')).status, 409);
  enabled = true;
  assert.equal(calls.length, 0);

  let began = new Promise(resolve => { sampleStarted = resolve; });
  const first = send('first');
  await began;
  assert.equal((await send('first')).status, 409);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].prompt, /不应传给模型/);
  latest = { id: 'second', status: 'completed' };
  finishSample('过时的建议');
  assert.equal((await first).status, 409);

  for (const text of ['第一条建议', '重新生成的建议']) {
    began = new Promise(resolve => { sampleStarted = resolve; });
    const result = send('second');
    await began;
    finishSample(text);
    assert.deepEqual(await (await result).json(), { turnId: 'second', text });
  }
  assert.equal(calls.length, 3);
});
