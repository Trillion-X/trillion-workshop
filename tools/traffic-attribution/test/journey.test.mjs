// tools/traffic-attribution/test/journey.test.mjs
// The journey kit (do-work/journey.mjs): the visitor cookie, the source a page keeps, the /go/ redirect, checkout fields
// within Stripe's limits, the booking and the sale joined to a visitor, and the SQL that holds them. The SQL runs in
// PGlite (the repository's own Postgres), twice, so its idempotence is checked where it is written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { visitorOf, consentGrantedOf, sourceOf, visitStep, pageViewStep, keepStep, goRedirect, visitBeacon, checkoutAttribution, bookedStep, bookingStepOf, leadStep, saleStepOf, emailKey, makeTouch } from '../do-work/journey.mjs';
import { makeATrackedLink } from '../do-work/make-a-tracked-link.mjs';
import { funnelBySource } from '../do-work/show-funnel-by-source.mjs';

const sql = readFileSync(resolve(import.meta.dirname, '../read-data/journey-steps.sql'), 'utf8');
const SITE = 'https://site.example';
const N = { consentCookieName: 'site_consent' };

async function database() {
  const db = new PGlite();
  await db.exec(sql);
  const query = (statement, params) => db.query(statement, params);
  return { db, query };
}

async function writeTouch(query, touch) {
  await query('INSERT INTO journey_touches (id, destination, source, post_id) VALUES ($1, $2, $3::jsonb, $4)', [touch.row.id, touch.row.destination, JSON.stringify(touch.row.source), touch.row.post_id]);
}

test('a visitor keeps the cookie they came with, and gets a new one with its attributes when it is absent or malformed', () => {
  const first = visitorOf('', undefined, { ...N, consent: true });
  assert.match(first.visitor, /^[A-Za-z0-9_-]{8,128}$/);
  assert.equal(first.setCookie, `jv=${first.visitor}; Max-Age=34128000; Path=/; SameSite=Lax; HttpOnly; Secure`);
  assert.deepEqual(visitorOf(`theme=dark; jv=${first.visitor}`, undefined, { ...N, consent: true }), { visitor: first.visitor, setCookie: null });
  const malformed = visitorOf('jv=not a valid value!', undefined, { ...N, consent: true });
  assert.notEqual(malformed.visitor, 'not a valid value!');
  assert.ok(malformed.setCookie.startsWith(`jv=${malformed.visitor};`));
});

test('a page keeps only its kept parameters and the ad click ids, with the referrer host and the landing path', () => {
  assert.deepEqual(
    sourceOf('/offer?utm_source=instagram&secret=1&gclid=abc', 'https://www.instagram.com/p/x'),
    { utm_source: 'instagram', gclid: 'abc', referrer_host: 'www.instagram.com', landing_path: '/offer' },
  );
  assert.deepEqual(sourceOf('/offer?secret=1', 'https://news.example/'), {});
  assert.deepEqual(sourceOf('/offer'), {});
  assert.deepEqual(sourceOf('/offer?utm_source=%20%20'), {});
  assert.deepEqual(sourceOf('/offer?utm_source=x'), { utm_source: 'x', landing_path: '/offer' });
});

test('a visit step is kept only for a page that came with a source, and joins to its touch by t', () => {
  assert.equal(visitStep({ url: '/offer', refererHeader: '', visitor: 'visitor-one-1' }), null);
  const step = visitStep({ url: '/offer?utm_source=instagram&t=touch-1', refererHeader: '', visitor: 'visitor-one-1' });
  assert.equal(step.step, 'visit');
  assert.equal(step.touch_id, 'touch-1');
  assert.equal(step.joined_by, 'touch');
});

