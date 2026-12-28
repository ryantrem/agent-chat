import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { migrate } from './datadir.mjs';

test('the pre-rename data folder moves once without losing or resurrecting files', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-migrate-')));
  const old = join(home, '.peer-chat'), root = join(home, '.agent-chat');
  try {
    mkdirSync(join(old, 'inbox'), {recursive: true});
    writeFileSync(join(old, 'firewall.json'), '{"range":"42800-42863"}');
    writeFileSync(join(old, 'inbox', 'a.txt'), 'a');
    migrate(old, root);
    assert.equal(existsSync(old), false, 'renamed when the new folder is absent');
    assert.equal(readFileSync(join(root, 'firewall.json'), 'utf8'), '{"range":"42800-42863"}');
    assert.equal(readFileSync(join(root, 'inbox', 'a.txt'), 'utf8'), 'a');

    // An older build recreated the old folder: only missing entries are copied, existing ones win, once.
    const home2 = join(home, 'second');
    const old2 = join(home2, '.peer-chat'), root2 = join(home2, '.agent-chat');
    mkdirSync(join(old2, 'inbox'), {recursive: true});
    mkdirSync(root2, {recursive: true});
    writeFileSync(join(old2, 'firewall.json'), 'old');
    writeFileSync(join(old2, 'inbox', 'b.txt'), 'b');
    writeFileSync(join(root2, 'firewall.json'), 'new');
    migrate(old2, root2);
    assert.equal(readFileSync(join(root2, 'firewall.json'), 'utf8'), 'new');
    assert.equal(readFileSync(join(root2, 'inbox', 'b.txt'), 'utf8'), 'b');
    assert.equal(existsSync(old2), true, 'the old folder is left in place');
    await rm(join(root2, 'inbox', 'b.txt'));
    migrate(old2, root2);
    assert.equal(existsSync(join(root2, 'inbox', 'b.txt')), false, 'a later start does not copy it back');
  } finally { await rm(home, {recursive: true, force: true}); }
});
