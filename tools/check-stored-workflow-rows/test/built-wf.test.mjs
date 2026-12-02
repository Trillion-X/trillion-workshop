// tools/check-stored-workflow-rows/test/built-wf.test.mjs
//
// builtWf builds a wf once per commit with that commit's own build script, in its own session: a script that takes WF_STAGE
// gets one kept stage and target per repository, a caller that must answer first gets BuildPending while the build keeps
// running, a build that fails is an error with its words, and the build script's path is the caller's to name.
// The build scripts here are stand-ins that write a small program; the real one is trillion-rust tools/workflow-host/build-wf.sh.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BuildPending, builtWf } from '../do-work/check-with-the-engine.mjs';

const git = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@e', ...args]).toString().trim();
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// A stand-in build: records its env, sleeps SLEEP seconds, writes "$CARGO_TARGET_DIR/release/wf" naming its revision.
const script = ({ kept = true, fail = false, sleep = 0 } = {}) => `#!/bin/bash
set -euo pipefail
: "\${WF_REVISION}"
${kept ? '# takes WF_STAGE' : ''}
stage=$(env | sed -n 's/^WF_S[T]AGE=//p')
echo "stage=\${stage:-none} target=$CARGO_TARGET_DIR" >> "$WF_HOME/builds.txt"
sleep ${sleep}
${fail ? 'echo "error[E0308]: mismatched types"; exit 101' : ''}
mkdir -p "$CARGO_TARGET_DIR/release"
printf '#!/bin/sh\\necho %s\\n' "$WF_REVISION" > "$CARGO_TARGET_DIR/release/wf"
chmod +x "$CARGO_TARGET_DIR/release/wf"
`;

function fixture(path = 'tools/workflow-host/build-wf.sh') {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'built-wf-repo-')));
  const keep = realpathSync(mkdtempSync(join(tmpdir(), 'built-wf-keep-')));
  git(repo, 'init', '-q');
  const commit = options => {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), script(options));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'build', '--allow-empty');
    return git(repo, 'rev-parse', 'HEAD');
  };
  return { repo, keep, commit, path };
}

test('a script that takes WF_STAGE builds into one stage and target per repository, once per commit', () => {
  const { repo, keep, commit } = fixture();
  const one = commit();
  const two = commit();
  const first = builtWf({ repo, commit: one, keep });
  assert.equal(first, join(keep, 'wf', one, 'wf'));
  assert.equal(execFileSync(first).toString().trim(), one);
  builtWf({ repo, commit: two, keep });
  assert.equal(builtWf({ repo, commit: one, keep }), first, 'a commit built once is not built again');
  const [place] = execFileSync('ls', [join(keep, 'wf-build')]).toString().trim().split('\n');
  assert.match(place, /^built-wf-repo-.+-[0-9a-f]{12}$/);
  const builds = readFileSync(join(keep, 'wf-build', place, 'builds.txt'), 'utf8').trim().split('\n');
  assert.equal(builds.length, 2);
  assert.equal(new Set(builds).size, 1, 'both commits used the same stage and target');
  assert.ok(builds[0].includes(`stage=${join(keep, 'wf-build', place, 'stage')}`));
  assert.ok(!existsSync(join(keep, 'wf', one, 'building.json')));
});

test('a script without WF_STAGE is built cold in its own folder, which is removed once the program is out', () => {
  const { repo, keep, commit } = fixture();
  const one = commit({ kept: false });
  const program = builtWf({ repo, commit: one, keep });
  assert.equal(execFileSync(program).toString().trim(), one);
  assert.ok(readFileSync(join(keep, 'wf', one, 'cold', 'builds.txt'), 'utf8').includes('stage=none'));
  assert.ok(!existsSync(join(keep, 'wf', one, 'cold', 'target')));
  assert.ok(!existsSync(join(keep, 'wf-build')));
});

test('a caller that must answer first gets BuildPending, and the build keeps running for the next caller', () => {
  const { repo, keep, commit } = fixture();
  const slow = commit({ sleep: 3 });
  const began = Date.now();
  assert.throws(() => builtWf({ repo, commit: slow, keep, until: Date.now() + 500 }), error => {
    assert.ok(error instanceof BuildPending);
    assert.equal(error.building[0].commit, slow);
    assert.equal(error.building[0].log, join(keep, 'wf', slow, 'build.log'));
    return true;
  });
  assert.ok(Date.now() - began < 2500, 'it answered at its time, not when the build ended');
  const program = builtWf({ repo, commit: slow, keep });
  assert.equal(execFileSync(program).toString().trim(), slow);
  const builds = execFileSync('cat', [join(keep, 'wf-build', execFileSync('ls', [join(keep, 'wf-build')]).toString().trim(), 'builds.txt')]);
  assert.equal(builds.toString().trim().split('\n').length, 1, 'the second caller waited for the same build');
});

test('a build that keeps running after its caller stopped is found and finished', () => {
  const { repo, keep, commit } = fixture();
  const slow = commit({ sleep: 2 });
  assert.throws(() => builtWf({ repo, commit: slow, keep, until: 0 }), BuildPending);
  for (const stop = Date.now() + 30000; !existsSync(join(keep, 'wf', slow, 'wf')) && Date.now() < stop;) wait(200);
  assert.ok(existsSync(join(keep, 'wf', slow, 'wf')), 'the build ended on its own with no caller waiting');
  assert.equal(builtWf({ repo, commit: slow, keep, until: 0 }), join(keep, 'wf', slow, 'wf'));
});

test('a build that fails is an error with its words, and the next caller builds it again', () => {
  const { repo, keep, commit } = fixture();
  const bad = commit({ fail: true });
  assert.throws(() => builtWf({ repo, commit: bad, keep }), /exit 101.*mismatched types/s);
  assert.ok(!existsSync(join(keep, 'wf', bad, 'building.json')));
  assert.throws(() => builtWf({ repo, commit: bad, keep }), /exit 101/);
});

test('the build script is the one the caller names, and a script that cannot build a named revision is refused', () => {
  const { repo, keep, commit, path } = fixture('engine/build/build-wf.sh');
  const one = commit();
  assert.throws(() => builtWf({ repo, commit: one, keep }), /does not exist|exists on disk|fatal/);
  assert.equal(execFileSync(builtWf({ repo, commit: one, keep, buildScript: path })).toString().trim(), one);
  writeFileSync(join(repo, path), '#!/bin/bash\necho origin/main only\n');
  git(repo, 'commit', '-qam', 'no revision');
  assert.throws(() => builtWf({ repo, commit: git(repo, 'rev-parse', 'HEAD'), keep, buildScript: path }), /WF_REVISION/);
});
