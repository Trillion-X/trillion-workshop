// tools/ui/show/pricing/ContactCard.tsx
//
// PURPOSE
//   The small card beside the price cards for a person whom none of them fits: a heading, a line, a few labelled fields, one
//   button, and a short note under it. A page row names it as `ui/show/pricing/ContactCard.tsx#ContactCard`.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure: no fetch and no window while it renders. The host owns the typed values, the error and whether a send is under way;
//      every change is `onChange(name, value)` and the press is `onSubmit(values)`.
//      A page row that has no callbacks gives `action`: the card is then a plain form (method post) whose fields are
//      named as given here, so the browser posts them itself and nothing runs on the page. `hiddenFields` (name -> value)
//      adds the values the person does not type, such as which form this is. The page that receives the post is the host's.
//   2. Every word (heading, line, labels, button, note) is a prop; none is held here. A field is drawn required only when it is
//      given `required`.
//   3. Built from the shared Form and Button (not the coss kit's, whose `.coss-ui [data-slot=button]` rule makes a button inherit its
//      host's type and so overrides the Button's own size and weight), the licensed Coss Input, and Text; no raw HTML, no inline
//      styling beyond the cards' own type (card-type.ts).
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React from 'react';
import { Input } from '../coss/ui/input.tsx';
import { Button } from '../button/Button.tsx';
import { Form } from '../form/Form.tsx';
import { Text } from '../text/Text.tsx';
import { CARD_FIELD, CARD_FIELD_BOX, CARD_FIELD_TEXT, CARD_FOOT, CARD_HEAD, CARD_LABEL, CARD_NAME, CARD_NAME_COMPACT, CARD_NOTE, CARD_NOTE_COMPACT, cardSurface } from './card-type.ts';
import { Labelled } from '../../../ask-questions-sort-answers-follow-up/show/FormSteps.tsx';

export type ContactField = { name: string; label: string; type?: 'text' | 'email'; required?: boolean; value?: string };

export type ContactCardProps = {
  /** The card draws its own surface (see CARD_FRAME) instead of sitting on the page's card. */
  framed?: boolean;
  /** Smaller type and the full width of its cell, to stand beside compact price cards in a PricingRow. */
  compact?: boolean;
  /** The face of the send button: the strong action (default) or the second choice beside it (secondary). */
  buttonVariant?: 'primary' | 'secondary';
  title: string;
  /** A line under the heading. */
  lead?: string;
  fields: readonly ContactField[];
  button: string;
  /** A short note under the button. */
  note?: string;
  error?: string;
  sending?: boolean;
  /** Where the card posts when its button is pressed; given, the card needs no callback. */
  action?: string;
  /** Values the post carries besides the typed fields: name -> value. */
  hiddenFields?: Readonly<Record<string, string>>;
  onChange?: (name: string, value: string) => void;
  onSubmit?: (values: Record<string, string>) => void;
};

export function View({ framed, compact, buttonVariant = 'primary', title, lead, fields, button, note, error = '', sending = false, action, hiddenFields, onChange, onSubmit }: ContactCardProps) {
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    onSubmit?.(Object.fromEntries(fields.map(field => [field.name, field.value ?? ''])));
  };
  return (
    <Text as="article" className="coss-ui grid gap-4" style={cardSurface({ framed, compact })} data-contact-card>
      <Text as="div" className={CARD_HEAD}><Text as="h3" style={compact ? CARD_NAME_COMPACT : CARD_NAME}>{title}</Text></Text>
      {lead ? <Text as="p" style={compact ? CARD_NOTE_COMPACT : CARD_NOTE}>{lead}</Text> : null}
      <Form {...(action === undefined ? { onSubmit: submit } : { method: 'post', action, hiddenFields })} className="mt-2 grid gap-3">
        {fields.map(field => (
          <Labelled key={field.name} label={field.label} labelStyle={CARD_LABEL} fieldStyle={CARD_FIELD}>
            <Input name={field.name} type={field.type ?? 'text'} required={field.required} size="lg" className={CARD_FIELD_BOX} style={CARD_FIELD_TEXT} {...(action === undefined ? { value: field.value ?? '', onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChange?.(field.name, event.target.value) } : { defaultValue: field.value ?? '' })} />
          </Labelled>
        ))}
        {error === '' ? null : <Text as="p" role="alert" color="error">{error}</Text>}
        <Button type="submit" variant={buttonVariant} size={buttonVariant === 'primary' ? 'lg' : 'md'} fullWidth disabled={sending}>{button}</Button>
      </Form>
      {note ? <Text as="p" style={CARD_FOOT}>{note}</Text> : null}
    </Text>
  );
}

export { View as ContactCard };
