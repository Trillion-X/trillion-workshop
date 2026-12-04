// tools/ui/show/marketing-page/Hero.tsx
//
// PURPOSE
//   The top of a marketing page: the page's one h1 and a lead line under it, the words their row marks (*like this*) drawn
//   as the one shared Emphasis (how it looks is the site's look rows), and one call to action with
//   an optional note, and, when the row gives one, the hero's scene under the action: one living subject (a looping video or
//   a picture, LandingMediaCard) across the page's column. A page row's layout names it by file and export (`ui/show/marketing-page/Hero.tsx#Hero`) and gives it
//   these props, so a page and an AI app's screen draw the same hero.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure: no fetch, no window and no state while it renders. Every word is a prop; nothing is held here.
//   2. Built only from this folder's shared parts (SectionShell, TextColumn, StatementText, Text, CtaBlock, LandingMediaCard); no raw HTML, and
//      the only style it sets is the lead's own type (LEAD).
//   3. No call to action is drawn unless both its label and its address are given.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React from 'react';
import { CtaBlock, SectionShell, StatementText, Text, TextColumn, Words } from './MarketingPagePrimitives.tsx';
import { statementLinesOf } from './Heading.tsx';
import { LandingMediaCard, type LandingMediaItem } from './LandingMedia.tsx';

/** The scene's look: .bitfield-hero-scene in MARKETING_PAGE_LAYOUT_CSS. */
const SCENE = { card: 'bitfield-hero-scene', media: 'bitfield-hero-scene__media' } as const;

export type HeroProps = {
  /** The heading; words between asterisks are drawn with emphasis (Emphasis). */
  heading: string;
  /** The line under the heading; its marked words are drawn with emphasis too. */
  lead?: string;
  /** The most the hero's section is wide (px, with its side padding); the narrow section's 1024 when left out. */
  width?: number;
  /** The space above and below the hero: `hero` when left out, `none` for a hero that sits right under the page's header. */
  padding?: 'none' | 'compact' | 'hero';
  /** The one action: its words and where it goes. */
  cta?: { label: string; href: string };
  /** A short line under the action. */
  note?: string;
  /** The hero's scene under the action: one living subject, a video (looping, muted, with its still as `poster`) or a picture. */
  media?: { src: string; alt: string; kind?: 'image' | 'video'; poster?: string };
};

const LEAD = { color: 'rgba(15,23,42,.74)', fontSize: 'clamp(1.12rem,2vw,1.55rem)', fontWeight: 500, lineHeight: 1.45, margin: '18px auto 0', maxWidth: 820 } as const;

export function Hero({ heading, lead, width, padding = 'hero', cta, note, media }: HeroProps) {
  const scene: LandingMediaItem | null = media && media.src !== '' ? { ...media, id: 'hero-scene' } : null;
  return (
    <SectionShell paddingY={padding} size="narrow" style={width ? { maxWidth: width } : undefined}>
      <TextColumn align="center">
        <Text as="h1"><StatementText align="center" size="page" lines={statementLinesOf(heading)} /></Text>
        {lead ? <Text style={LEAD}><Words text={lead} /></Text> : null}
        {cta && cta.label !== '' && cta.href !== '' ? <CtaBlock id="hero-cta" href={cta.href} label={cta.label} note={note} /> : null}
      </TextColumn>
      {scene ? <LandingMediaCard classNames={SCENE} item={scene} /> : null}
    </SectionShell>
  );
}