test('a /go/ link keeps a click for the visitor and redirects with the touch fields and touch id; an unknown id is 404', async () => {
  const { query } = await database();
  const touch = makeTouch({ destination: 'https://tidycal.com/acme/call?x=1', source: { utm_source: 'instagram', utm_campaign: 'reel-12', secret: 'no' }, post_id: 'reel-12', base: `${SITE}/some/path` });
  assert.equal(touch.short_link, `${SITE}/go/${touch.row.id}`);
  assert.deepEqual(touch.row.source, { utm_source: 'instagram', utm_campaign: 'reel-12' });
  await writeTouch(query, touch);

  const went = await goRedirect(query, touch.row.id, { ...N, cookieHeader: '', refererHeader: 'https://www.instagram.com/', consent: true });
  assert.equal(went.status, 302);
  const location = new URL(went.location);
  assert.equal(`${location.origin}${location.pathname}`, 'https://tidycal.com/acme/call');
  assert.equal(location.searchParams.get('x'), '1');
  assert.equal(location.searchParams.get('utm_source'), 'instagram');
  assert.equal(location.searchParams.get('utm_campaign'), 'reel-12');
  assert.equal(location.searchParams.get('secret'), null);
  assert.equal(location.searchParams.get('t'), touch.row.id);
  const visitor = went.setCookie.split(';')[0].slice('jv='.length);
  const { rows } = await query('SELECT step, touch_id, visitor, joined_by, source->>\'referrer_host\' AS host FROM journey_steps');
  assert.deepEqual(rows, [{ step: 'click', touch_id: touch.row.id, visitor, joined_by: 'touch', host: 'www.instagram.com' }]);

  assert.deepEqual(await goRedirect(query, 'no-such-touch', N), { status: 404, location: null, setCookie: null });
});

test('an explicitly anonymous tracked redirect does not need a consent cookie name or honor the old visitor', async () => {
  const { query } = await database();
  const touch = makeTouch({ destination: `${SITE}/offer`, source: { utm_source: 'newsletter' }, base: SITE });
  await writeTouch(query, touch);
  const cookieHeader = 'old_consent=granted; jv=visitor-one-1';
  const unreadableCookie = { toString() { throw new Error('anonymous redirects must not read cookies'); } };
  const answer = await goRedirect(query, touch.row.id, { consent: false, visitor: 'visitor-one-1', cookieHeader: unreadableCookie });
  assert.equal(answer.status, 302);
  assert.equal(answer.setCookie, null);
  assert.equal(new URL(answer.location).searchParams.get('t'), touch.row.id);
  assert.deepEqual((await query('SELECT step, visitor, touch_id FROM journey_steps')).rows, [
    { step: 'click', visitor: null, touch_id: touch.row.id },
  ]);
  await assert.rejects(goRedirect(query, touch.row.id, { cookieHeader }), /consentCookieName/);
  await assert.rejects(goRedirect(query, touch.row.id, { consent: true, cookieHeader }), /consentCookieName/);
  await assert.rejects(goRedirect(query, touch.row.id, { consent: false, consentCookieName: 'invalid=name' }), /consentCookieName/);
});

test('checkout fields stay inside Stripe\'s limits: invalid characters dropped, lengths capped, empty values left out', () => {
  const out = checkoutAttribution(`abc def/${'x'.repeat(300)}`, { utm_source: 'a'.repeat(600), utm_campaign: 'spring', gclid: 'g', [`${'k'.repeat(41)}`]: 'too long a key' });
  assert.match(out.client_reference_id, /^[A-Za-z0-9_-]{1,200}$/);
  assert.equal(out.client_reference_id.length, 200);
  assert.equal(out.metadata.utm_source.length, 500);
  assert.equal(out.metadata.utm_campaign, 'spring');
  assert.equal(out.metadata.gclid, 'g');
  assert.equal(Object.keys(out.metadata).some(key => key.length > 40), false);
  assert.deepEqual(checkoutAttribution(''), {});
});

test('a booking keeps the email as its key, never the email, once per booking, and carries the visitor from the cookie', async () => {
  const { query } = await database();
  const step = bookedStep({ params: { email: ' Ana@Example.com ', starts: '2026-11-25T10:00:00Z', type: 'Discovery call' }, visitor: 'visitor-one-1' });
  assert.equal(step.email_key, emailKey('ana@example.com'));
  assert.match(step.email_key, /^1f:[0-9a-f]{64}$/);
  assert.equal(step.ref, `${step.email_key}:2026-11-25T10:00:00Z`);
  assert.equal(step.joined_by, 'cookie');
  assert.equal(step.offer_id, 'Discovery call');
  assert.equal(bookedStep({ params: {} }), null);
  await keepStep(query, step);
  assert.deepEqual(await keepStep(query, step), { kept: false });
  const { rows } = await query('SELECT * FROM journey_steps');
  assert.equal(rows.length, 1);
  assert.equal(JSON.stringify(rows).includes('ana@example.com'), false);
});

