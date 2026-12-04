// tools/ui/show/pricing/Cart.tsx
//
// PURPOSE
//   The cart a buyer sees after pressing a checkout button and before paying: the lines of what they picked (each it can
//   take out), the choices that change it (an upgrade that swaps a line, an add-on or a second program added beside it), what
//   is due today and what repeats, and ONE confirm button that posts the items to the page that starts the payment. A page
//   row names it as `ui/show/pricing/Cart.tsx#Cart`.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure drawing: which lines, choices and totals there are is the cart reader's
//      (tools/funnels-and-offers/read-data/cart.mjs readACart); this draws what it is given, in the order given.
//   2. No typed words or prices here: every heading, name, price, cadence, label and the words of each button are the page's
//      own, passed in. Nothing branches on a relation or on whether a choice swaps or adds; each choice says its own words.
//   3. Every change is a plain form, no callback: a choice or a removal sends the cart it makes (`items`) to the cart page
//      (`change`, method get), which reads the cart again. The confirm posts the cart's items (cart-fields.ts:
//      items.<n>.offerId, items.<n>.priceOptionId, items.<n>.customerSelectedAmountCents) with the page's own fields (its
//      agreement fields) and the attempt fields PricingCard posts (attempt.ts) to `confirm.action`, method post.
//   4. An empty cart draws its words and no confirm; a cart the page gives no `confirm` (one the checkout refused, its
//      reason in `error`) draws its lines and its choices to change it, and no amount due and no confirm.
//   5. Built from shared parts (Text, Card, Button, Form); no raw interactive HTML, no inline styling.
//
// DESIGN SOURCES (pull-ui-components-from-design-sources order)
//   21st.dev: component 48053 "Checkout Cart" (lines with their remove control beside a live order summary and one place
//   order button), 36084 "Checkout Summary" (the total and what is not yet known said in words, one continue button).
//   Mobbin: screens 5ccc5916-1082-4183-89b7-2fbeb263a867 (Webflow: the plan on the left with "Switch to monthly", the order
//   summary on the right, "Total due today" and the line of what repeats and when above the pay button),
//   6a0a85ab-4e85-41a8-8633-9e0e95dffc28 (Dollar Shave Club: "Upgrade to subscription" under the line, "You may also like" rows
//   each with an Add button, the subtotal and one checkout button).
//   Construct Design: `pay-button` (one confirm pill, the one press that leaves the page), `receipt` (the summary read line by
//   line); taste `press`. No motion is drawn here: the shared Button's press is the press.
//   21st.dev again for the parts: the shared Card, Button and Form already carry these (no new component was taken).
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React from 'react';
import { Button } from '../button/Button.tsx';
import { Card } from '../card/Card.tsx';
import { Form } from '../form/Form.tsx';
import { Text } from '../text/Text.tsx';
import { stampAttempt, withAttemptFields, type PricingAttempt } from './attempt.ts';
import { cartItemFields, type CartFieldItem } from './cart-fields.ts';

/** A change the buyer can make: the words of its button and the cart it makes. */
export type CartChange = { label: string; items: readonly CartFieldItem[] };

/** One line of the cart, in the page's words. `remove` takes it out. */
export type CartLine = { id: string; name: string; option?: string; price: string; cadence?: string; detail?: string; remove?: CartChange };

/** One choice that changes the cart: `label` says why it is shown (the page's words for its relation), `take` makes it. */
export type CartChoice = { id: string; label?: string; name: string; option?: string; price?: string; cadence?: string; detail?: string; take: CartChange };

export type CartProps = {
  heading: string;
  lead?: string;
  linesHeading: string;
  choicesHeading: string;
  /** The words over the amount due today, such as "Due today". */
  dueHeading: string;
  /** The amount due today, as written. */
  due: string;
  /** What repeats and when, as written, such as "Then $298 every month". */
  repeat?: string;
  lines: readonly CartLine[];
  choices: readonly CartChoice[];
  /** What an empty cart says. */
  empty: string;
  /** The cart page a change is sent to (method get); it reads the cart it is sent again. */
  change: string;
  /** The one press that goes to pay: where it posts, its words, the cart's items, and the page's own fields (its agreement). */
  confirm?: { action: string; label: string; items: readonly CartFieldItem[]; hiddenFields?: Readonly<Record<string, string>> };
  /** The fields the confirm carries its attempt in, as PricingCard's (attempt.ts). */
  attempt?: PricingAttempt;
  back?: { label: string; href: string };
  /** Why the cart cannot be paid as it is (the checkout's refusal, in the page's words). */
  error?: string;
  footnote?: string;
};

/** A change as a plain form: the cart it makes, sent to the cart page. */
function Change({ to, change, variant }: { to: string; change: CartChange; variant: 'plain' | 'secondary' }) {
  return (
    <Form method="get" action={to} hiddenFields={cartItemFields(change.items)}>
      <Button type="submit" variant={variant} size="sm" wrap>{change.label}</Button>
    </Form>
  );
}

