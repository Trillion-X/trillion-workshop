// tools/ui/show/server-rendered-page/safe-href.mjs
//
// The one rule for an address a row gives a page: a path on the site (`/...`, never `//...`), a place on the page (`#...`) or
// an http(s) address with no space. Anything else is no address, and the caller draws the words without a link.

function textOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function safeHref(value) {
  const href = textOrNull(value);
  if (!href) return null;
  if ((href.startsWith('/') && !href.startsWith('//')) || href.startsWith('#')) return href;
  return /^https?:\/\/[^\s]+$/i.test(href) ? href : null;
}
