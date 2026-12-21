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

test('one ends on the first text; concurrent notifications do not finish it twice', async () => {
  const {calls, waiting} = harness();
  await waiting.set('one', () => true);
  await Promise.all([waiting.textArrived(), waiting.textArrived()]);
  assert.deepEqual(waiting.status(), {mode: 'off'});
  assert.deepEqual(calls.slice(1), [{id: 'task-1', sequence: 1, update: {kind: 'completed'}}]);
});

test('all survives texts; mode changes reuse the existing task; stop is idempotent', async () => {
  const {calls, waiting} = harness();
  await waiting.set('one', () => true);
  await waiting.set('all', () => true);
  await waiting.set('all', () => true);
  await waiting.textArrived();
  await waiting.textArrived();
  assert.deepEqual(waiting.status(), {mode: 'all'});
  await waiting.set('off');
  await waiting.set('off');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].update.kind, 'cancelled');
});

test('a failed release remains visible and can be retried', async () => {
  let first = true;
  const {waiting} = harness(() => {
    if (first) { first = false; throw Error('Host unavailable'); }
    return {task: {status: 'cancelled'}};
  });
  await assert.rejects(waiting.set('one', () => false), /Join or create/);
  await waiting.set('all', () => true);
  await assert.rejects(waiting.set('off'), /Could not release/);
  assert.equal(waiting.status().mode, 'all');
  assert.match(waiting.status().error, /Retry stop-waiting/);
  await waiting.set('off');
  assert.deepEqual(waiting.status(), {mode: 'off'});
});
