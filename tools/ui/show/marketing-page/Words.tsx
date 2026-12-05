// tools/ui/show/marketing-page/Words.tsx
import React from 'react';

// Emphasis: the one way the words a row gives mark the words drawn with emphasis, in any text of any part (a hero's heading
// or lead, a section heading, a card's name or lines, a button's words or note, a quote). The row writes those words between
// asterisks, as Markdown writes emphasis: "Get more power from your forehand, *effortlessly.*"; a literal asterisk is \*.
// How emphasis looks is the site's look rows (CSS variables), never a part: --emphasis-ink (the look's --accent-primary when
// absent), --emphasis-face, --emphasis-style, --emphasis-weight, --emphasis-size, --emphasis-wrap, --emphasis-overhang,
// --emphasis-room and --emphasis-stroke (block: a pen stroke under the words that draws itself once; none, the default).
export type WordsPart = { text: string; solid?: true };

/** A row's words split into plain parts and the parts its asterisks mark; a lone or empty pair of asterisks stays plain. */
export function emphasisOf(text: string): WordsPart[] {
  const parts: WordsPart[] = [];
  let plain = '';
  for (let at = 0; at < text.length; at += 1) {
    if (text[at] === '\\' && text[at + 1] === '*') { plain += '*'; at += 1; continue; }
    if (text[at] === '*') {
      const end = text.indexOf('*', at + 1);
      if (end > at + 1) {
        if (plain) parts.push({ text: plain });
        plain = '';
        parts.push({ text: text.slice(at + 1, end), solid: true });
        at = end;
        continue;
      }
    }
    plain += text[at];
  }
  if (plain) parts.push({ text: plain });
  return parts;
}

/** The words a row marks, drawn as the look says (.bitfield-emphasis in MARKETING_PAGE_LAYOUT_CSS). The stroke is a picture
 *  only (aria-hidden), shown when the look's --emphasis-stroke is block. */
export function Emphasis({ children }: { children: React.ReactNode }) {
  return (
    <span className="bitfield-emphasis" data-emphasis="">
      {children}
      <svg aria-hidden="true" className="bitfield-emphasis__stroke" focusable="false" preserveAspectRatio="none" viewBox="0 0 220 18">
        <path d="M4 12.6C40 8.4 82 5.4 122 4.5c31-.7 62 0 94 2.9" pathLength={1} />
        <path d="M30 15.4c46-3.5 94-4.9 150-3.6" pathLength={1} />
      </svg>
    </span>
  );
}

/** Any words a row gives, with the words it marks drawn as Emphasis. */
export function Words({ text }: { text: string }) {
  return <>{emphasisOf(text).map((part, index) => part.solid ? <Emphasis key={index}>{part.text}</Emphasis> : <React.Fragment key={index}>{part.text}</React.Fragment>)}</>;
}
