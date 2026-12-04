// tools/funnels-and-offers/test/next-offers.test.mjs
// The next-offer reader on made-up bakery offers: every gating rule, the moments, order and de-duplication, and bad rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextOffersFor, readLeadsTo } from '../read-data/next-offers.mjs';

const option = id => ({ id, label: id });
const offers = [
  { id: 'offer:club', access_refs: ['access:bread'], price_options: [option('price:monthly'), option('price:lifetime')],
    leads_to: [
      { offer_id: 'offer:club', price_option_id: 'price:lifetime', relation: 'upsell', shown_when: ['holding'] },
      { offer_id: 'offer:book', relation: 'cross-sell', shown_when: ['after-purchase', 'holding'] },
      { offer_id: 'offer:sampler', price_option_id: 'price:once', relation: 'downsell', shown_when: ['declined'] },
    ] },
  { id: 'offer:book', access_refs: ['access:recipes'], price_options: [option('price:once')] },
  { id: 'offer:sampler', access_refs: ['access:sample'], price_options: [option('price:once')] },
];
const heldMonthly = [{ offer_id: 'offer:club', price_option_id: 'price:monthly' }];
const ask = (extra = {}) => nextOffersFor({ offers, held_offers: heldMonthly, moment: 'holding', ...extra });

test('monthly to lifetime upsell inside the same offer, then the cross-sell, in leads_to order', () => {
  assert.deepEqual(ask(), [
    { from_offer_id: 'offer:club', offer_id: 'offer:club', price_option_id: 'price:lifetime', relation: 'upsell', in_cart: null },
    { from_offer_id: 'offer:club', offer_id: 'offer:book', price_option_id: null, relation: 'cross-sell', in_cart: null },
  ]);
});

test('a link shows only at its moments; a downsell shows only for declined', () => {
  assert.deepEqual(ask({ moment: 'after-purchase' }).map(link => link.relation), ['cross-sell']);
  const declined = ask({ moment: 'declined' });
  assert.deepEqual(declined.map(link => link.relation), ['downsell']);
  assert.equal(ask({ moment: 'never' }).length, 0);
  assert.equal(ask({ moment: undefined }).length, 0);
});

test('relation is only a label: renaming it changes nothing else', () => {
  const renamed = offers.map(row => ({ ...row, leads_to: row.leads_to?.map(link => ({ ...link, relation: 'anything' })) }));
  assert.deepEqual(nextOffersFor({ offers: renamed, held_offers: heldMonthly, moment: 'holding' }).map(link => link.offer_id), ['offer:club', 'offer:book']);
  const bare = offers.map(row => ({ ...row, leads_to: row.leads_to?.map(({ relation, ...link }) => link) }));
  assert.equal(nextOffersFor({ offers: bare, held_offers: heldMonthly, moment: 'holding' })[0].relation, null);
});

test('starts from from_offer_ids when given, else from every held offer', () => {
  assert.deepEqual(nextOffersFor({ offers, held_offers: [], from_offer_ids: ['offer:club'], moment: 'after-purchase' }).map(link => link.offer_id), ['offer:book']);
  assert.deepEqual(nextOffersFor({ offers, held_offers: [], moment: 'after-purchase' }), []);
  assert.deepEqual(nextOffersFor({ offers, held_offers: [{ offer_id: 'offer:book' }], moment: 'holding' }), []);
});

test('drops a target that is not for sale or whose named price option it does not have', () => {
  const retired = offers.map(row => (row.id === 'offer:book' ? { ...row, for_sale: false } : row));
  assert.deepEqual(nextOffersFor({ offers: retired, held_offers: heldMonthly, moment: 'holding' }).map(link => link.offer_id), ['offer:club']);
  const noOption = offers.map(row => (row.id === 'offer:club' ? { ...row, price_options: [option('price:monthly')] } : row));
  assert.deepEqual(nextOffersFor({ offers: noOption, held_offers: heldMonthly, moment: 'holding' }).map(link => link.offer_id), ['offer:book']);
});

