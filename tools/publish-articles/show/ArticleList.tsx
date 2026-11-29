// tools/publish-articles/show/ArticleList.tsx
//
// The list of published articles, newest first. Its props are the answer of tool:read-published-articles; the heading, the
// lede and the empty words are the person's own, handed in with it. Pure: nothing is fetched and no window is read.
// A title names content, so it is never a Button: each article is one card (the shared Card given an address), its title a
// heading and its description under it, the whole card the link (ArticleCards, which the article page's "Read next" draws too).
// The card wraps its words inside its column at every width, and a keyboard reaches it with the look's focus ring.
import React from 'react';
import { SectionShell, StatementText, Text, TextColumn } from '../../ui/show/marketing-page/MarketingPagePrimitives.tsx';
import { Card } from '../../ui/show/card/Card.tsx';
import { Text as Words } from '../../ui/show/text/Text.tsx';
import type { ArticleListAnswer, Card as ArticleCard } from '../do-work/articles.ts';

export type ArticleListProps = ArticleListAnswer & { heading: string; lede?: string; empty?: string; base_path?: string };

/** Articles as a list of link cards: each card's title is a heading of `level`, its description under it. */
export function ArticleCards({ articles, base_path, label, level }: { articles: readonly ArticleCard[]; base_path: string; label: string; level: 'h2' | 'h3' }) {
  return (
    <Text as="ul" aria-label={label} className="m-0 grid list-none gap-4 p-0">
      {articles.map(article => (
        <Text as="li" key={article.slug}>
          <Card href={`${base_path}/${encodeURIComponent(article.slug)}`} variant="surface" padding="lg" layout="stack" minWidth="0" interactive className="gap-2 no-underline">
            <Words as={level} variant="heading-lg">{article.title}</Words>
            {article.description ? <Words color="muted">{article.description}</Words> : null}
          </Card>
        </Text>
      ))}
    </Text>
  );
}

export function View({ articles, heading, lede, empty, base_path = '/articles' }: ArticleListProps) {
  const at = heading.lastIndexOf(' ') + 1;
  return (
    <>
      <SectionShell paddingY="hero" size="narrow">
        <TextColumn align="center">
          <Text as="h1"><StatementText align="center" lines={[[{ text: heading.slice(0, at) }, { text: heading.slice(at), solid: true }]]} size="footer" /></Text>
          {lede ? <Text color="muted">{lede}</Text> : null}
        </TextColumn>
      </SectionShell>
      <SectionShell paddingY="default" size="narrow">
        {articles.length ? (
          <ArticleCards articles={articles} base_path={base_path} label={heading} level="h2" />
        ) : <Text color="muted">{empty ?? ''}</Text>}
      </SectionShell>
    </>
  );
}
