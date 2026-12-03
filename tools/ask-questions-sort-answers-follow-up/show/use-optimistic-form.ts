// tools/ask-questions-sort-answers-follow-up/show/use-optimistic-form.ts
//
// PURPOSE
//   What a screen that asks a form question by question does so that it never waits on the network between questions, for the
//   form page and the booking page alike: it holds the form the step tool handed over at start (show/optimistic-run.ts), moves to
//   the next question at once, goes back to a question the step tool refused (with its words and every answer given), waits inside
//   the button only for a step that needs the server's fact, and sends the answers not yet kept in one call when the page is closed.
//   The screen keeps its own drawing and its own state; it passes the few things this needs to do to them as `ui`.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Nothing is fetched while rendering: the calls are made from a press, and the page-closing listeners are added in an effect.
//   2. The route that takes an answer is the screen's own (`answerStep`, e.g. `form.answer`); it takes one answer with the question
//      it is for, and the list of answers (`answers`) a closing page still holds.
//   3. A site whose step routes answer no `form` (the program behind it is an older one) is asked one answer at a time: the
//      screen waits for each answer's reply and draws the question it names, as it always did; nothing here assumes `form`.
//   4. A refusal never repeats a question's wording from memory: the question is drawn as it was last drawn (the server may have
//      worded it from an earlier answer), else as the form first drew it.
//   5. Every answer given is held here with the question as it was drawn, whether or not the step tool handed over a form, so the
//      screen can go back to any question answered (`back`, `showQuestion`) and list them all (`answered`, in the order asked).
//      Answers the step tool already kept before this page held them (a sitting taken up again) are handed in with `remember`.
//   6. An answer to a question answered before replaces it: it is sent with the question it is for, as every answer is, and the
//      step tool keeps the new one in its place. The screen then goes on to the next question already answered, drawn with its
//      answer, as it was; when there is none it goes where the step tool says.
//   7. A question opened from the review (`edit`) goes back to the review once it is answered, as review screens do (Stripe,
//      Remote, Zillow): the next question that already has an answer is not drawn again; a question that has none yet (one the
//      changed answer now asks) is drawn first.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { useEffect, useRef } from 'react';
import type { Answer, Asked, Next } from './FormSteps.tsx';
import { callStep } from './call-step.ts';
import { closingBody, createRun, Refused, type Definition, type Item, type Run, type Sent } from './optimistic-run.ts';

export type OptimisticUi = {
  /** Draw this question, with the answer already held for it (or none). */
  show: (next: Next, held: Answer | null) => void;
  setError: (message: string) => void;
  /** The button of the step that waits for the server shows its loading mark while this is true. */
  setSending: (sending: boolean) => void;
  /** The server's fact is known and the step after it is not a question the page holds (the result, the times): go there. */
  after: (next: Next | null) => Promise<void>;
  /** Draw the review (invariant 7). */
  review?: () => void;
};

