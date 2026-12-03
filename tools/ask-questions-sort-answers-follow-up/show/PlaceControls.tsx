// tools/ask-questions-sort-answers-follow-up/show/PlaceControls.tsx
//
// PURPOSE
//   The three controls a page asks the places of a person with (read-data/places.ts holds the data and the conversions): a
//   country, a region of that country, and a phone number with its country's calling code. Each is the licensed Coss
//   Combobox (a searchable list opening from a button, after the 21st.dev Country Combobox, id 26105, and the phone input with a
//   country menu, ids 26886 and 32053) composed with the shared Input; no list or box is drawn by hand.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Each takes the answer as a string and reports a new one through `onChange`. The picker reads the same catalogue as validation.
//   2. Country and region keep stable codes, while the control displays names. A stale region is shown as an empty choice.
//   3. The words are `words` (show/place-words.json is what is said when a page gives none); no product word is written here.
//   4. The phone's country is the person's own pick while they type; the E.164 answer is rebuilt from it and the digits on every
//      change, and read back (splitPhone) only when the control opens on an answer already given.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React from 'react';
import { ChevronsUpDownIcon, SearchIcon } from 'lucide-react';
import { Container } from '../../ui/show/container/index.ts';
import { Text } from '../../ui/show/text/Text.tsx';
import { Input } from '../../ui/show/coss/ui/input.tsx';
import { cn } from '../../ui/show/coss/lib/utils.ts';
import { Combobox, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList, ComboboxPopup, ComboboxTrigger } from '../../ui/show/coss/ui/combobox.tsx';
import { selectTriggerIconClassName, selectTriggerVariants } from '../../ui/show/coss/ui/select.tsx';
import placeWords from './place-words.json' with { type: 'json' };
import { COUNTRIES, DIALING_COUNTRIES, countryOf, flagOf, phoneOf, regionsOf, splitInternationalPhone, splitPhone, type Country, type DialingCountry, type Region } from '../read-data/places.ts';

export type PlaceWords = typeof placeWords;

const FIELD = 'bg-[var(--bg-primary)]';
const DEFAULT_COUNTRY = DIALING_COUNTRIES.find(country => country.id === 'US') ?? DIALING_COUNTRIES[0]!;

type Place = { id: string; name: string };

