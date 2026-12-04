// tools/publish-articles/show/Article.tsx
//
// One published article, laid out to be read (article-look.ts): its title, description and a line naming its category, date
// and reading minutes; its picture; its sections in order (each heading an h2, its paragraphs, lists and quotes); the short
// version in a card; the sources; the articles to read next and the course it points to, all in one column of about 70
// characters. Its props are the answer of tool:read-a-published-article. Pure: nothing is fetched, no window is read, and
// every word is drawn as text, never as markup. A title names content, so it is never a Button: the articles to read next
// are the list's link cards (ArticleList.tsx ArticleCards) and the course is one link card with its title as a heading. A
// source's address can wrap. Links in the words (Inline.tsx) draw the shared link face and can open a preview.
// A source that cites a passage of a video (its `passage`) is a cited video (ui/show/source-citation CitedVideo): its title in
// the sources, and every link to #source-N in the words, opens the video's card from the cited second; what plays there is
// the host's answer at `cited_path`.
import React from 'react';
import { SectionShell, StatementText, Text } from '../../ui/show/marketing-page/MarketingPagePrimitives.tsx';
import { Button } from '../../ui/show/button/Button.tsx';
import type { ArticleAnswer } from '../do-work/articles.ts';
import { Inline } from './Inline.tsx';
import { ArticleCards, dateWords } from './ArticleList.tsx';
import { ARTICLE_LOOK_CSS, ARTICLE_TITLE_STYLE } from './article-look.ts';
import { Card } from '../../ui/show/card/Card.tsx';
import { Text as Words } from '../../ui/show/text/Text.tsx';
import { CitedVideo, SOURCE_CITATION_CSS } from '../../ui/show/source-citation/CitedVideo.tsx';
import { ThingLink } from '../../ui/show/source-citation/ThingLink.tsx';

export type ArticleProps = Omit<ArticleAnswer, 'time_zone'> & {
  time_zone?: string;
  base_path?: string; course_path?: string; not_found?: string; cited_path?: string; link_preview_path?: string;
  course_preview?: { image?: string; price?: string; action?: string };
};