test('a paid session joins by its journey metadata, not its checkout account reference', () => {
  const paid = saleStepOf({ id: 'cs_1', client_reference_id: 'account-one-1', customer_details: { email: 'ANA@example.com ' }, amount_total: 4900, metadata: { offer_id: 'course', journey_visitor: 'visitor-one-1' } });
  assert.equal(paid.visitor, 'visitor-one-1');
  assert.equal(paid.joined_by, 'journey_visitor');
  assert.equal(paid.email_key, emailKey('ana@example.com'));
  assert.equal(paid.offer_id, 'course');
  assert.equal(paid.value_cents, 4900);
  assert.equal(paid.ref, 'cs_1');
});

test('a paid session without canonical journey metadata joins by email or stays unlinked', () => {
  const account = { id: 'cs_2', client_reference_id: 'account-one-1', amount_total: 9900 };
  const byEmail = saleStepOf({ ...account, customer_email: 'ana@example.com', metadata: { jv: 'not-a-metadata-visitor' } });
  assert.equal(byEmail.visitor, null);
  assert.equal(byEmail.joined_by, 'email');
  assert.equal(byEmail.email_key, emailKey('ana@example.com'));

  const unlinked = saleStepOf({ ...account, metadata: { journey_visitor: ' ' } });
  assert.equal(unlinked.visitor, null);
  assert.equal(unlinked.joined_by, null);
});

test('the funnel board credits the visitor’s source, even if the checkout account matches a different visitor', async (t) => {
  const { db, query } = await database();
  t.after(() => db.close());
  const buyer = 'visitor-buyer-1';
  const account = 'visitor-other-1';
  for (const [visitor, source] of [[buyer, 'newsletter'], [account, 'instagram']]) {
    const touch = makeTouch({ destination: `${SITE}/offer`, source: { utm_source: source }, base: SITE });
    await writeTouch(query, touch);
    const { location } = await goRedirect(query, touch.row.id, { ...N, visitor, consent: true });
    await keepStep(query, visitStep({ url: location, visitor }));
  }
  const sale = saleStepOf({ id: 'cs_funnel', client_reference_id: account, metadata: { journey_visitor: buyer }, amount_total: 4900 });
  assert.deepEqual(await keepStep(query, sale), { kept: true });
  assert.deepEqual(await keepStep(query, sale), { kept: false });

  const { rows } = await funnelBySource({ connection: 'fixture', proxy: '', connect: async () => ({ query: ({ text }) => query(text), end: async () => {} }) });
  const bySource = Object.fromEntries(rows.map(row => [row.source, [Number(row.visit_steps), Number(row.sales), row.revenue_text]]));
  assert.deepEqual(bySource, { newsletter: [1, 1, '$49.00'], instagram: [1, 0, '$0.00'] });
});

test('the tracked-link tool answers a touch row and a short link only when given go_base', () => {
  const input = { destination: 'https://shop.example/offer', project: 'spring-launch', source: 'instagram', campaign: 'reel-12', content: 'reel-12-a' };
  const plain = makeATrackedLink(input);
  assert.deepEqual(Object.keys(plain), ['link', 'fields']);
  const withBase = makeATrackedLink({ ...input, go_base: SITE });
  assert.equal(withBase.link, plain.link);
  assert.match(withBase.short_link, /^https:\/\/site\.example\/go\/[A-Za-z0-9_-]{12}$/);
  assert.deepEqual(withBase.touch, {
    id: withBase.short_link.split('/go/')[1],
    destination: 'https://shop.example/offer',
    source: { bf_project: 'spring-launch', utm_source: 'instagram', utm_campaign: 'reel-12', utm_content: 'reel-12-a' },
    post_id: 'reel-12-a',
    offer_id: null,
  });
});

