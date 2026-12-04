# Tell when a wake cannot run here

`tool:tell-when-a-wake-cannot-run-here` is the runs-here alarm as an engine tool: it tells when a switched-on wake starts no
run where it is (its tool cannot run there, or its switch no longer stands) and when another computer does not answer as
itself. It runs on each computer's own engine, as
the tool step of the kept workflow `workflow:tell-when-a-switched-on-wake-cannot-run-where-it-is` (a row of the person's
`workflow_recipes`), with one wake per computer every 10 minutes. It replaces the Mac launchd job
that ran the same look from the person's own computer, and keeps the same finding rows.

Why: on Dec 3 2026, from 2:04 to 4:21 AM CST, Elestio's engine image had no git, every noticer waiter there was refused
`declared_program_not_found`, and `tools:list` on Elestio said `runs_here` false the whole time. Nothing asked. From 6:52 to
9:45 PM CST the switch of a-workflow-was-chosen stopped standing after its card added `needs_input`, and no workflow started
anywhere; the wake still listed as switched on.

## What one run does

| Part | How |
|------|-----|
| This computer | `wake:list {cannot_run_here: true, limit: 500, after?}` on the run's own door (descriptor 3), every page. The engine answers names only: `{tool, id}` for a tool that does not run here, `{tool, id, not_listed: true}` for a tool no row lists, and `switch_not_standing: true` on a wake whose switch no longer stands on what its card declares now (with `runs_here: true` when its tool runs here). Never an input or the reason a switch does not stand. The run needs the right `{at: @own-records, id: wakes-that-cannot-run, operations: [wake:list]}` (on this card) and a wake switched on by the account's own person (the kept workflow's). |
| Other computers | For each pin in `others`: the answer check, `tools:list {limit: 1, fields: ["id"]}` with `pins: [pin]` (exactly trillion-rust `src/secrets/run_route.json` `answer_check.input`; any other list pinned elsewhere is refused at the run's own door). The engine sends a woken run's answer check through the meeting point by the run's route (`src/secrets/run_route.rs`, a route that names no tool); the meeting point passes it to exactly that computer as a call, never as a whole list it answers itself, and that computer checks the route against its own names before it answers. It runs no tool, so a computer that serves no tools answers at once with an empty list and passes; its wakes are never read from here. Not carried, not answering within the check's 30 s, or answering as another computer each come back refused, with the words of whoever refused. |
| Findings | One transaction on `findings.table` through the held connection `credential_name` (descriptor 4, through the run's proxy). Ids `record:calendar-task:finding-runs-here-<computer>-<tool>`, `-<tool>-<wake>-switch-not-standing`, `-unreachable` and `-cannot-read-its-wakes`; `placed_by`, `pursuit` and the assignee (`owners[computer]`, else `owners["*"]`) as the input says. A finding is reopened (`ON CONFLICT ... WHERE status <> 'To do'`) when it happens again and left alone while it is open. |
| Closing | Only what this run can judge: this computer's own open findings, once its list was read (never its own `-unreachable`, which only another computer can judge); another computer's `-unreachable`, once it answered. Another computer's tool findings are its own run's to close. |
| Share route | Only when the input names `share_probe` (the identity of a small file kept in Files, the person's DATA), and only on this computer: each engine runs the tool for itself. The run makes a 120-second share of the file through `tool:your-files` (`share_file {name_or_identity, seconds}` on its own door, so the link is one this computer's Files session made), reads `Range: bytes=0-0` from the link through `tool:read-the-first-byte-of-a-share-link`, and always takes the share back (`stop_share {id}`), also when the read throws or is refused. A status other than 206, a share that is not made, or a route that does not answer opens `<computer>-share-route` (title, words and assignee as the Mac script wrote them, the computer's owner), reopened when it happens again and closed by the run's own close once the route answers 206. Only a computer that read its wakes is looked at, as the Mac script did. |
| Not a finding | A wake whose tool no row lists (`not_listed`): it is said in the answer. |
| Refusals | A door that refuses or does not answer is said in `computers`, and kept as a finding; it never fails the run. A findings store that refuses rolls back and fails the run, so its workflow step fails. |

Nothing here names a computer, an owner or a store: they come in the input (the kept workflow's wake entry gives `here`,
`others` and `why`; its step gives `owners`, `credential_name`, `findings` and `time_zone`). `read-data/settings.json`
holds only how the run reads and reaches.

## What the card declares for the share look

- `invoke.records.runs`: `tool:your-files` (the probe share is made and taken back through this computer's own Files session; nothing else of Files) and `tool:read-the-first-byte-of-a-share-link` (the sibling below). The run still holds only the one right `wake:list` on `@own-records`.
- `invoke.may_reach` of this tool stays `[]`. The run holds the findings store's connection (descriptor 4), and the engine lets a process that holds a value reach only the hosts every value it holds may go to (trillion-rust `network.rs`, `container.rs held_host_limit`): naming the share host here would intersect with the database's hosts to nothing and the run would be refused before it started. So the read is a keyless sibling in the same package, `tool:read-the-first-byte-of-a-share-link` (`do-work/first-byte.mjs`), whose card declares `invoke.public_read: true` and names no host (no records, no key, no program beyond `node`): it reaches the public address of the link it is given, a link the person's own Files made through `share_file`, so the share host is the person's own, read at run time and never written in a shared card.
- A share link carries its key (`/share/<id>/<key>`, or a bare `shr_...`). No output of either tool carries one: `do-work/redact.mjs` takes the key out (its pattern is `share_key_pattern` in `read-data/settings.json`) of the answer, the refusal words, stderr, a thrown error and every finding's text.

## Wakes

The 10-minute look lives once, on the kept workflow row's wake (one per computer). The card declares one wake of its own,
`look-when-workshop-main-moves` (the noticer's repository-main-line `something-changed` fact with
`where: workshop-main-line`), off until switched on per computer with that computer's input, so a card change is looked at
at once. No fact is told when a place moves, so a place move is seen at the next 10-minute look.

## Input and answer

Input: `{here, others: [pin], owners: {pin: assignee, "*": assignee}, credential_name, findings: {table, pursuit,
placed_by}, time_zone, why?, share_probe?}`. `share_probe` is the identity of a small file in the person's
own Files; the kept workflow's step input gives it, never this code.

Answer: `{here, computers, findings_opened, findings_closed, seconds}`; `computers[here]` is `{here: true, answered: true,
cannot_run: [{tool, wakes}], not_listed: [{tool, wakes}], switch_not_standing: [{tool, wake}], share_route?: {status, words?}}` or `{here: true, answered: false, refused, words}`; each other is
`{answered: true}` or `{answered: false, why, words}`.

## Source and checks

`do-work/tell.mjs` (Node's own modules; `pg` and the run-sql tunnel load only when the store is opened), `do-work/redact.mjs`
(the one place a share key is taken out of words) and `do-work/first-byte.mjs` (the sibling tool that reads the share route).

`test/tell.test.mjs` runs one look against a made-up door and a made-up findings table: a tool that cannot run opens a
finding and it closes when the tool runs again; a closed finding is reopened and an open one is left alone; a switch that
stops standing opens its finding, closes when it stands again and reopens when it stops again; another computer not carried,
one answering as someone else (`run_route_not_checked`), one not answering the check in time, one answering without a tools
list; a computer that serves no tools passes and its old `-unreachable` closes; one answering again closes only its
`-unreachable`; a page boundary; a repeated page; `not_listed` is no finding; a door that refuses (no right) is said and
kept, and closes nothing; a door that does not answer; a store that refuses rolls back; the input's refusals.
Run `node --test tools/tell-when-a-wake-cannot-run-here/test/tell.test.mjs`.

`test/share-route.test.mjs` (with the made-up door and store in `test/made-up.mjs`, shared with the file above): a share
route answering 503 opens the finding and it closes when the route answers 206 and reopens when it fails again; every probe
share is stopped, also when the read throws or is refused; a share that is not made, or a route that does not answer, is a
finding; a run that names no probe makes no share; only a computer that read its wakes is looked at; and the run's
stdout, stderr and result hold no share key even when a refusal and a thrown error quote the link.
Run `node --test tools/tell-when-a-wake-cannot-run-here/test/share-route.test.mjs`.
