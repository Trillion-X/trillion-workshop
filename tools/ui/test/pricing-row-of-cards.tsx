// A test entry: the pricing row drawn from plain JSON, each card a PricingCard (or the contact card when it has `fields`), compact.
import React from 'react';
import { PricingRow, type PricingRowColumns } from '../show/pricing/PricingRow.tsx';
import { PricingCard, type PricingCardProps } from '../show/pricing/PricingCard.tsx';
import { ContactCard, type ContactCardProps } from '../show/pricing/ContactCard.tsx';

type Card = (PricingCardProps | (ContactCardProps & { id: string }));
export function View({ columns, cards }: { columns: PricingRowColumns; cards: Card[] }) {
  return <PricingRow columns={columns} cards={cards.map(card => ({ id: card.id, node: 'fields' in card ? <ContactCard framed compact {...card} /> : <PricingCard framed compact {...card} /> }))} />;
}
