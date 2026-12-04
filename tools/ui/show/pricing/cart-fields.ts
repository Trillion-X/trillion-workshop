// tools/ui/show/pricing/cart-fields.ts
//
// PURPOSE
//   The form fields a cart posts its items in, written and read in one place: `items.<n>.offerId`, `items.<n>.priceOptionId`
//   and, for a price the buyer picked, `items.<n>.customerSelectedAmountCents`, n counting from 0. Cart.tsx writes them; the
//   page that receives the post reads them back into the items a cart checkout takes
//   (tools/take-payments startAStripeCartCheckout, tools/funnels-and-offers read-data/cart.mjs readACart).
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure: names and values in, names and values out.
//   2. Reading takes items 0, 1, 2, ... in order and stops at the first number with no offer; a field it does not name is
//      ignored. Whether the items make a cart the checkout takes is the checkout's to say, not this file's.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

/** One item of a cart as a form carries it. */
export type CartFieldItem = { offerId: string; priceOptionId: string; customerSelectedAmountCents?: number | string };

const FIELDS = ['offerId', 'priceOptionId', 'customerSelectedAmountCents'] as const;

/** The fields that carry `items`, name -> value. */
export function cartItemFields(items: readonly CartFieldItem[]): Record<string, string> {
  const fields: Record<string, string> = {};
  items.forEach((item, index) => {
    for (const field of FIELDS) {
      const value = item[field];
      if (value !== undefined && value !== '') fields[`items.${index}.${field}`] = String(value);
    }
  });
  return fields;
}

/** The items a posted form (or a query) carries, read back from its fields. */
export function cartItemsFromFields(fields: { get(name: string): unknown } | Readonly<Record<string, unknown>>): CartFieldItem[] {
  const read = (name: string) => {
    const value = typeof (fields as { get?: unknown }).get === 'function'
      ? (fields as { get(name: string): unknown }).get(name)
      : (fields as Readonly<Record<string, unknown>>)[name];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  const items: CartFieldItem[] = [];
  for (let index = 0; ; index += 1) {
    const offerId = read(`items.${index}.offerId`);
    if (!offerId) return items;
    const amount = read(`items.${index}.customerSelectedAmountCents`);
    items.push({ offerId, priceOptionId: read(`items.${index}.priceOptionId`) ?? '', ...(amount ? { customerSelectedAmountCents: amount } : {}) });
  }
}
