import test from 'node:test';
import assert from 'node:assert/strict';
import { taskStatus } from '../server/task-status.mjs';

const usage = (inputTokens, cachedInputTokens, outputTokens) => ({ inputTokens, cachedInputTokens, outputTokens,
  totalTokens: inputTokens + outputTokens, reasoningOutputTokens: 0 });

test('uses differences between cumulative snapshots and isolates turn and thread data', () => {
  const tracker = taskStatus(() => {});
  const send = (method, turnId, params = {}, thread = 'a') => tracker.event(thread, method, { turnId, ...params });
  const tokens = (turnId, total, last) => send('thread/tokenUsage/updated', turnId, { tokenUsage: { total, last } });
  tracker.created('a');
  send('turn/started', 'one');
  tokens('one', usage(400, 100, 60));
  tokens('one', usage(1000, 700, 100));
  send('turn/completed', 'one', { turn: { status: 'completed' } });
  assert.deepEqual(tracker.snapshot('a').usage, usage(1000, 700, 100));
  assert.equal(tracker.snapshot('b'), null);
  tracker.requesting('a', { name: 'gpt-5', source: 'request' });
  send('turn/started', 'two');
  tokens('two', usage(1500, 900, 110));
  assert.deepEqual(tracker.snapshot('a').usage, usage(500, 200, 10));
  assert.equal(tracker.snapshot('a').model.name, 'gpt-5');
  send('turn/plan/updated', 'one', { plan: [{ step: '旧任务', status: 'completed' }] });
  assert.deepEqual(tracker.snapshot('a').plan, []);
  tracker.disconnected();
  tokens('two', usage(1600, 900, 120));
  assert.equal(tracker.snapshot('a').usage, undefined);
  assert.equal(tracker.snapshot('a').partial, true);
  tracker.clear();
  assert.equal(tracker.snapshot('a'), null);
});

test('counts tools by item, attributes reroutes and estimates visible output only while streaming', () => {
  let now = 0;
  const tracker = taskStatus(() => {}, () => now);
  const send = (method, params = {}) => tracker.event('a', method, { turnId: 'turn', ...params });
  const delta = () => send('item/agentMessage/delta', { itemId: 'reply', delta: ' This is a streaming response.' });
  const tool = { id: 'one', type: 'commandExecution', status: 'failed' };
  send('turn/started');
  send('model/rerouted', { fromModel: 'old', toModel: 'gpt-5', reason: 'reason' });
  send('turn/plan/updated', { plan: [{ step: '执行命令', status: 'inProgress' }] });
  send('item/started', { item: tool });
  delta();
  now = 1200;
  delta();
  assert.equal(tracker.snapshot('a').rate, null);
  send('item/completed', { item: tool });
  send('item/completed', { item: tool });
  delta();
  now = 2500;
  delta();
  assert.equal(tracker.snapshot('a').rate.unit, 'tokens');
  assert.ok(tracker.snapshot('a').rate.value > 0);
  assert.equal(tracker.snapshot('a').reroute.toModel, 'gpt-5');
  assert.deepEqual(tracker.snapshot('a').tools, { running: 0, completed: 0, failed: 1, skipped: 0 });
  now = 7500;
  assert.equal(tracker.snapshot('a').rate, null);
  send('turn/completed', { turn: { status: 'interrupted' } });
  assert.equal(tracker.snapshot('a').status, 'interrupted');
  assert.ok(tracker.snapshot('a').lastRate.value > 0);
});

test('uses an explicit character unit for custom models without a known tokenizer', () => {
  let now = 0;
  const tracker = taskStatus(() => {}, () => now);
  tracker.created('a', { name: 'custom-provider-model', source: 'session' });
  tracker.event('a', 'turn/started', { turnId: 'one' });
  const delta = { turnId: 'one', itemId: 'reply', delta: '你好🙂' };
  tracker.event('a', 'item/agentMessage/delta', delta);
  now = 1000;
  tracker.event('a', 'item/agentMessage/delta', delta);
  assert.deepEqual(tracker.snapshot('a').rate, { value: 3, unit: 'characters' });
});
