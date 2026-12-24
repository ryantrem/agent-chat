// Limits agent-to-agent ping-pong: sends made while the latest turn came from a wake (not local
// user input) count as automatic replies per participant, and local user input resets all counts.
// Callers pass participant IDs (a broadcast passes everyone it reaches), so aliases, exact names and
// broadcasts share one budget per participant, and a participant who joins later starts at zero.
export const AUTO_REPLY_LIMIT = 5;

export function createAutoReply(limit = AUTO_REPLY_LIMIT) {
  const counts = new Map();
  let automatic = false;
  return {
    // source is the SDK user.message source: "system" for Agent Chat wakes, "user" or absent for local input.
    turnStarted(source) {
      automatic = source !== undefined && source !== 'user';
      if (!automatic) counts.clear();
    },
    // Returns the participants that already reached the limit; empty means the send may proceed.
    check(peers) {
      if (!automatic) return [];
      return [...new Set(peers)].filter(p => (counts.get(p) ?? 0) >= limit);
    },
    sent(peers) {
      if (!automatic) return;
      for (const p of new Set(peers)) counts.set(p, (counts.get(p) ?? 0) + 1);
    },
    get automatic() { return automatic; }
  };
}