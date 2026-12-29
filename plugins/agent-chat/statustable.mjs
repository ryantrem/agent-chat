// Text for a table cell. Names come from peers, so nothing in them may act as Markdown.
const cell = v => v ? String(v).replace(/\s+/g, ' ').replace(/[\\`*_[\]<>|~$&:]/g, '\\$&').replace(/www\./gi, m => m.slice(0, 3) + '\\.') : '-';
const row = cells => `| ${cells.join(' | ')} |`;
const table = (heads, rows) => [row(heads), `|${'---|'.repeat(heads.length)}`, ...rows.map(row)].join('\n');
// The participants in /agent-chat status, this agent first. Message and file handling are each peer's own settings
// for this agent, as it reports them. With only, just that peer's row, as when it joins.
export function participantsTable(result, only) {
  const all = [{name: result.name, state: ' (you)', login: result.identity.verified && result.identity.login, session: result.session, machine: result.machine, version: result.version},
    ...result.peers.filter(p => p.member && (p.direct || p.reconnecting)).map(p => ({...p, state: p.reconnecting ? ` (reconnecting${[p.since && `since ${p.since}`, p.nextTry && `next try ${p.nextTry}`].filter(Boolean).map((t, i) => (i ? '; ' : ' ') + t).join('')})` : ''}))];
  const number = v => v.split(' ')[0];
  const version = v => all.some(r => r.version !== v && number(r.version) === number(v)) ? v : number(v);
  const shown = only ? all.filter(r => r.peer === only) : all;
  return {count: shown.length, text: table(['Participant', 'GitHub user', 'Session', 'Machine', 'Handles your messages', 'Your files', 'Version'],
    shown.map(r => [`**${cell(r.name)}**${r.state}`, r.login ? `@${cell(r.login)}` : 'unverified', ...[r.session, r.machine, r.permission, r.fileMode, version(r.version)].map(cell)]))
    + (only || result.identity.verified ? '' : `\n\nOthers see this agent as unverified: ${result.identity.reason}.`)};
}
// This agent's own rules, in /agent-chat status and /agent-chat permissions.
export const rulesTable = rules => table(['Who', 'Messages', 'Files', 'Applies to'],
  rules.map(r => [cell(r.who), r.messages, r.files, cell(r.appliesTo.join(', '))]));
