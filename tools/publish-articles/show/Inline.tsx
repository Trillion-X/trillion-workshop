// tools/publish-articles/show/Inline.tsx
//
// A paragraph's words with bold and links. A link to #source-N is drawn as a footnote number. A link goes only to a web
// address, a path on the site, a page anchor or a mail address; any other address is drawn as its words, not as a link.
// When the article's source N cites a passage of a video (`cited(N)` answers it), a link to #source-N is that cited video
// (ui/show/source-citation CitedVideo): its words, or its footnote number, open the video's card from the cited second.
import React from 'react';
import { Button } from '../../ui/show/button/Button.tsx';
import { Text } from '../../ui/show/marketing-page/MarketingPagePrimitives.tsx';
import { CitedVideo } from '../../ui/show/source-citation/CitedVideo.tsx';

const SAFE_ADDRESS = /^(https?:\/\/|\/(?!\/)|#|mailto:)/i;

/** What a footnote's source says about the video passage it cites, or null for a source that cites none. */
export type CitedOf = (n: number) => { passage: string; title?: string; excerpt?: string } | null;

export function Inline({ text, cited, cited_path = '/target/cited-video' }: { text: string; cited?: CitedOf; cited_path?: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g).filter(Boolean);
  return (
    <>
      {parts.map((part, index) => {
        const bold = /^\*\*([^*]+)\*\*$/.exec(part);
        if (bold) return <Text as="strong" key={index}>{bold[1]}</Text>;
        const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
        if (!link) return <React.Fragment key={index}>{part}</React.Fragment>;
        const [, label, href] = link;
        if (!SAFE_ADDRESS.test(href)) return <React.Fragment key={index}>{label}</React.Fragment>;
        const note = /^#source-(\d+)$/.exec(href);
        const cite = note ? cited?.(Number(note[1])) ?? null : null;
        const mark = note ? /^[\d¹²³⁴⁵⁶⁷⁸⁹⁰]+$/.test(label) : false;
        if (cite) return <CitedVideo key={index} passage={cite.passage} answer_path={cited_path} label={mark ? note![1] : label} footnote={mark} title={cite.title} excerpt={cite.excerpt} href={href} />;
        if (note && mark) return <Text as="sup" key={index}><Button href={href} variant="plain" size="xs">{note[1]}</Button></Text>;
        return <Button key={index} href={href} variant="plain" size="xs" wrap>{label}</Button>;
      })}
    </>
  );
}
