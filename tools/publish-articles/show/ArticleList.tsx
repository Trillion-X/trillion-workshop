// tools/publish-articles/show/ArticleList.tsx
//
// The list of published articles, newest first, in the article's reading column (article-look.ts). Its props are the answer
// of tool:read-published-articles; the heading, the lede and the empty words are the person's own, handed in with it. Pure:
// nothing is fetched and no window is read. A title names content, so it is never a Button: each article is one card (the
// shared Card given an address), its title a heading, its description under it and a line naming its category and date,
// the whole card the link (ArticleCards, which the article page's "Read next" draws too). The card wraps its words inside
// its column at every width, and a keyboard reaches it with the look's focus ring.
import React from 'react';
import { StatementText, Text } from 'trillion-workshop/tools/ui/show/marketing-page/MarketingPagePrimitives.tsx';
import { Card } from 'trillion-workshop/tools/ui/show/card/Card.tsx';
import { Text as Words } from 'trillion-workshop/tools/ui/show/text/Text.tsx';
import type { ArticleListAnswer, Card as ArticleCard } from '../do-work/articles.ts';
import { ARTICLE_LOOK_CSS, ARTICLE_TITLE_STYLE } from './article-look.ts';

export type ArticleListProps = ArticleListAnswer & { heading: string; lede?: string; empty?: string; base_path?: string };

// A published date in words ("December 2, 2026"), read in UTC so the server and the browser draw the same words.
const DATE_WORDS = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'long', timeZone: 'UTC', year: 'numeric' });

/** A published date in words, or '' when there is none or it is not a date. */
export function dateWords(published_at: string | null): string {
  const time = published_at ? Date.parse(published_at) : Number.NaN;
  return Number.isNaN(time) ? '' : DATE_WORDS.format(time);
}

/** Articles as a list of link cards: each card's title is a heading of `level`, its description and its facts under it. */
export function ArticleCards({ articles, base_path, label, level }: { articles: readonly ArticleCard[]; base_path: string; label: string; level: 'h2' | 'h3' }) {
  return (
    <Text as="ul" aria-label={label} className="m-0 grid list-none gap-4 p-0">
      {articles.map(article => {
        const facts = [article.category, dateWords(article.published_at)].filter(Boolean).join(' · ');
        return (
          <Text as="li" key={article.slug}>
            <Card href={`${base_path}/${encodeURIComponent(article.slug)}`} variant="surface" padding="lg" layout="stack" minWidth="0" interactive className="gap-2 no-underline">
              <Words as={level} variant="heading-lg">{article.title}</Words>
              {article.description ? <Words color="muted">{article.description}</Words> : null}
              {facts ? <Text className="article-reading__card-meta">{facts}</Text> : null}
            </Card>
          </Text>
        );
      })}
    </Text>
  );
}

export function View({ articles, heading, lede, empty, base_path = '/articles' }: ArticleListProps) {
  const at = heading.lastIndexOf(' ') + 1;
  return (
    <Text as="div" className="article-reading">
      <style>{ARTICLE_LOOK_CSS}</style>
      <Text as="header" className="article-reading__list-head">
        <Text as="h1" className="article-reading__title">
          <StatementText lines={[[{ text: heading.slice(0, at) }, { text: heading.slice(at), solid: true }]]} size="footer" style={ARTICLE_TITLE_STYLE} />
        </Text>
        {lede ? <Text>{lede}</Text> : null}
      </Text>
      {articles.length ? (
        <ArticleCards articles={articles} base_path={base_path} label={heading} level="h2" />
      ) : <Text color="muted">{empty ?? ''}</Text>}
    </Text>
  );
}