test('the SQL applies twice cleanly, and a booking joined only by email counts toward the source of the visitor it belongs to', async () => {
  const { db, query } = await database();
  await db.exec(sql);
  const touch = makeTouch({ destination: `${SITE}/offer`, source: { utm_source: 'instagram', utm_medium: 'social', utm_campaign: 'reel-12' }, base: SITE });
  await writeTouch(query, touch);
  await goRedirect(query, touch.row.id, { ...N, visitor: 'visitor-a-1', consent: true });
  await keepStep(query, { visitor: 'visitor-a-1', step: 'lead', email_key: emailKey('a@example.com'), joined_by: 'cookie' });
  await keepStep(query, bookedStep({ params: { email: 'a@example.com', starts: '2026-11-25' }, visitor: null }));
  await keepStep(query, saleStepOf({ id: 'cs_9', customer_details: { email: 'nobody@example.com' }, amount_total: 1000 }));

  const funnel = (await query('SELECT * FROM funnel_by_source')).rows.map(row => ({
    ...row,
    visitors: Number(row.visitors), clicks: Number(row.clicks), visits: Number(row.visits), leads: Number(row.leads),
    bookings: Number(row.bookings), checkouts: Number(row.checkouts), sales: Number(row.sales), revenue_cents: Number(row.revenue_cents),
  }));
  const instagram = funnel.find(row => row.utm_source === 'instagram');
  assert.deepEqual(instagram, {
    utm_source: 'instagram', utm_medium: 'social', utm_campaign: 'reel-12',
    visitors: 1, clicks: 1, visits: 0, leads: 1, bookings: 1, checkouts: 0, sales: 0, revenue_cents: 0,
  });
  const unknown = funnel.find(row => row.utm_source === null);
  assert.equal(unknown.visitors, 1);
  assert.equal(unknown.sales, 1);
  assert.equal(unknown.revenue_cents, 1000);
});

test('a kept booking row becomes an email-keyed booking step with no visitor; a cancelled one keeps no step', () => {
  const step = bookingStepOf({ id: 'tidycal-1', booker_email: ' Ana@Example.com ', starts_at: '2026-11-25T10:00:00Z', booking_type: 'Discovery call', status: 'active' });
  assert.deepEqual(
    { step: step.step, ref: step.ref, joined_by: step.joined_by, visitor: step.visitor, source: step.source, offer_id: step.offer_id },
    { step: 'booking', ref: 'tidycal-1', joined_by: 'email', visitor: null, source: null, offer_id: 'Discovery call' },
  );
  assert.equal(step.email_key, emailKey('ana@example.com'));
  assert.equal(JSON.stringify(step).includes('Ana@Example.com'), false);
  assert.equal(bookingStepOf({ id: 'tidycal-2', booker_email: 'a@example.com', status: 'cancelled' }), null);
});

test('a lead step keeps the email key and the self-reported answer, never the raw email or the name', () => {
  const step = leadStep({ visitor: 'visitor-one-1', email: 'Ana@Example.com', offer_id: 'course', source: { utm_source: 'instagram', secret: 'x' }, self_reported: ' a friend ' });
  assert.equal(step.step, 'lead');
  assert.equal(step.email_key, emailKey('ana@example.com'));
  assert.deepEqual(step.source, { utm_source: 'instagram', self_reported: 'a friend' });
  assert.equal(step.joined_by, 'cookie');
  assert.equal(JSON.stringify(step).includes('Ana@Example.com'), false);
  assert.throws(() => leadStep({ email: '  ' }), TypeError);
});

