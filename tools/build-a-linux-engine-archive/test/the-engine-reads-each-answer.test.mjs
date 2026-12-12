// The engine reads a run's answer by the card's result_selector. The program prints its answer as one bare JSON
// object, so the card selects the whole line ("$"). Dec 10 2026, 1:55 AM CST (dec8-a12): the card said "$.result",
// and the first run through the engine (the workflow's plan step) was refused with "its answer has no $.result".
// Every earlier archive was made by an AI running the program by hand, which never read the card.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const card = JSON.parse(readFileSync(new URL("../what-this-tool-does-and-how-to-run-it.json", import.meta.url), "utf8"));
const row = card.records[0].payload;
const program = fileURLToPath(new URL("../do-work/build-engine-archive.mjs", import.meta.url));

/** Select by a "$" or "$.a.b" selector, as the engine does. */
const select = (value, selector) => selector.split(".").slice(1).reduce((at, key) => (at == null ? undefined : at[key]), value);

/** The program's one printed line for `input`, parsed. */
function answer(input) {
  const run = spawnSync(process.execPath, [program], { input: JSON.stringify(input), encoding: "utf8", timeout: 20000 });
  const lines = run.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "the program prints one line");
  return JSON.parse(lines[0]);
}

test("the known bad: the card's selector finds the program's answer, never an empty $.result", () => {
  assert.equal(row.result_selector, "$");
  const refused = answer({ step: "not-a-step", scratch: "/nonexistent" });
  const selected = select(refused, row.result_selector);
  assert.equal(typeof selected.refused, "string");
  assert.equal(select(refused, "$.result"), undefined, "the program never wraps its answer in result");
});

test("every field the program answers is a field the card's output schema declares", () => {
  const declared = new Set(Object.keys(row.output_schema.properties));
  const source = readFileSync(program, "utf8");
  for (const name of ["commit", "head", "action", "reason", "built_on", "granted_folder", "file", "key", "build_seconds",
    "url", "head_status", "archive_blake3", "binary_blake3", "bytes", "embedded_commit", "refused"]) {
    assert.ok(source.includes(name), `the program names ${name}`);
    assert.ok(declared.has(name), `the output schema declares ${name}`);
  }
});