test('drops a target the buyer holds: the same option when one is named, any option when none is', () => {
  const lifetime = [{ offer_id: 'offer:club', price_option_id: 'price:lifetime' }];
  assert.deepEqual(nextOffersFor({ offers, held_offers: lifetime, moment: 'holding' }).map(link => link.offer_id), ['offer:book']);
  assert.deepEqual(nextOffersFor({ offers, held_offers: [...heldMonthly, { offer_id: 'offer:book', price_option_id: 'price:once' }], moment: 'holding' }).map(link => link.price_option_id), ['price:lifetime']);
  assert.deepEqual(nextOffersFor({ offers, held_offers: [...heldMonthly, { offer_id: 'offer:book' }], moment: 'holding' }).map(link => link.offer_id), ['offer:club']);
});

test('drops a different offer whose access the buyer already holds, but not the same offer', () => {
  assert.deepEqual(ask({ held_access_refs: ['access:recipes'] }).map(link => link.offer_id), ['offer:club']);
  assert.equal(ask({ held_access_refs: ['access:bread'] }).length, 2);
  assert.equal(ask({ held_access_refs: ['access:recipes', 'access:bread'] })[0].price_option_id, 'price:lifetime');
  const partly = offers.map(row => (row.id === 'offer:book' ? { ...row, access_refs: ['access:recipes', 'access:extra'] } : row));
  assert.equal(nextOffersFor({ offers: partly, held_offers: heldMonthly, held_access_refs: ['access:recipes'], moment: 'holding' }).length, 2);
});

test('de-duplicates by offer and price option across sources, keeping the first', () => {
  const two = [...offers, { id: 'offer:other', price_options: [], leads_to: [{ offer_id: 'offer:book', relation: 'upsell', shown_when: ['holding'] }, { offer_id: 'offer:club', price_option_id: 'price:lifetime', relation: 'x', shown_when: ['holding'] }] }];
  const links = nextOffersFor({ offers: two, held_offers: [...heldMonthly, { offer_id: 'offer:other' }], moment: 'holding' });
  assert.equal(links.length, 2);
  assert.deepEqual(links.map(link => link.from_offer_id), ['offer:club', 'offer:club']);
  const twice = offers.map(row => (row.id === 'offer:club' ? { ...row, leads_to: [...row.leads_to, ...row.leads_to] } : row));
  assert.equal(nextOffersFor({ offers: twice, held_offers: heldMonthly, moment: 'holding' }).length, 2);
});

test('empty or malformed leads_to, unknown targets and bad input are ignored', () => {
  const messy = [
    { id: 'offer:a', leads_to: [] },
    { id: 'offer:b', leads_to: 'offer:book' },
    { id: 'offer:c', leads_to: [null, 7, 'x', { relation: 'upsell', shown_when: ['holding'] }, { offer_id: 'offer:book' }, { offer_id: 'offer:book', shown_when: [] }, { offer_id: 'offer:book', shown_when: 'holding' }] },
    { id: 'offer:d', leads_to: [{ offer_id: 'offer:ghost', relation: 'upsell', shown_when: ['holding'] }] },
    { id: 'offer:e' },
    null,
    { id: 'offer:book', price_options: [option('price:once')] },
  ];
  const held = ['offer:a', 'offer:b', 'offer:c', 'offer:d', 'offer:e', 'offer:missing'].map(offer_id => ({ offer_id }));
  assert.deepEqual(nextOffersFor({ offers: messy, held_offers: held, moment: 'holding' }), []);
  for (const input of [undefined, {}, { offers: null, moment: 'holding' }, { offers, held_offers: 'x', moment: 'holding' }, { offers, held_offers: [null, {}, 4], moment: 'holding' }]) assert.deepEqual(nextOffersFor(input), []);
  assert.equal(readLeadsTo({ offer_id: 'offer:b', shown_when: ['holding'] }).relation, null);
});

test('in_cart is carried as written when it is swap or add, else null', () => {
  const marked = offers.map(row => (row.id === 'offer:club' ? { ...row, leads_to: [
    { ...row.leads_to[0], in_cart: 'swap' }, { ...row.leads_to[1], in_cart: 'add' }, { ...row.leads_to[2], in_cart: 'replace' },
  ] } : row));
  assert.deepEqual(nextOffersFor({ offers: marked, held_offers: heldMonthly, moment: 'holding' }).map(link => link.in_cart), ['swap', 'add']);
  assert.equal(nextOffersFor({ offers: marked, held_offers: heldMonthly, moment: 'declined' })[0].in_cart, null);
  assert.equal(readLeadsTo({ offer_id: 'offer:b', shown_when: ['in-cart'], in_cart: ' add ' }).in_cart, 'add');
});
