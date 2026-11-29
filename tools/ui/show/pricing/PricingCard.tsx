// tools/ui/show/pricing/PricingCard.tsx
//
// PURPOSE
//   One price card as a landing page shows it: the plan's name and price, a line about how the price works, an optional slot
//   for the amount the buyer picks, the groups of what is included (each a tick, a line and a strip of pictures), and one
//   Checkout button. A page row names it as `ui/show/pricing/PricingCard.tsx#PricingCard`.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure: no fetch, no window and no checkout call while it renders. The press is the host's: `onCheckout` is called when
//      the button is pressed, or the button is a link when `cta.href` is given. A page that owns the amount the buyer picks
//      passes it as `price` and its picker as `amounts`.
//   2. Nothing about payment is decided here: the words of the button, the price and its cadence are the offer's own, passed in.
//      A page row that has no callbacks gives `action` instead: the card is then one plain form (method post) and the
//      Checkout button submits it with `hiddenFields` (name -> value, such as which plan) and whatever fields `amounts`
//      draws. The page that receives the post is the host's.
//      A plan whose buyer may pay more than its price gives `more` (plain words and amounts, below): the card says what the
//      price starts at, and a button opens the amounts to pick from; the one picked replaces the price shown, the `{price}` in
//      the button's words and the form's `field` (the amount the post carries), and the post carries nothing else new.
//      An offer sold at more than one price (each month, or once for life) gives `plans`: a choice at the top of the card
//      (the shared SegmentedControl), one choice per price. The chosen plan's price, cadence, note, button words, posted
//      fields and `more` are the card's while it is chosen; the card's own are used when there are no plans. Changing the
//      plan clears an amount picked for the plan before.
//   3. A feature's pictures are the shared ShowcaseStrip's; a feature with none draws its line alone.
//   4. Built from shared parts (Text, Container, Button, SegmentedControl, ShowcaseStrip); no raw HTML, no inline styling.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React, { useState } from 'react';
import { Check } from 'lucide-react';
import { Button } from '../button/Button.tsx';
import { Input } from '../coss/ui/input.tsx';
import { Container } from '../container/index.ts';
import { Form } from '../form/Form.tsx';
import { SegmentedControl } from '../segmented-control/SegmentedControl.tsx';
import { ShowcaseStrip, Text } from '../marketing-page/MarketingPagePrimitives.tsx';
import { CARD_CADENCE, CARD_FEATURE, CARD_FIELD_BOX, CARD_FIELD_TEXT, CARD_FRAME, CARD_HEAD, CARD_LINE, CARD_NAME, CARD_NOTE, CARD_PRICE, centsOf } from './card-type.ts';

export type PricingFeature = {
  id: string;
  label: string;
  /** Pictures under the line: each {id, src, kind?, label?, detail?}. */
  showcase?: readonly { id: string; src?: string; kind?: 'image' | 'video'; label?: string; detail?: string }[];
};

/** What a buyer who may pay more sees: a line, a button that opens the amounts, and the amounts (cents) to pick from. */
export type PricingMore = {
  /** The line above the button, e.g. what the price starts at. */
  line?: string;
  toggle: string;
  hide?: string;
  legend?: string;
  /** The form field the amount in cents is posted in (it replaces the same name in `hiddenFields`). */
  field: string;
  options: readonly { cents: number; label: string }[];
  /** One more choice: an amount the buyer types, at least `min_cents`. Its words are the row's: the label of the box and what
   *  is said of an amount under the least (`too_low`, `{min}` is filled in). `currency` (ISO code) draws the amount; USD when left out. */
  custom?: { label: string; min_cents: number; too_low?: string; currency?: string };
};

const moneyOf = (cents: number, currency = 'USD') => new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: cents % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 }).format(cents / 100);

/** One price of the offer the buyer may choose (see invariant 2): the words of its choice, and what the card shows and posts
 *  while it is chosen. A field the plan leaves out is not drawn (the button's words fall back to the card's `cta`). */
export type PricingPlan = {
  id: string;
  /** The words of its choice, such as "Monthly" or "Lifetime". */
  label: string;
  price: string;
  cadence?: string;
  note?: string;
  cta?: { label: string; href?: string };
  hiddenFields?: Readonly<Record<string, string>>;
  more?: PricingMore;
};

/** The prices a buyer chooses between, the first chosen at the start; `label` names the choice for a screen reader. */
export type PricingPlans = { label: string; options: readonly PricingPlan[] };

