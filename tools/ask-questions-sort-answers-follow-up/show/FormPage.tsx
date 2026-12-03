// tools/ask-questions-sort-answers-follow-up/show/FormPage.tsx
//
// PURPOSE
//   A form asked one question at a time, one thing on the screen at a time: what the form is, each question, then the result
//   (the segment the form's rules give and what to do next) and, for a visitor, keeping the answers with their email. A
//   signed-in person answers as themselves and their result is kept as it is shown. The program says what comes next, so the
//   screen draws the step it is given and reports each answer; it asks nothing itself.
//
// NON-NEGOTIABLE INVARIANTS
//   1. View is pure: no fetch, no window and no storage while it renders. The host owns the sitting (which step, the answer
//      being typed, the email, the error, whether a send is under way) and passes it in as props; every press is reported
//      through a callback (onStart, onResume, onChange, onSend, onEmailChange, onKeep).
//   2. Every word is `info.words` (the form's own row), each replacing the plain default of `WORDS` for the words the form's
//      row may not hold yet (Back, the review); the step in view is the host's `screen`; a loading screen draws nothing.
//   3. The step's controls are the shared ones of ./FormSteps.tsx; nothing here writes markup of its own.
//   4. A step says where the person is as one plain line of progress under the progress pieces ("Question 2 of 5"), never as a
//      small label over the heading. The progress is one piece per step (./FormSteps.tsx StepPieces), never one continuous bar:
//      the intro, each question, the review and the result. A piece whose step has been reached takes the person there
//      (`onJump`), forward only as far as `reached`.
//   5. Every question has Back (to the question before, or the intro from the first). After the last question comes the review
//      (./FormSteps.tsx Review): every answer with Edit, and `words.see_result` to go on to the result.
//   6. What a block explains is a shared part, never a grey paragraph: the intro lists its points (`words.intro_count`, with
//      `{count}`, `intro_time`, `intro_saved`, `intro_result`), each an icon beside one line, and a point the row does not give
//      is not drawn; the result's next steps sit on the Timeline's rail, in order, with no number drawn (./FormSteps.tsx Points).
//      The intro's buttons are one group, each as wide as the step: go on (or start), then start again under it.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React from 'react';
import { Container } from '../../ui/show/container/index.ts';
import { Text } from '../../ui/show/text/Text.tsx';
import { Form } from '../../ui/show/form/Form.tsx';
import { Input } from '../../ui/show/coss/ui/input.tsx';
import { Button } from '../../ui/show/coss/ui/button.tsx';
import { SectionShell, TextColumn } from '../../ui/show/marketing-page/MarketingPagePrimitives.tsx';
import { Clock, Flag, ListChecks, Save } from 'lucide-react';
import { AnswerControl, Labelled, Points, Review, Step, StepActions, StepAlert, answered, type Answer, type Next, type Pieces, type Reviewed } from './FormSteps.tsx';

export type Words = Record<string, string | undefined>;
export type PageInfo = { title: string | null; words: Words; questions: number; keep_on: string | null; signed_in: boolean };
export type Result = { segment: { id: string; title: string; meaning: string | null; next_step: string | null } | null; follow_up: { id: string; label: string }[]; kept: boolean; keep_at: string | null };
export type Screen =
  | { kind: 'loading' }
  | { kind: 'closed'; message: string }
  | { kind: 'intro'; resumable: boolean }
  | { kind: 'question'; next: Next }
  | { kind: 'review' }
  | { kind: 'result'; result: Result };

