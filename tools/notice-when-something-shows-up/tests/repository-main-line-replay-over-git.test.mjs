// A replay of a private repository read with Git logins reads its move over git, never through the compare API
// (dec8-a12, Dec 9 2026, 11:27 PM CST: the replay asked the compare API, which answered 404, and the missed commits of the
// engine repository were never told). A local bare repository stands in for the remote, so nothing reaches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mechanism = new URL("../do-work/mechanisms/repository-main-line.mjs", import.meta.url);
const logins = JSON.stringify([{ repo: "https://github.com/example-owner/example-repo.git", username: "x-access", password: "fixture" }]);

function remote() {
  const root = mkdtempSync(join(tmpdir(), "main-line-replay-over-git-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  git(work, "config", "user.name", "Main line test");
  git(work, "config", "user.email", "main-line@example.invalid");
  const commit = (path, text) => {
    mkdirSync(join(work, path, ".."), { recursive: true });
    writeFileSync(join(work, path), text);
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "Fixture " + path);
    git(work, "push", "-q", origin, "main");
    return git(work, "rev-parse", "HEAD");
  };
  const folder = join(root, "waiter");
  mkdirSync(folder);
  return { origin, commit, folder };
}

/** Run the leaf once in a child process, the Git logins on descriptor 0 as the engine mounts a credential. */
function replay(settings, folder) {
  const program = `
    import { watchForTransitions } from ${JSON.stringify(mechanism.href)};
    const told = [];
    try {
      await watchForTransitions(${JSON.stringify(settings)}, {
        credentialFd: 0,
        folder: ${JSON.stringify(folder)},
        fetch: async (url) => { throw new Error("the API was asked: " + url); },
        onTransition: async (transition) => { told.push(transition); return true; },
        keepState: async () => { throw new Error("a replay keeps no state"); },
      });
      console.log(JSON.stringify({ told }));
    } catch (error) {
      console.log(JSON.stringify({ error: error.message }));
    }
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "--eval", program], { input: logins, encoding: "utf8", timeout: 60000 });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

test("the known bad: a replay over git tells each missed move keyed by its own commit, one per pair", () => {
  const { origin, commit, folder } = remote();
  const a = commit("tools/one/a.mjs", "export const a = 1;\n");
  const b = commit("tools/one/a.mjs", "export const a = 2;\n");
  const c = commit("hosts/two/b.rs", "fn main() {}\n");
  const settings = { repository: "example-owner/example-repo", git_address: origin, watched_paths: ["tools/", "hosts/"], where: "a-main-line" };
  for (const [from, to] of [[a, b], [b, c]]) {
    const answer = replay({ ...settings, replay: { from, to } }, folder);
    assert.equal(answer.error, undefined);
    assert.equal(answer.told.length, 1);
    const [fact] = answer.told;
    assert.equal(fact.detail.key, to);
    assert.equal(fact.detail.where, "a-main-line");
    assert.deepEqual(JSON.parse(fact.detail.before), { base: from });
    assert.deepEqual(JSON.parse(fact.detail.kinds), ["watched-path-changed"]);
  }
});

test("a replayed move outside the watched paths is told to nobody, and a range of two commits is one move", () => {
  const { origin, commit, folder } = remote();
  const a = commit("docs/readme.md", "one\n");
  const b = commit("docs/readme.md", "two\n");
  const c = commit("tools/x.mjs", "export {};\n");
  const settings = { repository: "example-owner/example-repo", git_address: origin, watched_paths: ["tools/"] };
  assert.deepEqual(replay({ ...settings, replay: { from: a, to: b } }, folder).told, []);
  const both = replay({ ...settings, replay: { from: a, to: c } }, folder);
  assert.equal(both.told.length, 1);
  assert.equal(JSON.parse(both.told[0].detail.after).counts.commits, 2);
});
