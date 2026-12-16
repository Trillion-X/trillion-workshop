// src/read-a-press.mjs
//
// Purpose
//   Read one button press against its job row of src/queued-work.json and give back the job its row asks the person's AI
//   to do, in words, with the press's identity. The reading itself is show/workspace/press-reading.mjs, the one owner of
//   it, which a page loads with the rows it imports; this file binds the shipped rows for src/queued-work.mjs and the tool
//   row tool:read-a-button-press, so they load nothing else: no record store and no moment step.
//
// Non-negotiable invariants
//   1. The job words come from src/queued-work.json, one row per job; a job with no row is refused in its own words.
//   2. The identity (asked_id) is press-reading.mjs's: the content-identity owner's identity of the job id, its context
//      and the press key; the steps are never part of it.
//   3. Nothing is written, and nothing is read but the rows.
//
import settings from './queued-work.json' with { type: 'json' };
import * as reading from '../show/workspace/press-reading.mjs';

export const { QueuedWorkError } = reading;

/** The jobs a button can name, as a screen needs them: { id, label, context }. */
export const queuedJobs = (rules = settings) => reading.queuedJobs(rules);

/** One press read against its job row (press-reading.mjs readPress), with the shipped rows unless others are given. */
export const readPress = (press = {}, rules = settings) => reading.readPress(press, rules);

/** The most bytes a press of one job row can take (press-reading.mjs largestPress). */
export const largestPress = (row, rules = settings) => reading.largestPress(row, rules);

/** The run's input for one read press, refused in the rows' words when it does not fit (press-reading.mjs runInputOf). */
export const runInputOf = (read, pressKey, fieldBytes, rules = settings) => reading.runInputOf(read, pressKey, fieldBytes, rules);

// The tool row's entry (tool:read-a-button-press). run-a-function calls fn(input, host), so readPress's second parameter,
// the rows, must never receive host: this passes the press alone and the rows stay the shipped ones.
export const readAButtonPress = input => readPress(input);
