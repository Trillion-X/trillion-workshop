// tools/ask-questions-sort-answers-follow-up/test/places.test.ts
//
// The phone, country and region question types: the lists they draw from, the conversions between what a person sees and what an
// answer keeps (E.164, ISO 3166-1, ISO 3166-2), the server's check of each answer through the types file's own rows, and the
// types' declared controls. The controls themselves are tsx and are drawn by the page: they are proved in a browser. Every number
// is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { COUNTRIES, DIALING_COUNTRIES, countryOf, flagOf, phoneOf, regionName, regionsOf, splitInternationalPhone, splitPhone, type DialingCountry } from '../read-data/places.ts';
import { validateAnswer, type AnswerValidationRules } from '../read-data/validate-answer.ts';
import { controlFor } from '../read-data/step-controls.ts';

const data = join(import.meta.dirname, '..', 'data');
const types = JSON.parse(readFileSync(join(data, 'question-types.json'), 'utf8')).rows as { questionTypeId: string; coerce: 'string'; validate: { rules: AnswerValidationRules } }[];
const rulesOf = (id: string) => types.find(type => type.questionTypeId === id)!.validate.rules;
const check = (id: string, raw: unknown, country?: string) => validateAnswer(raw, 'string', rulesOf(id), country ? { about: { country } } : undefined);
const dialing = (id: string): DialingCountry => DIALING_COUNTRIES.find(country => country.id === id)!;
const US = dialing('US');

test('the country list names each country once and keeps dialing metadata where available, and +1 and +7 belong to one country each', () => {
  assert.equal(COUNTRIES.length, 249);
  assert.equal(new Set(COUNTRIES.map(country => country.id)).size, COUNTRIES.length);
  for (const country of COUNTRIES) assert.match(country.id, /^[A-Z]{2}$/);
  for (const country of DIALING_COUNTRIES) assert.match(country.dial, /^[1-9][0-9]{0,3}$/);
  assert.equal(countryOf('AQ')?.dial, null);
  assert.equal(countryOf('AW')?.dial, '297');
  assert.equal(countryOf('AX')?.dial, '358');
  assert.equal(countryOf('SX')?.dial, '1');
  assert.equal(DIALING_COUNTRIES.some(country => country.id === 'AQ'), false);
  assert.equal(COUNTRIES.filter(country => country.dial === '1' && country.main).length, 1);
  assert.equal(COUNTRIES.filter(country => country.dial === '7' && country.main).length, 1);
  assert.equal(flagOf('US'), '\u{1F1FA}\u{1F1F8}');
});

test('a phone number is kept as E.164 and read back to its country and digits', () => {
  assert.equal(phoneOf(US, '(512) 555-0123'), '+15125550123');
  assert.equal(phoneOf(US, ''), '');
  assert.equal(phoneOf(dialing('GB'), '20 7946 0958'), '+442079460958');
  assert.equal(phoneOf(dialing('GB'), '020 7946 0958'), '+442079460958');
  assert.equal(phoneOf(dialing('IT'), '02 5550 1234'), '+390255501234');
  assert.equal(phoneOf(dialing('FR'), '01 23 45 67 89'), '+33123456789');
  assert.equal(check('phone', phoneOf(US, '1'.repeat(30))).ok, false);
  assert.deepEqual(splitPhone('+442079460958', US), { country: countryOf('GB')!, national: '2079460958' });
  assert.deepEqual(splitPhone('+15125550123', dialing('GB')).country.id, 'US');
  assert.deepEqual(splitPhone('+76123456789', US).country.id, 'RU');
  assert.deepEqual(splitPhone('5125550123', US), { country: US, national: '5125550123' });
  assert.equal(splitPhone('', US).national, '');
  assert.equal(splitInternationalPhone('+1 416 555 0123', dialing('CA'))?.country.id, 'CA');
  assert.deepEqual(splitInternationalPhone('+44 (20) 7946-0958', US), { country: dialing('GB'), national: '2079460958' });
});

test('the server takes a phone in E.164, a country in the list and a region as an ISO 3166-2 code', () => {
  assert.equal(check('phone', '+15125550123').ok, true);
  for (const bad of ['5125550123', '+0125550123', '+1512', '+1512555012345678', '+1 512 555 0123', 'call me']) assert.equal(check('phone', bad).ok, false, bad);
  assert.equal(check('country', 'US').ok, true);
  for (const bad of ['us', 'USA', 'ZZ', 'Canada']) assert.equal(check('country', bad).ok, false, bad);
  for (const country of COUNTRIES) assert.equal(check('country', country.id).ok, true, country.id);
  assert.equal(check('region', 'US-TX', 'US').ok, true);
  assert.equal(check('region', 'AD-02', 'AD').ok, true);
  assert.equal(check('region', 'US-TX').ok, false);
  assert.equal(check('region', 'US-TX', 'CA').ok, false);
  for (const bad of ['TX', 'US-', 'us-tx', 'US-TEXAS', 'US-QQ']) assert.equal(check('region', bad, 'US').ok, false, bad);
  assert.equal(check('phone', '').ok, true);
});

test('each country with regions lists them by name with codes the server takes, and a region reads back its name', () => {
  const regions = regionsOf('US');
  assert.equal(regions.length, 51);
  assert.ok(regions.every(region => region.id.startsWith('US-') && check('region', region.id, 'US').ok));
  assert.equal(regions.find(region => region.id === 'US-TX')?.name, 'Texas');
  assert.equal(regionName('US-TX'), 'Texas');
  assert.deepEqual(regionsOf('AQ'), []);
  assert.equal(regionName('ZZ-1'), 'ZZ-1');
  for (const id of ['CA', 'AU', 'GB', 'MX', 'BR', 'IN']) assert.ok((regionsOf(id)).length > 0, id);
});

test('the three types draw the controls their rows declare, with no type named in the page', () => {
  assert.deepEqual(controlFor('phone'), { draw: 'phone' });
  assert.deepEqual(controlFor('country'), { draw: 'country' });
  assert.deepEqual(controlFor('region'), { draw: 'region' });
});
