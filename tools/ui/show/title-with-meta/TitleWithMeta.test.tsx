// tools/ui/show/title-with-meta/TitleWithMeta.test.tsx
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TitleWithMeta } from './TitleWithMeta';

describe('TitleWithMeta', () => {
  it('draws the name in full, in a wrapping row, with the meta after it', () => {
    const html = renderToStaticMarkup(<TitleWithMeta name="A long name that must wrap whole" nameClassName="text-[14px]" meta={['In progress', '1 of 2']} />);
    expect(html).toContain('A long name that must wrap whole');
    expect(html).toContain('flex-wrap');
    expect(html).toContain('basis-80');
    expect(html).toContain('text-[14px]');
    expect(html.indexOf('In progress')).toBeGreaterThan(html.indexOf('A long name'));
    expect(html.indexOf('1 of 2')).toBeGreaterThan(html.indexOf('In progress'));
  });

  it('draws no meta element when there is no meta, and skips empty parts', () => {
    expect(renderToStaticMarkup(<TitleWithMeta name="Only a name" />)).not.toContain('ml-auto');
    expect(renderToStaticMarkup(<TitleWithMeta name="Only a name" meta={[null, false, undefined]} />)).not.toContain('ml-auto');
  });
});
