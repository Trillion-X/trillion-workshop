# tools/take-a-booking-one-step-at-a-time/

The one-question-at-a-time path of a page that asks a form: the steps the page names before its questions, then each question in order, then the steps it names after. A booking (the default, `BOOKING_AROUND`) asks the email first and a slot and a confirm after; a page that is answered first and kept later names `{ before: [], after: ['result'] }`. A page is data: its questions in position order and its `around`. This folder holds the rules of that path and no question text, no product word and no calendar call.

- **The steps around the questions are the page's.** `around: { before, after }` names them. A step waits until the progress holds a value under its name (`progress.email`, `progress.slot`); a step whose value the progress never holds (`confirm`, `result`) is where the page stops and draws that step, so a new kind of page is a new `around`, never a branch here.
- **Each step is one answer.** A caller saves each answer as its own row as it is given. `nextStepOf` says where a booking waits; `lastStepReachedOf` says the last step it answered, which is the drop-off point of a booking that was left.
- **Optional questions are still asked.** An optional question with an empty answer is answered; an unanswered one is the next step.
- **Refusals do not echo the value.** `checkAnswer` names the rule that failed, never the value given, so an email is not repeated in an error.
- **A question is a form question.** Its type, options (one pick or several, an other option asking for the person's own words), rules and what it is about are the form owner's question descriptor (`tools/ask-questions-sort-answers-follow-up`), checked by that owner's checker. A question that names no type is a written answer.
- **A question can be about an earlier answer.** `askedStep` fills `{name}` in its prompt from the answer it reads (for example the stroke picked) and says what the answer is about, so the caller keeps that with the answer.
- **A question can be asked only when its rules hold.** A question's `showWhen` and `hideWhen` (the form owner's rule trees, read by the formula engine over the answers so far) decide whether `nextStepOf` asks it or passes it by, so a page branches on its own answers with no branch written here.

## Files

| File | Purpose |
|------|---------|
| `read-data/booking-steps.mjs` | `stepsOf`, `nextStepOf`, `askedStep`, `lastStepReachedOf`, `checkAnswer`. Pure; no I/O. |
| `test/booking-steps.test.mjs` | Step order, the next and drop-off steps, each answer's accept and refuse cases. |
| `show/book-a-call.tsx` | This tool's Book a call page module, served at `/pages/tool:take-a-booking-one-step-at-a-time/built/book-a-call.mjs` (the card's `invoke.pages`) and loaded by a host's page with the screens tool's `loadScreen`. It is the booking page (the answer's `page`) for a person the host signed in, read from the site's `book.page` step (its questions and its own words) and opened at once with the answer's `email` (BookingPage `email`). Answers that are all held go straight to the times; anyone else starts at the first question not answered. |
| `show/hold-slot.ts` | `holdSlot`, `withoutSlot`: the time chosen is the step that waits for the server's fact; says it is held, or not and in the tool's words, and the times still open. |
| `test/optimistic-booking.test.ts` | The form handed over when the email opens a booking, answers that name their question (in order, once, refused out of order), and the time taken since the times were read. |

## Key Types / Functions

| Function | Shape | Role |
|---|---|---|
| `stepsOf(page)` | `{ questions: [{ position, prompt, required?, question? }], around? }` -> the `before` steps, `question:<position>`..., the `after` steps (`email`, ..., `slot`, `confirm` by default) | The page's steps in order; each question step carries its descriptor (`question`). Refuses a page whose questions are malformed, repeat a position or id, or name a type the form owner does not have. |
| `nextStepOf(page, progress)` | `progress: { answers: { [position]: value }, email?, slot?, ... }` -> step or null | The step a booking waits at; a required question waits until its answer passes its check. |
| `askedStep(page, step, progress)` | -> step with `prompt` filled and `about` | The question as it is asked now. |
| `lastStepReachedOf(page, progress)` | same -> step key or null | The drop-off step. |
| `checkAnswer(step, value)` | -> `{ ok: true, value, text? }` or `{ ok: false, reason }` | Checks an email, a question's answer (a written answer trimmed, picks as `{ picked, other? }`, with `text` in words) or a slot (returned as a UTC ISO instant). |
| `checkSpecOf(step)` | question step -> `{ coerce, rules, options, multiple, other }` | What a question's answer is checked against, as plain data a page can hold: the page checks an answer by it before it moves on, and `checkAnswer` is this same spec, so a page that passes an answer is not refused by the rules it was given. |
| `checkAgainst(question, spec, value)` | -> `{ ok: true, value, text }` or `{ ok: false, reason }` | One answer to a question, checked against its spec. |

## Dependencies

**Depends on:** `tools/ask-questions-sort-answers-follow-up` (the question types, the descriptor decoder, the answer check, `resolveAbout` and `answerText`). **Depended on by:** the booking page server code of each site that runs a page; the site reads the page's questions from its own rows.

## The booking page as a screen

`tool:read-a-booking-page` (`reads/read-a-booking-page.ts`) answers one live booking page: its title, time zone, session length, windows and the questions its form asks. `show/BookingPage.tsx` is its screen: plain JSON props (`page`, `title`, `timezone`, `duration_minutes`, `questions`, `words`, `api_base`); the server draws the email step, and after mount it calls the site's `<api_base>/book.start|answer|slots|slot|confirm`. Test: `node --test tools/take-a-booking-one-step-at-a-time/test/booking-page.test.ts`.
