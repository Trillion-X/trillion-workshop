// A waiter row that names no emitted record tells the one its mechanism declares; a row whose mechanism declares none is
// refused in words that say what to add (dec8-a12, Dec 9 2026: a main-line waiter switched on with no emitted_record was
// refused about 1 s into each of seven runs and told nothing).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { WaiterRowRefused, readEmittedRecord, readWaiterRow, resolveMechanism } from "../do-work/emit-arrival-fact.mjs";
import * as mainLine from "../do-work/mechanisms/repository-main-line.mjs";
import * as elapsedTime from "../do-work/mechanisms/elapsed-time.mjs";

const MAIN_LINE_ROW = {
  kind: "notice-when-something-shows-up.waiter-descriptor",
  id: "waiter:engine-repository-main-line",
  where: "engine-repository-main-line",
  is_active: true,
  mechanism_capability_ref: mainLine.MECHANISM_REF,
  mechanism_leaf: "repository-main-line.mjs",
  credential_name: "engine-repository-git-logins",
  mechanism_settings: { repository: "example-owner/engine-repository", where: "engine-repository-main-line", branch: "main" },
};
const leaves = { "repository-main-line.mjs": mainLine, "elapsed-time.mjs": elapsedTime };
const loadModule = async (leaf) => {
  if (!(leaf in leaves)) throw new Error(`no leaf ${leaf}`);
  return leaves[leaf];
};
const SOMETHING_CHANGED = {
  change_kind: "something-changed",
  address_label: "where::something-changed",
  path_labels: ["current-item", "something-changed"],
  payload_fields: ["where", "place", "change", "at", "key", "before", "after", "kinds"],
};

test("the known bad: the main-line row with no emitted_record tells the leaf's something-changed record", async () => {
  assert.equal(readWaiterRow(MAIN_LINE_ROW).emitted_record, null, "reading the row alone refuses nothing");
  const { declared } = await resolveMechanism(MAIN_LINE_ROW, { loadModule });
  assert.deepEqual(declared.emitted_record, SOMETHING_CHANGED);
});

test("a row's own emitted record wins over its leaf's", async () => {
  const own = { change_kind: "something-showed-up", address_label: "something-showed-up", path_labels: ["current-item"], payload_fields: ["where", "key"] };
  const { declared } = await resolveMechanism({ ...MAIN_LINE_ROW, emitted_record: own }, { loadModule });
  assert.deepEqual(declared.emitted_record, own);
});

test("a row with no emitted record whose leaf declares none is refused, in words that name what to add", async () => {
  const row = { ...MAIN_LINE_ROW, id: "waiter:clock", mechanism_capability_ref: elapsedTime.describeMechanism().mechanism_ref, mechanism_leaf: "elapsed-time.mjs" };
  await assert.rejects(resolveMechanism(row, { loadModule }), (error) =>
    error instanceof WaiterRowRefused && error.reason === "missing-emitted-record" && error.waiterRef === "waiter:clock" &&
    /declares no emitted record, and its mechanism elapsed-time\.mjs declares none/.test(error.message) &&
    /give the waiter row an emitted_record/.test(error.message));
});

test("an incomplete or malformed record is refused whether the row or the leaf gives it", async () => {
  for (const bad of [{}, [], "something-changed", 7, { ...SOMETHING_CHANGED, payload_fields: [] }, { ...SOMETHING_CHANGED, address_label: " " }]) {
    assert.throws(() => readWaiterRow({ ...MAIN_LINE_ROW, emitted_record: bad }), (error) =>
      error instanceof WaiterRowRefused && error.reason === "incomplete-emitted-record", JSON.stringify(bad));
  }
  const broken = { ...mainLine, describeMechanism: () => ({ ...mainLine.describeMechanism(), emitted_record: { change_kind: "x" } }) };
  await assert.rejects(resolveMechanism(MAIN_LINE_ROW, { loadModule: async () => broken }), (error) =>
    error instanceof WaiterRowRefused && error.reason === "incomplete-emitted-record" && /takes from repository-main-line\.mjs/.test(error.message));
  assert.throws(() => readEmittedRecord(null, "waiter:x", "declares"), WaiterRowRefused);
});

test("the leaf's record is a copy per waiter: filling one row changes no other", async () => {
  const one = await resolveMechanism(MAIN_LINE_ROW, { loadModule });
  one.declared.emitted_record.payload_fields.push("extra");
  const two = await resolveMechanism({ ...MAIN_LINE_ROW, id: "waiter:another" }, { loadModule });
  assert.deepEqual(two.declared.emitted_record, SOMETHING_CHANGED);
});

test("the card no longer requires emitted_record on a waiter and says where the default comes from", () => {
  const card = JSON.parse(readFileSync(new URL("../what-this-tool-does-and-how-to-run-it.json", import.meta.url), "utf8"));
  const waiters = card.records[0].payload.input_schema.properties.waiters.items;
  assert.ok(!waiters.required.includes("emitted_record"));
  assert.match(waiters.properties.emitted_record.description, /describeMechanism\(\)\.emitted_record/);
});
