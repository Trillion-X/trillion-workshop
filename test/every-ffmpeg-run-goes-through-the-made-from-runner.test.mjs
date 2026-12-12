// No Workshop file runs the program `ffmpeg` itself: it runs content-identity's runner (FFMPEG, read-data/ffmpeg.mjs), which
// records what each file ffmpeg writes was made from, so a new tool gets provenance by running ffmpeg the normal way and no
// actor ever declares it (Brian, Dec 9 2026, 8:44 PM CST: "the aiagen tor a human or a racon shoudlnt avhe tomaualy declare
// whtat htey did that is the abusrd part").
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
// The runner itself, and the installer that downloads and checks an ffmpeg build (it names the program; it runs no media).
const ALLOWED = new Set(['tools/content-identity/read-data/ffmpeg.mjs', 'tools/content-identity/read-data/ffmpeg', 'tools/audio-transcription/hearing/setup/setup.py']);
const Q = String.raw`(['"\x60])ffmpeg\1`;
const CALLS = String.raw`(?:run|Popen|check_output|check_call|call|sh|_raw|spawn|spawnSync|execFile|execFileSync|execFileAsync|ran|runFile|spawned|exec|execa|start)`;
// `ffmpeg` as the program of a command: the first item of an argument list, the first argument of a process call (by name
// or by a build's path), the program after a command prefix ([...prefix, 'ffmpeg']), or the default or fallback value of a
// program setting.
export const DIRECT = [
  new RegExp(String.raw`(?<![\w\]\)])\[\s*` + Q + String.raw`\s*[,\]]`),
  new RegExp(String.raw`\b` + CALLS + String.raw`\(\s*` + Q.replace('\\1', '\\1') + String.raw`\s*[,)]`),
  new RegExp(String.raw`\b(?:ffmpeg|program|bin|binary|exe)\s*(?::\s*str\s*)?=\s*` + Q + String.raw`(?=\s*[,)};\n])`),
  new RegExp(String.raw`\?\?\s*` + Q),
  new RegExp(String.raw`:\s*` + Q + String.raw`\s*\)`),
  new RegExp(String.raw`\b` + CALLS + String.raw`\(\s*\[?\s*(['"\x60])[^'"\x60\s]*/bin/ffmpeg\1`),
  new RegExp(String.raw`\[\s*\.\.\.[\w.]+\s*,\s*` + Q + String.raw`\s*\]`),
];

export function directRuns(path, text) {
  return text.split('\n').flatMap((line, index) => DIRECT.some(rx => rx.test(line)) ? [`${path}:${index + 1}: ${line.trim().slice(0, 160)}`] : []);
}

test('no Workshop file runs ffmpeg except through the made-from runner', () => {
  const files = execFileSync('git', ['ls-files', '-z', '--', 'tools/**/*.py', 'tools/**/*.mjs', 'tools/**/*.js', 'tools/**/*.ts'], { cwd: repo, encoding: 'utf8' })
    .split('\0').filter(Boolean)
    .filter(path => !ALLOWED.has(path) && !/\/(test|tests|__tests__)\/|\/test_[^/]*\.py$|\.test\.[a-z]+$/.test(path));
  const found = files.flatMap(path => directRuns(path, readFileSync(new URL(path, `file://${repo}`), 'utf8')));
  assert.deepEqual(found, [], `Run ffmpeg through FFMPEG (tools/content-identity/read-data/ffmpeg.mjs; Python: from made_from import FFMPEG), not the program itself:\n${found.join('\n')}`);
});

test('the check finds each way a file runs ffmpeg itself, and not a name that runs nothing', () => {
  const runs = ["subprocess.run(['ffmpeg', '-i', a, b])", 'spawn("ffmpeg", args)', "execFileSync('ffmpeg', args)", "cmd = ['ffmpeg']",
    "def f(ffmpeg='ffmpeg'):", "{ program = 'ffmpeg' } = {}", "input.ffmpeg ?? 'ffmpeg'",
    "?? (existsSync(x) ? x : 'ffmpeg');", "run('/opt/homebrew/bin/ffmpeg', ['-i', f])", "const [program, ...prefix] = [...command, 'ffmpeg'];"];
  const names = ['man.get("ffmpeg", {})', 'for n in ("ffmpeg", "ffprobe"):', "failure('ffmpeg', error)", 'env["ffmpeg"] = {}', 'spawn(FFMPEG, args)'];
  assert.deepEqual(runs.map(line => directRuns('x', line).length), runs.map(() => 1));
  assert.deepEqual(names.map(line => directRuns('x', line).length), names.map(() => 0));
});
