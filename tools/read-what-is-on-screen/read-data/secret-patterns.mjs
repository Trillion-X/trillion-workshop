// tools/read-what-is-on-screen/read-data/secret-patterns.mjs
//
// The one list of secret patterns (secret_patterns in rules.json beside this file), for every program that keeps secrets
// off what leaves this Mac: tool:read-what-is-on-screen removes them from text, tool:drive-the-screen redacts them from a
// screen read (read-data/ask-payload.mjs), tool:look-at-screen paints them out of pictures (do-work/resident-masker.mjs).
//
// Invariants:
// - A program reaches the list by importing this module, never by a path held in its own data: the package walker
//   (test-helpers/tool-row-imports.mjs) follows this import and the literal read below, so every tool row that reaches
//   the list is laid out with it. A data-held path is invisible to it (commit 5ba31750b8 left tool:click-on-this-macs-screen
//   failing with ENOENT on /opt/read-what-is-on-screen/read-data/rules.json, Dec 17 2026).
// - The list is read when asked for, so a change to it holds from the next call, with no copy kept here.
import { readFileSync } from 'node:fs';

/** The one list of secret patterns, written for the Mac's regular expressions (a leading (?i) means any case). */
export const secretPatterns = () => JSON.parse(readFileSync(new URL('./rules.json', import.meta.url), 'utf8')).secret_patterns;
