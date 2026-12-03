import React from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '../button/Button';
import { Text } from '../text/Text';
import { SOURCE_CITATION_CSS } from './CitedVideo';
import { localDestination } from './LinkPreviewScope';
import { ThingLink } from './ThingLink';

const EMPHASIS: Readonly<Record<string, React.ElementType>> = {
  STRONG: 'strong', EM: 'em', DEL: 'del', CODE: 'code', SUP: 'sup',
};

/** The server's escaped words, including the normal inline markdown emphasis inside a link. */
function wordsIn(node: Element): React.ReactNode[] {
  return Array.from(node.childNodes).map((child, index) => {
    if (!(child instanceof Element)) return child.textContent;
    const as = EMPHASIS[child.tagName];
    return as ? <Text key={index} as={as}>{wordsIn(child)}</Text> : child.textContent;
  });
}

/** Apply the same React card to server-rendered document anchors. Each keeps its original href as fallback. */
export function mountDocumentLinkPreviews(page: Document, answerPath: string): number {
  if (!localDestination(answerPath) || !page.location) return 0;
  let mounted = 0;
  const selector = 'main a.doc-link[href], main a.doc-links-title[href], main a[data-passage][href]';
  for (const marker of page.querySelectorAll<HTMLAnchorElement>(selector)) {
    const href = marker.getAttribute('href') ?? '';
    const passage = marker.dataset.passage;
    if (!localDestination(href, page.location.origin) && !(passage && /^#source-[1-9]\d*$/.test(href))) continue;
    const host = page.createElement('span');
    host.dataset.linkPreviewHost = '';
    const label = marker.textContent?.trim();
    if (!label || marker.closest('[data-link-preview-host]')) continue;
    const footnote = Boolean(passage && marker.querySelector('sup'));
    const words = wordsIn(marker);
    marker.before(host);
    host.append(marker);
    createRoot(host).render(
      <ThingLink href={href} label={label} answerPath={answerPath} passage={passage} footnote={footnote}
        trigger={footnote ? undefined : <Button href={href} variant="link">{words}</Button>} />,
    );
    mounted++;
  }
  if (mounted && !page.head.querySelector('[data-link-preview-look]')) {
    const look = page.createElement('style');
    look.dataset.linkPreviewLook = '';
    look.textContent = SOURCE_CITATION_CSS;
    page.head.append(look);
  }
  return mounted;
}

if (typeof document !== 'undefined') {
  const script = document.querySelector<HTMLScriptElement>('script[data-link-preview-path]');
  if (script?.dataset.linkPreviewPath) mountDocumentLinkPreviews(document, script.dataset.linkPreviewPath);
}
