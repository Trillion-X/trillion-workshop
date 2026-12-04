import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readerOf, readPublicPage, readPublicPageOrArchive, windowsAround } from '../do-work/browse_public_page.mjs';
import { checkedUrl, extractPage } from '../do-work/page-facts.mjs';

const script = fileURLToPath(new URL('../do-work/browse_public_page.mjs', import.meta.url));
const toolRecords = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
const run = input => spawnSync('node', [script], { input: JSON.stringify(input), encoding: 'utf8', timeout: 5000 });

test('shared browser tool uses the bundled Node reader in the network-enabled container', () => {
  const row = toolRecords.records[0].payload;
  assert.equal(row.id, 'tool:read-public-web-page');
  assert.equal(row.result_selector, '$');
  assert.ok(Array.isArray(row.invoke.may_reach));
  assert.deepEqual(row.invoke.run, ['/usr/local/bin/node', '/opt/browse-public-page/do-work/browse_public_page.mjs']);
  assert.deepEqual(row.invoke.files.package_files, [
    { package: 'audio-transcription', paths: ['read-data/run-link-fetcher.mjs'], at: '/opt/audio-transcription' },
    { package: 'browse-public-page', paths: ['do-work/browse_public_page.mjs', 'do-work/page-facts.mjs', 'do-work/page-conventions.json', 'do-work/word-readers.json', 'do-work/walk-archive.mjs', 'do-work/archive-facts.mjs'], at: '/opt/browse-public-page' },
    { package: 'research-a-creator-or-topic', paths: ['do-work/harvest-channels.mjs', 'do-work/harvest-parts.mjs', 'do-work/harvest-settings.json', 'do-work/sources.mjs'], at: '/opt/research-a-creator-or-topic' },
  ]);
  assert.deepEqual(row.placements, ['placement:small-container']);
});

