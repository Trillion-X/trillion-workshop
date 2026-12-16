// test/read-a-page-in-arc.test.mjs: opens example.com in the real Arc browser, reads it and checks the tab was closed.
// The check on the address is done without Arc.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readPageInArc } from '../read-a-page-in-arc.mjs';
import { videoStateScript } from '../page-scripts.mjs';

const run = promisify(execFile);

// The video option, against a fake Arc (no browser). The video is read in the one tab the run opened; `advanced` is true only when
// each look's currentTime is later than the one before; nothing but the video's state is ever read from the page.
const literal = (value) => JSON.stringify(JSON.stringify(value));
const playing = (currentTime) => ({ found: true, currentTime, duration: 30, readyState: 4, paused: false, ended: false });

/** A fake Arc whose page says `text` and answers one of `videos` per video look (the last one repeats). */
function fakeArc({ videos, text = 'Review', url = 'https://app.example.test/?screen=review' }) {
  const calls = { opened: 0, closed: 0, videoLooks: 0 };
  const exec = async (_program, args) => {
    const [verb, ...rest] = args.slice(2);
    if (verb === 'open') { calls.opened += 1; return { stdout: '7|9\n' }; }
    if (verb === 'close') { calls.closed += 1; return { stdout: '' }; }
    const javascript = rest[2];
    if (javascript.includes("querySelector('video')")) {
      calls.videoLooks += 1;
      return { stdout: literal(videos[Math.min(calls.videoLooks - 1, videos.length - 1)]) };
    }
    if (javascript.includes('document.readyState')) return { stdout: literal('complete') };
    if (javascript.includes('__arcPull = ')) return { stdout: literal({ title: 'Review', url, textChars: text.length }) };
    return { stdout: literal(text) };
  };
  return { exec, calls };
}

test('two looks of a playing video are answered with their times, in the one tab, and advanced is true', async () => {
  const { exec, calls } = fakeArc({ videos: [playing(1.5), playing(1.5), playing(4.6)] });
  const answer = await readPageInArc({ url: 'https://app.example.test/?screen=review', video: { looks: 2, gap_seconds: 1 } }, { exec });
  assert.equal(answer.error, undefined, answer.error);
  assert.equal(answer.text, 'Review');
  assert.deepEqual(answer.video.looks.map((look) => look.currentTime), [1.5, 4.6]);
  assert.ok(answer.video.looks.every((look) => /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(look.at)));
  assert.equal(answer.video.advanced, true);
  assert.equal(calls.opened, 1);
  assert.equal(calls.closed, 1);
});

test('a video that stays at the same time is answered with advanced false', async () => {
  const { exec } = fakeArc({ videos: [{ ...playing(2), paused: true }] });
  const answer = await readPageInArc({ url: 'https://app.example.test/', video: { looks: 2, gap_seconds: 1 } }, { exec });
  assert.deepEqual(answer.video.looks.map((look) => look.currentTime), [2, 2]);
  assert.equal(answer.video.advanced, false);
});

test('without the video option nothing about a video is read or answered', async () => {
  const { exec, calls } = fakeArc({ videos: [playing(1)] });
  const answer = await readPageInArc({ url: 'https://app.example.test/' }, { exec });
  assert.equal(answer.video, undefined);
  assert.equal(calls.videoLooks, 0);
});

test('a video option that is not an object is refused before Arc is touched', async () => {
  let called = false;
  const answer = await readPageInArc({ url: 'https://app.example.test/', video: 'yes' }, { exec: async () => { called = true; return { stdout: '' }; } });
  assert.match(answer.error, /video must be an object/);
  assert.equal(called, false);
});

test('the in-page video piece reads the first video and sets, starts and seeks nothing', () => {
  const source = videoStateScript();
  assert.match(source, /querySelector\('video'\)/);
  assert.doesNotMatch(source, /\.play\(|\.pause\(|currentTime\s*=[^=]|\.click\(|fetch\(|setAttribute|dispatchEvent/);
});

test('refuses an address that is not http or https, without touching Arc', async () => {
  let called = false;
  const answer = await readPageInArc({ url: 'file:///etc/hosts' }, { exec: async () => { called = true; return { stdout: '' }; } });
  assert.equal(called, false);
  assert.match(answer.error, /http or https/);
});

test('reads example.com in Arc and closes its tab', async () => {
  const answer = await readPageInArc({ url: 'https://example.com/' });
  assert.equal(answer.error, undefined, answer.error);
  assert.equal(answer.title, 'Example Domain');
  assert.match(answer.text, /documentation/);
  assert.ok(answer.text.length <= 20000);
  const { stdout } = await run('osascript', ['-e', 'tell application "Arc" to return URL of (active tab of front window)']);
  assert.doesNotMatch(stdout, /^https:\/\/example\.com\/?$/);
});

test('the in-page video piece also answers the page shape and looks inside same-origin frames only', () => {
  const source = videoStateScript();
  assert.match(source, /shape/);
  assert.match(source, /querySelectorAll\('iframe'\)/);
  assert.match(source, /querySelectorAll\('canvas'\)/);
  assert.match(source, /contentDocument/);
  assert.doesNotMatch(source, /\.play\(|\.pause\(|currentTime\s*=[^=]|\.click\(|fetch\(|setAttribute|dispatchEvent/);
});

test('the in-page video piece enters open shadow roots, where a screen drawn into a shadow host keeps its player', () => {
  const source = videoStateScript();
  assert.match(source, /\.shadowRoot/);
  assert.match(source, /openShadowRoots/);
  assert.doesNotMatch(source, /\.play\(|\.pause\(|currentTime\s*=[^=]|\.click\(|fetch\(|setAttribute|dispatchEvent/);
});
