'use client';

// Reusable cart presentation. The host supplies selections and the payment owner's
// quote; this component never computes a discount, entitlement or checkout price.
import React, { useEffect, useId, useState } from 'react';
import { Button } from '../button/Button.tsx';
import { Input } from '../input/Input.tsx';
import { Checkbox } from '../coss/ui/checkbox.tsx';
import { SegmentedControl } from '../segmented-control/SegmentedControl.tsx';
import { Text } from '../text/Text.tsx';
import { Container } from '../container/container.tsx';
import { Icon } from '../icon/Icon.tsx';
import { ArrowLeft, Trash2 } from 'lucide-react';
import { centsOf } from '../pricing/card-type.ts';

export type CartSelection = { offer_id: string; price_option_id: string; quantity?: number; unit_count?: number; customer_selected_amount_cents?: number };
export type CartAmountChoice = { currency: string; min_cents: number; max_cents?: number | null; suggested_cents: number[]; allow_custom: boolean; allow_free?: boolean };
export type CartOptionView = { id: string; label: string; selection: CartSelection; amountChoice?: CartAmountChoice;
  quantityRange?: { minimum: number; maximum: number } | null };
export type CartItemView = { selection: CartSelection; name: string; optionLabel: string; checkoutNote?: string;
  options: CartOptionView[]; quantityRange?: { minimum: number; maximum: number } | null };
export type CartQuote = { amountDueTodayCents: string; recurringAmountCents: string; currency: string; interval: string | null;
  lines: { offerId: string; priceOptionId: string; offerLabel: string; priceLabel: string; amountDueTodayCents: string;
    recurringAmountCents: string; quantity: number; unitCount: number; quantityRange?: { minimum: number; maximum: number } | null; codeNotice?: string }[] };
type CartCharge = { amountDueTodayCents: string; recurringAmountCents: string; currency: string; interval: string | null };
export type CartRecommendation = { id: string; title: string; detail: string; action: 'add' | 'swap';
  relation?: string | null; selection: CartSelection; replacesOfferIds: string[];
  optionLabel?: string; charge?: CartCharge; resultingCart?: CartCharge; resultingItemCount?: number };
export type ShoppingCartProps = {
  items: CartItemView[]; quote: CartQuote | null; recommendations?: CartRecommendation[];
  pending?: boolean; starting?: boolean; error?: string | null; notice?: string | null; onRemove: (id: string) => void;
  onChange: (selection: CartSelection) => void; onRecommend: (recommendation: CartRecommendation) => void;
  onOptionChange: (selection: CartSelection, option: CartOptionView) => void;
  amountAllowed: (policy: CartAmountChoice, amount: number | null | undefined) => boolean;
  onCheckout: () => void; onContinueShopping?: () => void;
};
const money = (cents: string, currency: string) => new Intl.NumberFormat('en-US', {
  style: 'currency', currency, minimumFractionDigits: Number(cents) % 100 ? 2 : 0, maximumFractionDigits: 2,
}).format(Number(cents) / 100);

// The current price always comes from the payment owner's quote. Catalog labels only name
// the alternative that has not been selected yet. Never recalculate cents in this UI.
function chargeWords(charge: CartCharge, optionLabel?: string): string {
  const today = money(charge.amountDueTodayCents, charge.currency);
  const recurring = money(charge.recurringAmountCents, charge.currency);
  if (Number(charge.recurringAmountCents) > 0) {
    const cadence = charge.interval === 'month' ? '/mo' : charge.interval === 'year' ? '/yr' : ` each ${charge.interval ?? 'billing period'}`;
    return charge.amountDueTodayCents === charge.recurringAmountCents ? `${today}${cadence}` : `${today} today, then ${recurring}${cadence}`;
  }
  return /\blifetime\b/i.test(optionLabel ?? '') ? `${today} once · Lifetime` : `${today} once`;
}

