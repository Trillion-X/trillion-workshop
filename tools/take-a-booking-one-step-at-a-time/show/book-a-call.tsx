// tools/take-a-booking-one-step-at-a-time/show/book-a-call.tsx
//
// PURPOSE
//   This tool's Book a call page module, served at /pages/tool:take-a-booking-one-step-at-a-time/built/book-a-call.mjs and
//   loaded into a host's page by the screens tool's loadScreen (`mount(element, { answer })`). It is the same booking screen a
//   site draws at its own booking address (./BookingPage.tsx: the questions one at a time, the review, the calendar's open
//   times, the confirmation), opened for a person the host has signed in. Their email is the host's, so the booking opens at
//   once: a person whose answers are all held goes straight to picking a time, anyone else starts at the first question they
//   have not answered.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The host's answer names the booking page (`page`), where its step routes answer (`api_base`, the site's own `/target`
//      when left out) and the signed-in person's `email`; the page's title, time zone, length, questions and the site's own
//      booking words come from the site's `book.page` step, read when the page opens, and the answer's `words` go over them.
//      Nothing here holds a page's questions or times.
//   2. The email is never typed here; the site's routes still take a booking in progress up only for the email its sign-in
//      proved.
//   3. Every step after that is BookingPage's own, sent to the same routes as the site's booking address, so a booking made here
//      and one made there are the same booking.
//   4. A read that is still going or failed is drawn by the shared screen-state part, with a way to read again.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import React from 'react';
import { Container } from '../../ui/show/container/index.ts';
import { ErrorBoundary } from '../../ui/show/error-boundary/ErrorBoundary.tsx';
import { mountReactSurface } from '../../ui/show/react-surface-mount/mount-react-surface.tsx';
import { ScreenState } from '../../ui/show/screen-state/index.ts';
import { callStep } from '../../ask-questions-sort-answers-follow-up/show/call-step.ts';
import { View as BookingPage, type BookingPageProps } from './BookingPage.tsx';
import WORDS from '../read-data/book-a-call-words.json' with { type: 'json' };

export type BookACallAnswer = { page?: string; api_base?: string; email?: string | null; words?: Record<string, string> };
type PageRead = Pick<BookingPageProps, 'title' | 'timezone' | 'duration_minutes' | 'questions' | 'words'>;

function BookACall({ answer }: { answer: BookACallAnswer }) {
  const words = { ...WORDS, ...(answer.words ?? {}) };
  const page = answer.page ?? '';
  const base = answer.api_base ?? '/target';
  const [read, setRead] = React.useState<PageRead | null>(null);
  const [failed, setFailed] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  React.useEffect(() => {
    let gone = false;
    setFailed(false);
    callStep<PageRead>(base, `book.page?${new URLSearchParams({ page })}`, words.failed)
      .then(found => { if (!gone) setRead(found); }, () => { if (!gone) setFailed(true); });
    return () => { gone = true; };
  }, [base, page, attempt, words.failed]);

  const body = failed
    ? <ScreenState state={{ status: 'failed', title: words.failed, retry: { label: words.retry, run: () => setAttempt(count => count + 1) } }} />
    : !read
      ? <ScreenState state={{ status: 'loading', label: words.loading }} />
      : <BookingPage {...read} page={page} api_base={base} words={{ ...(read.words ?? {}), ...(answer.words ?? {}) }} email={answer.email ?? null} />;
  return (
    <ErrorBoundary zoneName="book a call">
      <Container layout="vertical" gap="none" width="full" className="py-6 sm:py-10">{body}</Container>
    </ErrorBoundary>
  );
}

/** The page module's one export (the screens tool's loadScreen contract). */
export function mount(element: HTMLElement, { answer = {} }: { answer?: BookACallAnswer } = {}) {
  return mountReactSurface(element, <BookACall answer={answer} />);
}