export type FormPageProps = {
  screen: Screen;
  info: PageInfo | null;
  answer?: Answer;
  email?: string;
  error?: string;
  sending?: boolean;
  onStart?: () => void;
  onResume?: () => void;
  onChange?: (value: Answer) => void;
  onSend?: (value: Answer) => void;
  /** Back from the question in view: to the question before it, or the intro. */
  onBack?: () => void;
  /** Every answer given, in the order asked (the review lists them; each question's name is its piece's hover words). */
  answers?: Reviewed[];
  /** The furthest step reached, by the pieces' count (the intro is 0, each question its place, the review after them). */
  reached?: number;
  /** A piece pressed: the step it stands for (invariant 4). */
  onJump?: (step: number) => void;
  /** Edit pressed on a review row: the question it names. */
  onEdit?: (questionId: string) => void;
  /** The review's way on: to the result. */
  onReview?: () => void;
  onEmailChange?: (email: string) => void;
  /** Called with the email when the visitor asks to keep the answers; the host takes them through its sign-in. */
  onKeep?: (email: string) => void;
};

const fill = (words: string | undefined, values: Record<string, unknown>) => (words ?? '').replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ''));

/** The plain words of the parts a form's row may not name yet; any word the row gives replaces its default (invariant 2). */
export const WORDS: Words = {
  back: 'Back', review_title: 'Check your answers', review_lead: 'Change anything that is not right before you see your result.', edit: 'Edit', no_answer: 'Skipped',
  see_result: 'See my result', review_step: 'Your answers', result_step: 'Your result', intro_step: 'Welcome',
};

// A piece's hover words for a question: the start of its words, with no number drawn (the piece is the place; a question with
// no words is named by `words.question_of`, "Question N of M").
const SHORT = 80;
export const stepNameOf = (prompt: string | undefined) => {
  const words = (prompt ?? '').trim();
  return words.length > SHORT ? `${words.slice(0, SHORT - 1).trimEnd()}…` : words;
};

