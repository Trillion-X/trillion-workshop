// A wake whose waiters come from the person's switch declares no waiters list of its own. The engine gives a run each
// field of the switch input that the wake row does not declare (tools/wake/src/mod.rs with_switch_input), so a row that
// declares "waiters": [] shadows every waiter a switch gives. Dec 10 2026, 12:03 AM CST (dec8-a12): the switched-on
// keep-noticing-a-repository-main-line ended each run with "No waiter descriptor rows" (4 crashes, 5 incarnations), and
// no main-line move of the engine repository was ever told.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const card = JSON.parse(readFileSync(new URL("../what-this-tool-does-and-how-to-run-it.json", import.meta.url), "utf8"));
const wakes = card.records.flatMap((record) => (record.payload?.wakes ?? []).map((wake) => ({ tool: record.payload.id, wake })));

/** The run's input as the engine makes it: the row's own fields, then each switch field the row does not declare. */
const withSwitchInput = (declared, switched) => ({ ...switched, ...declared });

test("the known bad: the repository main-line wake leaves its waiters to the switch", () => {
  const { wake } = wakes.find(({ wake }) => wake.id === "keep-noticing-a-repository-main-line");
  assert.equal("waiters" in (wake.input ?? {}), false);
  const waiter = { id: "waiter:a-main-line", mechanism_leaf: "repository-main-line.mjs" };
  assert.deepEqual(withSwitchInput(wake.input ?? {}, { waiters: [waiter], programs: { git: {} } }).waiters, [waiter]);
  assert.deepEqual(wake.input.programs, { git: {} }, "the run still names git, which the main-line leaf reads with");
});

test("no wake of any row declares an empty waiters list, which would shadow its switch's waiters", () => {
  for (const { tool, wake } of wakes) {
    const waiters = wake.input?.waiters;
    if (waiters === undefined) continue;
    assert.ok(Array.isArray(waiters) && waiters.length > 0, `${tool} ${wake.id} declares an empty waiters list`);
  }
});
