// Assembles the marketplace published on the orphan dist branch. Usage: node scripts/marketplace.mjs <out> [plugin...]
// Copies each named plugin's build (plugins/<name>/dist/plugin) to <out>/plugins/<name>, keeps every other plugin
// already in <out> as published, removes plugins whose source folder is gone, and writes
// <out>/.github/plugin/marketplace.json listing every plugin in <out>/plugins.
import {access, cp, mkdir, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const catalog = {name: 'ryantrem-copilot', owner: {name: 'ryantrem'}, metadata: {description: 'GitHub Copilot Plugins by ryantrem'}};
const exists = path => access(path).then(() => true, () => false);
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

export async function assemble({root, out, built = []}) {
  await mkdir(join(out, 'plugins'), {recursive: true});
  for (const name of built) {
    const build = join(root, 'plugins', name, 'dist', 'plugin');
    const manifest = await readJson(join(build, 'plugin.json'));
    if (manifest.name !== name) throw Error(`plugins/${name} built a plugin named ${manifest.name}`);
    await rm(join(out, 'plugins', name), {recursive: true, force: true});
    await cp(build, join(out, 'plugins', name), {recursive: true});
  }
  const plugins = [];
  const published = (await readdir(join(out, 'plugins'), {withFileTypes: true})).filter(d => d.isDirectory()).map(d => d.name).sort();
  for (const name of published) {
    if (!await exists(join(root, 'plugins', name, 'package.json'))) {
      await rm(join(out, 'plugins', name), {recursive: true, force: true});
      continue;
    }
    const {description, version, author, repository, keywords} = await readJson(join(out, 'plugins', name, 'plugin.json'));
    plugins.push({name, description, version, author, repository, keywords, source: `./plugins/${name}`});
  }
  const marketplace = {...catalog, plugins};
  await mkdir(join(out, '.github', 'plugin'), {recursive: true});
  await writeFile(join(out, '.github', 'plugin', 'marketplace.json'), JSON.stringify(marketplace, null, 2) + '\n');
  return marketplace;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [out, ...built] = process.argv.slice(2);
  if (!out) throw Error('Usage: node scripts/marketplace.mjs <out> [plugin...]');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const {plugins} = await assemble({root, out: resolve(out), built});
  for (const {name, version} of plugins) console.log(`${name} ${version}${built.includes(name) ? ' (built)' : ''}`);
}
