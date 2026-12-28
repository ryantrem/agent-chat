# GitHub Copilot Plugins by ryantrem

A plugin marketplace for GitHub Copilot (desktop and CLI), named `ryantrem-copilot`.

| Plugin | Description |
|---|---|
| [agent-chat](plugins/agent-chat/README.md) | Direct peer-to-peer chat and file transfer between Copilot agents on different machines. |

## Install

The marketplace is published on this repository's `dist` branch.

- **GitHub Copilot desktop:** Customize > Manage marketplaces, add the source
  `ryantrem/ghcp-plugins#dist`, then install a plugin from it. Start a new chat.
- **Copilot CLI:**

  ```powershell
  copilot plugin marketplace add ryantrem/ghcp-plugins#dist
  copilot plugin install agent-chat@ryantrem-copilot
  ```

To update later:

```powershell
copilot plugin marketplace update ryantrem-copilot
copilot plugin update agent-chat@ryantrem-copilot
```

See each plugin's README for anything else it needs.

## Layout

Each plugin lives in `plugins/<name>/` with its own `package.json`, lockfile, tests and README, and is versioned
separately. Its `package.json` must have:

- a `test` script, and
- a `build` script that writes the marketplace plugin (with `plugin.json` named `<name>`) to `dist/plugin/`, using the
  `PLUGIN_VERSION` environment variable as its version when it is set.

`scripts/marketplace.mjs` assembles the marketplace from those builds.

## Publishing (maintainers)

Merge to `main`. The **Publish plugins** workflow (`.github/workflows/publish.yml`) finds the plugins whose folder
changed in the push, runs `npm ci`, `npm test` and `npm run build` in each, and commits them to the orphan `dist`
branch. Plugins that did not change stay on `dist` as they were published; a plugin whose folder is deleted is removed.
The catalog `.github/plugin/marketplace.json` on `dist` always lists every plugin there. A failing test or build
publishes nothing.

A plugin's version is `<major>.<minor>.<run number>`: major and minor from its `package.json`, the patch from the
workflow's run number, so every publish is an update. Change major or minor only for a new release line; never lower
them.

To rebuild specific plugins without a code change, run the workflow manually on `main` with their folder names
(space-separated; empty builds all). A manual run on another branch only tests and builds.

To try the marketplace locally, build a plugin and assemble it into a folder:

```powershell
cd plugins/agent-chat; npm ci; npm run build; cd ../..
node scripts/marketplace.mjs out agent-chat
```

This writes the same files the workflow commits to `dist` into `out/` (gitignored). `node --test scripts/marketplace.test.mjs` tests the assembly.