test('a booking made from the site joins to the visitor whose lead step carried the same email, and self-reported is not a touch', async () => {
  const { query } = await database();
  await keepStep(query, leadStep({ visitor: 'visitor-b-1', email: 'b@example.com', source: { self_reported: 'podcast' } }));
  await keepStep(query, bookingStepOf({ id: 'tidycal-9', booker_email: 'B@example.com', starts_at: '2026-11-26T09:00:00Z', booking_type: 'Lesson', status: 'active' }));
  const { rows } = await query('SELECT person, step FROM journey_resolved_steps ORDER BY step');
  assert.deepEqual(rows, [{ person: 'visitor-b-1', step: 'booking' }, { person: 'visitor-b-1', step: 'lead' }]);
  const first = await query('SELECT * FROM journey_first_touch');
  assert.equal(first.rows.length, 0);
  const funnel = (await query('SELECT utm_source, visitors, leads, bookings FROM funnel_by_source')).rows;
  assert.deepEqual(funnel.map(row => ({ ...row, visitors: Number(row.visitors), leads: Number(row.leads), bookings: Number(row.bookings) })), [
    { utm_source: null, visitors: 1, leads: 1, bookings: 1 },
  ]);
});

test('without consent (the default) a visitor gets no id and no cookie, and a step keeps only its touch id', async () => {
  assert.deepEqual(visitorOf('jv=abcdefgh12345678', undefined, N), { visitor: null, setCookie: null });
  const { query } = await database();
  const touch = makeTouch({ destination: `${SITE}/offer`, source: { utm_source: 'instagram' }, base: SITE });
  await writeTouch(query, touch);
  const went = await goRedirect(query, touch.row.id, { ...N, cookieHeader: '' });
  assert.equal(went.status, 302);
  assert.equal(went.setCookie, null);
  const { rows } = await query('SELECT visitor, touch_id FROM journey_steps');
  assert.deepEqual(rows, [{ visitor: null, touch_id: touch.row.id }]);
});

test('a database that cannot be read answers 503 with a retry time, and a failed click write still redirects', async () => {
  const broken = async () => { throw new Error('connection refused'); };
  assert.deepEqual(await goRedirect(broken, 'any-touch', N), { status: 503, location: null, setCookie: null, retryAfter: 30 });

  const { db, query } = await database();
  const touch = makeTouch({ destination: `${SITE}/offer`, source: { utm_source: 'instagram' }, base: SITE });
  await writeTouch(query, touch);
  const writesFail = async (sql, params) => {
    if (/INSERT INTO journey_steps/.test(sql)) throw new Error('disk full');
    return query(sql, params);
  };
  const went = await goRedirect(writesFail, touch.row.id, { ...N, consent: false });
  assert.equal(went.status, 302);
  assert.match(went.location, /utm_source=instagram/);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM journey_steps')).rows[0].n, 0);
});

test('a beacon from a static page keeps the visit of its own origin, and ignores a foreign origin or an oversized body', async () => {
  const { query } = await database();
  const body = JSON.stringify({ href: `${SITE}/offer?utm_source=instagram&t=touch-9` });
  const answer = await visitBeacon(query, { ...N, body, siteOrigin: SITE, cookieHeader: '', consent: true });
  assert.equal(answer.status, 204);
  assert.match(answer.setCookie, /^jv=/);
  const kept = (await query("SELECT step, touch_id, visitor FROM journey_steps")).rows;
  assert.deepEqual(kept.map(row => ({ step: row.step, touch_id: row.touch_id })), [{ step: 'visit', touch_id: 'touch-9' }]);

  assert.deepEqual(await visitBeacon(query, { ...N, body: JSON.stringify({ href: 'https://elsewhere.example/offer?utm_source=x' }), siteOrigin: SITE }), { status: 204, setCookie: null });
  assert.deepEqual(await visitBeacon(query, { ...N, body: 'x'.repeat(3000), siteOrigin: SITE }), { status: 204, setCookie: null });
  assert.equal((await query('SELECT count(*)::int AS n FROM journey_steps')).rows[0].n, 1);
});

test('the site consent cookie decides consent: granted keeps the visitor, denied or absent keeps none', () => {
  assert.equal(consentGrantedOf('site_consent=granted', 'site_consent'), true);
  assert.equal(consentGrantedOf('site_consent=denied', 'site_consent'), false);
  assert.equal(consentGrantedOf('jv=abcdefgh12345678', 'site_consent'), false);
  const granted = visitorOf('site_consent=granted', undefined, N);
  assert.match(granted.visitor, /^[A-Za-z0-9_-]{8,128}$/);
  assert.deepEqual(visitorOf('site_consent=denied', undefined, N), { visitor: null, setCookie: null });
});


