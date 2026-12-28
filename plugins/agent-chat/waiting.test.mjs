import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWaiting } from './waiting.mjs';

function harness(update) {
  const calls = [];
  const task = {id: 'task-1', sequence: 0, status: 'running'};
  const waiting = createWaiting({
    async register(params) { calls.push(params); return {task}; },
    async update(params) {
      calls.push(params);
      return update ? update(params) : {task: {...task, status: params.update.kind}};
    }
  });
  return {calls, waiting};
}

test('on reuses one task; off is idempotent', async () => {
  const {calls, waiting} = harness();
  await waiting.set('on', () => true);
  await waiting.set('on', () => true);
  assert.deepEqual(waiting.status(), {mode: 'on'});
  await waiting.set('off');
  await waiting.set('off');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].displayName, 'Agent Chat keep-alive');
  assert.equal(calls[1].update.kind, 'cancelled');
  assert.deepEqual(waiting.status(), {mode: 'off'});
});

test('a failed release remains visible and can be retried', async () => {
  let first = true;
  const {waiting} = harness(() => {
    if (first) { first = false; throw Error('Host unavailable'); }
    return {task: {status: 'cancelled'}};
  });
  await assert.rejects(waiting.set('on', () => false), /Join or create/);
  await waiting.set('on', () => true);
  await assert.rejects(waiting.set('off'), /Could not release/);
  assert.equal(waiting.status().mode, 'on');
  assert.match(waiting.status().error, /keep-alive off/);
  await waiting.set('off');
  assert.deepEqual(waiting.status(), {mode: 'off'});
});