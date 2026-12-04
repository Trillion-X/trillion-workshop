import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { publishedTranscriptRoute, publishedTranscriptFromHtml, readPublishedTranscript } from '../read-data/read-published-transcript.mjs';
import { hearALink } from '../read-data/hear-a-link.mjs';

const url = 'https://www.ted.com/talks/a_sample_talk';
const page = (change = () => {}) => {
  const value = { props: { pageProps: {
    videoData: { id: 'sample', title: 'A sample talk', duration: 12 },
    transcriptData: { video: { id: 'sample' }, translation: {
      language: { internalLanguageCode: 'en' },
      paragraphs: [{ cues: [{ time: 1500, text: 'First sentence.' }, { time: 5000, text: 'Second\nsentence.' }] }],
    } },
  } } };
  change(value.props.pageProps);
  return `<html><script type="application/json" id="__NEXT_DATA__">${JSON.stringify(value)}</script></html>`;
};
const htmlResponse = body => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
const route = publishedTranscriptRoute({ url });

test('the provider route is exact, canonical and language-aware before any program lookup', () => {
  assert.equal(route.address, `${url}/transcript?language=en`);
  assert.equal(publishedTranscriptRoute({ url: `${url}/transcript?language=es` }).language, 'es');
  assert.equal(publishedTranscriptRoute({ url: 'https://www.ted.com/talks/lang/es/a_sample_talk' }).language, 'es');
  assert.equal(publishedTranscriptRoute({ url: 'https://www.ted.com/talks/lang/es/a_sample_talk', language: 'fr' }).language, 'fr');
  assert.equal(publishedTranscriptRoute({ url, languages: 'pt-br,en' }).language, 'pt-br');
  assert.equal(publishedTranscriptRoute({ url, languages: 'en.*,en' }).language, 'en');
  assert.equal(publishedTranscriptRoute({ url: 'http://ted.com/talks/a_sample_talk' }).address, route.address);
  for (const languages of ['all', '.*', 'english', '', 'all,en']) {
    assert.equal(publishedTranscriptRoute({ url, languages }), null, 'an explicit expression is left to the native caption reader');
  }
  for (const address of ['https://www.ted.com.evil.test/talks/a_sample_talk', 'https://evil.ted.com/talks/a_sample_talk',
    'https://user:pass@www.ted.com/talks/a_sample_talk', 'https://www.ted.com:444/talks/a_sample_talk',
    'https://www.ted.com/talks/a_sample_talk/other', 'file:///talks/a_sample_talk']) {
    assert.equal(publishedTranscriptRoute({ url: address }), null);
  }
});

test('the complete publisher transcript is read with its identity, language and original cue starts', () => {
  const result = publishedTranscriptFromHtml(page(), route, url);
  assert.equal(result.text, 'First sentence. Second sentence.');
  assert.deepEqual(result.segments, [
    { start: 1.5, end: 5, text: 'First sentence.' }, { start: 5, end: 12, text: 'Second sentence.' },
  ]);
  assert.equal(result.source, 'captions');
  assert.equal(result.language, 'en');
  assert.equal(result.transcript_url, route.address);
  assert.equal(result.heard_whole, true);
  assert.match(result.timing, /next cue start/);
});

test('a summary, an absent translation and a different language never pass as the requested transcript', () => {
  for (const html of ['<p>This is a summary.</p>',
    page(p => { p.transcriptData.translation = null; }),
    page(p => { p.transcriptData.translation.language.internalLanguageCode = 'es'; }),
    page(p => { p.transcriptData.translation.paragraphs = []; })]) {
    assert.equal(publishedTranscriptFromHtml(html, route, url), null);
  }
});

test('mismatched recordings and incomplete or disordered cues are refused whole', () => {
  for (const change of [
    p => { p.transcriptData.video.id = 'different'; },
    p => { p.transcriptData.translation.paragraphs = [{}]; },
    p => { p.transcriptData.translation.paragraphs[0].cues[1].time = -3; },
    p => { p.transcriptData.translation.paragraphs[0].cues[1].time = 0; },
    p => { p.transcriptData.translation.paragraphs[0].cues[1].text = ' '; },
  ]) {
    assert.throws(() => publishedTranscriptFromHtml(page(change), route, url), /transcript/);
  }
  assert.throws(() => publishedTranscriptFromHtml('<script id="__NEXT_DATA__">{broken</script>', route, url), /invalid JSON/);
});

test('the same hear-a-link call finishes from published text without invoking the native fallback', async () => {
  let requests = 0;
  const result = await hearALink({ url }, { run: () => assert.fail('No native program or fallback is needed') }, {
    readPublished: input => readPublishedTranscript(input, { fetchPage: async (address, init) => {
      requests++; assert.equal(address, route.address); assert.equal(init.redirect, 'manual');
      return htmlResponse(page());
    } }),
  });
  assert.equal(result.text, 'First sentence. Second sentence.');
  assert.equal(requests, 1);
});

test('unsupported sites and missing publisher captions reach the existing native reader exactly once', async () => {
  for (const requestedUrl of ['https://video.example/watch', url]) {
    const calls = [];
    const input = { url: requestedUrl, model_path: '/models/a-model.bin' };
    const answer = { url: requestedUrl, text: 'Native captions.', segments: [], source: 'captions' };
    const result = await hearALink(input, { run: async (...args) => { calls.push(args); return answer; } }, {
      readPublished: given => readPublishedTranscript(given, { fetchPage: async () => htmlResponse(page(p => { p.transcriptData.translation = null; })) }),
    });
    assert.equal(result, answer);
    assert.deepEqual(calls, [['tool:hear-a-link-with-a-link-reader', { ...input, execution: 'captions' }]]);
  }
});

