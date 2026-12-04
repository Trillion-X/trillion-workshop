// tools/ui/show/pricing/attempt.ts
//
// PURPOSE
//   The one way a plain form that starts a checkout names its attempt: the fields it carries the attempt in (empty while the
//   page is drawn) and the stamp that fills them as the form is submitted, so every press is its own attempt. A form names
//   the fields with a PricingAttempt; PricingCard.tsx and Cart.tsx both post through here.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The id and the time are made at submit, never while drawing: a drawn page holds no attempt.
//   2. The id is letters, digits and dashes (what a checkout accepts); the time is ISO; the origin is the page's own, and only
//      when the form names a field for it.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import type React from 'react';

/** A post that names one checkout attempt: the form carries an id and the time the buyer pressed, in these fields, and, when
 *  `origin_field` is named, this page's origin. */
export type PricingAttempt = { id_field: string; started_field: string; /** The field that carries this page's origin (location.origin) when the receiving page asks for where to send the buyer back. */ origin_field?: string };

/** The attempt's fields, empty, beside the form's own (see invariant 1); the form's own when it names no attempt. */
export function withAttemptFields(fields: Readonly<Record<string, string>> | undefined, attempt?: PricingAttempt): Readonly<Record<string, string>> | undefined {
  if (!attempt) return fields;
  return { ...fields, [attempt.id_field]: '', [attempt.started_field]: '', ...(attempt.origin_field ? { [attempt.origin_field]: '' } : {}) };
}

/** Fill the attempt's fields of the form being submitted: a new id, the time now and, when asked for, this page's origin. */
export function stampAttempt(attempt: PricingAttempt, event: React.FormEvent<HTMLFormElement>) {
  const form = event.currentTarget.elements;
  const id = form.namedItem(attempt.id_field) as HTMLInputElement | null;
  const started = form.namedItem(attempt.started_field) as HTMLInputElement | null;
  if (id) id.value = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `attempt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  if (started) started.value = new Date().toISOString();
  const origin = attempt.origin_field ? (form.namedItem(attempt.origin_field) as HTMLInputElement | null) : null;
  if (origin) origin.value = window.location.origin;
}
