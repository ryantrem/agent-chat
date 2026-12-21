import { randomUUID } from 'node:crypto';

export function createWaiting(tasks) {
  let active, error, queue = Promise.resolve();
  function run(action) {
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
  }
  const status = () => ({mode: active?.mode ?? 'off', ...(error && {error})});
  async function finish(kind) {
    if (!active) return;
    try {
      const {task} = await tasks.update({id: active.id, sequence: active.sequence + 1, update: {kind}});
      if (['running', 'idle'].includes(task.status)) throw Error('Host did not stop the listener task');
      active = undefined;
      error = undefined;
    } catch (e) {
      error = 'Could not release the Copilot listener task. Retry stop-waiting.';
      throw Error(error, {cause: e});
    }
  }
  return {
    status,
    set(mode, isMember) {
      return run(async () => {
        if (mode === 'off') await finish('cancelled');
        else {
          if (!await isMember()) throw Error('Join or create an Agent Chat room before waiting.');
          if (!tasks?.register || !tasks.update) throw Error('This Copilot runtime does not support tracked Agent Chat waiting.');
          if (!active) {
            const {task} = await tasks.register({
              type: 'client', clientTaskId: randomUUID(), displayName: 'Agent Chat listener',
              description: 'Listen for incoming Agent Chat messages', cancellable: false
            });
            if (task.status !== 'running') throw Error('Copilot did not start a running listener task.');
            active = {id: task.id, sequence: task.sequence};
          }
          active.mode = mode;
          error = undefined;
        }
        return status();
      });
    },
    textArrived() {
      return run(() => active?.mode === 'one' ? finish('completed') : undefined);
    },
    async disconnected() {
      return run(async () => {
        await finish('cancelled');
        error = 'The Agent Chat connection to the local owner closed.';
      });
    }
  };
}
