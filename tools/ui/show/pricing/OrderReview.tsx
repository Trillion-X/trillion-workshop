// Review a prepared order. The host owns prices, edit addresses, and the confirmation action.
import React from 'react';
import { Button } from '../button/Button.tsx';
import { Card } from '../card/Card.tsx';
import { Form } from '../form/Form.tsx';
import { Text } from '../text/Text.tsx';

type Link = { label: string; href: string };
export type OrderLine = { id: string; name: string; detail?: string; price: string; change?: Link };
export type OrderChoice = { id: string; name: string; detail?: string; price?: string; action: Link };
export type OrderReviewProps = {
  heading: string;
  itemsHeading: string;
  choicesHeading: string;
  dueHeading: string;
  due: string;
  repeat?: string;
  lines: readonly OrderLine[];
  choices: readonly OrderChoice[];
  back: Link;
  empty: string;
  confirm: { action: string; label: string; fields: Readonly<Record<string, string>> };
  error?: string;
};

/** Show the selected lines and total. The one confirmation form can start checkout. */
export function View({ heading, itemsHeading, choicesHeading, dueHeading, due, repeat, lines, choices, back, empty, confirm, error }: OrderReviewProps) {
  const headingId = React.useId();
  const itemsId = React.useId();
  const choicesId = React.useId();

  return (
    <Text as="section" aria-labelledby={headingId} className="grid gap-6" data-order-review>
      <Text as="h1" variant="display" leading="tight" id={headingId}>{heading}</Text>
      {error ? <Text as="p" role="alert" color="error">{error}</Text> : null}
      {lines.length === 0 ? <Text as="p" color="muted">{empty}</Text> : (
        <Text as="div" className="grid items-start gap-4 md:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
          <Card as="section" aria-labelledby={itemsId} layout="stack" padding="lg">
            <Text as="h2" variant="heading-xl" id={itemsId}>{itemsHeading}</Text>
            <Text as="ul" className="m-0 grid list-none gap-4 p-0" role="list">
              {lines.map(line => (
                <Text as="li" key={line.id} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1" data-order-line={line.id}>
                  <Text as="h3" variant="heading-lg">{line.name}</Text>
                  <Text as="p" variant="heading-lg" tabular>{line.price}</Text>
                  {line.detail ? <Text as="p" color="muted">{line.detail}</Text> : null}
                  {line.change ? <Button variant="plain" size="sm" href={line.change.href} className="col-start-2 text-end">{line.change.label}</Button> : null}
                </Text>
              ))}
            </Text>
          </Card>
          <Card as="section" aria-label={dueHeading} layout="stack" padding="lg">
            <Text as="div" className="flex items-baseline justify-between gap-3">
              <Text as="h2" variant="heading-lg">{dueHeading}</Text>
              <Text as="p" variant="heading-2xl" tabular>{due}</Text>
            </Text>
            {repeat ? <Text as="p" color="muted">{repeat}</Text> : null}
            <Form method="post" action={confirm.action} hiddenFields={confirm.fields}>
              <Button type="submit" variant="primary" size="lg" fullWidth>{confirm.label}</Button>
            </Form>
          </Card>
        </Text>
      )}
      {choices.length > 0 ? (
        <Text as="section" aria-labelledby={choicesId} className="grid gap-3">
          <Text as="h2" variant="heading-xl" id={choicesId}>{choicesHeading}</Text>
          <Text as="ul" className="m-0 grid list-none gap-3 p-0" role="list">
            {choices.map(choice => (
              <Text as="li" key={choice.id}>
                <Card variant="outline" padding="lg" className="grid items-center gap-3 sm:grid-cols-[minmax(0,1fr)_auto]" data-order-choice={choice.id}>
                  <Text as="div" className="grid gap-1">
                    <Text as="h3" variant="heading-lg">{choice.name}</Text>
                    {choice.detail ? <Text as="p" color="muted">{choice.detail}</Text> : null}
                  </Text>
                  <Text as="div" className="flex flex-wrap items-baseline gap-3">
                    {choice.price ? <Text as="p" variant="heading" tabular>{choice.price}</Text> : null}
                    <Button variant="secondary" size="md" href={choice.action.href} wrap>{choice.action.label}</Button>
                  </Text>
                </Card>
              </Text>
            ))}
          </Text>
        </Text>
      ) : null}
      <Button variant="plain" href={back.href} className="justify-self-start">{back.label}</Button>
    </Text>
  );
}

export { View as OrderReview };
