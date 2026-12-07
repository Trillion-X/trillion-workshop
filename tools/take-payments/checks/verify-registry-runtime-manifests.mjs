// Verify the exact runtime subset using the existing registry identity owner.
import {execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {tarFiles, manifestIdentity} from '../../content-identity/read-data/manifest.mjs';
const sourceCommit = "93f70371de529a392339606c5beea0cb13f503b8";
const selected = {
  "take-payments": [
    "README.md",
    "do-work/admit-a-webhook.mjs",
    "do-work/billing-portal.mjs",
    "do-work/connect-payees.mjs",
    "do-work/ensure-offer-payment-links.mjs",
    "do-work/hosted-session.ts",
    "do-work/invoice-payment-intent.mjs",
    "do-work/list-stripe-events.mjs",
    "do-work/live-usage.mjs",
    "do-work/map-webhook-event.mjs",
    "do-work/parse-webhook-signature.mjs",
    "do-work/quantity-for-checkout.mjs",
    "do-work/read-stripe-objects.mjs",
    "do-work/rehearse-a-billing-page.mjs",
    "do-work/rehearse-a-payment-schedule.mjs",
    "do-work/resource-usage-reporting.mjs",
    "do-work/resource-usage.mjs",
    "do-work/session-intent.ts",
    "do-work/signed-checkout.mjs",
    "do-work/stripe-phases-for-a-payment-schedule.ts",
    "do-work/stripe-response-redactor.mjs",
    "do-work/stripe-send.mjs",
    "do-work/take-payments.mjs",
    "part.json",
    "read-data/cart-quote.ts",
    "read-data/cart-selection.mjs",
    "read-data/charge-dimensions.ts",
    "read-data/checkout-contract.ts",
    "read-data/checkout-quote.ts",
    "read-data/offer-eligibility.ts",
    "read-data/order-lines.mjs",
    "read-data/order-quote.ts",
    "read-data/quantity-limits.json",
    "read-data/read-code-adjustments.ts",
    "read-data/resource-usage.mjs",
    "read-data/signed-quote-receipt.mjs",
    "read-data/stripe-read-shapes.json",
    "read-data/suggestion-lists.mjs",
    "read-data/unit-price-curve.ts",
    "read-data/usage-meters.json",
    "read-data/verify-paid-amount.ts",
    "read-data/webhook-event-map.json",
    "read-data/when-money-is-taken.ts",
    "what-this-tool-does-and-how-to-run-it.json"
  ],
  "paid-access": [
    "README.md",
    "part.json",
    "read-data/access-grants.mjs",
    "read-data/effect-lifecycle.mjs",
    "read-data/order-facts.mjs",
    "read-data/payment-effects.mjs",
    "read-data/read-granted-access-refs.ts",
    "read-data/take-payments-events.json",
    "read-data/who-holds-access.mjs",
    "what-this-tool-does-and-how-to-run-it.json"
  ],
  "signed-event-effects": null
};
const results = {};
for (const [name,paths] of Object.entries(selected)) {
  const dir = 'tools/'+name;
  let files = tarFiles(execFileSync('git',['archive','--format=tar',sourceCommit,'--',dir],{maxBuffer:1<<29})).map(([path,bytes])=>[path.slice(dir.length+1),bytes]);
  if (paths) {
    const wanted = new Set(paths);
    for (const path of wanted) if (!files.some(([p])=>p===path)) throw new Error('Missing exact source path '+dir+'/'+path);
    files=files.filter(([path])=>wanted.has(path));
  }
  if (!files.length) throw new Error('Empty distribution '+dir);
  results[name] = {commit:sourceCommit,files:files.length,files_blake3:manifestIdentity(files),...(paths?{paths}:{})};
}
writeFileSync(process.argv[2],JSON.stringify(results,null,2)+'\n');
console.log(JSON.stringify(results));