/** The price of a line or a choice: the amount, then what it is per. */
function Price({ price, cadence }: { price?: string; cadence?: string }) {
  if (!price) return null;
  return (
    <Text as="p" variant="heading-lg" tabular className="text-end">
      {price}
      {cadence ? <Text as="span" color="muted">{cadence}</Text> : null}
    </Text>
  );
}

export function View({ heading, lead, linesHeading, choicesHeading, dueHeading, due, repeat, lines, choices, empty, change, confirm, attempt, back, error, footnote }: CartProps) {
  const headingId = React.useId();
  const linesId = React.useId();
  const choicesId = React.useId();
  const confirmFields = confirm ? withAttemptFields({ ...confirm.hiddenFields, ...cartItemFields(confirm.items) }, attempt) : null;

  return (
    <Text as="section" aria-labelledby={headingId} className="grid gap-6" data-cart>
      <Text as="div" className="grid gap-2">
        <Text as="h1" variant="display" leading="tight" id={headingId}>{heading}</Text>
        {lead ? <Text as="p" color="muted">{lead}</Text> : null}
      </Text>
      {error ? <Text as="p" role="alert" color="error">{error}</Text> : null}
      {lines.length === 0 ? <Text as="p" color="muted">{empty}</Text> : (
        <Text as="div" className={confirm && confirmFields ? 'grid items-start gap-4 md:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]' : 'grid items-start gap-4'}>
          <Card as="section" aria-labelledby={linesId} layout="stack" padding="lg">
            <Text as="h2" variant="heading-xl" id={linesId}>{linesHeading}</Text>
            <Text as="ul" className="m-0 grid list-none gap-4 p-0" role="list">
              {lines.map(line => (
                <Text as="li" key={line.id} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1" data-cart-line={line.id}>
                  <Text as="div" className="grid min-w-0 gap-1">
                    <Text as="h3" variant="heading-lg" className="break-words">{line.name}</Text>
                    {line.option ? <Text as="p" color="muted">{line.option}</Text> : null}
                    {line.detail ? <Text as="p" color="muted">{line.detail}</Text> : null}
                  </Text>
                  <Price price={line.price} cadence={line.cadence} />
                  {line.remove ? <Text as="div" className="col-start-2 justify-self-end"><Change to={change} change={line.remove} variant="plain" /></Text> : null}
                </Text>
              ))}
            </Text>
          </Card>
          {confirm && confirmFields ? (
            <Card as="section" aria-label={dueHeading} layout="stack" padding="lg" data-cart-due>
              <Text as="div" className="flex items-baseline justify-between gap-3">
                <Text as="h2" variant="heading-lg">{dueHeading}</Text>
                <Text as="p" variant="heading-2xl" tabular>{due}</Text>
              </Text>
              {repeat ? <Text as="p" color="muted">{repeat}</Text> : null}
              <Form method="post" action={confirm.action} hiddenFields={confirmFields} onSubmit={attempt ? event => stampAttempt(attempt, event) : undefined}>
                <Button type="submit" variant="primary" size="lg" fullWidth data-cart-confirm>{confirm.label}</Button>
              </Form>
              {footnote ? <Text as="p" variant="caption" color="muted">{footnote}</Text> : null}
            </Card>
          ) : null}
        </Text>
      )}
      {choices.length > 0 ? (
        <Card as="section" aria-labelledby={choicesId} layout="stack" padding="lg" data-cart-choices>
          <Text as="h2" variant="heading-xl" id={choicesId}>{choicesHeading}</Text>
          <Text as="ul" className="m-0 grid list-none p-0" role="list">
            {choices.map(choice => (
              <Text as="li" key={choice.id} className="grid items-center gap-x-4 gap-y-2 border-t border-border py-4 first:border-t-0 first:pt-0 last:pb-0 sm:grid-cols-[minmax(0,1fr)_auto]" data-cart-choice={choice.id}>
                <Text as="div" className="grid min-w-0 gap-1">
                  {choice.label ? <Text as="p" variant="caption" weight="medium" color="muted" data-cart-choice-label>{choice.label}</Text> : null}
                  <Text as="h3" variant="heading-lg">{choice.name}</Text>
                  {choice.option ? <Text as="p" color="muted">{choice.option}</Text> : null}
                  {choice.detail ? <Text as="p" color="muted">{choice.detail}</Text> : null}
                </Text>
                <Text as="div" className="flex flex-nowrap items-center justify-between gap-3 sm:justify-end">
                  <Price price={choice.price} cadence={choice.cadence} />
                  <Change to={change} change={choice.take} variant="secondary" />
                </Text>
              </Text>
            ))}
          </Text>
        </Card>
      ) : null}
      {back ? <Button variant="plain" href={back.href} className="justify-self-start">{back.label}</Button> : null}
    </Text>
  );
}

export { View as Cart };