/** A post that names one checkout attempt: the form carries an id and the time the buyer pressed Checkout, made when it is
 *  submitted (a new pair for every press), in these fields, and, when `origin_field` is named, this page's origin. */
export type PricingAttempt = { id_field: string; started_field: string; /** The field that carries this page's origin (location.origin) when the receiving page asks for where to send the buyer back. */ origin_field?: string };

export type PricingCardProps = {
  /** The card draws its own surface (see CARD_FRAME) instead of sitting on the page's card. */
  framed?: boolean;
  /** The fields the post carries its attempt in (see PricingAttempt); none when the page that receives the post asks for none. */
  attempt?: PricingAttempt;
  /** The amounts a buyer may pay instead of the price shown (see invariant 1). */
  more?: PricingMore;
  /** The prices the buyer chooses between (see invariant 2); none draws the card's one price. */
  plans?: PricingPlans;
  id: string;
  name: string;
  /** The price as written, such as "$99"; none draws no price (a card that books a call). */
  price?: string;
  /** What the price is per, such as "/month". */
  cadence?: string;
  /** A line about how the price works. */
  note?: string;
  /** A slot the host draws between the note and the features (the amount picker). */
  amounts?: React.ReactNode;
  features?: readonly PricingFeature[];
  cta: { label: string; href?: string };
  onCheckout?: () => void;
  /** Where the card posts when the button is pressed; the card is then a plain form and needs no callback. */
  action?: string;
  /** Values the post carries besides those typed into `amounts`: name -> value. */
  hiddenFields?: Readonly<Record<string, string>>;
  /** True while the checkout is opening. */
  pending?: boolean;
  /** Why a press did nothing. */
  error?: string;
  footnote?: string;
  /** Draw the Checkout button again under the features, as a long card does. */
  repeatCta?: boolean;
};

/** Every action button in the card (Checkout, the toggle that opens the amounts) spans the card's full width at one height. */
const ACTION = { size: 'lg', fullWidth: true } as const;

function Cta({ cta, onCheckout, pending, posts }: Pick<PricingCardProps, 'cta' | 'onCheckout' | 'pending'> & { posts: boolean }) {
  return (
    <Button variant="primary" {...ACTION} href={cta.href} disabled={pending} type={posts && !cta.href ? 'submit' : undefined} onClick={cta.href || posts ? undefined : onCheckout} data-pricing-cta>
      {cta.label}
    </Button>
  );
}

