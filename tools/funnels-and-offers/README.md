# tools/funnels-and-offers/

A person's sales funnels, read from their own records: the offers in order, the price a buyer is shown and where each outcome (bought, declined, anything they name) takes the buyer next; a funnel written as stages that point at workflow steps, offers, price options and measures; how many visitors reached and converted at each stage; and a new funnel drafted from a title and step names. Four Workshop tools run in the deployed tool container: `tool:walk-a-funnel`, `tool:read-a-funnel-definition`, `tool:measure-funnel-stages` and `tool:draft-a-funnel`. Ported from bitfield-packages `packages/funnel-offer-graph` (its resolver, its stage_address contract, its stage counting and its authoring builders); its canvas, tornado layout and drill-in drawer were not brought in (see Not brought in). Nothing here moves money or changes a price: a price shown is read.

## Files

| File | Purpose |
|------|---------|
| `read-data/funnel-flow.mjs` | `resolveFunnelFlow` (entry at its decided price, every step, breadth-first order, cycle-safe), `advanceFunnel`, `funnelStepAtCursor`, `resolveExperimentWinnerAmount`, `readFunnelNode`, `resolveCtaLinks`. |
| `read-data/next-offers.mjs` | `nextOffersFor({ offers, held_offers, held_access_refs, moment, from_offer_ids? })`: the links an offer row's `leads_to` (`{ offer_id, price_option_id?, relation, shown_when, in_cart? }`) shows at a moment, in the row's order, once per offer and option; leaves out a target not for sale, an option it lacks, one already held, and a different offer whose access is all held. `relation` is a label only. Also `readLeadsTo`. |
| `read-data/cart.mjs` | `readACart({ offers, items, held_offers?, held_access_refs?, suggestions? })`: what a cart page shows before paying, from the offer rows. `items` are the cart checkout's (`[{ offerId, priceOptionId, customerSelectedAmountCents? }]`). Answers `lines` (label, option label, cadence, amount due today, what repeats, and the cart `without` the line), `choices` (the picked offers' `leads_to` at the moment `in-cart`, each with its `in_cart`: `swap` replaces the item it leads from, `add` goes in beside it; a link with no `in_cart` is no cart choice; each carries the cart it makes as `items` and that cart's `totals`), `totals` (currency, payment mode, interval, due today, repeating) and `refused` (why the items cannot be one checkout). Every amount is take-payments' `quoteAnOption` and every rule its `combineCartQuotes`; a choice that would make a cart the checkout refuses, or an add whose offer is already in the cart or whose access the cart already gives for good, is left out; access an option gives only for some days (its `access_lasts_days`, such as a lifetime's free year of a coach) is not for good, so the add that carries it on is offered there and never beside a plan that includes it. |
| `read-data/bundle-savings.mjs` | `bundleSavingsOf({ bundle, offers })`: what a bundle offer row (`includes_offer_ids`) saves, per bundle price option, as `{ price_option_id, saved_cents, saved_percent }`, against the sum of the same kind of option (same `payment_timing` and `interval`) of each included offer for sale. The percent is rounded down, never up; an option with a missing or doubled matching option, another currency, or a sum not above its price is left out. A page fills the percent into its words row and gives the card `saving`. |
| `read-data/funnel-definition.mjs` | The stage_address contract: `readFunnelDefinition`, `resolveFunnelDefinition` (the blind `$ref` join), `liveVariantMapFromDecisions`, and the drafting builders `buildNewFunnelDefinition`, `appendStage`, `slugify`. |
| `read-data/stage-measures.mjs` | `reduceStageMeasures`: per-stage visits, conversions, rate and revenue from facts, for any group-by field and amount field. |
| `read-data/read-offers.ts` | `readCheckoutOffers`, `discoveredPriceCents`: the one reader of a person's offers, the rows of their offers list (`record:commercial-offer` records whose value is a `commercial-offer`; price options, trials, per-unit prices and curves, charge dimensions, a buyer-chosen amount, the price-discovery rule (`price_discovery`: `floor_cents` and optional `ceiling_cents`, equal meaning a fixed price; suggested amounts inline as `suggested_cents` or `suggested_multiples`, or as the rows of the list a `suggestion_rows` names, each row's value in `value_field` and its `shown` switch in `shown_field`; the row whose `custom_field` is true is the custom amount, and its `shown` switch is `allow_custom`, which may not also be stated), a quantity the buyer picks, the note beside the pay button, and `for_sale: false` keeping a retired offer out of what is sold). `tools/take-payments` prices, checks and sells from what it reads; any page that shows a price reads offers here. Its cases run in `tools/take-payments/test` (`read-offers-voluntary-policy`, `price-discovery`, `suggestion-rows`). |
| `read-data/plan-comparison.json` | What each plan includes, as one list every plan card reads: the plan rungs (offers sold today), the feature rows and how an offer is judged by each (`access`, `without_allowance`, `allowance_of`, `usage_of`, `every_account`), the requests that are a feature (`paths`) and the words a card and a refusal say. Moved from the Trillion engine's `product/plan-comparison.json`, which no engine code read. Rungs naming a plan that does not exist yet are not carried (their names are kept out of anything public). |
| `do-work/walk-a-funnel.mjs` | The command of `tool:walk-a-funnel`. |
| `do-work/read-a-funnel-definition.mjs` | The command of `tool:read-a-funnel-definition`. |
| `do-work/measure-funnel-stages.mjs` | The command of `tool:measure-funnel-stages`. |
| `do-work/draft-a-funnel.mjs` | The command of `tool:draft-a-funnel`. |
| `records.json` | The five tool rows, including the single offer writer. |
| `what-this-tool-does-and-how-to-run-it.json` | Lists `records.json`'s rows into the Workshop (`source:funnel-and-offer-tools`). |
| `part.json` | Public pure reference, flow and measure readers for other consumers; the commands keep using these same readers. |
| `read-data/offer-variants.mjs` | `resolveOfferVariants`: a row with `variant_of` (a price-test arm) reads as the row it varies, with `replace_words` applied to inherited words and its own fields winning. The reader resolves every row through it. |
| `test/offer-variants.test.mjs` | Variants, quantity, checkout note and retired offers through the reader. |
| `test/funnel-flow.test.mjs` | The package's resolver cases on a made-up bakery ladder. |
| `test/next-offers.test.mjs` | Every gating rule, the moments, order, de-duplication and malformed rows of the next-offer reader. |
| `test/cart.test.mjs` | Lines and totals from the rows, swap and add read only from `in_cart`, a link with no `in_cart` left out, the first price that keeps one interval, an add already in the cart or covered by its access dropped, held offers not offered, choices that would be refused left out, and refused carts (two intervals, not for sale, unknown price, a doubled offer). |
| `test/bundle-savings.test.mjs` | The $299/month against 3 x $249 case (59%, floored from 59.97) and lifetime (58%), rounding down, a missing option, another interval, another currency, an equal or dearer sum, an offer not for sale, two options of one kind, and an empty bundle. |
| `test/funnel-definition.test.mjs` | The contract, the join, the deletion test (a hiring pipeline) and the named-price-option rule. |
| `test/stage-measures.test.mjs` | The reducer. |
| `test/draft-a-funnel.test.mjs` | The builders and the command. |
| `test/emergent-funnels.test.mjs` | Forty funnels from forty domains resolve as data with no change to the resolver. |
| `test/plan-comparison.test.mjs` | Every plan rung names a sold offer and no name-only rung is published; every feature row has one id, a label and a rule an offer is judged by. |
| `test/funnels-and-offers-tools.test.mjs` | Each tool run the way its row runs it, the verify samples, refusals listing every problem. |

