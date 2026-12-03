// tools/ask-questions-sort-answers-follow-up/show/FormSteps.tsx
//
// PURPOSE
//   What every page that asks a form one question at a time shares (the form page, and a booking page that asks its
//   questions the same way): the types of a step, a labelled field, the control a question's type asks for, and whether an
//   answer has anything in it yet, and the progress as one piece per step (./step-pieces.ts). Every part is a shared part (the licensed Coss kit in tools/ui/show/coss and the shared
//   Text); the look is Screen Look's.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure: nothing here fetches or reads the window. The host answers each step and sends each answer; these parts only
//      draw what they are given and report a change through `onChange`.
//   2. The control is the one the question's type declares in data/question-types.json (read-data/step-controls.ts controlFor,
//      the file the server's check reads): picks (one or several, with an optional other), one (a single pick answered as its value),
//      link, number (its step: any number, or whole steps for a rating; bounded by the question's min and max, its placeholder
//      the range when the question gives none), line, long. Nothing here branches on a type's name. A step with no control
//      shows "No control for type <type>." and no box, so an answer the server would refuse is never typed.
//   3. `answered` is the one rule for whether Next may be pressed on a required question.
//   4. `Step` is the one frame of a step on every page asked one step at a time: the pieces, the place ("Question 2 of 5"), the
//      heading and its lead, then what the step asks. The question is the heading; the field's own label is kept for a screen
//      reader only (`Labelled` with `labelHidden`), never drawn as a small word over the box. A pick-several question says so in
//      its lead under the heading, in the page's body size; a pick-one question says nothing (its round marks say it).
//   5. The pieces name their step on hover and focus (the shared Tooltip) and, when the page gives `onJump`, each piece whose
//      step has been reached is pressed to go back to it, or forward again up to the furthest step reached; a piece past it
//      is drawn but takes no press.
//   6. `StepActions` is the one row of a step's buttons, where multi-step forms put them (Zillow, HubSpot, Webflow, 21st's
//      Multi Step Form): Back on the left in the secondary face, the step's own action on the right in the primary face, and a
//      Skip, when the step may be left empty, in the secondary face just before it.
//   7. `Review` lists every answer given, in the order asked: the question, the answer in words (`answerWords`), and an Edit
//      button that goes to that question; under it the page's own way on. It is drawn from the steps the page holds, so every
//      form has it; nothing in it names a form.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React from 'react';
import { Container } from '../../ui/show/container/index.ts';
import { Text } from '../../ui/show/text/Text.tsx';
import { Input } from '../../ui/show/coss/ui/input.tsx';
import { Textarea, FieldPrimitive } from '../../ui/show/coss/ui/textarea.tsx';
import { ChoiceRows, type ChoiceRowsValue } from '../../ui/show/coss/choice-rows.tsx';
import { Button } from '../../ui/show/coss/ui/button.tsx';
import { Tooltip } from '../../ui/show/tooltip/Tooltip.tsx';
import { controlFor, noControlWords } from '../read-data/step-controls.ts';
import { piecesOf, runsOf, type Piece } from './step-pieces.ts';
import { CountryControl, PhoneControl, RegionControl } from './PlaceControls.tsx';
import { countryOf, regionName } from '../read-data/places.ts';
import { Timeline, type TimelineItemView } from '../../ui/show/timeline/Timeline.tsx';
import { FormAlert } from '../../ui/show/form-alert/FormAlert.tsx';
import { Card, CardPanel } from '../../ui/show/coss/ui/card.tsx';

export type Option = { value: string; label: string };
// What the program says a question needs drawn: its type, its options and other option, its words and bounds.
export type Asked = { questionId: string; questionTypeId: string; options?: Option[]; multiple?: boolean; other?: Option; placeholder?: string; help?: string; min?: number; max?: number };
export type Next = { key: string; kind: string; position?: number; prompt?: string; required?: boolean; question?: Asked; about?: Record<string, string> | null };
export type Answer = string | ChoiceRowsValue | null;

