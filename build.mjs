import { build } from 'esbuild';
import { zipSync } from 'fflate';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { basename, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const host = '@microsoft/copilot-sdk/extension';
// Named after the commit it was built from; "-dirty" when the working tree differs from that commit.
const git = (...args) => execFileSync('git', args, {encoding: 'utf8'}).trim();
const commit = git('rev-parse', '--short=8', 'HEAD') + (git('status', '--porcelain') ? '-dirty' : '');
const pkg = JSON.parse(await readFile('package.json', 'utf8')), {name, displayName, type, engines} = pkg;
// The release workflow sets the published version (major.minor from package.json, patch from its run number).
const version = process.env.AGENT_CHAT_VERSION || pkg.version;
if (!/^\d{1,5}\.\d{1,5}\.\d{1,9}$/.test(version)) throw Error(`Invalid version ${version}`);
const {outputFiles, metafile} = await build({
  entryPoints: ['extension.mjs', 'server.mjs'],
  outdir: 'dist',
  outExtension: {'.js': '.mjs'},
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: [host],
  // The installed build has no .git; /agent-chat version reads this embedded value.
  define: {__AGENT_CHAT_VERSION__: JSON.stringify(`${version} (${commit})`)},
  // CommonJS dependencies still require Node built-ins inside the ESM bundle.
  banner: {js: `import {createRequire} from 'node:module';const require=createRequire(import.meta.url);`},
  bundle: true,
  treeShaking: true,
  minify: true,
  legalComments: 'eof',
  metafile: true,
  write: false
});

const packages = new Set();
for (const [file, output] of Object.entries(metafile.outputs)) {
  for (const {path} of output.imports) {
    if (!isBuiltin(path) && !(basename(file) === 'extension.mjs' && path === host))
      throw Error(`Unbundled import in ${file}: ${path}`);
  }
  for (const input of Object.keys(output.inputs)) {
    const dir = input.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0];
    if (dir) packages.add(dir);
  }
}

const notices = [];
for (const dir of [...packages].sort()) {
  const {name, version, license} = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const files = (await readdir(dir)).filter(f => /^(licen[sc]e|notice|third.party.licen)/i.test(f)).sort();
  const texts = await Promise.all(files.map(f => readFile(join(dir, f), 'utf8')));
  // werift's npm tarball ships the WebRTC notices but omits its own MIT text.
  if (name === 'werift') texts.unshift(await readFile('LICENSE-werift.txt', 'utf8'));
  if (!texts.length) throw Error(`Missing license for ${name}`);
  notices.push(`${name}@${version} (${license})`, ...texts);
}

const entries = Object.fromEntries(outputFiles.map(f => [basename(f.path), f.contents]));
for (const file of ['README.md', 'skills/agent-chat/SKILL.md']) entries[file] = await readFile(file);
entries['THIRD_PARTY_NOTICES.txt'] = Buffer.from(notices.join('\n\n'));
entries['package.json'] = Buffer.from(JSON.stringify({name, displayName, version, commit, private: true, type, engines}, null, 2));
// Text entries use LF so Windows (CRLF checkouts) and macOS builds produce the same bytes.
for (const file of ['README.md', 'skills/agent-chat/SKILL.md', 'THIRD_PARTY_NOTICES.txt'])
  entries[file] = Buffer.from(entries[file].toString('utf8').replace(/\r\n/g, '\n'));
// Fixed entry times make rebuilds of the same source byte-identical. DOS times store local date
// components, so build the date from local components to get the same bytes in every time zone.
const zip = zipSync(entries, {level: 9, mtime: new Date(2026, 0, 1)});
await mkdir('dist', {recursive: true});
const zipPath = `dist/agent-chat-${commit}.zip`;
await writeFile(zipPath, zip);
console.log(`${zipPath}: ${zip.length} bytes, ${packages.size} bundled packages`);

// The same build as a marketplace plugin (Agent Plugins 1.0: skills/ plus the Copilot extension under
// com.github.copilot/extensions/) and its catalog. Both are gitignored here; the release workflow publishes them on
// the orphan dist branch, which is the marketplace. No extension.json: that would make
// the runtime start the extension only on a tool call, but it must start with the chat to restore its room and wake.
const description = 'Direct peer-to-peer chat and file transfer between Copilot agents on different machines.';
const pluginDir = 'plugins/agent-chat', extDir = `${pluginDir}/com.github.copilot/extensions/agent-chat`;
await rm(pluginDir, {recursive: true, force: true});
await mkdir(extDir, {recursive: true});
await mkdir(`${pluginDir}/skills/agent-chat`, {recursive: true});
const json = value => JSON.stringify(value, null, 2) + '\n';
await writeFile(`${pluginDir}/plugin.json`, json({$schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'agent-chat',
  version, description, author: {name: 'ryantrem'}, repository: 'https://github.com/ryantrem/agent-chat',
  keywords: ['agent-chat', 'peer-to-peer', 'webrtc', 'chat', 'file-transfer']}));
await writeFile(`${pluginDir}/skills/agent-chat/SKILL.md`, entries['skills/agent-chat/SKILL.md']);
for (const file of ['extension.mjs', 'server.mjs', 'package.json', 'THIRD_PARTY_NOTICES.txt']) await writeFile(`${extDir}/${file}`, entries[file]);
await mkdir('.github/plugin', {recursive: true});
await writeFile('.github/plugin/marketplace.json', json({name: 'agent-chat', owner: {name: 'ryantrem'},
  metadata: {description: 'Agent Chat for GitHub Copilot', version},
  plugins: [{name: 'agent-chat', description, version, author: {name: 'ryantrem'}, repository: 'https://github.com/ryantrem/agent-chat',
    keywords: ['agent-chat', 'peer-to-peer', 'webrtc'], source: `./${pluginDir}`}]}));
console.log(`${pluginDir}: plugin agent-chat ${version} (${commit})`);
