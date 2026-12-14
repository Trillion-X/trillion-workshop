// The parse steps of workflow:answer-a-question-before-it-reaches-the-person (name-the-person#parse, judge#parse) built their
// context from a binding that is itself `from: literal` plus a transform, nested inside a literal. The run fills in only the
// scopes it finds, so the question reached the program as a binding object and both steps failed on every answer from
// Dec 11 2026 with "question or blocker context is missing". The correction selects the run scope instead.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { correctedDefinition, hash } from "../do-work/correct-checks-read-bindings.mjs";

const read = relative => JSON.parse(fs.readFileSync(new URL(relative, import.meta.url), "utf8"));
const fixture = read("./fixtures/answer-a-question-parse-steps-before-the-binding-fix.json");
const record = read("../corrections/answer-a-question-parse-keeps-the-question.json");
const STEPS = ["name-the-person#parse", "judge#parse"];
const after = correctedDefinition(fixture.definition, record).definition;
const context = (definition, id) => definition.steps.find(step => step.id === id).config.input.argv[4];
const question = (definition, id) => context(definition, id).select.value.question;

test("before the correction the question is a literal binding with a transform inside a literal, which the run never fills in", () => {
  for (const id of STEPS) {
    assert.equal(question(fixture.definition, id).select.from, "literal", id);
    assert.equal(question(fixture.definition, id).transform[0].op, "op:core.coalesce", id);
  }
});

test("after the correction the question selects the run scope input.question, with input.request as the other candidate", () => {
  for (const id of STEPS) {
    const fixed = question(after, id);
    assert.deepEqual(fixed.select, { from: "input", path: "question" }, id);
    assert.deepEqual(fixed.transform[0].args.values.map(value => value.select.path), ["question", "request"], id);
    assert.equal(fixed.resolve_nested_bindings, true, id);
    assert.equal(context(after, id).select.value.why_it_came_up.omit_if_missing, true, "a question with no why still reaches the program");
  }
});

test("each corrected step hashes as the record names it, and only the context binding changed", () => {
  for (const part of record.steps) {
    const was = fixture.definition.steps.find(step => step.id === part.step);
    const now = after.steps.find(step => step.id === part.step);
    assert.equal(hash(was), part.original_step_sha256, part.step);
    assert.equal(hash(now), part.corrected_step_sha256, part.step);
    const argv = value => value.config.input.argv;
    assert.deepEqual(argv(was).filter((_, index) => index !== 4), argv(now).filter((_, index) => index !== 4), part.step);
  }
});
