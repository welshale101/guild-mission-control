import { existsSync } from 'node:fs';
import { access, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { databasePath } from './config.js';
import { Store } from './store.js';

async function run(): Promise<void> {
  const [command, file, ...extras] = process.argv.slice(2);
  if (!file || extras.length || (command !== 'backup' && command !== 'export:postgres')) {
    throw new Error('Usage: npm run backup -- <file> or npm run export:postgres -- <file>');
  }
  const source = databasePath();
  const target = resolve(file);
  await access(source);
  if (existsSync(target)) throw new Error('Choose a destination file that does not already exist.');
  const store = new Store(source);
  try {
    if (command === 'backup') {
      await store.backup(target);
    } else {
      await writeFile(target, store.exportPostgres(), { flag: 'wx', mode: 0o600 });
    }
  } finally {
    store.close();
  }
  console.log(`Saved ${target}`);
}

try {
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'GMC maintenance command failed.');
  process.exitCode = 1;
}
