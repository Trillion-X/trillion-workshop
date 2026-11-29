// tools/take-a-booking-one-step-at-a-time/show/BookingPage.tsx
//
// PURPOSE
//   The screen of tool:read-a-booking-page: a booking made one step at a time. It welcomes the person and says, in plain words,
//   that each answer is saved as they go and, in the site's own words (`words.welcome_later`, drawn only when the site gives
//   them: only the site knows how its people sign in), how to go on later; it asks for the email, then each question of the page, then
//   lists every answer to check and edit (the review), then offers the open times from the page's calendar, asks the person to confirm one, and shows the booking, flat on the
//   page (no card, no drop shadow), one thing on the screen at a time, under one progress piece per step (../../ask-questions-sort-answers-follow-up/show/step-pieces.ts), each
//   new step opening at the top of the page. The site's
//   booking routes say what comes next; this screen draws the step it is given. It does not wait on the network between questions:
//   the booking's start hands over the page's questions with how each answer is checked, and the answers are checked here, the next
//   question drawn at once and the answers sent in the background, in order (../../ask-questions-sort-answers-follow-up/show/
//   use-optimistic-form.ts). Only a step that needs the server's fact waits, inside its button: the first step (the email opens the
//   booking), the times read from the calendar after the last question, the time chosen (it may have been taken) and the booking.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Rendering is pure: nothing is fetched and no window is read while it renders (the server draws the first step, the
//      welcome). After it is mounted an effect reads `?email=` from the address: an email already given is not asked again, so
//      the welcome's Start opens the booking with it at its first question (its button pending while it starts), and
//      every call to `<api_base>/book.start|answer|slots|slot|confirm` is made from an effect or a press.
//   2. Props are plain JSON: `page` (the page's name), `title`, `timezone`, `duration_minutes`, `questions`
//      ([{position, prompt, required}]), `words` (any of the words below, replacing the plain defaults) and `api_base`.
//   3. A time that is refused, when it is chosen or when it is booked, takes the visitor back to the times read again from the
//      server (./hold-slot.ts), with the tool's words; the page never takes a time off the list on its own. "Another time" is drawn at
//      once with no call: the next time chosen replaces the one chosen before, on the server, every time. A refusal the routes make on purpose carries its own words as `error`, and when the step tool refused in its own words
//      `why` too: the error line shows `why` when it is there and `error` when it is not; any other failure shows `words.failed`.
//   4. A question is a form question: its type picks its control through ./FormSteps (shared with the form page), and the server
//      checks the answer the same way. Times are drawn in the page's time zone.
//   5b. The steps are: the welcome, the email, each question, the review, the time, the confirmation; the booking made is the
//      end. Each has Back (../../ask-questions-sort-answers-follow-up/show/FormSteps.tsx StepActions) but the welcome and the
//      booking made; a piece goes to any step reached and forward only as far as the furthest step reached. The review lists
//      every answer held (use-optimistic-form.ts `answered`, with a resumed booking's `answered`) with Edit; its way on reads the
//      times. The booking made says what comes next: `after_href` (the place the person finishes setting up, a page's prop)
//      with its words, drawn only when the page gives it; `continue_href` (where someone who already started signs in to go on)
//      is a small link under the welcome, drawn only when the page gives it.
//   5. Everything drawn is a shared part (Container, Text, Button, the Coss Input and TimeSlotPicker); no raw HTML, no inline
//      styling. The progress is one piece per step (the shared FormSteps StepPieces, step-pieces.ts piecesOf: done solid, current half, ahead faint), never one
//      continuous bar, and each piece carries `data-step-piece` with what it shows.
//   6. A step drawn after another opens at the top of the page (step-pieces.ts useStepOpensAtTop); the first step stays where the
//      page put it.
//   7. A booking the same email already has in progress, which the routes' start answers as `resumable` ({ attemptId, next, slot }),
//      is offered first: resume it, drawn at its own step with its progress, or start a new one. A start that answers no
//      `resumable` goes straight on, as before.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React, { useEffect, useRef, useState } from 'react';
import { Container } from '../../ui/show/container/index.ts';
import { Text } from '../../ui/show/text/Text.tsx';
import { Form } from '../../ui/show/form/Form.tsx';
import { Input } from '../../ui/show/coss/ui/input.tsx';
import { Button } from '../../ui/show/coss/ui/button.tsx';
import { TimeSlotPicker } from '../../ui/show/coss/time-slot-picker.tsx';
import { SectionShell, TextColumn } from '../../ui/show/marketing-page/MarketingPagePrimitives.tsx';
import { AnswerControl, Labelled, Review, Step, StepActions, answered, type Answer, type Next as AskedNext, type Pieces, type Reviewed } from '../../ask-questions-sort-answers-follow-up/show/FormSteps.tsx';
import { stepNameOf } from '../../ask-questions-sort-answers-follow-up/show/FormPage.tsx';
import { callStep as call } from '../../ask-questions-sort-answers-follow-up/show/call-step.ts';
import type { Definition } from '../../ask-questions-sort-answers-follow-up/show/optimistic-run.ts';
import { useOptimisticForm } from '../../ask-questions-sort-answers-follow-up/show/use-optimistic-form.ts';
import { holdSlot, openTimesAfterRefusal, type Slot } from './hold-slot.ts';
import { useStepOpensAtTop } from '../../ask-questions-sort-answers-follow-up/show/step-pieces.ts';

