// One semantic plan card for server pages and React hosts. The caller supplies
// the offer facts; this part alone writes the plan's HTML.
// The list is named "<plan> includes", so a line the plan has needs no word before it. A line the plan leaves out ends
// with a sentence a screen reader says ("1x'er does not include this."), never a "Not included:" label: a label, a
// colon, then the thing is a colon reveal, and the founder's copy laws refuse it on every site that draws this card.
import { escapeHtml } from '../../../write-a-post-for-each-place/read-data/escape-html.mjs';
import { buttonClass } from '../button/button-variants.mjs';

// The marks are drawn, not typed: a check and a cross are not in every page's text face.
const MARK = {
  yes: '<svg viewBox="0 0 16 16" width="14" height="14" focusable="false"><path d="M3 8.5l3.2 3.2L13 4.8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  no: '<svg viewBox="0 0 16 16" width="13" height="13" focusable="false"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
};
// The plan's action is the one shared Button's call-to-action face (../button/Button.tsx), its class list read from the
// Button's own owner: primary on the recommended plan, secondary on the others, full width, with the Button's own arrow
// (lucide ArrowRight, as the Button draws it for `arrow`). A page that draws it adds the face sheet (buttonFaceCss in
// ../button/button-face-css.mjs) to its stylesheets.
const ARROW = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>';
const actionClass = strong => buttonClass({ variant: strong ? 'primary' : 'secondary', size: 'cta', radius: 'cta', emphasis: 'cta', fullWidth: true });
const text = value => String(value ?? '').trim();
const safeHref = value => {
  const href = text(value);
  return (href.startsWith('/') && !href.startsWith('//')) || href.startsWith('#') || /^https?:\/\//i.test(href) ? href : '';
};

export function planCardContentsHtml(plan) {
  const name = text(plan?.name);
  if (!name) return '';
  const price = text(plan?.price);
  const summary = text(plan?.summary);
  const action = plan?.action;
  const strong = Boolean(plan?.recommended || plan?.highlighted);
  const href = safeHref(action?.href);
  const label = text(action?.label);
  const notes = Array.isArray(plan?.notes) ? plan.notes.map(value => ({ label: text(value), included: true })) : [];
  const lines = Array.isArray(plan?.lines) ? plan.lines.map(line => typeof line === 'string'
    ? { label: text(line), included: true }
    : { label: text(line?.label), value: text(line?.value), included: line?.included !== false }) : [];
  const features = [...notes, ...lines].filter(line => line.label);
  return `<div class="trillion-plan-card__head"><h3 class="trillion-plan-card__name">${escapeHtml(name)}</h3>`
    + (price ? `<p class="trillion-plan-card__price">${escapeHtml(price)}</p>` : '')
    + (summary ? `<p class="trillion-plan-card__summary">${escapeHtml(summary)}</p>` : '')
    + '</div>'
    + (href && label ? `<a class="${actionClass(strong)}" data-button-face="${strong ? 'primary' : 'secondary'}" data-plan-action href="${escapeHtml(href)}">${escapeHtml(label)}${ARROW}</a>` : '')
    + (features.length ? `<ul class="trillion-plan-card__features" aria-label="${escapeHtml(text(plan?.linesLabel) || `${name} includes`)}">${features.map(line => `<li data-included="${line.included}"><span class="trillion-plan-card__mark" aria-hidden="true">${line.included ? MARK.yes : MARK.no}</span><span>${escapeHtml(line.label)}${line.value && line.included ? `<strong class="trillion-plan-card__value">${escapeHtml(line.value)}</strong>` : ''}${line.included ? '' : `<span class="trillion-plan-card__sr">${/[.!?]$/.test(line.label) ? ' ' : '. '}${escapeHtml(name)} does not include this.</span>`}</span></li>`).join('')}</ul>` : '');
}

export function planCardHtml(plan) {
  const inner = planCardContentsHtml(plan);
  if (!inner) return '';
  return `<li class="trillion-plan-card" data-highlighted="${Boolean(plan?.recommended || plan?.highlighted)}" data-plan-id="${escapeHtml(text(plan?.id))}">${inner}</li>`;
}
