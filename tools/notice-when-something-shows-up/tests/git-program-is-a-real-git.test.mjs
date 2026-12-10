// The git a main-line waiter reads with is a real git, never macOS's /usr/bin/git shim (dec8-a12, Dec 9 2026, 10:17 PM
// CST: five replay waiters on the Mac each ended "git init answered 1: xcrun: error: unable to load libxcrun ... (file
// system sandbox blocked open())": /usr/bin/git on macOS only starts xcrun, which loads Xcode's libxcrun, a file the run's
// sandbox does not grant). The same search order every other git-using tool declares finds the real one first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const card = JSON.parse(readFileSync(new URL("../what-this-tool-does-and-how-to-run-it.json", import.meta.url), "utf8"));
const git = card.records[0].payload.invoke.programs.git;

test("the noticer finds git in the developer tools and the person's program folders before the system's /usr/bin", () => {
  assert.equal(git.search, "git");
  assert.deepEqual(git.search_path, [
    "/Library/Developer/CommandLineTools/usr/bin",
    "/Applications/Xcode.app/Contents/Developer/usr/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ]);
});

test("/usr/bin is the last folder looked in, so a Linux computer (no developer tools there) still finds its git", () => {
  assert.equal(git.search_path.at(-1), "/usr/bin");
  assert.equal(new Set(git.search_path).size, git.search_path.length);
});

test("every other git-using tool beside this one in the repository looks in the same folders in the same order", () => {
  const sibling = (name) => {
    try {
      return JSON.parse(readFileSync(new URL(`../../${name}/what-this-tool-does-and-how-to-run-it.json`, import.meta.url), "utf8"));
    } catch {
      return null;
    }
  };
  const searches = [];
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      if (value.git && typeof value.git === "object" && value.git.search === "git") searches.push(value.git.search_path);
      Object.values(value).forEach(walk);
    }
  };
  for (const name of ["offer-changes-between-a-copied-tool-and-its-source", "merge-changes-from-branches"]) walk(sibling(name));
  for (const searchPath of searches) assert.deepEqual(searchPath, git.search_path);
});