// One labelled field: the label above, the control, then its refusal or its help line.
export function Labelled({ label, help, error, labelStyle, fieldStyle, labelHidden = false, children }: { label: string; help?: string; error?: string; /** The label's own type, when the page that draws it sets one. */ labelStyle?: React.CSSProperties; /** The field's own spacing (the room between its label and its box), when the page that draws it sets one. */ fieldStyle?: React.CSSProperties; /** The label is read by a screen reader only: the step's heading already says what is asked (invariant 4). */ labelHidden?: boolean; children: React.ReactNode }) {
  return (
    <FieldPrimitive.Root className="flex w-full flex-col items-start gap-2" invalid={Boolean(error)} style={fieldStyle}>
      <FieldPrimitive.Label className={labelHidden ? 'sr-only' : 'font-medium text-base text-foreground sm:text-sm'} style={labelStyle}>{label}</FieldPrimitive.Label>
      {children}
      {error ? <Text as="p" role="alert" variant="caption" className="text-destructive-foreground text-xs">{error}</Text> : help ? <FieldPrimitive.Description className="text-muted-foreground text-xs">{help}</FieldPrimitive.Description> : null}
    </FieldPrimitive.Root>
  );
}

export type AnswerControlProps = {
  id: string;
  label: string;
  asked: Asked;
  required: boolean;
  value: Answer;
  onChange: (value: Answer) => void;
  /** The placeholder of a text answer when the question gives none. */
  textPlaceholder?: string;
  about?: Record<string, string> | null;
};

// A scale's range as its placeholder ("1–10"), when the question bounds it at both ends.
const rangeOf = (asked: Asked) => (typeof asked.min === 'number' && typeof asked.max === 'number' ? `${asked.min}–${asked.max}` : undefined);

// The control the question's type declares: answers to pick (one or several, Other opening a box), one answer, a link, a number, a
// line or a longer answer, or the words that there is none. Every control is a shared part with the page's field colour.
export function AnswerControl({ id, label, asked, required, value, onChange, textPlaceholder = '', about }: AnswerControlProps) {
  const field = 'bg-[var(--bg-primary)]';
  const text = typeof value === 'string' ? value : '';
  const placeholder = asked.placeholder ?? textPlaceholder;
  const control = controlFor(asked.questionTypeId);
  const none = <Text as="p" role="alert" variant="caption" className="text-destructive-foreground">{noControlWords(asked.questionTypeId)}</Text>;
  if (!control) return none;
  if (control.draw === 'picks') {
    return <ChoiceRows label={label} options={asked.options ?? []} multiple={asked.multiple} other={asked.other} otherPlaceholder={asked.placeholder} value={value && typeof value === 'object' ? value : null} onChange={onChange} />;
  }
  if (control.draw === 'one') return <ChoiceRows label={label} options={asked.options ?? []} value={text ? { picked: [text] } : null} onChange={picked => onChange(picked?.picked[0] ?? '')} />;
  if (control.draw === 'phone') return <PhoneControl id={id} label={label} required={required} placeholder={asked.placeholder} value={text} onChange={onChange} />;
  if (control.draw === 'country') return <CountryControl id={id} label={label} placeholder={asked.placeholder} value={text} onChange={onChange} />;
  if (control.draw === 'region') return <RegionControl id={id} label={label} placeholder={asked.placeholder} value={text} countryId={about?.country} onChange={onChange} />;
  if (control.draw === 'link') return <Input id={id} type="url" inputMode="url" autoComplete="url" placeholder={asked.placeholder ?? 'https://'} required={required} size="lg" className={field} value={text} onChange={event => onChange(event.target.value)} />;
  if (control.draw === 'number') return <Input id={id} type="number" inputMode={control.step === 'any' ? 'decimal' : 'numeric'} step={control.step} min={asked.min} max={asked.max} placeholder={asked.placeholder ?? rangeOf(asked)} required={required} size="lg" className={field} value={text} onChange={event => onChange(event.target.value)} />;
  if (control.draw === 'line') return <Input id={id} placeholder={placeholder} required={required} size="lg" className={field} value={text} onChange={event => onChange(event.target.value)} />;
  if (control.draw === 'long') return <Textarea id={id} placeholder={placeholder} required={required} className={['min-h-32 resize-y', field].join(' ')} value={text} onChange={event => onChange(event.target.value)} />;
  return none;
}