export function View({
  article, base_path = '/articles', course_path = '/courses', not_found = '', cited_path = '/target/cited-video',
  link_preview_path, course_preview, time_zone,
}: ArticleProps) {
  if (!article) return <SectionShell paddingY="hero" size="narrow"><Text color="muted">{not_found}</Text></SectionShell>;
  const cites = new Map(article.sources.filter(source => source.passage).map(source => [source.n, { passage: source.passage!, title: source.title, excerpt: source.excerpt }]));
  const cited = (n: number) => cites.get(n) ?? null;
  const words = (text: string) => <Inline text={text} cited={cited} cited_path={cited_path} link_preview_path={link_preview_path} />;
  const sourceTitle = (source: typeof article.sources[number]) => {
    if (!source.passage) return source.title;
    const href = `#source-${source.n}`;
    if (link_preview_path) return <ThingLink href={href} label={source.title} answerPath={link_preview_path}
      passage={source.passage} title={source.title} excerpt={source.excerpt} />;
    return <CitedVideo href={href} label={source.title} answer_path={cited_path} passage={source.passage}
      title={source.title} excerpt={source.excerpt} />;
  };
  const courseHref = article.course ? `${course_path}/${encodeURIComponent(article.course.slug)}` : null;
  const courseCard = article.course && courseHref ? (
    <Card href={courseHref} variant="surface" padding="none" borderless layout="stack" minWidth="0" interactive className="gap-3 no-underline">
      <Words as="h2" variant="heading-lg">{article.course.title}</Words>
      {course_preview?.image ? <Text as="img" src={course_preview.image} alt="" loading="lazy"
        className="block max-w-full rounded-[var(--radius-card)] object-cover" /> : null}
      {course_preview?.price ? <Text>{course_preview.price}</Text> : null}
    </Card>
  ) : null;
  const date = dateWords(article.published_at, time_zone);
  const facts = [
    article.category ? <Text as="span" key="category">{article.category}</Text> : null,
    date ? <Text as="time" key="date" dateTime={article.published_at}>{date}</Text> : null,
    <Text as="span" key="minutes">{`${article.reading_minutes} min read`}</Text>,
  ].filter(Boolean);
  return (
    <Text as="div" className="article-reading-page">
      <style>{ARTICLE_LOOK_CSS}</style>
      {cites.size || link_preview_path ? <style>{SOURCE_CITATION_CSS}</style> : null}
      <Text as="article" className="article-reading">
        <Text as="header" className="article-reading__head">
          <Text as="h1" className="article-reading__title">
            <StatementText lines={[[{ text: article.title }]]} size="footer" style={ARTICLE_TITLE_STYLE} />
          </Text>
          {article.description ? <Text className="article-reading__dek">{article.description}</Text> : null}
          <Text className="article-reading__meta">
            {facts.map((fact, index) => (
              <React.Fragment key={index}>{index ? <Text as="span" aria-hidden="true">·</Text> : null}{fact}</React.Fragment>
            ))}
          </Text>
        </Text>
        {article.image ? <Text as="figure" className="article-reading__figure"><Text as="img" alt="" src={article.image} /></Text> : null}
        <Text as="div" className="article-reading__body">
          {article.sections.map((section, sectionIndex) => (
            <Text as="section" key={section.heading ?? `intro-${sectionIndex}`}>
              {section.heading ? <Text as="h2">{section.heading}</Text> : null}
              {section.paragraphs.map((paragraph, index) => (
                'items' in paragraph
                  ? <Text as="ul" key={index}>{paragraph.items.map(item => <Text as="li" key={item}>{words(item)}</Text>)}</Text>
                  : 'quote' in paragraph
                    ? <Text as="blockquote" key={index}><Text>{words(paragraph.quote)}</Text></Text>
                    : <Text key={index}>{words(paragraph.text)}</Text>
              ))}
            </Text>
          ))}
          {article.short_version.length ? (
            <Text as="aside" className="article-reading__summary" aria-label="The short version">
              <Text as="h2">The short version</Text>
              <Text as="ul">{article.short_version.map((line, index) => <Text as="li" key={index}>{line.text}</Text>)}</Text>
            </Text>
          ) : null}
          {article.sources.length ? (
            <Text as="section" className="article-reading__sources">
              <Text as="h2">Sources</Text>
              <Text as="ol">
                {article.sources.map(source => (
                  <Text as="li" id={`source-${source.n}`} key={source.n}>
                    <Text as="strong">{sourceTitle(source)}</Text>, {source.label}. {source.excerpt ? `“${source.excerpt}” ` : null}
                    {!source.passage && /^https?:\/\/|^\//i.test(source.href) ? <Button href={source.href} variant="plain" size="xs" wrap className="[overflow-wrap:anywhere]">{source.href}</Button> : null}
                  </Text>
                ))}
              </Text>
            </Text>
          ) : null}
        </Text>
        {article.related.length ? (
          <Text as="nav" aria-label="Other articles">
            <Text as="h2" className="article-reading__label">Read next</Text>
            <ArticleCards articles={article.related} base_path={base_path} label="Other articles" level="h3" link_preview_path={link_preview_path} time_zone={time_zone} />
          </Text>
        ) : null}
        {article.course && courseHref && courseCard ? (
          <Text as="section" className="article-reading__course">
            {article.course_cta ? <Text>{words(article.course_cta)}</Text> : null}
            {link_preview_path
              ? <ThingLink href={courseHref} label={article.course.title} answerPath={link_preview_path} trigger={courseCard} />
              : courseCard}
            {course_preview?.action ? <Button href={courseHref} variant="primary">{course_preview.action}</Button> : null}
          </Text>
        ) : null}
      </Text>
    </Text>
  );
}