export type BookingWords = Record<string, string>;
export type BookingPageProps = {
  page: string;
  title: string;
  timezone: string;
  duration_minutes: number;
  questions: { position: number; prompt: string; required: boolean }[];
  /** Any of the page's words, each replacing its default (a Record already holds only the keys it is given). */
  words?: BookingWords;
  api_base?: string;
  /** Where the person goes on after booking (their account to finish setting up); none draws no next step. */
  after_href?: string | null;
  /** Where someone who already started signs in to go on (`words.welcome_link` under the welcome); none draws no link. */
  continue_href?: string | null;
};

const WORDS: BookingWords = {
  failed: 'Something went wrong. Try again.',
  welcome_title: 'Welcome to your booking', welcome_lead: 'You answer {count} questions, one on each screen, then you check your answers and pick a time for your call.',
  welcome_saved: 'Each answer is saved the moment you press Next, so nothing is lost if you close this page.',
  welcome_later: '', welcome_link: 'Already started? Sign in to continue',
  start: 'Start', back: 'Back', welcome_step: 'Welcome', email_step: 'Your email', review_step: 'Your answers', time_step: 'Your time', confirm_step: 'Confirm',
  email_title: 'Start with your email', email_lead: 'Each question comes next, one at a time.', email_label: 'Your email', email_help: 'Your confirmation goes to this address.', email_placeholder: 'you@example.com', continue: 'Continue',
  question_of: 'Question {number} of {count}', answer_label: 'Your answer', next: 'Next', skip: 'Skip', pick_many: 'Select all that apply.',
  review_title: 'Check your answers', review_lead: 'Edit any answer, then pick a time for your call.', edit: 'Edit', no_answer: 'Skipped', pick_time: 'Pick a time',
  time_title: 'Pick a time', time_lead: 'Times are in {zone}. Each session is {minutes} minutes.', open_times: 'Open times', nothing_open: 'Nothing is open in the coming days. Try again later.',
  resume_title: 'Pick up where you left off', resume_lead: 'You have a booking in progress: {done} of {count} steps done.', resume: 'Resume', start_new: 'Start a new booking',
  confirm_title: 'Confirm your time', confirm_lead: '{title}, {minutes} minutes, with a video call.', book: 'Book this time', another: 'Another time', to: 'to',
  booked_title: 'You are booked', booked_lead: '{title}. A confirmation with the video call is sent to your email.', join: 'Join the video call', add_to_calendar: 'Add to calendar', calendar_details: 'Video call: link in your confirmation.',
  after_title: 'Next: finish setting up your account', after_lead: 'Open the app and sign in with {email}. A code is sent to that address: type it in, then finish setting up your account.', after_button: 'Open the app',
};

type Next = AskedNext & { kind: 'email' | 'question' | 'slot' | 'confirm' };
type Resumable = { attemptId: string; next: Next; slot?: Slot | null; answered?: Reviewed[] };
type Started = { attemptId?: string; next?: Next; form?: Definition; resumable?: Resumable };
type Screen =
  | { kind: 'welcome' }
  | { kind: 'email' }
  | { kind: 'resume'; email: string; found: Resumable }
  | { kind: 'question'; next: Next }
  | { kind: 'review' }
  | { kind: 'time' }
  | { kind: 'confirm'; slot: Slot }
  | { kind: 'booked'; meetingLink: string | null; slot: Slot };

