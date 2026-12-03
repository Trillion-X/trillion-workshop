// tools/ask-questions-sort-answers-follow-up/read-data/places.ts
//
// PURPOSE
//   The places a person names in a form: a country, a region of it (a state, a province), and a phone number with its country's
//   calling code. The lists are DATA (data/places-countries.json, data/places-regions.json); this file reads them and holds the
//   three plain conversions between what a person sees and what an answer keeps.
//
// WHAT AN ANSWER KEEPS
//   country  the ISO 3166-1 alpha-2 code, upper case ("US").
//   region   the ISO 3166-2 code ("US-TX"); the country it belongs to is the code's first two letters.
//   phone    E.164: "+", the country's calling code, and the digits, 7 to 15 digits in all ("+15125550123").
//   A person sees names, never codes: the country and region by their English names, the phone as the calling code's country
//   with its flag and the digits as typed.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The validator and the controls read the same catalogue. Nothing here reads the window or fetches.
//   2. A calling code shared by several countries (+1, +7, +44) belongs to the one marked `main` in the file when a number is read
//      back from its E.164 form; a person who picked another country keeps that pick while they type (the control's own state).
//   3. The flag is the two regional-indicator letters of the country code. A system with no flag glyphs draws the two letters,
//      which still name the country.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import countriesFile from '../data/places-countries.json' with { type: 'json' };
import regionsFile from '../data/places-regions.json' with { type: 'json' };

type Prefix = { match: string; replace: string; lengths: number[]; pattern: string };
export type Country = { id: string; name: string; dial: string | null; main: boolean; prefix?: Prefix };
export type DialingCountry = Country & { dial: string };
export type Region = { id: string; name: string };

const displayNames = new Intl.DisplayNames('en', { type: 'region' });
const collator = new Intl.Collator('en');
export const COUNTRIES: readonly Country[] = countriesFile.countries
  .map(country => ({ ...country, name: displayNames.of(country.id) ?? country.id }))
  .sort((a, b) => collator.compare(a.name, b.name));
const BY_ID = new Map(COUNTRIES.map(country => [country.id, country]));
export const DIALING_COUNTRIES = COUNTRIES.filter((country): country is DialingCountry => country.dial !== null);
const BY_DIAL = new Map<string, DialingCountry>();
for (const country of DIALING_COUNTRIES) if (country.main || !BY_DIAL.has(country.dial)) BY_DIAL.set(country.dial, country);
const LONGEST_DIAL = Math.max(...DIALING_COUNTRIES.map(country => country.dial.length));

export const countryOf = (id: string | undefined | null): Country | undefined => (id ? BY_ID.get(id) : undefined);

/** The flag of a country, from its code. */
export const flagOf = (id: string): string => String.fromCodePoint(...[...id.toUpperCase()].map(letter => 0x1f1e6 + letter.charCodeAt(0) - 65));

/** The digits in a text, none of the rest. */
export const digitsOf = (text: string): string => text.replace(/\D/g, '');

/** An E.164 number from a country and the digits typed after its calling code; empty when there are none. */
export function phoneOf(country: DialingCountry, national: string): string {
  const digits = digitsOf(national);
  const significant = withoutNationalPrefix(country.prefix, digits);
  return significant ? `+${country.dial}${significant}` : '';
}


/**
 * Apply the country's national-prefix rule only when it yields a possible national number.
 * This keeps meaningful leading digits, including those that only resemble a domestic prefix.
 * The prefix and numbering-plan metadata come from libphonenumber-js (MIT).
 */
function withoutNationalPrefix(prefix: Prefix | undefined, digits: string): string {
  if (!prefix || !digits) return digits;
  const rule = new RegExp(`^(?:${prefix.match})`);
  const matched = rule.exec(digits);
  if (!matched) return digits;
  const replacement = prefix.replace && matched.length > 1 && matched.at(-1) ? prefix.replace : '';
  const candidate = digits.replace(rule, replacement);
  if (!prefix.lengths.includes(candidate.length)) return digits;
  const viable = new RegExp('^(?:' + prefix.pattern + ')$');
  return viable.test(digits) && !viable.test(candidate) ? digits : candidate;
}

/** The country and the digits of an E.164 number; a text that is not one is the digits of `fallback`'s number. */
export function splitInternationalPhone(value: string, preferred?: DialingCountry): { country: DialingCountry; national: string } | undefined {
  const text = value.trim();
  if (!text.startsWith('+')) return undefined;
  const digits = digitsOf(text);
  for (let length = Math.min(LONGEST_DIAL, digits.length); length > 0; length--) {
    const dial = digits.slice(0, length);
    const country = preferred?.dial === dial ? preferred : BY_DIAL.get(dial);
    if (country) return { country, national: digits.slice(length) };
  }
  return undefined;
}

export function splitPhone(value: string, fallback: DialingCountry) {
  return splitInternationalPhone(value, fallback) ?? { country: fallback, national: digitsOf(value) };
}

const ALL_REGIONS: Record<string, readonly Region[]> = regionsFile.regions;

/** The places the person can actually choose, shared by the control and the answer check. */
export function regionsOf(countryId: string): readonly Region[] {
  return ALL_REGIONS[countryId] ?? [];
}

export function regionName(id: string): string {
  return regionsOf(id.slice(0, 2)).find(region => region.id === id)?.name ?? id;
}
