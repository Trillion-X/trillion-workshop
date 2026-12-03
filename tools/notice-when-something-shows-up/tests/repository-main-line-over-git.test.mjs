// Tests for the repository main-line leaf's git path: a private repository read over git with a list of Git logins
// (no API token). A local bare repository stands in for the remote, so nothing reaches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { GIT_NOT_NAMED, NOT_GIT_LOGINS } from "../do-work/mechanisms/repository-main-line.mjs";

const mechanism = new URL("../do-work/mechanisms/repository-main-line.mjs", import.meta.url);
// A login for an https address, as the vault holds them; the fetch here goes to a local path, which needs none.
const logins = JSON.stringify([{ repo: "https://github.com/example-owner/example-repo.git", username: "x-access", password: "fixture" }]);

function remote() {
  const root = mkdtempSync(join(tmpdir(), "main-line-over-git-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  git(work, "config", "user.name", "Main line test");
  git(work, "config", "user.email", "main-line@example.invalid");
  git(work, "remote", "add", "origin", origin);
  const commit = (path, text) => {
    mkdirSync(join(work, path, ".."), { recursive: true });
    writeFileSync(join(work, path), text);
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "Fixture " + path);
    git(work, "push", "-q", "origin", "main");
    return git(work, "rev-parse", "HEAD");
  };
  const folder = join(root, "waiter");
  mkdirSync(folder);
  return { origin, commit, folder };
}

/** Run the leaf in a child process with `credential` on its standard input (descriptor 0, as the engine mounts one), in
 *  `env` when given (a run whose wake did not name git has none on its PATH). */
function watch(credential, settings, handlers, env = process.env) {
  const program = `
    import { watchForTransitions } from ${JSON.stringify(mechanism.href)};
    const told = [];
    const kept = [];
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ${handlers.abortAfterMs});
    try {
      await watchForTransitions(${JSON.stringify(settings)}, {
        credentialFd: 0,
        signal: controller.signal,
        state: ${JSON.stringify(handlers.state)},
        folder: ${JSON.stringify(handlers.folder)},
        fetch: async () => { throw new Error("the git path never calls the API"); },
        onTransition: async (transition) => { told.push(transition); return true; },
        keepState: async ({ head }) => kept.push(head),
      });
      console.log(JSON.stringify({ told, kept }));
    } catch (error) {
      console.log(JSON.stringify({ error: error.message }));
    }
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "--eval", program], { input: credential, encoding: "utf8", timeout: 20000, env });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

test("a move of a watched path is read over git and told once, keyed by the new head", () => {
  const { origin, commit, folder } = remote();
  const first = commit("tools/screens/show.mjs", "export const one = 1;\n");
  const second = commit("tools/screens/show.mjs", "export const one = 2;\n");
  const settings = { repository: "example-owner/example-repo", git_address: origin, watched_paths: ["tools/"], look_again_seconds: 0.05 };
  const moved = watch(logins, settings, { state: { head: first }, folder, abortAfterMs: 1500 });
  assert.equal(moved.error, undefined);
  assert.equal(moved.told.length, 1);
  const [fact] = moved.told;
  assert.equal(fact.event_key, `example-owner/example-repo:main:${second}`);
  assert.equal(fact.detail.key, second);
  assert.equal(fact.detail.change, "moved");
  assert.deepEqual(JSON.parse(fact.detail.kinds), ["watched-path-changed"]);
  assert.deepEqual(JSON.parse(fact.detail.before), { base: first });
  assert.equal(JSON.parse(fact.detail.after).counts.modified_files, 1);
  assert.ok(moved.kept.every(head => head === second));

  const still = watch(logins, settings, { state: { head: second }, folder, abortAfterMs: 600 });
  assert.equal(still.error, undefined);
  assert.deepEqual(still.told, []);
});

test("a move outside the watched paths is read over git and told to nobody", () => {
  const { origin, commit, folder } = remote();
  const first = commit("tools/screens/show.mjs", "one\n");
  const second = commit("README.md", "words\n");
  const settings = { repository: "example-owner/example-repo", git_address: origin, watched_paths: ["tools/"], look_again_seconds: 0.05 };
  const quiet = watch(logins, settings, { state: { head: first }, folder, abortAfterMs: 1000 });
  assert.deepEqual(quiet.told, []);
  assert.ok(quiet.kept.includes(second));
});

test("a credential that is no list of Git logins is refused with words that say what to give", () => {
  const { origin, folder } = remote();
  const settings = { repository: "example-owner/example-repo", git_address: origin, watched_paths: ["tools/"] };
  const refused = watch("a-github-token", settings, { state: null, folder, abortAfterMs: 500 });
  assert.equal(refused.error, NOT_GIT_LOGINS);
});

test("a waiter that reads over git in a run with no git is refused with words that say to name git", () => {
  const { origin, folder } = remote();
  const settings = { repository: "example-owner/example-repo", git_address: origin, watched_paths: ["tools/"] };
  const noGit = mkdtempSync(join(tmpdir(), "main-line-no-git-"));
  const refused = watch(logins, settings, { state: null, folder, abortAfterMs: 500 }, { ...process.env, PATH: noGit });
  assert.equal(refused.error, GIT_NOT_NAMED);
  assert.match(refused.error, /"programs": \{"git": \{\}\}/);
});

test("the card needs git only in the runs whose wake input names it", () => {
  const card = JSON.parse(readFileSync(new URL("../what-this-tool-does-and-how-to-run-it.json", import.meta.url), "utf8"));
  const row = card.records.map(record => record.payload).find(payload => payload.id === "tool:notice-when-something-shows-up");
  assert.equal(row.invoke.programs_named_by_input, true);
  assert.deepEqual(Object.keys(row.invoke.programs), ["git"]);
  assert.deepEqual(Object.keys(row.input_schema.properties.programs.properties), ["git"]);
  // The card's own main-line wakes read the public Workshop over the GitHub API with no credential: they need no git.
  for (const wake of row.wakes.filter(wake => wake.input?.waiters?.some(waiter => waiter.mechanism_leaf === "repository-main-line.mjs"))) {
    assert.equal(wake.input.credential_name, undefined, wake.id);
    assert.equal(wake.input.programs, undefined, wake.id);
  }
});