function ContributionChoice({ item, policy, disabled, amountAllowed, onChange, onInvalid }: {
  item: CartItemView; policy: CartAmountChoice; disabled?: boolean;
  amountAllowed: ShoppingCartProps['amountAllowed']; onChange: ShoppingCartProps['onChange']; onInvalid: (key: string, invalid: boolean) => void;
}) {
  const chosen = item.selection.customer_selected_amount_cents;
  const [typed, setTyped] = useState<string | null>(null);
  const typedCents = typed === null ? chosen : centsOf(typed);
  const valid = amountAllowed(policy, typedCents);
  const key = JSON.stringify([item.selection.offer_id, item.selection.price_option_id]);
  useEffect(() => { onInvalid(key, !valid); return () => onInvalid(key, false); }, [key, valid]);
  return <div className="flex flex-col gap-3" role="group" aria-label={`Contribution for ${item.name}`}>
    <Text>Choose your contribution</Text>
    <div className="flex flex-wrap gap-2">
      {policy.suggested_cents.map(cents => <Button key={cents} variant="secondary" size="sm" disabled={disabled}
        aria-pressed={chosen === cents && typed === null} onClick={() => { setTyped(null); onChange({ ...item.selection, customer_selected_amount_cents: cents }); }}>
        {money(String(cents), policy.currency)}
      </Button>)}
    </div>
    {policy.allow_custom ? <Input label={`Your contribution for ${item.name} (${policy.currency.toUpperCase()})`} type="text" inputMode="decimal" autoComplete="off"
      value={typed ?? (chosen == null ? '' : String(chosen / 100))} disabled={disabled} aria-invalid={!valid}
      onChange={event => { const value = event.target.value; setTyped(value); const amount = centsOf(value); if (amountAllowed(policy, amount)) onChange({ ...item.selection, customer_selected_amount_cents: amount! }); }} /> : null}
    {!valid ? <Text role="alert">Choose a published amount{policy.allow_custom ? ` or enter an amount from ${money(String(policy.min_cents), policy.currency)}${policy.max_cents == null ? '' : ` to ${money(String(policy.max_cents), policy.currency)}`}` : ''}.</Text> : null}
  </div>;
}

