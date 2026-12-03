'use client';

import React from 'react';
import { Button } from '../button/Button.tsx';
import { Text } from '../text/Text.tsx';
import { CitedVideoBody, type CitedVideoAnswer } from './CitedVideo.tsx';
import { ThingLinkCard } from './ThingLinkCard.tsx';

type PreviewLink = { label: string; href: string };

export type LinkPreviewAnswer =
  | { kind: string; view: 'video'; video: CitedVideoAnswer }
  | {
      kind: string;
      view: 'summary';
      title: string;
      close: string;
      image?: string;
      description?: string;
      facts?: string[];
      links?: PreviewLink[];
      action?: PreviewLink;
    };

export type ThingLinkProps = {
  href: string;
  label: string;
  answerPath: string;
  passage?: string;
  footnote?: boolean;
  title?: string;
  excerpt?: string;
  trigger?: React.ReactElement<{ children?: React.ReactNode }>;
};

function Summary({ answer }: { answer: Extract<LinkPreviewAnswer, { view: 'summary' }> }) {
  return (
    <>
      {answer.image ? <Text as="span" className="source-citation__still">
        <Text as="img" className="source-citation__thumbnail" src={answer.image} alt="" loading="lazy" />
      </Text> : null}
      <Text as="strong" className="source-citation__title">{answer.title}</Text>
      {answer.description ? <Text as="span" className="source-citation__excerpt">{answer.description}</Text> : null}
      {answer.facts?.map(fact => <Text as="span" key={fact} className="source-citation__label">{fact}</Text>)}
      {answer.links?.length ? <Text as="span" className="source-citation__plans">
        {answer.links.map(link => <Button href={link.href} key={link.href} variant="link">{link.label}</Button>)}
      </Text> : null}
      {answer.action ? <Button href={answer.action.href} variant="primary" size="sm">{answer.action.label}</Button> : null}
    </>
  );
}

/** The host selects a preview by destination. With no matching public row the anchor remains a regular link. */
export function ThingLink({ href, label, answerPath, passage, footnote, title, excerpt, trigger }: ThingLinkProps) {
  const load = async () => {
    const query = new URLSearchParams({ href });
    if (passage) query.set('passage', passage);
    const response = await fetch(`${answerPath}?${query}`, { credentials: 'same-origin', headers: { accept: 'application/json' } });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Link preview request failed: ${response.status}`);
    return await response.json() as LinkPreviewAnswer;
  };

  return (
    <ThingLinkCard key={`${href}:${passage ?? ''}`} href={href} label={label} footnote={footnote}
      title={title} excerpt={excerpt} trigger={trigger} activateOnClick={Boolean(passage)} load={load}
      closeLabel={answer => answer.view === 'video' ? answer.video.words.close : answer.close}
      closeDelay={answer => answer.view === 'video' ? answer.video.close_delay_ms ?? 300 : 300}>
      {answer => answer.view === 'video' ? <CitedVideoBody answer={answer.video} /> : <Summary answer={answer} />}
    </ThingLinkCard>
  );
}
