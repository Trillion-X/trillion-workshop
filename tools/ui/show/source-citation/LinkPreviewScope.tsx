'use client';

import React from 'react';
import { Button } from '../button/Button';
import { MarkdownLinkContext, type MarkdownLinkRenderer } from '../markdown-block/MarkdownNodes';
import { SOURCE_CITATION_CSS } from './CitedVideo';
import { ThingLink } from './ThingLink';

const localPath = /^\/(?![\\/])/;

export function localDestination(href: string, origin?: string): boolean {
  if (/[\\\u0000-\u0020]/.test(href)) return false;
  if (localPath.test(href)) return true;
  if (!origin) return false;
  try {
    const url = new URL(href);
    return /^https?:$/.test(url.protocol) && url.origin === origin && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** The same destination reader for markdown on surfaces whose host supplies an answer path. */
export function LinkPreviewScope({ answerPath, origin, children }: {
  answerPath?: string; origin?: string; children: React.ReactNode;
}) {
  if (!answerPath || !localDestination(answerPath)) return children;
  const renderLink: MarkdownLinkRenderer = (link, words, key) => localDestination(link.href, origin)
    ? <ThingLink key={key} href={link.href} label={link.text} answerPath={answerPath}
        trigger={<Button href={link.href} title={link.title ?? undefined} variant="link">{words}</Button>} />
    : undefined;

  return (
    <MarkdownLinkContext.Provider value={renderLink}>
      <style href="workshop-thing-link-card" precedence="default">{SOURCE_CITATION_CSS}</style>
      {children}
    </MarkdownLinkContext.Provider>
  );
}
