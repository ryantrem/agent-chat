import { cpSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MARKER = '.migrated-from-peer-chat';
let migrated;
// Agent Chat's per-user data folder. The first call moves a pre-rename ~/.peer-chat into it once.
export function dataRoot(home = homedir()) {
  const root = join(home, '.agent-chat');
  if (migrated !== root) {
    migrated = root;
    try { migrate(join(home, '.peer-chat'), root); }
    catch (e) { console.error('Agent Chat could not migrate ~/.peer-chat:', e.message); }
  }
  return root;
}

// Renames the old folder when the new one does not exist. Otherwise (the new folder exists, or an older build
// still holds files open) it copies only missing entries and leaves the old folder in place, so nothing is lost.
// A marker stops later starts from copying back files that were since saved or discarded.
export function migrate(old, root) {
  if (!existsSync(old) || existsSync(join(root, MARKER))) return;
  if (!existsSync(root)) {
    try { renameSync(old, root); }
    catch { cpSync(old, root, {recursive: true, force: false, errorOnExist: false}); }
  } else cpSync(old, root, {recursive: true, force: false, errorOnExist: false});
  mkdirSync(root, {recursive: true});
  writeFileSync(join(root, MARKER), new Date().toISOString() + '\n');
}
