import { validLogin } from './identity.mjs';

// What the user typed after /agent-chat permissions, as [{who, messages, files}] in the order it applies. Each group
// (@me, @others, @everyone or a GitHub user) is followed by its own settings. A setting with no group is refused: any default would surprise someone.
const VALUES = {messages: ['chat', 'read', 'full', 'default'], files: ['ask', 'auto', 'default']};
const GROUPS = {me: '@me', mine: '@me', others: '@others', everyone: '@everyone'};
const EXAMPLE = '`/agent-chat permissions @me messages=full files=auto`';
export const LOGIN_EXPECTED = 'Agent Chat expects a GitHub username here, not a display name';
const fail = text => { throw Error(`${text}. Nothing was changed.`); };
export function parsePermissions(text = '') {
  const rules = [];
  let rule;
  const settled = () => { if (rule && !rule.messages && !rule.files) fail(`Say what to set for ${rule.who} with \`messages=\` or \`files=\`, for example ${EXAMPLE}`); };
  const start = who => { settled(); rules.push(rule = {who}); };
  for (const word of text.trim().split(/\s+/).filter(Boolean)) {
    const [, name, value] = /^([^=]+)=(.*)$/.exec(word) ?? [, word], lower = name.toLowerCase();
    const bare = Object.hasOwn(GROUPS, lower) && GROUPS[lower];
    if (value !== undefined && (bare || name.startsWith('@'))) {
      const v = value.toLowerCase();
      const now = v === 'default' ? 'messages=default files=default' : VALUES.files.includes(v) ? `files=${v}` : `messages=${VALUES.messages.includes(v) ? v : '<chat|read|full>'}`;
      fail(`\`${word}\` is not a setting. Name the group, then its settings: \`/agent-chat permissions ${bare || name} ${now}\``);
    }
    if (bare) fail(`\`${word}\` is not a group. Use \`${bare}\`, for example \`/agent-chat permissions ${bare} messages=<chat|read|full> files=<ask|auto>\``);
    if (name.startsWith('@') && value === undefined) {
      // The group names win over GitHub users with the same name.
      const keyword = ['@me', '@others', '@everyone'].find(g => g === lower);
      if (!keyword && !validLogin(name.slice(1))) fail(`\`${word}\` is not a GitHub username. ${LOGIN_EXPECTED}`);
      start(keyword ?? name);
      continue;
    }
    const allowed = value !== undefined && Object.hasOwn(VALUES, lower) && VALUES[lower];
    if (!allowed) fail(`\`${word}\` is not a group or a setting. Use @me, @others, @everyone or @<github-username>, then \`messages=\` and/or \`files=\`, for example ${EXAMPLE}`);
    if (!rule) fail(`Say who \`${word}\` is for: @me (your own verified agents), @<github-username>, @others (everyone else) or @everyone, for example \`/agent-chat permissions @others files=auto\``);
    const choices = ['@others', '@everyone'].includes(rule.who) ? allowed.filter(v => v !== 'default') : allowed;
    if (!choices.includes(value.toLowerCase())) fail(`${lower} for ${rule.who} must be ${choices.slice(0, -1).join(', ')} or ${choices.at(-1)}`);
    if (rule[lower]) fail(`${lower} is given twice for ${rule.who}`);
    rule[lower] = value.toLowerCase();
  }
  settled();
  return rules;
}