test('the web reader and comment harvester use the same verified yt-dlp pins on every supported computer', () => {
  const reader = toolRecords.records.find(row => row.payload.id === 'tool:read-public-web-page').payload;
  const research = JSON.parse(readFileSync(new URL('../../research-a-creator-or-topic/what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
  const harvester = research.records.find(row => row.payload.id === 'tool:keep-channels-latest-videos-and-captions').payload;
  const program = reader.invoke.programs['yt-dlp'];
  assert.deepEqual(program, harvester.invoke.programs['yt-dlp']);
  for (const platform of ['macos-aarch64', 'macos-x86_64', 'linux-x86_64', 'linux-aarch64']) {
    const pin = program.fetch[platform];
    assert.ok(pin, platform);
    assert.equal(pin.unverified, undefined, platform);
    assert.match(pin.blake3, /^[a-f0-9]{64}$/, platform);
    assert.ok(pin.bytes > 0, platform);
    assert.ok(pin.executable && pin.checked_against, platform);
  }
});

test('address checks refuse anything but a public web page address', () => {
  for (const [url, expected] of [
    ['file:///etc/passwd', /Only public HTTP and HTTPS/],
    ['https://user:pass@example.com/', /cannot include a username or password/],
    ['https://example.com:8443/', /standard HTTP and HTTPS ports/],
  ]) assert.match(JSON.parse(run({ url }).stdout).error, expected);
  assert.equal(checkedUrl('https://example.com/').hostname, 'example.com');
});

test('HTML extraction and redirects keep bounded readable output', async () => {
  const html = '<html><head><title>Example &amp; Test</title><script>secret</script></head><body><h1>Hello</h1><p>World &amp; friends</p><a href="/next#part">Next</a></body></html>';
  assert.deepEqual(extractPage(html, 'https://example.com/'), { title: 'Example & Test', text: 'Hello\nWorld & friends\nNext', links: ['https://example.com/next'], description: null, image: null, images: [], videos: [], site: null, icon: null, data: [] });
  const seen = [];
  const result = await readPublicPage('https://example.com/start', async url => {
    seen.push(url.href);
    return seen.length === 1 ? { status: 302, headers: { location: '/next' }, body: Buffer.alloc(0) } : { status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(html) };
  });
  assert.deepEqual(seen, ['https://example.com/start', 'https://example.com/next']);
  assert.equal(result.title, 'Example & Test');
  assert.equal(result.final_url, 'https://example.com/next');
  await assert.rejects(readPublicPage('https://example.com/', async () => ({ status: 302, headers: { location: 'http://127.0.0.1/' } })), /private network/);
  await assert.rejects(readPublicPage('https://example.com/', async () => ({ status: 302, headers: { location: 'http://example.org/' } })), /unencrypted HTTP/);
  await assert.rejects(readPublicPage('https://example.com/', async () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.alloc(2_000_001) })), /2 MB limit/);
});

test('around returns each item with the words around its exact text, one read per address, and says why a text is missing', async () => {
  const reads = [];
  const fetchPage = async url => { reads.push(url.href); return { status: 200, headers: { 'content-type': 'text/html' }, body: new TextEncoder().encode('<html><head><title>Notes</title></head><body><p>Before the words. Say Hello to everyone. After the words.</p></body></html>') }; };
  const items = [
    { id: 'a', source: 'https://example.com/a', words: 'say Hello' },
    { id: 'b', source: 'https://example.com/a', words: 'Say Hello' },
    { id: 'c', source: 'https://example.com/a', words: 'Say Hello' },
    { id: 'd', source: 'https://example.com/a', words: '' },
    { id: 'e', source: 'file:///etc/passwd', words: 'Say Hello' },
  ];
  const { windows } = await readPublicPageOrArchive({ around: { items, address: 'source', text: 'words' } }, fetchPage);
  assert.equal(windows[0].window, '', 'the lower-case words are not on the page');
  assert.match(windows[0].error, /not on the page/);
  assert.equal(windows[0].id, 'a', 'each item keeps its own fields');
  assert.equal(windows[1].window, 'Before the words. Say Hello to everyone. After the words.');
  assert.equal(windows[1].error, null);
  assert.equal(windows[1].text, 'Say Hello');
  assert.match(windows[2].window, /Say Hello/);
  assert.match(windows[3].error, /empty/);
  assert.match(windows[4].error, /Only public HTTP and HTTPS/);
  assert.equal(reads.length, 1, 'the address is read once');
});

test('an address is read by the reader its kind names: a comment address is read as that comment, every other address as a page', () => {
  assert.deepEqual(readerOf('https://www.youtube.com/watch?v=abc&lc=Ugz1'), { read: 'comment', at: 'https://www.youtube.com/watch?v=abc', id: 'Ugz1' });
  assert.deepEqual(readerOf('https://m.youtube.com/watch?lc=Ugz1&v=abc'), { read: 'comment', at: 'https://m.youtube.com/watch?v=abc', id: 'Ugz1' });
  assert.equal(readerOf('https://www.youtube.com/watch?v=abc').read, 'page', 'a watch page with no comment named is a page');
  assert.equal(readerOf('https://example.com/watch?v=abc&lc=Ugz1').read, 'page', 'another site with the same field is a page');
  assert.equal(readerOf('ethos_for_who_runs_it.public.audience_question record:x').read, 'page', 'what is no address is read as a page, and refused there');
  const kinds = { kinds: [{ kind: 'forum-post', hosts: ['forum.example'], path: '/t', id: 'post', read: 'comment' }], otherwise: 'page' };
  assert.deepEqual(readerOf('https://forum.example/t?post=9', kinds), { read: 'comment', at: 'https://forum.example/t', id: '9' }, 'a new kind is a row');
});

test('a comment is found by its id among its video\'s top comments, each video read once, and a comment not found says so', async () => {
  const asked = [];
  const readComments = async (url, count) => { asked.push([url, count]); return [{ id: 'Ugy1', text: 'All I heard was rotate hips, but no explanation.' }, { id: 'Ugy2', text: 'Great points, Coach!' }]; };
  const fetchPage = async () => { throw new Error('a comment is never read as its page'); };
  const items = [
    { id: 'q1', source: 'https://www.youtube.com/watch?v=v1&lc=Ugy1', words: 'rotate hips, but no explanation' },
    { id: 'q2', source: 'https://www.youtube.com/watch?v=v1&lc=Ugy2', words: 'Great points, Coach!' },
    { id: 'q3', source: 'https://www.youtube.com/watch?v=v1&lc=Ugy2', words: 'rotate hips' },
    { id: 'q4', source: 'https://www.youtube.com/watch?v=v1&lc=Ugy9', words: 'Great points' },
  ];
  const { windows } = await windowsAround({ items, address: 'source', text: 'words' }, fetchPage, readComments);
  assert.equal(windows[0].window, 'All I heard was rotate hips, but no explanation.');
  assert.equal(windows[0].error, null);
  assert.equal(windows[1].window, 'Great points, Coach!');
  assert.match(windows[2].error, /not on the page/, 'words of another comment of the same video are not in this one');
  assert.match(windows[3].error, /Ugy9 is not among the first 500 top comments of https:\/\/www\.youtube\.com\/watch\?v=v1/);
  assert.deepEqual(asked, [['https://www.youtube.com/watch?v=v1', 500]], 'the video is read once, for every comment it holds');
});
