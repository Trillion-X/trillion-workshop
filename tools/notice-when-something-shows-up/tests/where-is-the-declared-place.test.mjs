// A waiter's facts name the place its row declares, never the key it reads with, and its kept place is under that
// same name (dec8-a12, Dec 9 2026: a declared where lost to the credential name, so no workflow hearing it started).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildScope, readWaiterRow, whereOfWaiter } from "../do-work/emit-arrival-fact.mjs";

const EMITTED = {
  change_kind: "something-changed",
  address_label: "where::something-changed",
  path_labels: ["current-item", "something-changed"],
  payload_fields: ["where", "place", "change", "at", "key", "before", "after", "kinds"],
};
const ROW = {
  kind: "notice-when-something-shows-up.waiter-descriptor",
  id: "waiter:engine-repository-main-line",
  is_active: true,
  mechanism_capability_ref: "package::notice-when-something-shows-up::mechanism::repository-main-line",
  mechanism_leaf: "repository-main-line.mjs",
  emitted_record: EMITTED,
};
const MOVE = { condition: "became-reachable", observed_identity: {}, detail: { where: "engine-repository-main-line", place: "main" } };
const scopeOf = (row, connection) =>
  buildScope(readWaiterRow(row), MOVE, { observedAt: "2026-12-10T04:00:00.000Z", sequence: 0, matched: [], connection });

test("the known bad: a row that declares where and reads with its own git credential names the declared place", () => {
  const row = { ...ROW, where: "engine-repository-main-line", credential_name: "engine-repository-git-logins" };
  assert.equal(scopeOf(row, "engine-repository-git-logins").where, "engine-repository-main-line");
  assert.equal(scopeOf(row, "engine-repository-git-logins").connection, "engine-repository-git-logins");
  assert.equal(whereOfWaiter(readWaiterRow(row), null), "engine-repository-main-line");
});

test("a declared where wins over the run's one credential too", () => {
  const row = { ...ROW, where: "engine-repository-main-line" };
  assert.equal(scopeOf(row, "a-run-wide-key").where, "engine-repository-main-line");
  assert.equal(whereOfWaiter(readWaiterRow(row), "a-run-wide-key"), "engine-repository-main-line");
});

test("source_where wins over where and over every credential", () => {
  const row = { ...ROW, source_where: "stable-source", where: "older-name", credential_name: "key-a" };
  assert.equal(scopeOf(row, "key-a").where, "stable-source");
  assert.equal(whereOfWaiter(readWaiterRow(row), "key-b"), "stable-source");
});

test("a row that declares no place keeps naming its facts by the key it reads with (a row-changes waiter's database)", () => {
  assert.equal(scopeOf(ROW, "own-rows-postgres-connection").where, "own-rows-postgres-connection");
  assert.equal(whereOfWaiter(readWaiterRow({ ...ROW, credential_name: "its-own-key" }), "run-key"), "its-own-key");
  assert.equal(whereOfWaiter(readWaiterRow(ROW), "run-key"), "run-key");
});

test("no declared place and no credential names no place, and blank names are no place", () => {
  assert.equal(scopeOf(ROW, null).where, null);
  assert.equal(whereOfWaiter(readWaiterRow({ ...ROW, where: "  ", source_where: "" }), null), null);
  assert.equal(whereOfWaiter(readWaiterRow({ ...ROW, where: "  " }), "run-key"), "run-key");
});

test("a mechanism's own where in its detail never overrides the owner's where", () => {
  const row = { ...ROW, where: "engine-repository-main-line", credential_name: "engine-repository-git-logins" };
  const shadowing = { ...MOVE, detail: { where: "something-else" } };
  const scope = buildScope(readWaiterRow(row), shadowing, { observedAt: "x", sequence: 0, matched: [], connection: "engine-repository-git-logins" });
  assert.equal(scope.where, "engine-repository-main-line");
});