## Key Types / Functions

| Type / Function | Signature / Shape | Role |
|---|---|---|
| funnel-node | `{ id, entry?, offer: { amount_cents, name, recurring? }, transitions: [{ on, to }], route_path?, offer_ref? }` | One offer and the outcomes that move a buyer on. Outcomes are open strings. |
| `resolveFunnelFlow` | `(graphs, nodes, experiments?, variants?, offerExperiments?, graphId?) => flow \| null` | The flow; the entry shows the winning version of a settled experiment when one applies, else its own price. |
| `advanceFunnel` | `(flow, nodeId, outcome) => { next, target, terminal }` | A target that is not a node ends the flow. |
| funnel-definition | `{ kind, id, title?, stages: [{ stage_address, workflow_node_ref?, outcome_edges?, variant_surface_ref?, offer_price_ref?, price_option_ref?, metric_selectors?, title? }] }` | A funnel as stages that point at records kept elsewhere. |
| `resolveFunnelDefinition` | `(definitions, owners, funnelId?) => { id, title, stages } \| null` | Joins each stage to its records by `$ref` identity. |
| `reduceStageMeasures` | `(facts, stageIds, groupBy, amountField) => { [stage]: { visits, conversions, conversion_rate, revenue_cents } }` | Counts. |

## Invariants