export function ShoppingCart({ items, quote, recommendations = [], pending, starting, error, notice, onRemove, onChange, onOptionChange, amountAllowed, onRecommend, onCheckout, onContinueShopping }: ShoppingCartProps) {
  const titleId = useId();
  const consentId = useId();
  const [agreed, setAgreed] = useState(false);
  const [invalidChoices, setInvalidChoices] = useState<Record<string, boolean>>({});
  const choiceValidity = (key: string, invalid: boolean) => setInvalidChoices(current => current[key] === invalid ? current : { ...current, [key]: invalid });
  // A new quoted commitment always needs to be seen before its consent is reused.
  const commitment = JSON.stringify(quote && [quote.amountDueTodayCents, quote.recurringAmountCents, quote.interval, quote.currency,
    quote.lines.map(line => [line.offerId, line.priceOptionId, line.amountDueTodayCents, line.quantity, line.unitCount])]);
  const [agreedCommitment, setAgreedCommitment] = useState<string | null>(null);
  const consented = agreed && agreedCommitment === commitment;
  const blocked = !items.length || !quote || pending || starting || !consented || Object.values(invalidChoices).some(Boolean);
  return (
    <section aria-labelledby={titleId} className="flex w-full min-w-0 flex-col gap-6" data-shopping-cart>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <Text as="h1" variant="heading-xl" id={titleId} className="m-0">Your cart</Text>
        {onContinueShopping ? <Button variant="secondary" size="md" className="min-h-11" disabled={starting} onClick={onContinueShopping}>
          <Icon icon={ArrowLeft} size="md" aria-hidden="true" />Continue shopping
        </Button> : null}
      </header>
      <div className="grid min-w-0 grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(17rem,22rem)]">
        <Container layout="vertical" gap="lg" className="min-w-0">
          {!items.length ? <Container border="all" rounded="lg" padding="xl">
            <Text as="p" variant="body" color="secondary">Your cart is empty. Choose a program or coaching option to get started.</Text>
          </Container> : (
            <ul className="flex min-w-0 list-none flex-col gap-3 p-0 m-0">
              {items.map(item => {
                const line = quote?.lines.find(candidate => candidate.offerId === item.selection.offer_id && candidate.priceOptionId === item.selection.price_option_id);
                const range = line?.quantityRange ?? item.quantityRange;
                const option = item.options.find(candidate => candidate.id === item.selection.price_option_id);
                const charge = line && quote ? { ...line, currency: quote.currency, interval: quote.interval } : undefined;
                const selectedCharge = charge ? chargeWords(charge, item.optionLabel) : item.optionLabel;
                return <Container as="li" key={item.selection.offer_id} data-cart-offer={item.selection.offer_id} data-cart-price-option={item.selection.price_option_id}
                  layout="vertical" gap="md" border="all" rounded="lg" padding="lg" className="min-w-0">
                  <Container layout="horizontal" alignItems="center" justifyContent="between" gap="md">
                    <Text as="h3" variant="heading" weight="semibold" leading="snug" className="m-0 min-w-0">{item.name}</Text>
                    <Button variant="danger-hover" size="icon" className="min-w-11 min-h-11 shrink-0" disabled={starting} aria-label={`Remove ${item.name}`} onClick={() => onRemove(item.selection.offer_id)}>
                      <Icon icon={Trash2} size="lg" aria-hidden="true" />
                    </Button>
                  </Container>
                  {item.options.length > 1 ? <SegmentedControl layout="cards" ariaLabel={`Payment option for ${item.name}`} value={item.selection.price_option_id}
                    items={item.options.map(candidate => ({ ...candidate, label: candidate.id === item.selection.price_option_id ? selectedCharge : candidate.label }))}
                    disabled={starting} onValueChange={id => { const next = item.options.find(candidate => candidate.id === id); if (next) onOptionChange(item.selection, next); }} />
                    : <Text as="p" variant="body-lg" weight="semibold" tabular data-cart-line-charge className="m-0">{selectedCharge}</Text>}
                  {option?.amountChoice ? <ContributionChoice key={`${item.selection.offer_id}:${option.id}`} item={item} policy={option.amountChoice}
                    amountAllowed={amountAllowed} disabled={starting} onChange={onChange} onInvalid={choiceValidity} /> : null}
                  {range ? <Input type="number" label={`Quantity for ${item.name}`} min={range.minimum} max={range.maximum} step={1}
                    value={item.selection.quantity ?? range.minimum} disabled={starting}
                    onChange={event => { const quantity = Number(event.target.value); if (Number.isSafeInteger(quantity) && quantity >= range.minimum && quantity <= range.maximum) onChange({ ...item.selection, quantity }); }} /> : null}
                  {item.checkoutNote ? <Text as="p" variant="body-xs" color="secondary" leading="snug">{item.checkoutNote}</Text> : null}
                  {line?.codeNotice ? <Text as="p" variant="body-xs" color="secondary">{line.codeNotice}</Text> : null}
                </Container>;
              })}
            </ul>
          )}
          <div aria-live="polite" aria-atomic="true" className="empty:hidden">
            {notice ? <Text as="p" variant="body-xs" color="success" role="status">{notice}</Text> : null}
            {pending ? <Text as="p" variant="body-xs" color="secondary">Updating your cart…</Text> : null}
            {error ? <Text as="p" variant="body" color="error" role="alert">{error}</Text> : null}
          </div>
          {recommendations.length ? <section className="flex min-w-0 flex-col gap-2" aria-label="Options for your cart">
            <Text as="h2" variant="body" weight="semibold" className="m-0">Options for your cart</Text>
            {recommendations.map(recommendation => <Container key={recommendation.id} border="all" rounded="lg" padding="md" layout="horizontal" wrap alignItems="center" justifyContent="between" gap="md">
              <Container layout="vertical" gap="xs" flex={1} className="min-w-0">
                <Text as="p" variant="body" weight="medium" leading="snug" className="m-0">{recommendation.title}</Text>
                <Text as="p" variant="body" weight="semibold" tabular className="m-0">
                  {recommendation.charge ? chargeWords(recommendation.charge, recommendation.optionLabel) : recommendation.detail}
                </Text>
                {recommendation.resultingCart && Number(recommendation.resultingItemCount) > 1 ?
                  <Text as="p" variant="body-xs" color="secondary" className="m-0">Cart total: {chargeWords(recommendation.resultingCart)}</Text> : null}
              </Container>
              <Button variant="secondary" size="md" className="min-h-11 shrink-0" disabled={pending || starting} onClick={() => onRecommend(recommendation)}>
                {recommendation.action === 'swap' ? 'Switch' : 'Add to cart'}
              </Button>
            </Container>)}
          </section> : null}
        </Container>
        {quote && items.length ? <Container as="aside" aria-label="Order total" border="all" rounded="lg" padding="lg" gap="lg" className="min-w-0">
          <Container layout="horizontal" alignItems="center" justifyContent="between" gap="md">
            <Text as="h3" variant="body" weight="semibold" color="secondary" className="m-0">Due today</Text>
            <Text as="strong" variant="heading-2xl" weight="bold" leading="tight" tabular data-cart-due-today className="m-0 text-[clamp(1.48rem,2.7vw,2.42rem)] tracking-tight">{money(quote.amountDueTodayCents, quote.currency)}</Text>
          </Container>
          {Number(quote.recurringAmountCents) > 0 ? <Container layout="horizontal" alignItems="center" justifyContent="between" gap="sm">
            <Text as="span" variant="body-xs" color="secondary">Renews {quote.interval === 'month' ? 'monthly' : quote.interval === 'year' ? 'yearly' : `each ${quote.interval}`}</Text>
            <Text as="span" variant="body" weight="semibold" tabular data-cart-renewal>{money(quote.recurringAmountCents, quote.currency)}</Text>
          </Container> : null}
          <Container as="label" htmlFor={consentId} data-cart-consent layout="horizontal" alignItems="center" gap="md" padding="md" border="all" rounded="lg" background="secondary" className="min-h-11 cursor-pointer">
            <Checkbox id={consentId} className="size-6 border-[var(--text-secondary)]" checked={consented} disabled={pending || starting} onCheckedChange={value => { setAgreed(value === true); setAgreedCommitment(commitment); }} />
            <Text as="span" variant="body-xs" leading="snug">I agree to the prices, billing schedule and terms shown for these items.</Text>
          </Container>
          <Button variant="primary" size="lg" fullWidth wrap disabled={blocked} onClick={onCheckout}>
            {starting ? 'Opening secure checkout…' : 'Continue to secure checkout'}
          </Button>
        </Container> : null}
      </div>
    </section>
  );
}
