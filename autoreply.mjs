// Limits agent-to-agent ping-pong: sends made while the latest turn came from a wake (not local
// user input) count as automatic replies per recipient, and local user input resets all counts.
export const AUTO_REPLY_LIMIT = 5;

const key = target => String(target).trim().replace(/^@/, '').replace(/^"(.*)"$/, '$1').trim().toLowerCase();
export const recipientKeys = to => {
  if (to === undefined || to === null || to === '' || (typeof to === 'string' && to.trim() === '@everyone')) return ['@everyone'];
  return (Array.isArray(to) ? to : [to]).map(key);
};

export function createAutoReply(limit = AUTO_REPLY_LIMIT) {
  const counts = new Map();
  let automatic = false;
  return {
    // source is the SDK user.message source: "system" for Agent Chat wakes, "user" or absent for local input.
    turnStarted(source) {
      automatic = source !== undefined && source !== 'user';
      if (!automatic) counts.clear();
    },
    // Returns the recipients that already reached the limit; empty means the send may proceed.
    // An @everyone reply reaches every participant, so it counts toward each one's limit: a participant's
    // total is its direct replies plus all @everyone replies.
    check(to) {
      if (!automatic) return [];
      const everyone = counts.get('@everyone') ?? 0;
      const total = k => k === '@everyone' ? everyone + Math.max(0, ...[...counts].filter(([n]) => n !== '@everyone').map(([, c]) => c))
        : (counts.get(k) ?? 0) + everyone;
      return recipientKeys(to).filter(k => total(k) >= limit);
    },
    sent(to) {
      if (!automatic) return;
      for (const k of recipientKeys(to)) counts.set(k, (counts.get(k) ?? 0) + 1);
    },
    get automatic() { return automatic; }
  };
}
