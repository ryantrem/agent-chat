import assert from 'node:assert/strict';
import { test } from 'node:test';
import { machineName } from './machine.mjs';
import { participantsTable, rulesTable } from './statustable.mjs';

test('the machine name is a Mac’s ComputerName, or the hostname when that is missing or fails', async () => {
  const mac = (error, out) => machineName({platform: 'darwin', host: () => 'MacBook-Pro.local', run: (file, args, options, done) => {
    assert.deepEqual([file, args], ['/usr/sbin/scutil', ['--get', 'ComputerName']]);
    done(error, out);
  }});
  assert.equal(await mac(null, 'MacBook Pro\n'), 'MacBook Pro');
  assert.equal(await mac(null, '\n'), 'MacBook-Pro');
  assert.equal(await mac(Error('timed out'), ''), 'MacBook-Pro');
  assert.equal(await machineName({platform: 'win32', host: () => 'DEVBOX', run: () => assert.fail('Windows runs nothing')}), 'DEVBOX');
});

test('the status table cannot be broken by peer text and shows only verified users', () => {
  const peer = {member: true, direct: true, permission: 'chat', fileMode: 'ask', version: '0.2.10 (aaaaaaaa)'};
  const {count, text} = participantsTable({name: 'Me', permission: 'full', fileMode: 'auto', version: '0.2.10 (bbbbbbbb)', session: 'Work', machine: 'PC',
    identity: {verified: true, login: 'alice'}, peers: [
      {...peer, name: 'Mac', login: 'alice', session: 'a | b\n| **x** [y](https://z) `c` $d$ <b>', machine: 'M', version: '0.2.11 (cccccccc)', reconnecting: true, direct: false},
      {...peer, name: '**|Sam', owner: 'unverified (claims @alice)'},
      {...peer, name: 'Pending', member: false}]});
  const rows = text.split('\n').slice(2, 5);
  assert.equal(count, 3);
  assert.equal(rows[0], '| **Me** (you) | @alice | Work | PC | - | - | 0.2.10 (bbbbbbbb) |');
  assert.equal(rows[1], '| **Mac** (reconnecting) | @alice | a \\| b \\| \\*\\*x\\*\\* \\[y\\](https\\://z) \\`c\\` \\$d\\$ \\<b\\> | M | chat | ask | 0.2.11 |');
  assert.equal(rows[2], '| **\\*\\*\\|Sam** | unverified | - | - | chat | ask | 0.2.10 (aaaaaaaa) |');
  assert.doesNotMatch(text, /Pending/);
  assert.equal(rulesTable([{who: '@others', messages: 'chat', files: 'ask', appliesTo: ['Bob', '**|Sam']}]).split('\n')[2], '| @others | chat | ask | Bob, \\*\\*\\|Sam |');
});
