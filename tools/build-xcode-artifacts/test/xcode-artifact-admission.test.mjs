import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildAnXcodeArtifact, archiveAnXcodeArtifact } from '../build/build-an-xcode-artifact.mjs';
import { HEAVY_WORK_CLAIM } from '../../process-session/do-work/heavy-work.mjs';

test('the native artifact owner imports the existing verified admission API', () => {
  assert.equal(typeof buildAnXcodeArtifact, 'function');
  assert.equal(typeof archiveAnXcodeArtifact, 'function');
});

for (const forged of [false, true]) test(`Xcode refuses ${forged ? 'a forged environment claim' : 'a missing claim'} before creating build output`,
  { skip: process.platform !== 'darwin' }, async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'xcode-admission-')));
    const previous = process.env[HEAVY_WORK_CLAIM];
    try {
      const project = join(folder, 'Fixture.xcodeproj');
      await mkdir(project);
      const work = join(folder, 'build');
      if (forged) process.env[HEAVY_WORK_CLAIM] = JSON.stringify({ token: 'fixture-not-a-live-claim',
        pid: process.pid, process_started: 'fixture-not-a-live-incarnation' });
      else delete process.env[HEAVY_WORK_CLAIM];
      await assert.rejects(buildAnXcodeArtifact({ project, scheme: 'Fixture', configuration: 'Debug',
        destination: 'generic/platform=iOS Simulator', work, bundle: 'Fixture.app', jobs: 1, timeoutMs: 1000 }),
        /requires the current process to hold the build\/test slot/);
      assert.equal(existsSync(work), false, 'a refused build must not create or reuse artifact output');
    } finally {
      if (previous === undefined) delete process.env[HEAVY_WORK_CLAIM]; else process.env[HEAVY_WORK_CLAIM] = previous;
      await rm(folder, { recursive: true, force: true });
    }
  });

