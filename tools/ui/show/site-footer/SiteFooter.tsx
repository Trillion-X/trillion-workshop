//
// The site's footer for a page drawn in React. It reads the footer DATA through the same `siteFooterEntries` the
// server-sent pages use (`footerHtml` in `../document-page/document-page-html.mjs`), draws the same elements with the same
// `site-footer__*` classes, and wears the same `SITE_FOOTER_CSS`, so a landing page and an article page show one footer.
// Every element is the shared Text part; every word is the DATA's. See site-footer-look.mjs for the DATA's shape and the
// invariants.

import React from 'react';
import { Text } from '../text/Text.tsx';
import { SITE_FOOTER_CSS, siteFooterEntries } from './site-footer-look.mjs';

export interface SiteFooterProps {
  /** The footer DATA: { label, brand, lines, signup, links, columns, legal }. */
  readonly footer: unknown;
}

type Link = ReturnType<typeof siteFooterEntries>['columns'][number]['links'][number];

function FooterLink({ link }: { link: Link }) {
  return link.href ? <Text as="a" variant={null} className="site-footer__link" href={link.href}>{link.label}</Text> : <>{link.label}</>;
}

function Links({ links, className }: { links: readonly Link[]; className: string }) {
  return <Text as="ul" variant={null} className={className}>{links.map((link, index) => <Text as="li" variant={null} key={index}><FooterLink link={link} /></Text>)}</Text>;
}

export function SiteFooter({ footer }: SiteFooterProps) {
  const { label, brand, lines, signup, columns, legal } = siteFooterEntries(footer);
  if (!brand && !lines.length && !signup && !columns.length && !legal) return null;
  const hasBrandBlock = brand !== null || lines.length > 0 || signup !== null;
  return (
    <>
      <Text as="style" variant={null}>{SITE_FOOTER_CSS}</Text>
      <Text as="footer" variant={null} className="site-footer" data-site-footer="">
        {hasBrandBlock || columns.length ? (
          <Text as="div" variant={null} className="site-footer__inner">
            {hasBrandBlock ? (
              <Text as="div" variant={null} className="site-footer__brand">
                {brand ? (
                  <Text as="a" variant={null} className="site-footer__brand-link" href={brand.href}>
                    {brand.image ? <Text as="img" variant={null} className="site-footer__mark" src={brand.image} alt={brand.name} width={brand.width} height={brand.height} /> : brand.name}
                  </Text>
                ) : null}
                {lines.map((line, index) => <Text as="p" variant={null} className="site-footer__line" key={index}>{line}</Text>)}
                {signup ? (
                  <Text as="p" variant={null} className="site-footer__signup">
                    {signup.line ? <Text as="span" variant={null} className="site-footer__signup-line">{signup.line}</Text> : null}
                    <Text as="a" variant={null} className="site-footer__cta" href={signup.href}>{signup.label}</Text>
                  </Text>
                ) : null}
              </Text>
            ) : null}
            {columns.length ? (
              <Text as="nav" variant={null} className="site-footer__columns" aria-label={label}>
                {columns.map((column, index) => (
                  <Text as="div" variant={null} className="site-footer__column" key={index}>
                    {column.heading ? <Text as="p" variant={null} className="site-footer__heading">{column.heading}</Text> : null}
                    <Links links={column.links} className="site-footer__list" />
                  </Text>
                ))}
              </Text>
            ) : null}
          </Text>
        ) : null}
        {legal ? (
          <Text as="div" variant={null} className="site-footer__bar">
            <Text as="div" variant={null} className="site-footer__bar-inner">
              {legal.text ? <Text as="p" variant={null} className="site-footer__legal-text">{legal.text}</Text> : null}
              {legal.links.length ? <Links links={legal.links} className="site-footer__legal-links" /> : null}
            </Text>
          </Text>
        ) : null}
      </Text>
    </>
  );
}
