// tools/ui/show/pricing/NextOffers.tsx
//
// PURPOSE
//   A short labelled group of next-offer cards: what a buyer is shown after buying, while holding, or on declining (an
//   upgrade, an add-on, a lighter choice). One card per link, each the shared PricingCard, under a heading and an optional
//   line. A page row names it as `ui/show/pricing/NextOffers.tsx#NextOffers`.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure: no fetch, no window, no checkout call. Which links show, and at what moment, is the reader's
//      (tools/funnels-and-offers/read-data/next-offers.mjs); this draws the cards it is given, in the order given.
//   2. No typed words, prices or relations here: the heading, the line and each card's name, price, button and `label` (the
//      relation's words, such as "Upgrade" or "Goes well with") are the page's own, passed in. Nothing branches on the
//      relation; it is only a small label above its card. No links, no group.
//   3. A card is a PricingCard, unchanged: its props are the card's props (a card that posts gives `action` and
//      `hiddenFields`, a link button gives `cta.href`). Cards sit side by side and share a row's bottom edge.
//   4. Built from shared parts (Text, PricingCard); no raw HTML, no inline styling.
//
// DESIGN SOURCES (pull-ui-components-from-design-sources order)
//   21st.dev: component 26895 "Two-Plan Pricing Cards" (side-by-side cards, one lead), 24928 "Choice Cards" (small
//   add-on cards with title, line and price).
//   Mobbin: section 6a0abffe-eccc-4a0a-a086-94d22af2d47e (ClickUp, "Upgrade your way with flexible, optional add-ons": a
//   centred heading over a row of three short cards, each a name, price, line and one button).
//   Construct Design: `plan-cards` (plans in a row, the chosen one marked by a tab on top: the label above each card).
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React from 'react';
import { Text } from '../marketing-page/MarketingPagePrimitives.tsx';
import { PricingCard, type PricingCardProps } from './PricingCard.tsx';

/** One next-offer card: a PricingCard's props, and `label`, the words of why it is shown (from the page's words for its relation). */
export type NextOfferCard = PricingCardProps & { label?: string };

export type NextOffersProps = {
  /** The group's heading, such as "Go further". */
  heading: string;
  /** A line under the heading. */
  lead?: string;
  /** One per link, in the order the reader gave them. */
  cards: readonly NextOfferCard[];
};

export function View({ heading, lead, cards }: NextOffersProps) {
  if (cards.length === 0) return null;
  return (
    <Text as="section" className="grid gap-6" aria-labelledby="next-offers-heading" data-next-offers>
      <Text as="div" className="grid gap-2">
        <Text as="h2" id="next-offers-heading" weight="medium" color="strong">{heading}</Text>
        {lead ? <Text as="p" color="muted">{lead}</Text> : null}
      </Text>
      <Text as="ul" className="m-0 grid list-none items-stretch gap-6 p-0 md:grid-cols-2 lg:grid-cols-3">
        {cards.map(({ label, ...card }) => (
          <Text as="li" key={card.id} className="grid content-start gap-3" data-next-offer={card.id}>
            {label ? <Text as="p" variant="caption" weight="medium" color="muted" data-next-offer-label>{label}</Text> : null}
            <PricingCard framed {...card} />
          </Text>
        ))}
      </Text>
    </Text>
  );
}

export { View as NextOffers };
