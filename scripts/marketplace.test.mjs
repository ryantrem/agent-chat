import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {assemble} from './marketplace.mjs';

const plugin = (name, version) => ({name, version, description: `${name} plugin`, author: {name: 'ryantrem'},
  repository: 'https://github.com/ryantrem/ghcp-plugins', keywords: [name]});
const put = async (dir, files) => {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(join(dir, file, '..'), {recursive: true});
    await writeFile(join(dir, file), typeof text === 'string' ? text : JSON.stringify(text));
  }
};

test('rebuilds only the named plugins, keeps the rest as published and drops removed ones', async t => {
  const root = await mkdtemp(join(tmpdir(), 'marketplace-root-')), out = await mkdtemp(join(tmpdir(), 'marketplace-out-'));
  t.after(() => Promise.all([rm(root, {recursive: true, force: true}), rm(out, {recursive: true, force: true})]));
  await put(root, {
    'plugins/changed/package.json': '{}', 'plugins/changed/dist/plugin/plugin.json': plugin('changed', '1.0.9'),
    'plugins/changed/dist/plugin/skills/new.md': 'new',
    'plugins/unchanged/package.json': '{}', 'plugins/unchanged/dist/plugin/plugin.json': plugin('unchanged', '9.9.9')
  });
  await put(out, {
    'plugins/changed/plugin.json': plugin('changed', '1.0.3'), 'plugins/changed/skills/old.md': 'old',
    'plugins/unchanged/plugin.json': plugin('unchanged', '2.1.4'),
    'plugins/removed/plugin.json': plugin('removed', '0.1.1')
  });

  const marketplace = await assemble({root, out, built: ['changed']});

  assert.deepEqual(await readdir(join(out, 'plugins')), ['changed', 'unchanged']);
  assert.deepEqual(await readdir(join(out, 'plugins/changed/skills')), ['new.md']);
  assert.deepEqual(JSON.parse(await readFile(join(out, '.github/plugin/marketplace.json'), 'utf8')), marketplace);
  assert.equal(marketplace.name, 'ryantrem-copilot');
  assert.deepEqual(marketplace.metadata, {description: 'GitHub Copilot Plugins by ryantrem'});
  assert.deepEqual(marketplace.plugins.map(p => [p.name, p.version, p.source]),
    [['changed', '1.0.9', './plugins/changed'], ['unchanged', '2.1.4', './plugins/unchanged']]);
});

test('rejects a build whose plugin name differs from its folder', async t => {
  const root = await mkdtemp(join(tmpdir(), 'marketplace-root-')), out = await mkdtemp(join(tmpdir(), 'marketplace-out-'));
  t.after(() => Promise.all([rm(root, {recursive: true, force: true}), rm(out, {recursive: true, force: true})]));
  await put(root, {'plugins/a/package.json': '{}', 'plugins/a/dist/plugin/plugin.json': plugin('b', '1.0.0')});
  await assert.rejects(assemble({root, out, built: ['a']}), /plugins\/a built a plugin named b/);
});