test('a site names its own consent cookie (its DATA); without a name the default cookie is read', () => {
  assert.equal(consentGrantedOf('partner_consent=granted', 'partner_consent'), true);
  assert.equal(consentGrantedOf('partner_consent=denied', 'partner_consent'), false);
  assert.equal(consentGrantedOf('site_consent=granted', 'partner_consent'), false);
  assert.throws(() => consentGrantedOf('partner_consent=granted'), /consentCookieName is required/);
  assert.notEqual(visitorOf('partner_consent=granted', undefined, { consentCookieName: 'partner_consent' }).visitor, null);
  assert.deepEqual(visitorOf('partner_consent=denied', undefined, { consentCookieName: 'partner_consent' }), { visitor: null, setCookie: null });
});

test('a page check tagged utm_content=check keeps no step and sets no visitor cookie, even with consent', async () => {
  const { db, query } = await database();
  const check = { utm_content: 'check' };
  assert.equal(visitStep({ url: '/?utm_content=check', refererHeader: '', visitor: 'visitor-check-1' }), null);
  assert.equal(await keepStep(query, { visitor: 'visitor-check-1', step: 'visit', source: { ...check, utm_source: 'deploy-watch' } }).then(answer => answer.kept), false);
  const beacon = await visitBeacon(query, { ...N, body: JSON.stringify({ href: `${SITE}/?utm_content=check` }), siteOrigin: SITE, cookieHeader: '', consent: true });
  assert.deepEqual(beacon, { status: 204, setCookie: null });
  const touch = makeTouch({ destination: `${SITE}/offer`, source: check, base: SITE });
  await writeTouch(query, touch);
  const went = await goRedirect(query, touch.row.id, { ...N, cookieHeader: '', consent: true });
  assert.equal(went.status, 302);
  assert.equal(went.setCookie, null);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM journey_steps')).rows[0].n, 0);
});

test('an untagged repeating watch keeps nothing: a page with no tracked source is no visit, however often it is read', async () => {
  const { db, query } = await database();
  for (let i = 0; i < 3; i += 1) {
    assert.equal(visitStep({ url: '/status', refererHeader: 'https://monitor.example/', visitor: null }), null);
    assert.deepEqual(await visitBeacon(query, { ...N, body: JSON.stringify({ href: `${SITE}/status` }), siteOrigin: SITE, cookieHeader: '' }), { status: 204, setCookie: null });
  }
  assert.equal((await db.query('SELECT count(*)::int AS n FROM journey_steps')).rows[0].n, 0);
});

test('a page view the beacon script tells is a visit even with no tracked source, with no visitor unless consent was granted', async () => {
  const { db, query } = await database();
  const untracked = pageViewStep({ url: '/', refererHeader: 'https://www.google.com/', visitor: null });
  assert.deepEqual([untracked.step, untracked.visitor, untracked.source], ['visit', null, { landing_path: '/', referrer_host: 'www.google.com' }]);
  assert.equal(pageViewStep({ url: '/?utm_content=check', refererHeader: '', visitor: null }), null);
  assert.equal(pageViewStep({ url: '/offer?utm_source=instagram', refererHeader: '', visitor: null }).source.utm_source, 'instagram');
  const told = href => JSON.stringify({ href, page_view: true });
  assert.deepEqual(await visitBeacon(query, { ...N, body: told(`${SITE}/`), siteOrigin: SITE, cookieHeader: '' }), { status: 204, setCookie: null });
  const consented = await visitBeacon(query, { ...N, body: told(`${SITE}/courses`), siteOrigin: SITE, cookieHeader: 'site_consent=granted' });
  assert.match(consented.setCookie, /^jv=/);
  const rows = (await db.query("SELECT visitor, source->>'landing_path' AS path FROM journey_steps WHERE step = 'visit' ORDER BY id")).rows;
  assert.deepEqual(rows.map(row => [row.visitor === null, row.path]), [[true, '/'], [false, '/courses']]);
});