test('a publisher denial or rate limit does not trigger a second route around the refusal', async () => {
  for (const status of [401, 403, 429, 503]) {
    await assert.rejects(hearALink({ url }, { run: () => assert.fail('The refusal must remain visible') }, {
      readPublished: input => readPublishedTranscript(input, { fetchPage: async () => new Response('', { status }) }),
    }), error => error.status === status);
  }
});

test('a disappeared transcript page is eligible for caption fallback', async () => {
  assert.equal(await readPublishedTranscript({ url }, { fetchPage: async () => new Response('', { status: 404 }) }), null);
});

test('every redirect remains on the same recording at the declared publisher', async () => {
  let requests = 0;
  const answer = await readPublishedTranscript({ url }, { fetchPage: async address => {
    requests++;
    return requests === 1
      ? new Response(null, { status: 302, headers: { location: '/talks/a_sample_talk?language=en&view=transcript' } })
      : htmlResponse(page());
  } });
  assert.equal(requests, 2);
  assert.match(answer.transcript_url, /a_sample_talk\?language=en&view=transcript/);
  for (const location of ['http://www.ted.com/talks/a_sample_talk', 'https://127.0.0.1/talks/a_sample_talk',
    'https://www.ted.com.evil.test/talks/a_sample_talk', 'https://www.ted.com/login',
    'https://www.ted.com/talks/a_different_recording/transcript?language=en']) {
    let attempts = 0;
    await assert.rejects(readPublishedTranscript({ url }, { fetchPage: async () => {
      attempts++; return new Response(null, { status: 302, headers: { location } });
    } }), /redirected outside/);
    assert.equal(attempts, 1);
  }
});

test('unsupported content and oversized streaming bodies stop without accepting partial transcripts', async () => {
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  await assert.rejects(readPublishedTranscript({ url }, { fetchPage: async () => new Response(body, { headers: { 'content-type': 'application/json' } }) }), /HTML transcript/);
  assert.equal(cancelled, true);
  const config = JSON.parse(readFileSync(new URL('../read-data/published-transcripts.json', import.meta.url)));
  config.max_bytes = 32;
  await assert.rejects(readPublishedTranscript({ url }, { config, fetchPage: async () => htmlResponse(page()) }), /exceeds 32 bytes/);
});

test('private sources and input-selected programs are refused before the routing operation', async () => {
  const noWork = { run: () => assert.fail('No fallback may run') };
  await assert.rejects(hearALink({ url: 'https://127.0.0.1/recording' }, noWork), /public site/);
  await assert.rejects(hearALink({ url, link_reader: '/bin/sh' }, noWork), /not an input/);
});

test('the shipped entry point has no native program preflight and grants only its declared fallback', () => {
  const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records.map(row => row.payload);
  const main = rows.find(row => row.id === 'tool:hear-a-link');
  const router = rows.find(row => row.id === main.invoke_with);
  const native = rows.find(row => row.id === 'tool:hear-a-link-with-a-link-reader');
  assert.ok(router, 'the public alias adopts an actual same-source execution owner');
  assert.equal(main.invoke, undefined, 'the alias does not duplicate the execution owner');
  assert.deepEqual(main.listed_input, { execution: 'portable' });
  assert.equal(router.invoke_with, undefined, 'the engine refuses alias chains');
  assert.equal(router.invoke.kind, 'container');
  const providers = JSON.parse(readFileSync(new URL('../read-data/published-transcripts.json', import.meta.url))).providers;
  assert.deepEqual(router.invoke.may_reach, [...new Set(providers.map(provider => new URL(provider.origin).hostname))]);
  assert.notEqual(router.invoke.public_read, true, 'named publisher hosts and public_read are mutually exclusive in the run proxy');
  assert.equal(router.invoke.programs, undefined);
  assert.deepEqual(router.invoke.records, { fd: 3, runs: [native.id] });
  assert.equal(router.invoke.files.rights, undefined);
  assert.equal(router.invoke.by_input.input, 'execution');
  assert.deepEqual(router.invoke.by_input.variants.portable, {});
  assert.deepEqual(router.invoke.by_input.variants['personal-model'], { kind: 'computer', capabilities: ['start-a-program'] });
  assert.ok(native.invoke.programs['yt-dlp']);
  assert.equal(native.invoke.public_read, true, 'public captions and audio keep the runtime public-address egress grant');
  assert.deepEqual(native.invoke.may_reach, []);
  assert.equal(native.invoke.records, undefined);
  assert.equal(native.invoke.kind, 'container');
  assert.equal(native.invoke.capabilities, undefined);
  assert.equal(native.invoke.run.at(-1), 'hearLinkCaptions');
  const personal = native.invoke.by_input.variants['personal-model'];
  assert.equal(native.invoke.by_input.input, 'execution');
  assert.equal(personal.kind, 'computer');
  assert.deepEqual(personal.capabilities, ['start-a-program']);
  assert.equal(personal.run.at(-1), 'hearLinkWithPersonalModel');
});