export function View(props: PricingCardProps) {
  const { id, name, amounts, features = [], onCheckout, action, pending, error, footnote, attempt, framed, plans, repeatCta = features.length > 2 } = props;
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<{ cents: number; label: string } | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [planId, setPlanId] = useState(plans?.options[0]?.id ?? null);
  const plan = plans?.options.find(option => option.id === planId) ?? null;
  const { price: given, cadence, note, hiddenFields: fields, more } = plan ?? props;
  const ctaGiven = plan?.cta ?? props.cta;
  const choosePlan = (value: string) => { setPlanId(value); setOpen(false); setPicked(null); setTyped(null); };
  const typedCents = typed === null ? null : centsOf(typed);
  const tooLow = typed !== null && typed.trim() !== '' && more?.custom !== undefined && (typedCents === null || typedCents < more.custom.min_cents);
  const posts = action !== undefined;
  const price = picked?.label ?? given;
  const cta = { ...ctaGiven, label: ctaGiven.label.replace('{price}', picked?.label ?? given ?? '') };
  const blocked = typed !== null && picked === null;
  const chosen = more && picked ? { ...fields, [more.field]: String(picked.cents) } : fields;
  const hiddenFields = attempt ? { ...chosen, [attempt.id_field]: '', [attempt.started_field]: '', ...(attempt.origin_field ? { [attempt.origin_field]: '' } : {}) } : chosen;
  // The attempt is made as the form is submitted, so every press is its own: an id of letters, digits and dashes, and the time.
  const stamp = (event: React.FormEvent<HTMLFormElement>) => {
    if (!attempt) return;
    const form = event.currentTarget.elements;
    const id = form.namedItem(attempt.id_field) as HTMLInputElement | null;
    const started = form.namedItem(attempt.started_field) as HTMLInputElement | null;
    if (id) id.value = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `attempt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    if (started) started.value = new Date().toISOString();
    const origin = attempt.origin_field ? (form.namedItem(attempt.origin_field) as HTMLInputElement | null) : null;
    if (origin) origin.value = window.location.origin;
  };
  const body = (
    <>
      <Text as="div" className={CARD_HEAD}>
        <Text as="h3" style={CARD_NAME}>{name}</Text>
        {plans && plan ? (
          <SegmentedControl ariaLabel={plans.label} value={plan.id} onValueChange={choosePlan} className="justify-self-start" items={plans.options.map(option => ({ id: option.id, label: option.label }))} />
        ) : null}
        {price ? (
          <Text as="p" style={CARD_PRICE}>
            {price}
            {cadence ? <Text as="span" style={CARD_CADENCE}>{cadence}</Text> : null}
          </Text>
        ) : null}
      </Text>
      {note ? <Text as="p" style={CARD_NOTE}>{note}</Text> : null}
      {amounts ?? null}
      <Text as="div" className="grid gap-3" data-pricing-buy>
        {more ? (
          <>
            {more.line ? <Text as="p" style={CARD_LINE} data-pricing-more>{more.line}</Text> : null}
            <Button type="button" variant="secondary" {...ACTION} aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? more.hide ?? more.toggle : more.toggle}</Button>
            {open ? (
              <Container layout="vertical" gap="sm" width="full" role="group" aria-label={more.legend}>
                {more.legend ? <Text as="p" weight="medium" color="strong">{more.legend}</Text> : null}
                <Container layout="horizontal" gap="sm" className="flex-wrap">
                  {more.options.map(option => (
                    <Button key={option.cents} type="button" variant="secondary" size="md" aria-pressed={picked?.cents === option.cents} onClick={() => { setTyped(null); setPicked(option); }}>
                      {`${typed === null && picked?.cents === option.cents ? '✓ ' : ''}${option.label}`}
                    </Button>
                  ))}
                </Container>
                {more.custom ? (
                  <Container layout="vertical" gap="xs" width="full">
                    <Text as="label" weight="medium" color="strong">{more.custom.label}</Text>
                    <Input type="text" inputMode="decimal" autoComplete="off" size="lg" className={CARD_FIELD_BOX} style={CARD_FIELD_TEXT} aria-label={more.custom.label} aria-invalid={tooLow} value={typed ?? ''} placeholder={moneyOf(more.custom.min_cents, more.custom.currency)}
                      onChange={event => {
                        const text = event.target.value;
                        setTyped(text);
                        const cents = centsOf(text);
                        setPicked(cents !== null && cents >= (more.custom?.min_cents ?? 0) ? { cents, label: moneyOf(cents, more.custom?.currency) } : null);
                      }} />
                    {tooLow ? <Text as="p" role="alert" color="error">{(more.custom.too_low ?? '').replace('{min}', moneyOf(more.custom.min_cents, more.custom.currency))}</Text> : null}
                  </Container>
                ) : null}
              </Container>
            ) : null}
          </>
        ) : null}
        <Cta cta={cta} onCheckout={onCheckout} pending={pending || blocked} posts={posts} />
      </Text>
      {error ? <Text as="p" role="alert" color="error">{error}</Text> : null}
      {features.length === 0 ? null : (
        <Text as="ul" className="m-0 grid list-none gap-0 p-0" aria-label={`${name} includes`}>
          {features.map(feature => (
            <Text as="li" key={feature.id} className="grid gap-[14px] border-t border-[rgba(15,23,42,.09)] py-[18px] first:border-t-0 first:pt-1" data-feature={feature.id}>
              <Text as="p" style={CARD_FEATURE} className="flex items-start gap-3"><Text as="span" aria-hidden="true" className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-[#0f172a] text-white"><Check size={14} strokeWidth={3} /></Text>{feature.label}</Text>
              {feature.showcase?.length ? <ShowcaseStrip ariaLabel={`${feature.label} showcase`} items={feature.showcase} /> : null}
            </Text>
          ))}
        </Text>
      )}
      {repeatCta ? <Cta cta={cta} onCheckout={onCheckout} pending={pending || blocked} posts={posts} /> : null}
      {footnote ? <Text as="p" variant="caption" color="muted">{footnote}</Text> : null}
    </>
  );
  return (
    <Text as="article" className="grid gap-4" style={framed ? CARD_FRAME : undefined} data-offer-card={id}>
      {posts ? <Form method="post" action={action} hiddenFields={hiddenFields} onSubmit={attempt ? stamp : undefined} className="grid gap-4">{body}</Form> : body}
    </Text>
  );
}

export { View as PricingCard };
