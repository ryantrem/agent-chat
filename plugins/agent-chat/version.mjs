/* global __AGENT_CHAT_VERSION__ */
// build.mjs replaces __AGENT_CHAT_VERSION__ with the plugin version and the short commit it was built from, e.g.
// "0.2.2 (db34b118)", with "-dirty" after the commit for uncommitted changes. Unbuilt source is "development".
export const VERSION = typeof __AGENT_CHAT_VERSION__ === 'string' ? __AGENT_CHAT_VERSION__ : 'development';
// Peers report their VERSION; older builds sent only the commit.
export const validVersion = v => typeof v === 'string' &&
  /^(?:\d{1,5}\.\d{1,5}\.\d{1,9} \([0-9a-f]{7,40}(?:-dirty)?\)|[0-9a-f]{7,40}(?:-dirty)?|development)$/.test(v);
