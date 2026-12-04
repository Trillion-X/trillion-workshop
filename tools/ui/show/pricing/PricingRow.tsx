// tools/ui/show/pricing/PricingRow.tsx
//
// PURPOSE
//   The pricing section's cards in ONE row: a price card per offer, the bundle's highlighted card, and the card that books a
//   call, side by side on a wide screen and stacked on a phone. `columns` is how many sit across a desktop (2 to 5); in between
//   they go two across, and at phone width one. A page row names it as `ui/show/pricing/PricingRow.tsx#PricingRow`.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure layout: it draws the cards it is given, in the order given, and owns no word, price or card. A card is a PricingCard
//      or ContactCard the page set `compact` so it reads at about 240 px (five across 1440 px).
//   2. The column count is a prop; the classes are whole literals per count (so the stylesheet sees them), never built from the number.
//   3. Cards share a row's top and bottom edge; room above the row holds a highlighted card's badge, which sits on its top edge.
//   4. Built from shared parts (Container, Text); no raw HTML, no inline styling.
//
// DESIGN SOURCES
//   Mobbin: sections 623b2b4a-9071-4717-ae9b-8ea2494df43f (Dovetail: five plan cards in one row), d4ee35d5-a643-491f-b4a4-6814416ca90d
//   (Sprout Social: four across, the lead card raised). 21st.dev: 26895 (cards side by side). Construct Design: `plan-cards`.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React from 'react';
import { Container } from '../container/index.ts';
import { Text } from '../marketing-page/MarketingPagePrimitives.tsx';

export type PricingRowColumns = 2 | 3 | 4 | 5;

const COLUMNS: Record<PricingRowColumns, string> = {
  2: 'grid-cols-1 sm:grid-cols-2',
  3: 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-3',
  4: 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-4',
  5: 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-5',
};

export type PricingRowProps = {
  /** How many cards sit across a desktop. */
  columns: PricingRowColumns;
  /** One per card, in order; `id` keys the cell. */
  cards: readonly { id: string; node: React.ReactNode }[];
};

export function View({ columns, cards }: PricingRowProps) {
  if (cards.length === 0) return null;
  return (
    <Container as="ul" layout="grid" gap="md" className={`m-0 list-none items-stretch p-0 pt-4 ${COLUMNS[columns]}`} data-pricing-row={columns}>
      {cards.map(card => (
        <Text as="li" key={card.id} className="grid min-w-0" data-pricing-row-cell={card.id}>{card.node}</Text>
      ))}
    </Container>
  );
}

export { View as PricingRow };