// Whether a question's answer has anything in it yet, so Next waits for a required one.
export function answered(value: Answer): boolean {
  if (value === null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  return value.picked.length > 0;
}

const PIECE_LOOK: Record<Piece, string> = { done: 'bg-foreground', current: 'bg-foreground/45', ahead: 'bg-foreground/12' };

/** What a step is called where it is named on its own (a piece's hover words, a review row): one name per step, in order. */
export type StepName = string;

// The progress of a page asked one step at a time: one piece per step across the full width (past 30 steps, one piece per
// equal run of steps), the steps done solid, the current one half, the rest faint (./step-pieces.ts piecesOf). Each piece says
// what it shows in `data-step-piece`, names its step on hover and focus, and, when the page gives `onJump`, is pressed to go to
// its step while that step has been reached (`reached`, the furthest step reached; invariant 5). The row and each piece may
// shrink to nothing (min-w-0), so it never sets the page wider than the screen; each piece is as tall as a pressable target
// (24px) with its thin bar in the middle.
export function StepPieces({ at, count, label, names = [], reached = -1, onJump }: { at: number; count: number; label: string; names?: StepName[]; reached?: number; onJump?: (step: number) => void }) {
  const runs = runsOf(count);
  return (
    <Container layout="horizontal" gap="xs" width="full" className="min-w-0" role="progressbar" aria-valuemin={0} aria-valuemax={count} aria-valuenow={Math.min(at, count)} aria-label={label}>
      {piecesOf(at, count).map((piece, index) => {
        const run = runs[index] ?? { first: index, last: index };
        const named = run.first === run.last ? names[run.first] : [names[run.first], names[run.last]].filter(Boolean).join(' – ');
        const open = Boolean(onJump) && run.first <= reached && run.first !== at;
        const bar = <Container as="span" gap="none" aria-hidden className={`h-1 w-full rounded-full ${PIECE_LOOK[piece]}`} />;
        const pressable = (
          <Button
            type="button"
            variant="plain"
            data-step-piece={piece}
            aria-label={named || `${run.first + 1}`}
            aria-current={run.first <= at && at <= run.last ? 'step' : undefined}
            aria-disabled={open ? undefined : true}
            className={`h-6 min-h-6 min-w-0 flex-1 border-0 px-0 shadow-none ${open ? '' : 'cursor-default'}`}
            onClick={() => { if (open) onJump?.(run.first); }}
          >
            {bar}
          </Button>
        );
        return named ? <Tooltip key={index} label={named} delayDuration={150}>{pressable}</Tooltip> : <React.Fragment key={index}>{pressable}</React.Fragment>;
      })}
    </Container>
  );
}

// One step of a page asked one step at a time, flat on the page (invariant 4): the pieces, the place, the heading and its lead,
// then what the step asks. A lead of one line is the heading's second line; a lead of several lines (a question's help that lists
// its examples one per line) keeps its first line there and draws the rest as a list in a muted card, never as a grey paragraph.
// `pieces` is the page's whole run of steps: where this step stands (`at`), the names, how far the
// person has reached and where a pressed piece goes.
export type Pieces = { count: number; names: StepName[]; reached: number; onJump?: (step: number) => void };
export function Step({ at, pieces, progress, title, lead, children, mark }: { at: number; pieces: Pieces; progress?: string; title: string; lead?: string; children?: React.ReactNode; /** The data attribute a page's own check finds its step by. */ mark: string }) {
  const [first, ...more] = (lead ?? '').split('\n').map(line => line.trim()).filter(Boolean);
  return (
    <Container as="section" layout="vertical" gap="lg" width="full" className="max-w-xl text-left" {...{ [`data-${mark}`]: '' }}>
      <StepPieces at={at} count={pieces.count} label={progress ?? title} names={pieces.names} reached={pieces.reached} onJump={pieces.onJump} />
      {progress ? <Text as="p" variant="label" color="secondary" data-form-progress>{progress}</Text> : null}
      <Container layout="vertical" gap="sm" width="full">
        <Text as="h1" variant="heading-xl" color="strong" className="leading-tight text-balance">{title}</Text>
        {first ? <Text as="p" variant="body" color="secondary" className="text-pretty">{first}</Text> : null}
      </Container>
      {more.length ? (
        <Card className="w-full bg-muted/60 shadow-none" data-step-lead-more>
          <CardPanel className="p-4">
            <Points items={more.map((line, index) => ({ id: `${index}`, title: line }))} />
          </CardPanel>
        </Card>
      ) : null}
      {children ? <Container layout="vertical" gap="lg" width="full">{children}</Container> : null}
    </Container>
  );
}

// What went wrong on a step, or what the page could not check, as the shared inline alert (an icon and the words in a bordered
// block), never a line of coloured text; nothing when there is nothing to say.
export function StepAlert({ error }: { error: string }) {
  return error ? <FormAlert title={error} /> : null;
}

// Points beside icons, or steps on a rail (the shared ui Timeline): what a welcome lists, what comes after a step. A point whose
// words the page leaves empty is not drawn, and with none the list is not drawn; badges are neutral, so the page's one accent stays on its buttons; order is the
// rail, never a drawn number.
export function Points({ items, connected = false }: { items: TimelineItemView[]; connected?: boolean }) {
  const named = items.filter(item => item.title).map(item => ({ tone: 'neutral' as const, ...item }));
  return named.length ? <Timeline connected={connected} items={named} /> : null;
}

// A step's buttons (invariant 6): Back on the left, then on the right Skip (when given) and the step's own action. A step with
// no way back keeps its action on the right all the same, so the action is in one place on every step.
export function StepActions({ back, skip, children }: { back?: { label: string; onPress: () => void; disabled?: boolean }; skip?: { label: string; onPress: () => void; disabled?: boolean }; /** The step's own action: its primary Button. */ children: React.ReactNode }) {
  return (
    <Container layout="horizontal" justifyContent="between" alignItems="center" gap="sm" width="full" data-step-actions>
      {back ? <Button type="button" size="lg" variant="secondary" disabled={back.disabled} onClick={back.onPress}>{back.label}</Button> : <Container as="span" gap="none" aria-hidden />}
      <Container layout="horizontal" alignItems="center" gap="sm">
        {skip ? <Button type="button" size="lg" variant="secondary" disabled={skip.disabled} onClick={skip.onPress}>{skip.label}</Button> : null}
        {children}
      </Container>
    </Container>
  );
}

// An answer in the words the person picked or typed: the labels of the answers picked (and the words typed for the other
// answer), a single pick's label, or the text as it was given. Nothing given is `empty`.
export function answerWords(asked: Asked | undefined, value: unknown, empty: string): string {
  const labelOf = (picked: string) => (asked?.other && picked === asked.other.value ? null : asked?.options?.find(option => option.value === picked)?.label ?? picked);
  if (value && typeof value === 'object' && Array.isArray((value as ChoiceRowsValue).picked)) {
    const { picked, other } = value as ChoiceRowsValue;
    const words = [...picked.map(labelOf).filter((item): item is string => Boolean(item)), ...(other && other.trim() ? [other.trim()] : [])];
    return words.length ? words.join(', ') : empty;
  }
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string' || value.trim() === '') return empty;
  const draw = asked ? controlFor(asked.questionTypeId)?.draw : undefined;
  if (draw === 'country') return countryOf(value)?.name ?? value;
  if (draw === 'region') return regionName(value);
  return labelOf(value) ?? value;
}

/** One answer the review lists: the question as it was asked and the answer given to it. */
export type Reviewed = { next: Next; value: unknown };

// Every answer given, in the order asked (invariant 7): the question, the answer in words and an Edit button that goes to it.
export function Review({ answers, words, onEdit }: { answers: Reviewed[]; words: { edit: string; empty: string }; onEdit: (questionId: string) => void }) {
  return (
    <Container as="ol" layout="vertical" gap="none" width="full" className="divide-y divide-[var(--border-primary)] border-y border-[var(--border-primary)]" data-review>
      {answers.map(({ next, value }) => (
        <Container as="li" key={next.question?.questionId ?? next.key} layout="horizontal" justifyContent="between" alignItems="start" gap="md" width="full" className="py-4">
          <Container layout="vertical" gap="xs" className="min-w-0 flex-1">
            <Text as="p" variant="body" color="secondary" className="text-pretty">{next.prompt ?? ''}</Text>
            <Text as="p" variant="body" color="strong" weight="medium" className="text-pretty break-words">{answerWords(next.question, value, words.empty)}</Text>
          </Container>
          <Button type="button" size="sm" variant="secondary" aria-label={`${words.edit}: ${next.prompt ?? ''}`} onClick={() => onEdit(next.question?.questionId ?? next.key)}>{words.edit}</Button>
        </Container>
      ))}
    </Container>
  );
}
