import { randomUUID } from 'node:crypto';

// Keep-alive: a Copilot-tracked client task that keeps an idle session from being shut down while it is in an
// Agent Chat room, so incoming messages wake it. It does not survive app exit, Stop, network loss or sleep.
export function createWaiting(tasks) {
  let active, error, queue = Promise.resolve();
  function run(action) {
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
  }
  const status = () => ({mode: active ? 'on' : 'off', ...(error && {error})});
  async function finish(kind) {
    if (!active) return;
    try {
      const {task} = await tasks.update({id: active.id, sequence: active.sequence + 1, update: {kind}});
      if (['running', 'idle'].includes(task.status)) throw Error('Host did not stop the keep-alive task');
      active = undefined;
      error = undefined;
    } catch (e) {
      error = 'Could not release the Copilot keep-alive task. Retry /agent-chat keep-alive off.';
      throw Error(error, {cause: e});
    }
  }
  return {
    status,
    set(mode, isMember) {
      return run(async () => {
        if (mode === 'off') await finish('cancelled');
        else {
          if (!await isMember()) throw Error('Join or create an Agent Chat room before turning on keep-alive.');
          if (!tasks?.register || !tasks.update) throw Error('This Copilot runtime does not support Agent Chat keep-alive.');
          if (!active) {
            const {task} = await tasks.register({
              type: 'client', clientTaskId: randomUUID(), displayName: 'Agent Chat keep-alive',
              description: 'Keep this chat available for incoming Agent Chat messages', cancellable: false
            });
            if (task.status !== 'running') throw Error('Copilot did not start a running keep-alive task.');
            active = {id: task.id, sequence: task.sequence};
          }
          error = undefined;
        }
        return status();
      });
    },
    async disconnected() {
      return run(async () => {
        await finish('cancelled');
        error = 'The Agent Chat connection to the local owner closed.';
      });
    }
  };
}