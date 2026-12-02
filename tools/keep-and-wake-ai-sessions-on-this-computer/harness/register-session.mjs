#!/usr/bin/env node
// harness/register-session.mjs
//
// Purpose
//   The script of the retired SessionStart hook `session` (setup.json `retired_hooks`). It used to register each session
//   for a helper that published it on the account's agent road; that road is retired, so nothing is registered or sent.
//   A computer whose AI app still lists this hook runs it until setup removes the hook from that app's configuration
//   (setup.mjs, retired_hooks): it keeps the hook's run receipt and ends at once, so a session never sees an error.
//
// Non-negotiable invariants
//   1. It never blocks or fails the session: it prints nothing and exits 0.
//
import { readFileSync } from 'node:fs';
import { keepHookRunOnExit } from './hook-run-receipt.mjs';

try { keepHookRunOnExit(import.meta.url, JSON.parse(readFileSync(0, 'utf8') || '{}')); }
catch { /* a session is never held up by a retired hook */ }
process.exit(0);
