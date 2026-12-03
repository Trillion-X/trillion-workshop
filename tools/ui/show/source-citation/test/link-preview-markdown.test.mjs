import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { documentPageHtml } from '../../document-page/document-page-html.mjs';

test('a chat host opts its own markdown links into the same link preview card', async () => {
  const source = `
    import React from 'react';
    import { renderToStaticMarkup } from 'react-dom/server';
    import { marked } from 'marked';
    import { LinkPreviewScope } from '../LinkPreviewScope.tsx';
    import { MarkdownNodes } from '../../markdown-block/MarkdownNodes.tsx';
    const tokens = marked.lexer([
      '[**Program**](/courses/serve)',
      '[Article](https://school.example/articles/serve)',
      '[External](https://elsewhere.example/article)',
      '[Protocol relative](//elsewhere.example/article)'
    ].join('\\n'));
    export const unbound = renderToStaticMarkup(<MarkdownNodes tokens={tokens} />);
    export const bound = renderToStaticMarkup(
      <LinkPreviewScope answerPath="/target/link-preview" origin="https://school.example">
        <MarkdownNodes tokens={tokens} />
      </LinkPreviewScope>
    );
  `;
  const compiled = await build({
    stdin: { contents: source, resolveDir: fileURLToPath(new URL('.', import.meta.url)), loader: 'tsx' },
    bundle: true, write: false, packages: 'external', platform: 'node', format: 'cjs', jsx: 'automatic',
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(
    createRequire(import.meta.url), module, module.exports,
  );
  const { unbound, bound } = module.exports;
  assert.doesNotMatch(unbound, /data-link-preview/);
  assert.equal((bound.match(/data-link-preview=""/g) ?? []).length, 2);
  assert.match(bound, /<a [^>]*href="\/courses\/serve"[^>]*>.*<strong[^>]*>Program<\/strong>/);
  assert.match(bound, /href="https:\/\/elsewhere\.example\/article"[^>]*target="_blank"/);
  assert.doesNotMatch(bound, /href="\/\/elsewhere/);
});

test('a configured document loads one shared link runtime and keeps ordinary anchor fallbacks', () => {
  const article = { title: 'Serve', markdown: 'Read [the program](/courses/serve) or see [the lesson](#source-1).' };
  const blocks = [{ links: [{ title: 'Lesson source', href: '#source-1', id: 'source-1', passage: 'public-passage' }] }];
  const opts = { path: '/target/link-preview', script: '/assets/link-preview.mjs' };
  const bound = documentPageHtml({ article, blocks, link_preview: opts });
  assert.equal((bound.match(/data-link-preview-path="/g) ?? []).length, 1);
  assert.match(bound, /src="\/assets\/link-preview\.mjs" data-link-preview-path="\/target\/link-preview"/);
  assert.match(bound, /href="\/courses\/serve">the program<\/a>/);
  assert.doesNotMatch(bound, /data-cited-path="/);

  const untrusted = documentPageHtml({ article, link_preview: { ...opts, script: '//other.example/preview.mjs' } });
  assert.doesNotMatch(untrusted, /data-link-preview-path="/);
  assert.doesNotMatch(documentPageHtml({ article: { ...article, markdown: 'No links.' }, link_preview: opts }), /data-link-preview-path="/);
});
