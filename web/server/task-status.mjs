import { getEncodingNameForModel, getEncoding } from 'js-tiktoken';

const tokenFields = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens', 'totalTokens'];
const zero = Object.fromEntries(tokenFields.map(key => [key, 0]));
const toolTypes = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageView', 'collabToolCall', 'collabAgentToolCall']);
const encodings = new Map();

function estimate(model, text, seconds) {
  let name;
  try { if (model) name = getEncodingNameForModel(model); }
  catch { /* Providers can expose custom model names without publishing their tokenizer. */ }
  if (!name) return text.trim() ? { value: Math.max(1, Math.round([...text].length / seconds)), unit: 'characters' } : null;
  if (!encodings.has(name)) encodings.set(name, getEncoding(name));
  const count = encodings.get(name).encode(text, [], []).length;
  return count > 0 ? { value: Math.max(1, Math.round(count / seconds)), unit: 'tokens' } : null;
}

export function taskStatus(notify, clock = Date.now) {
  const threads = new Map(), requests = new Map();
  function thread(id) {
    let state = threads.get(id);
    if (!state) {
      const evict = threads.size >= 512 && [...threads].find(([, entry]) => entry.turn?.status !== 'inProgress');
      if (evict) threads.delete(evict[0]);
      threads.set(id, state = { priorTurns: [] });
    }
    return state;
  }
  function snapshot(id) {
    const turn = threads.get(id)?.turn;
    if (!turn) return null;
    const tools = { completed: 0, running: 0, failed: 0, skipped: 0 };
    for (const status of turn.tools.values()) tools[status]++;
    const rateRemainingMs = turn.rate ? Math.max(0, 4000 - (clock() - turn.rateAt)) : 0;
    return { turnId: turn.id, status: turn.status, partial: turn.partial, plan: turn.plan, model: turn.model,
      reroute: turn.reroute, tools, usage: turn.usage, contextWindow: turn.contextWindow,
      rate: rateRemainingMs ? turn.rate : null, rateRemainingMs, lastRate: turn.lastRate };
  }
  const publish = id => notify(id, snapshot(id));
  function begin(id, turnId, observedStart) {
    const state = thread(id);
    if (state.turn?.id === turnId) return state.turn;
    const request = requests.get(id);
    if (request) requests.delete(id);
    if (state.turn) state.priorTurns = [...state.priorTurns.slice(-15), state.turn.id];
    return state.turn = { id: turnId, status: 'inProgress', partial: !observedStart,
      baseline: observedStart ? state.total : undefined, model: request?.model || state.model,
      tools: new Map(), plan: [], samples: [] };
  }
  function resetRate(turn) { turn.samples = []; turn.rate = null; }
  function event(id, method, params) {
    if (method === 'thread/deleted') { threads.delete(id); requests.delete(id); return; }
    const turnId = params.turnId || params.turn?.id;
    if (!turnId) return;
    const isTool = toolTypes.has(params.item?.type);
    if (!['turn/started', 'turn/completed', 'turn/plan/updated', 'model/rerouted', 'thread/tokenUsage/updated', 'item/agentMessage/delta'].includes(method) &&
      !(isTool && ['item/started', 'item/completed'].includes(method))) return;
    const state = thread(id);
    if (state.priorTurns.includes(turnId)) {
      if (method === 'thread/tokenUsage/updated' && state.turn.status === 'inProgress') {
        state.turn.partial = true;
        state.turn.baseline = undefined;
        state.turn.usage = undefined;
        publish(id);
      }
      return;
    }
    if (state.turn?.id !== turnId && state.turn?.status === 'inProgress' && !state.turn.partial && method !== 'turn/started') return;
    if (state.turn?.id !== turnId && method === 'turn/completed' && state.turn) return;
    const turn = begin(id, turnId, method === 'turn/started');
    if (turn.status === 'unknown') turn.status = 'inProgress';
    if (turn.status !== 'inProgress' && method !== 'thread/tokenUsage/updated') return;
    if (method === 'turn/completed') {
      turn.status = params.turn.status;
      resetRate(turn);
      for (const [itemId, status] of turn.tools) if (status === 'running') turn.tools.set(itemId, 'skipped');
    } else if (method === 'turn/plan/updated' && Array.isArray(params.plan)) {
      turn.plan = params.plan.filter(step => typeof step?.step === 'string' && ['pending', 'inProgress', 'completed'].includes(step.status))
        .slice(0, 100).map(({ step, status }) => ({ step: step.slice(0, 500), status }));
    } else if (method === 'model/rerouted' && typeof params.toModel === 'string') {
      const { fromModel, toModel, reason } = params;
      turn.reroute = { fromModel, toModel, reason };
      resetRate(turn);
    } else if (method === 'thread/tokenUsage/updated') {
      const { total, last, modelContextWindow } = params.tokenUsage ?? {};
      if (!tokenFields.every(key => Number.isSafeInteger(total?.[key]) && total[key] >= 0) || total.cachedInputTokens > total.inputTokens) return;
      state.total = total;
      if (!turn.baseline && !turn.partial && tokenFields.every(key => last?.[key] === total[key])) turn.baseline = zero;
      if (turn.baseline && tokenFields.every(key => total[key] >= turn.baseline[key])) {
        const usage = Object.fromEntries(tokenFields.map(key => [key, total[key] - turn.baseline[key]]));
        turn.usage = usage.cachedInputTokens <= usage.inputTokens ? usage : undefined;
      } else if (turn.baseline) {
        turn.partial = true;
        turn.baseline = undefined;
        turn.usage = undefined;
      }
      if (modelContextWindow > 0) turn.contextWindow = modelContextWindow;
    } else if (isTool && typeof params.item.id === 'string') {
      const previous = turn.tools.get(params.item.id);
      if ((method === 'item/started' && previous) || (method === 'item/completed' && previous && previous !== 'running')) return;
      const status = params.item.status;
      turn.tools.set(params.item.id, method === 'item/started' ? 'running' :
        ['failed', 'error'].includes(status) || params.item.success === false ? 'failed' :
          ['declined', 'interrupted', 'cancelled', 'canceled'].includes(status) ? 'skipped' : 'completed');
      resetRate(turn);
    } else if (method === 'item/agentMessage/delta') {
      if (typeof params.delta !== 'string' || !params.delta || [...turn.tools.values()].includes('running')) return;
      const now = clock();
      if (turn.itemId !== params.itemId || now - (turn.samples.at(-1)?.at ?? now) > 3000) resetRate(turn);
      turn.itemId = params.itemId;
      turn.samples.push({ at: now, text: params.delta.slice(-2048) });
      turn.samples = turn.samples.filter(sample => now - sample.at <= 4000).slice(-256);
      const elapsed = now - turn.samples[0].at;
      if (elapsed < 1000 || now - (turn.rateAt ?? 0) < 1000) return;
      turn.rate = estimate(turn.reroute?.toModel || turn.model?.name, turn.samples.slice(1).map(sample => sample.text).join('').slice(-16384), elapsed / 1000);
      turn.rateAt = now;
      if (!turn.rate) return;
      turn.lastRate = turn.rate;
    }
    publish(id);
  }
  return { event, snapshot,
    clear() { threads.clear(); requests.clear(); },
    disconnected() {
      requests.clear();
      for (const state of threads.values()) {
        state.total = undefined;
        if (state.turn?.status !== 'inProgress') continue;
        state.turn.status = 'unknown';
        state.turn.partial = true;
        state.turn.baseline = undefined;
        state.turn.usage = undefined;
        resetRate(state.turn);
      }
    },
    configured(id, model) { if (model?.name) thread(id).model = model; },
    created(id, model) { const state = thread(id); state.total = zero; state.model = model; },
    requesting(id, model) {
      const request = { model };
      requests.set(id, request);
      return (turnId, uncertain = false) => {
        if (requests.get(id) !== request) return;
        if (uncertain) return;
        if (turnId) {
          const turn = begin(id, turnId, true);
          if (!turn.model) turn.model = model;
          publish(id);
        }
        requests.delete(id);
      };
    },
  };
}
