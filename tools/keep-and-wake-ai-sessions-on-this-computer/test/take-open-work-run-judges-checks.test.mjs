import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as taker from "../harness/take-open-work.mjs";

test("the retired worker has no checked-step routing or workflow priority configuration", () => {
  const settings = JSON.parse(readFileSync(new URL("../harness/take-open-work.json", import.meta.url), "utf8"));
  assert.equal(Object.hasOwn(settings.tasks, "checks_judged_by_their_run"), false);
  assert.equal(Object.hasOwn(settings.tasks, "workflow_order"), false);
  assert.equal(Object.hasOwn(taker, "answerThroughItsRun"), false);
  assert.equal(Object.hasOwn(taker, "takingOrderOf"), false);
});
test("all obsolete worker execution entrypoints refuse before reading inputs", async () => {
  const touched = new Proxy({}, { get() { assert.fail("retired route read an input"); } });
  for (const run of [taker.default, taker.runPass, taker.takeOpenWorkPass, taker.recoverOwnedRuns]) {
    await assert.rejects(() => run(touched), /Dedicated task taker retired/);
  }
});
