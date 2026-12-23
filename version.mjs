/* global __AGENT_CHAT_COMMIT__ */
// build.mjs replaces __AGENT_CHAT_COMMIT__ with the short commit (plus "-dirty") the ZIP was built from.
export const VERSION = typeof __AGENT_CHAT_COMMIT__ === 'string' ? __AGENT_CHAT_COMMIT__ : 'development';
export const validVersion = v => typeof v === 'string' && /^(?:[0-9a-f]{7,40}(?:-dirty)?|development)$/.test(v);