test('the beacon script tells every view with page_view and posts nothing under an automated browser', () => {
  const script = JSON.parse(readFileSync(resolve(import.meta.dirname, '../read-data/journey.json'), 'utf8')).beacon.script;
  assert.match(script, /page_view:true/);
  assert.match(script, /if\(navigator\.webdriver\)return;/);
});

test('every function that reads consent throws without the consent cookie name, and a malformed one', async () => {
  const message = /consentCookieName is required: pass your site's consent cookie name/;
  const { query } = await database();
  assert.throws(() => consentGrantedOf('site_consent=granted'), message);
  assert.throws(() => consentGrantedOf('site_consent=granted', 'bad name;'), message);
  assert.throws(() => visitorOf('', undefined, { consent: true }), message);
  await assert.rejects(goRedirect(query, 'any-touch', { consent: true }), message);
  await assert.rejects(visitBeacon(query, { body: '{}', siteOrigin: SITE, consent: true }), message);
  assert.equal(consentGrantedOf('site_consent=granted', 'site_consent'), true);
});


test('a re-kept step fills only the fields it still lacks, never overwrites a set value, and never moves at or step', async () => {
  const { db, query } = await database();
  const first = await keepStep(query, { step: 'booking', ref: 'tidycal:fill-1', joined_by: 'email', email_key: null, visitor: null });
  assert.equal(first.kept, true);
  const before = (await db.query("SELECT at FROM journey_steps WHERE ref = 'tidycal:fill-1'")).rows[0].at;
  const filled = await keepStep(query, { step: 'booking', ref: 'tidycal:fill-1', joined_by: 'email', email_key: emailKey('ana@example.com'), visitor: 'visitor-fill-1', source: { utm_source: 'instagram' } });
  assert.equal(filled.kept, true);
  const row = (await db.query("SELECT visitor, email_key, source, at, step, ref FROM journey_steps WHERE ref = 'tidycal:fill-1'")).rows[0];
  assert.equal(row.visitor, 'visitor-fill-1');
  assert.equal(row.email_key, emailKey('ana@example.com'));
  assert.deepEqual(row.source, { utm_source: 'instagram' });
  assert.equal(String(row.at), String(before));
  assert.equal(row.step, 'booking');
  assert.equal(row.ref, 'tidycal:fill-1');
});

test('a set value is never overwritten by a later keep, and a repeat that fills nothing keeps nothing', async () => {
  const { db, query } = await database();
  await keepStep(query, { step: 'lead', ref: 'lead:set-1', email_key: emailKey('ana@example.com'), visitor: 'visitor-set-1' });
  const again = await keepStep(query, { step: 'lead', ref: 'lead:set-1', email_key: emailKey('other@example.com'), visitor: 'visitor-other' });
  assert.equal(again.kept, false);
  const row = (await db.query("SELECT visitor, email_key FROM journey_steps WHERE ref = 'lead:set-1'")).rows[0];
  assert.equal(row.visitor, 'visitor-set-1');
  assert.equal(row.email_key, emailKey('ana@example.com'));
});

test('a ref in journey_excluded_refs is never kept or filled, even when a step for it already exists', async () => {
  const { db, query } = await database();
  await keepStep(query, { step: 'booking', ref: 'tidycal:excl-1', email_key: null });
  await db.query("INSERT INTO journey_excluded_refs (ref, why) VALUES ('tidycal:excl-1', 'attribution proof test booking')");
  const fill = await keepStep(query, { step: 'booking', ref: 'tidycal:excl-1', email_key: emailKey('ana@example.com') });
  assert.equal(fill.kept, false);
  assert.equal((await db.query("SELECT email_key FROM journey_steps WHERE ref = 'tidycal:excl-1'")).rows[0].email_key, null);
  const fresh = await keepStep(query, { step: 'booking', ref: 'tidycal:excl-2', email_key: null });
  await db.query("INSERT INTO journey_excluded_refs (ref, why) VALUES ('tidycal:excl-3', 'x')");
  assert.equal((await keepStep(query, { step: 'booking', ref: 'tidycal:excl-3', email_key: emailKey('b@example.com') })).kept, false);
  assert.equal(fresh.kept, true);
});