- The plan comparison names no unreleased plan: every rung names an offer sold today (`test/plan-comparison.test.mjs`).
- No offer, price, outcome, stage or funnel type is built in; all come from the person's records. A hiring pipeline resolves through the same code as a bakery's offers.
- A stage with several price options shows the option it names; with none named it shows no price. A position in a list is never a price.
- A winner of a price experiment decides a price only through a variant record that carries `amount_cents`. The package also read a bare winner key such as "47" as dollars; that guess is not carried.
- Only a settled (graduated, settled, concluded) experiment can decide a live price.
- References match whole identities. An exact address takes precedence over an unambiguous owner-qualified alias; a prefix collision or ambiguous alias stays unresolved. A fragment names its child, never its parent.
- A settled experiment may carry its winner's price in its own named arm or a variant record. A winner key without an authored amount never becomes a price.
- A buyer may pick 0 (free) in a voluntary amount unless the policy states `allow_free: false`; then the amount is at least `min_cents`.
- A discovered price never goes above `ceiling_cents`; with `floor_cents` equal to it the price is fixed whatever sells. A suggestion row with `shown` false is kept but never offered.
- `suggestion_rows` names a list whose rows are read by `tools/take-payments` (`suggestionListsOf`, the one place a list is read) and handed to this reader as `suggestionLists`, keyed by `suggestionKey(offer id, list)`; the reader reads no records itself. A run's records right is a kind its row names, so the rows are always the records of one type, `record:offer-amount-choice` (a list with row type `offer-amount-choice`), and `offer_field` names the row field holding the offer a row belongs to; one list holds the choices of every offer.
- Growing a funnel keeps every field of the person's record, including ones this tool does not read.
- The decided version of a surface comes from decisions handed in (what `tools/run-experiments` gives back); this folder decides nothing.

## Not brought in

- The funnel canvas, the narrowing tornado layout and stage layout (`layoutStages`, `layoutTornado`), the stage drill-in drawer and its visual-database bridge, and the row-action and variant-edit write builders aimed at the old engine's write batch: these draw a surface or write through the old engine, and stay with the screens. The stage's `detail_projection_ref` and `row_actions` fields are part of that and are not read.
- Choosing which version a visitor sees, counting results by version, and joining outcomes to what a visitor saw are `tools/run-experiments`. Visits and sales by where they came from are `tools/traffic-attribution`. This tool is the structure of a funnel and its per-stage counts; neither of those covers it.

## Dependencies

**Depends on:** Node in the tool container. The offer writer packs the existing `run-sql-in-my-database` owner and that owner's pinned PostgreSQL packages.

## Writing offer rows

`tool:write-offer-rows` is the single writer of `offers` and `offer_price_parts` in the named pursuit database. Give exactly one of `database` or `credential_name`, and `offers` or `price_parts` containing each row's `id` and only the fields to change. The columns and their SQL types live in `read-data/offer-columns.json`; the writer checks them before opening a connection. It validates variants, bundle members, next-offer links, public identities and price identities against the resulting offer set. A write whose read became stale is refused. Omitted fields stay as they are; setting `for_sale` to false retires an offer without deleting what a buyer already bought.

The recovered `do-work/write-offer-rows.mjs` is unchanged. Its exported `writeOfferRows(input, ask)` owns the statements, the schema, the writer guard and the compare-and-set check. `do-work/write-offer-rows-in-database.mjs` is its process entry: it supplies `ask` through the existing SQL owner's `runSql`, with the connection handed by the engine on descriptor 3 and the task's write cause supplied by the row. The SQL owner's transaction, timeout, proxy and page-word rules still apply. The request cannot supply a connection or select a program. The original standalone entry remains available to a computer that already declares `SQL_READER_COMMAND`; that setting is the computer's, never request input, and the installed row does not require it.

The kit is `kits/write-offer-rows.json`. The original ten tests cover schema validation, whole-set validation, field preservation, the guard and concurrent-change refusal. The process-entry tests cover the held connection, task cause, validation before reading a descriptor and redacted refusals. The row's sample uses a made-up connection and replaces only the packed SQL transport with a stand-in; it exercises the real offer writer and the actual installed process shape without touching a database.

```sh
node --test tools/funnels-and-offers/test/write-offer-rows*.test.mjs
WORKSHOP_UNIT_FOLDER=tools/funnels-and-offers node --test test/every-process-row-selector.test.mjs
```

**Depended on by:** Trillion's deploy (it reads `what-this-tool-does-and-how-to-run-it.json` and bundles the files a row names).

## Screens moved from the web client

These files were moved byte for byte from the web client (`moved-from.json` names each file's source path, commit and identity). Their imports of the web shell's files stay as written; the client build answers them with the shell's files and opens each screen as a screen module named by its row (`screen.module`).

| File | Purpose |
|------|---------|
| `web/src/workspace/funnels-screen.tsx` | Funnels and Funnel (`tool:screen-funnels`, `tool:screen-funnel`): every funnel file in the person's Funnels folder, and one funnel stage by stage. |
| `show/funnels-mount.tsx` | The module entry the row names for `funnels`: `mount` is `mountFunnelsScreen`. |
| `show/funnel-mount.tsx` | The module entry the row names for `funnel`: `mount` is `mountFunnelScreen`. |
