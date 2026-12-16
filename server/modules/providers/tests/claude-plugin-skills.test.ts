import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { providerSkillsService } from '@/modules/providers/services/skills.service.js';

const writeSkill = async (skillDir: string, name: string): Promise<void> => {
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(path.join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n`, 'utf8');
};

/**
 * A plugin whose plugin.json lists its skills (as mattpocock-skills does) ships
 * only those to Claude Code; drafts elsewhere under skills/ are not offered.
 */
test('claude plugin skills follow the skills list in plugin.json', { concurrency: false }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-plugin-skills-'));
  const installPath = path.join(home, '.claude', 'plugins', 'cache', 'market', 'listed', '1.0.0');
  const originalHomedir = os.homedir;
  (os as any).homedir = () => home;
  try {
    await fs.mkdir(path.join(installPath, '.claude-plugin'), { recursive: true });
    await fs.writeFile(
      path.join(installPath, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'listed', skills: ['./skills/engineering/tdd'] }),
      'utf8',
    );
    await writeSkill(path.join(installPath, 'skills', 'engineering', 'tdd'), 'tdd');
    await writeSkill(path.join(installPath, 'skills', 'in-progress', 'draft'), 'draft');
    await fs.writeFile(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'listed@market': true } }),
      'utf8',
    );
    await fs.writeFile(
      path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'listed@market': [{ installPath }] } }),
      'utf8',
    );

    const skills = await providerSkillsService.listProviderSkills('claude', { workspacePath: home });
    assert.deepEqual(
      skills.filter((skill) => skill.scope === 'plugin').map((skill) => skill.command),
      ['/listed:tdd'],
    );
  } finally {
    (os as any).homedir = originalHomedir;
    await fs.rm(home, { recursive: true, force: true });
  }
});
