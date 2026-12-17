import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('copies a stopped server left behind are deleted, and only those', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agy-sq-'));
  process.env.HOME = home;
  const agyHome = path.join(home, '.gemini', 'antigravity-cli');
  mkdirSync(path.join(agyHome, 'conversations'), { recursive: true });
  mkdirSync(path.join(agyHome, 'brain', 'left'), { recursive: true });
  mkdirSync(path.join(home, '.cloudcli'));
  for (const name of ['left.db', 'left.db-wal', 'left.db-shm', 'kept.db']) {
    writeFileSync(path.join(agyHome, 'conversations', name), '');
  }
  const record = path.join(home, '.cloudcli', 'agy-side-question-forks.json');
  writeFileSync(record, JSON.stringify(['left']));

  // Imported after HOME is set: the module reads the home folder once.
  const { removeLeftoverAgySideQuestionForks } = await import('@/modules/providers/list/agy/agy-side-question.provider.js');
  await removeLeftoverAgySideQuestionForks();

  assert.equal(existsSync(path.join(agyHome, 'conversations', 'left.db')), false);
  assert.equal(existsSync(path.join(agyHome, 'conversations', 'left.db-wal')), false);
  assert.equal(existsSync(path.join(agyHome, 'brain', 'left')), false);
  assert.equal(existsSync(path.join(agyHome, 'conversations', 'kept.db')), true);
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), []);
});