function Body({ screen, info, answer = null, email = '', error = '', sending = false, answers = [], reached = 0, onStart, onResume, onChange, onSend, onEmailChange, onKeep, onBack, onJump, onEdit, onReview }: FormPageProps) {
  if (screen.kind === 'loading') return null;
  if (screen.kind === 'closed') return <Step mark="form-step" at={0} pieces={{ count: 0, names: [], reached: -1 }} title={screen.message} />;
  if (!info) return null;
  const words = { ...WORDS, ...info.words };
  // One piece for the intro, one per question, one for the review and one for the result.
  const count = info.questions + 3;
  const named = new Map(answers.map(({ next }) => [next.position ?? 0, next.prompt]));
  const names = [words.intro_step ?? '', ...Array.from({ length: info.questions }, (_, index) => (named.has(index) ? stepNameOf(named.get(index)) : fill(words.question_of, { number: index + 1, count: info.questions }))), words.review_step ?? '', words.result_step ?? ''];
  const pieces: Pieces = { count, names, reached, onJump };

  if (screen.kind === 'intro') {
    return (
      <Step mark="form-step" at={0} pieces={pieces} title={words.intro_title ?? info.title ?? ''} lead={fill(words.intro_lead, { count: info.questions })}>
        <Points items={[
          { id: 'count', icon: ListChecks, title: fill(words.intro_count, { count: info.questions }) },
          { id: 'time', icon: Clock, title: words.intro_time ?? '' },
          { id: 'saved', icon: Save, title: words.intro_saved ?? '' },
          { id: 'result', icon: Flag, title: words.intro_result ?? '' },
        ]} />
        <Container layout="vertical" gap="sm" width="full" data-intro-actions>
          <Button type="button" size="lg" fullWidth disabled={sending} onClick={() => (screen.resumable ? onResume : onStart)?.()}>{screen.resumable ? words.resume : words.start}</Button>
          {screen.resumable ? <Button type="button" size="lg" variant="secondary" fullWidth disabled={sending} onClick={() => onStart?.()}>{words.start_over}</Button> : null}
        </Container>
        <StepAlert error={error} />
      </Step>
    );
  }

  if (screen.kind === 'question') {
    const { next } = screen;
    const asked = next.question!;
    const required = next.required !== false;
    const place = (next.position ?? 0) + 1;
    const lead = asked.help ?? (asked.multiple ? words.pick_many : undefined);
    const submit = (event: React.FormEvent) => { event.preventDefault(); onSend?.(answer); };
    return (
      <Step mark="form-step" at={place} pieces={pieces} progress={fill(words.question_of, { number: place, count: info.questions })} title={next.prompt ?? ''} lead={lead}>
        <Form onSubmit={submit} className="flex flex-col gap-5">
          <Labelled label={next.prompt ?? words.answer_label ?? ''} labelHidden error={error || undefined}>
            <AnswerControl id={`form-answer-${next.position}`} label={next.prompt ?? ''} asked={asked} required={required} value={answer} onChange={value => onChange?.(value)} textPlaceholder={words.answer_placeholder} about={next.about} />
          </Labelled>
          <StepActions back={{ label: words.back ?? '', onPress: () => onBack?.(), disabled: sending }} skip={required ? undefined : { label: words.skip ?? '', onPress: () => onSend?.(''), disabled: sending }}>
            <Button type="submit" size="lg" loading={sending} disabled={sending || (required && !answered(answer))}>{words.next}</Button>
          </StepActions>
        </Form>
      </Step>
    );
  }

  if (screen.kind === 'review') {
    return (
      <Step mark="form-step" at={count - 2} pieces={pieces} title={words.review_title ?? ''} lead={words.review_lead}>
        <Review answers={answers} words={{ edit: words.edit ?? '', empty: words.no_answer ?? '' }} onEdit={questionId => onEdit?.(questionId)} />
        <StepActions back={{ label: words.back ?? '', onPress: () => onBack?.(), disabled: sending }}>
          <Button type="button" size="lg" loading={sending} disabled={sending} onClick={() => onReview?.()}>{words.see_result}</Button>
        </StepActions>
        <StepAlert error={error} />
      </Step>
    );
  }

  const { result } = screen;
  const steps = [result.segment?.next_step, ...result.follow_up.map(step => step.label)].filter((step): step is string => Boolean(step));
  const keep = (event: React.FormEvent) => { event.preventDefault(); onKeep?.(email.trim()); };
  return (
    <Step mark="form-step" at={count} pieces={pieces} title={result.segment?.title ?? words.result_title ?? ''} lead={result.segment?.meaning ?? undefined}>
      {steps.length ? (
        <Container layout="vertical" gap="sm" width="full">
          <Text as="h2" variant="heading" color="strong">{words.next_steps}</Text>
          <Points connected items={steps.map(step => ({ id: step, title: step }))} />
        </Container>
      ) : null}
      {result.kept ? (
        <Container layout="vertical" gap="md" width="full">
          <Text as="p" variant="body" color="secondary">{words.kept_lead}</Text>
          {result.keep_at ? <Container layout="horizontal"><Button size="lg" href={result.keep_at}>{words.open_kept}</Button></Container> : null}
          <StepAlert error={error} />
        </Container>
      ) : (
        <Form onSubmit={keep} className="flex flex-col gap-5">
          <Container layout="vertical" gap="xs" width="full">
            <Text as="h2" variant="heading-lg" color="strong">{words.keep_title}</Text>
            <Text as="p" variant="body" color="secondary">{words.keep_lead}</Text>
          </Container>
          <Labelled label={words.email_label ?? ''} help={words.email_help} error={error || undefined}>
            <Input id="form-keep-email" name="email" type="email" autoComplete="email" placeholder={words.email_placeholder} required size="lg" className="bg-[var(--bg-primary)]" value={email} onChange={event => onEmailChange?.(event.target.value)} />
          </Labelled>
          <Container layout="horizontal"><Button type="submit" size="lg">{words.keep_button}</Button></Container>
        </Form>
      )}
    </Step>
  );
}

export function View(props: FormPageProps) {
  return (
    <SectionShell paddingY="hero" size="narrow">
      <TextColumn align="center">
        <Container layout="horizontal" justifyContent="center" width="full" className="coss-ui">
          <Body {...props} />
        </Container>
      </TextColumn>
    </SectionShell>
  );
}