// One searchable list of places opening from a button that shows the pick (or the placeholder): the shared Combobox, its search
// box in the popup and the answers below it, typed to narrow. `shown` draws the pick in the button, `listed` one place in the list.
function PlacePicker<T extends Place>({ id, label, items, selected, placeholder, words, disabled, className, onPick, shown, listed }: {
  id?: string; label: string; items: readonly T[]; selected: T | undefined; placeholder: string; words: PlaceWords; disabled?: boolean; className?: string; onPick: (item: T) => void;
  shown: (item: T) => React.ReactNode; listed: (item: T) => React.ReactNode;
}) {
  const triggerLabel = React.useId();
  const searchLabel = React.useId();
  return (
    <Combobox items={items as T[]} value={selected ?? null} onValueChange={(item: T | null) => { if (item) onPick(item); }} itemToStringLabel={(item: T) => item.name} itemToStringValue={(item: T) => item.id} isItemEqualToValue={(a: T, b: T) => a.id === b.id} disabled={disabled}>
      <ComboboxTrigger id={id} aria-labelledby={triggerLabel} className={cn(selectTriggerVariants({ size: 'lg' }), FIELD, className)}>
        <Text as="span" id={triggerLabel} className="sr-only">{label}</Text>
        <Container as="span" layout="horizontal" alignItems="center" className="min-w-0 flex-1 truncate text-left">
          {selected ? shown(selected) : <Text as="span" variant="body" className="text-muted-foreground">{placeholder}</Text>}
        </Container>
        <ChevronsUpDownIcon className={selectTriggerIconClassName} />
      </ComboboxTrigger>
      <ComboboxPopup aria-label={label} className="bg-[var(--bg-surface)]">
        <Container className="border-b p-2">
          <Text as="span" id={searchLabel} className="sr-only">{words.search_placeholder}</Text>
          <ComboboxInput showTrigger={false} startAddon={<SearchIcon />} placeholder={words.search_placeholder} aria-labelledby={searchLabel} />
        </Container>
        <ComboboxEmpty>{words.search_none}</ComboboxEmpty>
        <ComboboxList>
          {(item: T) => <ComboboxItem key={item.id} value={item}>{listed(item)}</ComboboxItem>}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

// A country's flag and a text after it, on one line.
const withFlag = (country: Country, text: string) => (
  <Container as="span" layout="horizontal" alignItems="center" gap="sm" className="min-w-0">
    <Text as="span" variant="body" aria-hidden="true">{flagOf(country.id)}</Text>
    <Text as="span" variant="body" className="truncate">{text}</Text>
  </Container>
);

export type PlaceControlProps = { id: string; label: string; value: string; onChange: (value: string) => void; required?: boolean; placeholder?: string; words?: Partial<PlaceWords> };

/** A country asked by name with its flag, searched by typing; the answer is its ISO code. */
export function CountryControl({ id, label, value, onChange, placeholder, words: given }: PlaceControlProps) {
  const words = { ...placeWords, ...given };
  return (
    <PlacePicker<Country> id={id} label={label} items={COUNTRIES} selected={countryOf(value)} placeholder={placeholder ?? words.country_placeholder} words={words}
      onPick={country => onChange(country.id)} shown={country => withFlag(country, country.name)} listed={country => withFlag(country, country.name)} />
  );
}

/** A region (state, province) of the country the page names, searched by typing; the answer is its ISO 3166-2 code. */
export function RegionControl({ id, label, value, onChange, countryId, placeholder, words: given }: PlaceControlProps & { countryId?: string }) {
  const words = { ...placeWords, ...given };
  const country = countryOf(countryId);
  if (!country) return <Text as="p" variant="caption" className="text-muted-foreground">{words.region_need_country}</Text>;
  const list = regionsOf(country.id);
  if (list.length === 0) return <Text as="p" variant="caption" className="text-muted-foreground">{words.region_none}</Text>;
  const selected = list.find(region => region.id === value);
  const name = (region: Region) => <Text as="span" variant="body" className="truncate">{region.name}</Text>;
  return (
    <PlacePicker<Region> id={id} label={label} items={list} selected={selected} placeholder={placeholder ?? words.region_placeholder} words={words}
      onPick={region => onChange(region.id)} shown={name} listed={name} />
  );
}

/** A phone number: the country's calling code picked from a searchable list with flags, then the digits. The answer is E.164. */
export function PhoneControl({ id, label, value, onChange, required, placeholder, words: given }: PlaceControlProps) {
  const words = { ...placeWords, ...given };
  const [start] = React.useState(() => splitPhone(value, DEFAULT_COUNTRY));
  const [country, setCountry] = React.useState<DialingCountry>(start.country);
  const [national, setNational] = React.useState(start.national);
  const change = (next: DialingCountry, typed: string) => {
    const international = splitInternationalPhone(typed, next);
    const enteredCountry = international?.country ?? next;
    const enteredDigits = international?.national ?? typed;
    setCountry(enteredCountry);
    setNational(enteredDigits);
    onChange(!international && typed.trim().startsWith('+') ? typed.trim() : phoneOf(enteredCountry, enteredDigits));
  };
  return (
    <Container layout="horizontal" alignItems="start" gap="sm" width="full">
      <PlacePicker<DialingCountry> label={words.code_label} items={DIALING_COUNTRIES} selected={country} placeholder={words.code_label} words={words} className="w-auto min-w-0 shrink-0 sm:w-auto" onPick={next => change(next, national)}
        shown={item => withFlag(item, `+${item.dial}`)}
        listed={item => (
          <Container as="span" layout="horizontal" alignItems="center" justifyContent="between" gap="md" className="min-w-0">
            {withFlag(item, item.name)}
            <Text as="span" variant="body" className="shrink-0 text-muted-foreground">+{item.dial}</Text>
          </Container>
        )} />
      <Input id={id} type="tel" inputMode="tel" autoComplete="tel-national" aria-label={label} placeholder={placeholder ?? words.phone_placeholder} required={required} size="lg" className={cn(FIELD, "min-w-0 flex-1")} value={national} onChange={event => change(country, event.target.value.replace(/[^+\d\s()-]/g, ''))} />
    </Container>
  );
}
