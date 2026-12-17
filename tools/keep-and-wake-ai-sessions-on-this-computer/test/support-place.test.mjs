// harness/support-place.mjs: every place of this tool's programs is in the support folder, and the first ask moves what an older
// install kept at ~/.trillion/<name> into it once, by rename.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { placeOf } from '../harness/support-place.mjs';

const computer = () => {
  const home = tempFolder(join(tmpdir(), 'support-place-home-'));
  const support = join(home, 'support');
  mkdirSync(join(support, 'cli'), { recursive: true });
  writeFileSync(join(support, 'cli', 'site.json'), JSON.stringify({ cli: 'trillion', site_name: 'Trillion' }));
  return { home, support, where: { home, env: { TRILLION_SUPPORT: support }, platform: 'linux' } };
};

test('a {support} place is in the support folder, and takes the older ~/.trillion folder of the same name once', () => {
  const { home, support, where } = computer();
  mkdirSync(join(home, '.trillion', 'record-every-message'), { recursive: true });
  writeFileSync(join(home, '.trillion', 'record-every-message', 'session-1.json'), '{"line":42}');
  assert.equal(placeOf('{support}/record-every-message', where), join(support, 'record-every-message'));
  assert.equal(readFileSync(join(support, 'record-every-message', 'session-1.json'), 'utf8'), '{"line":42}', 'the cursor moved, so no message is sent twice');
  assert.equal(existsSync(join(home, '.trillion', 'record-every-message')), false);
  assert.equal(placeOf('{support}/work-consumer', where), join(support, 'work-consumer'), 'a place with no older folder is only named');
});

test('a place in the home folder or an absolute one is answered as written', () => {
  const { home, where } = computer();
  assert.equal(placeOf('~/.claude/projects', where), join(home, '.claude/projects'));
  assert.equal(placeOf('/var/folders/x', where), '/var/folders/x');
});