export function useOptimisticForm({ api_base, answerStep, failed, attempt, ui }: { api_base: string; answerStep: string; failed: string; attempt: { current: string }; ui: OptimisticUi }) {
  const optimistic = useRef<Run | null>(null);
  const definition = useRef<Definition | null>(null);
  // Each question as it was drawn last, by id, and the answer given to it (invariant 5).
  const shown = useRef(new Map<string, Next>());
  const given = useRef(new Map<string, Answer>());
  // The question opened from the review, while it is being answered (invariant 7).
  const editing = useRef<string | null>(null);
  const live = useRef(ui);
  live.current = ui;

  const show = (next: Next) => {
    const id = next.question?.questionId;
    const previous = id ? shown.current.get(id) : undefined;
    const changedAbout = Boolean(previous && JSON.stringify(previous.about ?? null) !== JSON.stringify(next.about ?? null));
    if (id) {
      shown.current.set(id, next);
      if (changedAbout) given.current.delete(id);
    }
    if (editing.current && id !== editing.current && id && given.current.has(id) && live.current.review) {
      editing.current = null;
      live.current.review();
      return;
    }
    const held = id && !changedAbout ? (given.current.get(id) ?? (optimistic.current?.held(id) as Answer | undefined)) : null;
    live.current.show(next, held ?? null);
  };
  // The questions drawn so far, in the order the form asks them.
  const inOrder = () => [...shown.current.values()].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  // The question asked after this one that already has an answer, drawn as it was (invariant 6), else null.
  const answeredAfter = (position: number) => inOrder().find(next => (next.position ?? 0) > position && next.question && given.current.has(next.question.questionId)) ?? null;
  // The step tool refused an answer the page had passed: back to its question, with its words; the answers given are kept.
  const goBack = (refused: Refused) => {
    const next = shown.current.get(refused.questionId) ?? definition.current?.questions[refused.position]?.next;
    if (!next) return;
    show(next);
    live.current.setError(refused.message);
    live.current.setSending(false);
  };
  /** Holds the form the step tool handed over; call it when a sitting starts or is taken up again. Without a form (the routes
   *  answer only the next step) the questions are asked one answer at a time. */
  const begin = (form?: Definition | null) => {
    shown.current.clear();
    given.current.clear();
    if (!form || !Array.isArray(form.questions)) {
      definition.current = null;
      optimistic.current = null;
      return;
    }
    definition.current = form;
    optimistic.current = createRun({
      definition: form,
      onRefused: goBack,
      send: (items: Item[]) => callStep<Sent>(api_base, answerStep, failed, { attemptId: attempt.current, questionId: items[0]!.questionId, value: items[0]!.value }),
    });
  };
  /** Draws a question the step tool named, or goes on to the step after the questions. */
  const goTo = async (next: Next | null) => {
    if (next?.kind === 'question' && next.question) show(next);
    else { editing.current = null; await live.current.after(next); }
  };
  const waitFor = async (settled: Promise<Sent>) => {
    live.current.setSending(true);
    try { await goTo((await settled).next); } catch (caught) {
      // A refusal has already taken the visitor back (goBack); any other failure is told in words.
      if (!(caught instanceof Refused)) live.current.setError(caught instanceof Error && caught.message ? caught.message : failed);
    } finally { live.current.setSending(false); }
  };
  /** The visitor's answer to the question drawn now. */
  const send = (current: Asked | undefined, value: Answer) => {
    const asked = optimistic.current;
    if (!current) return;
    live.current.setError('');
    const position = shown.current.get(current.questionId)?.position ?? -1;
    const before = given.current.has(current.questionId);
    if (!asked) {
      // No form was handed over: one answer with the question it is for, wait for its reply, then the next question already
      // answered (an answer changed), else the step the reply names.
      live.current.setSending(true);
      void callStep<Sent>(api_base, answerStep, failed, { attemptId: attempt.current, questionId: current.questionId, value: value ?? '' })
        .then(sent => {
          given.current.set(current.questionId, value);
          const changedAbout = sent.next?.question && JSON.stringify(shown.current.get(sent.next.question.questionId)?.about ?? null) !== JSON.stringify(sent.next.about ?? null);
          const following = before && !changedAbout ? answeredAfter(position) : null;
          return following ? show(following) : goTo(sent.next);
        })
        .catch(caught => live.current.setError(caught instanceof Error && caught.message ? caught.message : failed))
        .finally(() => live.current.setSending(false));
      return;
    }
    const answered = asked.answer(asked.placeOf(current.questionId), value ?? '', shown.current.get(current.questionId)?.about);
    if (answered.kind === 'invalid') { live.current.setError(answered.message); return; }
    given.current.set(current.questionId, value);
    if (answered.kind === 'advance') show(answered.next);
    else void waitFor(answered.settled);
  };
  /** Answers the step tool kept before this page held them (a sitting taken up again), each with its question as drawn. */
  const remember = (kept: { next: Next; value: unknown }[]) => {
    for (const { next, value } of kept) if (next.question) { shown.current.set(next.question.questionId, next); given.current.set(next.question.questionId, value as Answer); }
  };
  /** Every question answered, in the order asked, with its answer (invariant 5). */
  const answered = () => inOrder().filter(next => next.question && given.current.has(next.question.questionId)).map(next => ({ next, value: given.current.get(next.question!.questionId) as unknown }));
  /** Draws a question answered before, with its answer. False when this page never drew it. */
  const showQuestion = (questionId: string) => {
    const next = shown.current.get(questionId);
    if (!next) return false;
    live.current.setError('');
    show(next);
    return true;
  };
  /** Draws the question at this place in the form, or the first drawn after it (a question the answers skipped), when this page
   *  drew it before: answered, or the one waiting for an answer. */
  const showAt = (position: number) => {
    const next = inOrder().find(item => (item.position ?? 0) >= position);
    return next?.question ? showQuestion(next.question.questionId) : false;
  };
  /** Opens a question from the review: once it is answered the review is drawn again (invariant 7). */
  const edit = (questionId: string) => {
    editing.current = questionId;
    if (!showQuestion(questionId)) editing.current = null;
  };
  /** Leaves an edit begun from the review (the page went somewhere else). */
  const stopEditing = () => { editing.current = null; };
  /** Draws the question asked before the one at `position`; false when it is the first (the page's own step comes before it). */
  const back = (position: number) => {
    const before = inOrder().filter(next => (next.position ?? 0) < position).pop();
    if (!before) return false;
    live.current.setError('');
    show(before);
    return true;
  };
  // What a page being closed sends: the answers not yet kept, in order, in one call (a beacon, else a keepalive fetch).
  const leave = () => {
    const body = closingBody(attempt.current, optimistic.current?.unsent() ?? []);
    if (!body) return;
    const url = `${api_base}/${answerStep}`;
    if (navigator.sendBeacon?.(url, new Blob([body], { type: 'application/json' }))) return;
    void fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => undefined);
  };
  const leaving = useRef(leave);
  leaving.current = leave;
  useEffect(() => {
    const closing = () => leaving.current();
    const hidden = () => { if (document.visibilityState === 'hidden') closing(); };
    window.addEventListener('pagehide', closing);
    document.addEventListener('visibilitychange', hidden);
    return () => { window.removeEventListener('pagehide', closing); document.removeEventListener('visibilitychange', hidden); };
  }, []);

  return { begin, goTo, send, show, remember, answered, showQuestion, showAt, back, edit, stopEditing };
}