const fill = (words: string, values: Record<string, unknown>) => words.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ''));
const formatter = (timezone: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { timeZone: timezone, ...options });
const dayKey = (iso: string, timezone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
const dayWords = (iso: string, timezone: string) => formatter(timezone, { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(iso));
const timeWords = (iso: string, timezone: string) => formatter(timezone, { hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
const zoneWords = (timezone: string) => formatter(timezone, { timeZoneName: 'long' }).formatToParts(new Date()).find(part => part.type === 'timeZoneName')?.value ?? timezone;
// The same event as a calendar template link, read from the slot's own instants.
function calendarLinkOf(title: string, details: string, slot: Slot, timezone: string) {
  const stamp = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(title)}&dates=${stamp(slot.startIso)}/${stamp(slot.endIso)}&ctz=${encodeURIComponent(timezone)}&details=${encodeURIComponent(details)}`;
}

function When({ slot, timezone, to }: { slot: Slot; timezone: string; to: string }) {
  return (
    <Container layout="vertical" gap="xs" width="full">
      <Text as="p" variant="heading" color="strong">{dayWords(slot.startIso, timezone)}</Text>
      <Text as="p" weight="medium">{`${timeWords(slot.startIso, timezone)} ${to} ${timeWords(slot.endIso, timezone)}`}</Text>
      <Text as="p" variant="caption" color="muted">{zoneWords(timezone)}</Text>
    </Container>
  );
}

export function View({ page, title, timezone, duration_minutes, questions, words: given, api_base = '/target', after_href = null, continue_href = null }: BookingPageProps) {
  const words = { ...WORDS, ...given };
  const [screen, setScreen] = useState<Screen>({ kind: 'welcome' });
  const [slots, setSlots] = useState<Slot[]>([]);
  const [value, setValue] = useState('');
  const [answer, setAnswer] = useState<Answer>(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [holding, setHolding] = useState(false);
  const [answers, setAnswers] = useState<Reviewed[]>([]);
  const [reached, setReached] = useState(0);
  const [chosen, setChosen] = useState<Slot | null>(null);
  // The email the page was opened with (`?email=`), asked once (invariant 1).
  const [givenEmail, setGivenEmail] = useState('');
  const attempt = useRef('');
  const startedWith = useRef('');
  // The steps, by the pieces: the welcome, the email, each question, the review, the time, the confirmation (invariant 5b).
  const EMAIL = 1;
  const questionStep = (position: number | undefined) => 2 + Math.max(0, questions.findIndex(item => item.position === position));
  const REVIEW = 2 + questions.length;
  const TIME = REVIEW + 1;
  const CONFIRM = TIME + 1;
  const count = CONFIRM + 1;
  const reach = (step: number) => setReached(furthest => Math.max(furthest, step));
  // Each new step opens at the top of the page; the first step stays where the page put it.
  useStepOpensAtTop(screen.kind === 'question' ? `question:${screen.next.position}` : screen.kind);

  const run = async (work: () => Promise<void>) => {
    setError('');
    setSending(true);
    try { await work(); } catch (caught) { setError(caught instanceof Error ? caught.message : words.failed); } finally { setSending(false); }
  };
  const readTimes = async () => (await call<{ slots: Slot[] }>(api_base, 'book.slots', words.failed, { attemptId: attempt.current })).slots;
  const loadDays = async () => {
    setSlots(await readTimes());
    reach(TIME);
    setScreen({ kind: 'time' });
  };
  const showReview = () => {
    setAnswers(asking.answered());
    reach(REVIEW);
    setError('');
    setScreen({ kind: 'review' });
  };
  // A refusal of a time: back to the times, read again from the server, with the tool's words.
  const backToTimes = async (message: string, before: Slot[]) => {
    setScreen({ kind: 'time' });
    setError(message);
    setSlots(await openTimesAfterRefusal(readTimes, before));
  };
  // The questions are asked without waiting on the network; the times are read once the last answer is kept.
  const asking = useOptimisticForm({
    api_base,
    answerStep: 'book.answer',
    failed: words.failed,
    attempt,
    ui: {
      show: (next, held) => { setAnswer(held); setAnswers(asking.answered()); reach(questionStep(next.position)); setScreen({ kind: 'question', next: next as Next }); },
      setError,
      setSending,
      // After the last question the review comes first; its way on reads the times.
      after: async next => { if (next?.kind === 'slot' || next?.kind === 'confirm') showReview(); },
      review: () => showReview(),
    },
  });
  const startWith = async (email: string, fresh = false) => {
    const started = await call<Started>(api_base, 'book.start', words.failed, fresh ? { page, email, fresh: true } : { page, email });
    if (started.resumable) {
      setScreen({ kind: 'resume', email, found: started.resumable });
      return;
    }
    attempt.current = started.attemptId ?? '';
    startedWith.current = email;
    reach(EMAIL);
    asking.begin(started.form);
    await asking.goTo(started.next ?? null);
  };
  // The booking in progress taken up at its own step: the time it chose, or the step it is waiting at.
  const resume = async (found: Resumable) => {
    attempt.current = found.attemptId;
    startedWith.current = screen.kind === 'resume' ? screen.email : '';
    asking.begin(null);
    asking.remember(found.answered ?? []);
    reach(EMAIL);
    for (const { next } of found.answered ?? []) reach(questionStep(next.position));
    if (found.next.kind === 'confirm' && found.slot) { setChosen(found.slot); reach(CONFIRM); setScreen({ kind: 'confirm', slot: found.slot }); }
    else await asking.goTo(found.next);
  };
  // The step a screen stands at, by the steps' order: the email, each question, the time, the confirm.
  const placeOf = (next: Next) => next.kind === 'question' ? questionStep(next.position) : next.kind === 'slot' ? TIME : next.kind === 'confirm' ? CONFIRM : EMAIL;

  // An email the visitor already gave is kept to open the booking with from the welcome (invariant 1).
  useEffect(() => {
    const given = (new URLSearchParams(window.location.search).get('email') ?? '').trim();
    if (given === '') return;
    setValue(given);
    setGivenEmail(given);
  }, []);
  // The welcome's Start: the email step, or, with an email already given, the booking opened with it; a refused one is shown on
  // the email step with the refusal beside it.
  const begin = () => {
    if (givenEmail === '') { setScreen({ kind: 'email' }); return; }
    void run(async () => {
      try { await startWith(givenEmail); } catch (caught) { setScreen({ kind: 'email' }); throw caught; }
    });
  };
  // The email step's Continue: the same email as the booking already opened goes on where it stands; another opens a new one.
  const submitEmail = () => {
    if (attempt.current && value.trim() === startedWith.current) { void goOn(); return; }
    void run(() => startWith(value));
  };
  // Where the booking stands: the question waiting (or the furthest drawn), the review, the times or the time chosen.
  const goOn = async () => {
    if (reached >= CONFIRM && chosen) { setScreen({ kind: 'confirm', slot: chosen }); return; }
    if (reached >= TIME) { await run(loadDays); return; }
    if (reached >= REVIEW) { showReview(); return; }
    if (!asking.showAt(questions[Math.max(0, reached - 2)]?.position ?? 0)) setScreen({ kind: 'email' });
  };
  // Back from the step in view (invariant 5b).
  const back = () => {
    asking.stopEditing();
    setError('');
    if (screen.kind === 'email') setScreen({ kind: 'welcome' });
    else if (screen.kind === 'question') { if (!asking.back(screen.next.position ?? 0)) setScreen({ kind: 'email' }); }
    else if (screen.kind === 'review') { const last = asking.answered().pop(); if (last?.next.question) asking.showQuestion(last.next.question.questionId); else setScreen({ kind: 'email' }); }
    else if (screen.kind === 'time') showReview();
  };
  // A piece pressed: any step reached, forward only as far as the furthest (invariant 5b).
  const jump = (step: number) => {
    if (step > reached || sending || holding) return;
    asking.stopEditing();
    setError('');
    if (step === 0) setScreen({ kind: 'welcome' });
    else if (step === EMAIL) setScreen({ kind: 'email' });
    else if (step < REVIEW) asking.showAt(questions[step - 2]?.position ?? 0);
    else if (step === REVIEW) showReview();
    else if (step === TIME) void run(loadDays);
    else if (step === CONFIRM && chosen) setScreen({ kind: 'confirm', slot: chosen });
  };
  const names = [words.welcome_step, words.email_step, ...questions.map((item, index) => stepNameOf(index + 1, answers.find(({ next }) => next.position === item.position)?.next.prompt ?? item.prompt)), words.review_step, words.time_step, words.confirm_step];
  const pieces: Pieces = { count, names, reached, onJump: screen.kind === 'booked' ? undefined : jump };

  const sendAnswer = (given: Answer) => {
    if (!sending && screen.kind === 'question') asking.send(screen.next.question, given);
  };
  // The time chosen is shown at once with the booking button pending while the step tool holds it; a time taken since the times
  // were read takes the visitor back to the times (without it) with the tool's words.
  const choose = async (slot: Slot) => {
    setError('');
    setHolding(true);
    setChosen(slot);
    reach(CONFIRM);
    setScreen({ kind: 'confirm', slot });
    const held = await holdSlot(() => call(api_base, 'book.slot', words.failed, { attemptId: attempt.current, value: slot.startIso }), words.failed);
    setHolding(false);
    if (held.held) return;
    await backToTimes(held.message, slots);
  };
  // The booking is made, or refused: a time no longer open goes back to the times read again; any other refusal stays here.
  const book = (slot: Slot) => run(async () => {
    try {
      const booked = await call<{ meetingLink: string | null }>(api_base, 'book.confirm', words.failed, { attemptId: attempt.current });
      setScreen({ kind: 'booked', meetingLink: booked.meetingLink, slot });
    } catch (caught) {
      const message = caught instanceof Error && caught.message ? caught.message : words.failed;
      const open = await openTimesAfterRefusal(readTimes, slots);
      if (open.some(item => item.startIso === slot.startIso)) throw caught;
      setSlots(open);
      setScreen({ kind: 'time' });
      throw new Error(message);
    }
  });
  const alert = error ? <Text as="p" role="alert" variant="body" className="text-destructive-foreground">{error}</Text> : null;

  let body: React.ReactNode = null;
  if (screen.kind === 'welcome') {
    body = (
      <Step mark="booking-step" at={0} pieces={pieces} title={words.welcome_title} lead={fill(words.welcome_lead, { count: questions.length })}>
        <Container layout="vertical" gap="sm" width="full">
          <Text as="p" variant="body" color="strong" className="text-pretty">{words.welcome_saved}</Text>
          {words.welcome_later ? <Text as="p" variant="body" color="strong" className="text-pretty">{words.welcome_later}</Text> : null}
          {continue_href ? <Container layout="horizontal"><Button variant="plain" size="sm" className="px-0 underline underline-offset-4" href={continue_href}>{words.welcome_link}</Button></Container> : null}
        </Container>
        <StepActions>
          <Button type="button" size="lg" loading={sending} disabled={sending} onClick={begin}>{words.start}</Button>
        </StepActions>
        {alert}
      </Step>
    );
  } else if (screen.kind === 'email') {
    body = (
      <Step mark="booking-step" at={EMAIL} pieces={pieces} title={words.email_title} lead={words.email_lead}>
        <Form onSubmit={(event: React.FormEvent) => { event.preventDefault(); submitEmail(); }} className="flex flex-col gap-5">
          <Labelled label={words.email_label} help={words.email_help} error={error || undefined}>
            <Input name="email" type="email" autoComplete="email" placeholder={words.email_placeholder} required size="lg" className="bg-[var(--bg-primary)]" value={value} onChange={event => setValue(event.target.value)} />
          </Labelled>
          <StepActions back={{ label: words.back, onPress: back, disabled: sending }}>
            <Button type="submit" size="lg" loading={sending} disabled={sending}>{words.continue}</Button>
          </StepActions>
        </Form>
      </Step>
    );
  } else if (screen.kind === 'resume') {
    const { email, found } = screen;
    const at = placeOf(found.next);
    body = (
      <Step mark="booking-step" at={at} pieces={pieces} title={words.resume_title} lead={fill(words.resume_lead, { done: at, count })}>
        {found.next.kind === 'confirm' && found.slot ? <When slot={found.slot} timezone={timezone} to={words.to} /> : null}
        <StepActions>
          <Button type="button" size="lg" variant="secondary" disabled={sending} onClick={() => void run(() => startWith(email, true))}>{words.start_new}</Button>
          <Button type="button" size="lg" loading={sending} disabled={sending} onClick={() => void run(() => resume(found))}>{words.resume}</Button>
        </StepActions>
        {alert}
      </Step>
    );
  } else if (screen.kind === 'question') {
    const { next } = screen;
    const asked = next.question!;
    const required = next.required !== false;
    const number = questions.findIndex(item => item.position === next.position) + 1;
    const lead = asked.help ?? (asked.multiple ? words.pick_many : undefined);
    body = (
      <Step mark="booking-step" at={questionStep(next.position)} pieces={pieces} progress={fill(words.question_of, { number, count: questions.length })} title={next.prompt ?? ''} lead={lead}>
        <Form onSubmit={(event: React.FormEvent) => { event.preventDefault(); sendAnswer(answer); }} className="flex flex-col gap-5">
          <Labelled label={next.prompt ?? words.answer_label} labelHidden error={error || undefined}>
            <AnswerControl id={`book-answer-${next.position}`} label={next.prompt ?? ''} asked={asked} required={required} value={answer} onChange={setAnswer} />
          </Labelled>
          <StepActions back={{ label: words.back, onPress: back, disabled: sending }} skip={required ? undefined : { label: words.skip, onPress: () => sendAnswer(''), disabled: sending }}>
            <Button type="submit" size="lg" loading={sending} disabled={sending || (required && !answered(answer))}>{words.next}</Button>
          </StepActions>
        </Form>
      </Step>
    );
  } else if (screen.kind === 'review') {
    body = (
      <Step mark="booking-step" at={REVIEW} pieces={pieces} title={words.review_title} lead={words.review_lead}>
        <Review answers={answers} words={{ edit: words.edit, empty: words.no_answer }} onEdit={questionId => asking.edit(questionId)} />
        <StepActions back={{ label: words.back, onPress: back, disabled: sending }}>
          <Button type="button" size="lg" loading={sending} disabled={sending} onClick={() => void run(loadDays)}>{words.pick_time}</Button>
        </StepActions>
        {alert}
      </Step>
    );
  } else if (screen.kind === 'time') {
    const byDay = new Map<string, Slot[]>();
    for (const slot of slots) byDay.set(dayKey(slot.startIso, timezone), [...(byDay.get(dayKey(slot.startIso, timezone)) ?? []), slot]);
    const days = [...byDay].map(([date, open]) => ({ date, label: dayWords(open[0].startIso, timezone), options: open.map(slot => ({ value: slot.startIso, label: timeWords(slot.startIso, timezone) })) }));
    body = (
      <Step mark="booking-step" at={TIME} pieces={pieces} title={words.time_title} lead={fill(words.time_lead, { zone: zoneWords(timezone), minutes: duration_minutes })}>
        {days.length === 0 ? <Text as="p" color="muted">{words.nothing_open}</Text> : (
          <TimeSlotPicker label={words.open_times} days={days} value={null} onChange={startIso => {
            const slot = slots.find(item => item.startIso === startIso);
            if (slot) void choose(slot);
          }} />
        )}
        {alert}
        <StepActions back={{ label: words.back, onPress: back, disabled: sending || holding }}>{null}</StepActions>
      </Step>
    );
  } else if (screen.kind === 'confirm') {
    const { slot } = screen;
    body = (
      <Step mark="booking-step" at={CONFIRM} pieces={pieces} title={words.confirm_title} lead={fill(words.confirm_lead, { title, minutes: duration_minutes })}>
        <When slot={slot} timezone={timezone} to={words.to} />
        <StepActions back={{ label: words.another, disabled: sending || holding, onPress: () => { setError(''); setScreen({ kind: 'time' }); if (slots.length === 0) void run(loadDays); } }}>
          <Button type="button" size="lg" loading={holding || sending} disabled={holding || sending} onClick={() => void book(slot)}>{words.book}</Button>
        </StepActions>
        {alert}
      </Step>
    );
  } else {
    const { slot, meetingLink } = screen;
    body = (
      <Step mark="booking-step" at={count} pieces={pieces} title={words.booked_title} lead={fill(words.booked_lead, { title })}>
        <When slot={slot} timezone={timezone} to={words.to} />
        <Container layout="horizontal" gap="sm" className="flex-wrap">
          {meetingLink ? <Button size="lg" variant={after_href ? 'secondary' : 'primary'} href={meetingLink}>{words.join}</Button> : null}
          <Button size="lg" variant="secondary" href={calendarLinkOf(title, words.calendar_details, slot, timezone)}>{words.add_to_calendar}</Button>
        </Container>
        {after_href ? (
          <Container layout="vertical" gap="md" width="full" className="border-t border-[var(--border-primary)] pt-6" data-after-booking>
            <Container layout="vertical" gap="xs" width="full">
              <Text as="h2" variant="heading-lg" color="strong">{words.after_title}</Text>
              <Text as="p" variant="body" color="secondary" className="text-pretty">{fill(words.after_lead, { email: startedWith.current || value })}</Text>
            </Container>
            <Container layout="horizontal"><Button size="lg" href={after_href}>{words.after_button}</Button></Container>
          </Container>
        ) : null}
      </Step>
    );
  }
  return (
    <SectionShell paddingY="hero" size="narrow">
      <TextColumn align="center">
        <Container layout="horizontal" justifyContent="center" width="full" className="coss-ui">{body}</Container>
      </TextColumn>
    </SectionShell>
  );
}
