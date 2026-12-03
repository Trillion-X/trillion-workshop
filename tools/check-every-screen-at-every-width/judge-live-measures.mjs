// tools/check-every-screen-at-every-width/judge-live-measures.mjs
//
// PURPOSE
//   Holds what tool:check-live-screens measured on a live page (its `measures`: window and page widths, named boxes, and the
//   distinct computed colours its visible elements draw with) to a bar and a look given as DATA, and names every failure:
//     same-column     two named boxes (a page's header and its body) do not share one column: their first visible elements
//                     differ in content_left or content_width by more than tolerance_px, in any view measured.
//     sideways-scroll in a view the bar names, the page is wider than its window by more than tolerance_px.
//     colour          a colour a visible element draws with (its text color, its background-color, a drawn border's colour)
//                     is none of the look's colours and no mix of two of them (color-mix in sRGB, transparent counted as a
//                     colour, so a token at any alpha is a mix of it and transparent).
//     not-measured    a box, a view's measures or a page the bar asks about is missing or was refused by the page.
//   It reads nothing and writes nothing; the answer is the printed JSON.
//
// USE
//   tool:judge-live-screens-against-a-look runs judgeLiveScreens({ screens, look, bar }) (one input, through run-a-function.mjs).
//   node judge-live-measures.mjs SCREENS_JSON LOOK_JSON BAR_JSON
//     SCREENS_JSON  tool:check-live-screens' answer ({ pages: [{ id, views: [{ view, new: { measures } }] }] }).
//     LOOK_JSON     the look's rows, [{ name, value }] (a pursuit's site_look): every colour written in a value is a look colour
//                   (#hex, rgb(), rgba(), color(srgb ...), transparent, white, black), so a border value such as
//                   "1px solid rgba(15,23,42,.1)" gives its colour; a value with no colour (a font, a size) gives none.
//     BAR_JSON      { same_column?: [{ a, b }], no_sideways_scroll_views?: [view], tolerance_px?, colour_tolerance? }.
//   Prints { passed, failures: [{ check, page, view, ... }], look_colours }.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every number it judges by is the bar's or the look's: tolerance_px (default 1) and colour_tolerance (default 3, in
//      0-255 channel units on premultiplied sRGB) are the only defaults, and both are given back in the answer.
//   2. Colours are compared premultiplied (r*a, g*a, b*a, a*255): that is the space color-mix() interpolates in, so a token's
//      tint against transparent or against another token lies on the segment between them.
//   3. A thing it cannot judge is a failure (not-measured), never a pass.
import { realpathSync } from 'node:fs';

const NAMED = { transparent: [0, 0, 0, 0], white: [255, 255, 255, 1], black: [0, 0, 0, 1] };
const COLOUR_IN_TEXT = /#[0-9a-f]{3,8}\b|rgba?\([^)]*\)|color\(srgb[^)]*\)|\b(?:transparent|white|black)\b/gi;

const clampByte = value => Math.max(0, Math.min(255, value));

// An alpha written as a number (0.72, .72) or a percentage (72%), as 0-1.
function alphaOf(text) {
  const value = String(text).trim();
  return value.endsWith('%') ? Number.parseFloat(value) / 100 : Number.parseFloat(value);
}

// One CSS colour written as #hex, rgb(), rgba(), color(srgb ...) or a named colour, as [r, g, b, a] (r, g, b 0-255, a 0-1), or null.
export function parseColour(text) {
  const value = String(text).trim().toLowerCase();
  if (NAMED[value]) return [...NAMED[value]];
  const hex = /^#([0-9a-f]{3,8})$/.exec(value);
  if (hex) {
    const digits = hex[1];
    if (![3, 4, 6, 8].includes(digits.length)) return null;
    const pairs = digits.length <= 4 ? [...digits].map(d => d + d) : digits.match(/../g);
    const [r, g, b, a = 'ff'] = pairs;
    return [Number.parseInt(r, 16), Number.parseInt(g, 16), Number.parseInt(b, 16), Math.round((Number.parseInt(a, 16) / 255) * 1000) / 1000];
  }
  const rgb = /^rgba?\(([^)]*)\)$/.exec(value);
  if (rgb) {
    const parts = rgb[1].replace('/', ' ').split(/[\s,]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const [r, g, b] = parts.slice(0, 3).map(part => clampByte(part.endsWith('%') ? (Number.parseFloat(part) / 100) * 255 : Number.parseFloat(part)));
    const a = parts[3] === undefined ? 1 : alphaOf(parts[3]);
    return [r, g, b, a].every(Number.isFinite) ? [r, g, b, Math.max(0, Math.min(1, a))] : null;
  }
  const srgb = /^color\(srgb\s+([^)]*)\)$/.exec(value);
  if (srgb) {
    const [colour, alpha] = srgb[1].split('/');
    const parts = colour.trim().split(/\s+/);
    if (parts.length !== 3) return null;
    const [r, g, b] = parts.map(part => clampByte((part.endsWith('%') ? Number.parseFloat(part) / 100 : Number.parseFloat(part)) * 255));
    const a = alpha === undefined ? 1 : alphaOf(alpha);
    return [r, g, b, a].every(Number.isFinite) ? [r, g, b, Math.max(0, Math.min(1, a))] : null;
  }
  return null;
}

// Every colour the look's rows write, each with the row it came from; transparent is always one.
export function lookColours(look) {
  if (!Array.isArray(look)) throw new Error('The look is a list of { name, value } rows.');
  const colours = [{ name: 'transparent', value: 'transparent', srgb: NAMED.transparent }];
  for (const row of look) {
    if (!row || typeof row.name !== 'string' || typeof row.value !== 'string') continue;
    for (const written of row.value.match(COLOUR_IN_TEXT) ?? []) {
      const srgb = parseColour(written);
      if (srgb) colours.push({ name: row.name, value: written, srgb });
    }
  }
  return colours;
}

const premultiplied = ([r, g, b, a]) => [r * a, g * a, b * a, a * 255];
const distance = (x, y) => Math.max(...x.map((value, at) => Math.abs(value - y[at])));

// How far a colour lies from the nearest point of the segment between two look colours (premultiplied), and that point's share.
function offSegment(colour, from, to) {
  const span = to.map((value, at) => value - from[at]);
  const length = span.reduce((sum, value) => sum + value * value, 0);
  const share = length === 0 ? 0 : Math.max(0, Math.min(1, colour.reduce((sum, value, at) => sum + (value - from[at]) * span[at], 0) / length));
  return { off: distance(colour, from.map((value, at) => value + share * span[at])), share };
}

// The look colour or mix of two look colours nearest a colour: { off, of: [name] or [name, name], share }.
export function nearestInLook(srgb, colours) {
  const colour = premultiplied(srgb);
  const points = colours.map(entry => ({ ...entry, pm: premultiplied(entry.srgb) }));
  let best = { off: Infinity };
  for (const point of points) {
    const off = distance(colour, point.pm);
    if (off < best.off) best = { off, of: [point.name] };
  }
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      const { off, share } = offSegment(colour, points[i].pm, points[j].pm);
      if (off < best.off - 1e-9) best = { off, of: [points[i].name, points[j].name], share: Math.round(share * 1000) / 1000 };
    }
  }
  return { ...best, off: Math.round(best.off * 10) / 10 };
}

function sidesOf(screens) {
  if (!screens || !Array.isArray(screens.pages)) throw new Error('The screens are tool:check-live-screens\' answer: { pages: [...] }.');
  return screens.pages.flatMap(page => (page.views ?? []).map(view => ({ page: page.id, view: view.view, skipped: view.skipped, side: view.new })));
}

/** Holds each measured view of each page to the bar and the look; see the header. */
export function judgeLiveMeasures(screens, look, bar = {}) {
  const tolerancePx = bar.tolerance_px ?? 1;
  const colourTolerance = bar.colour_tolerance ?? 3;
  const colours = lookColours(look);
  const failures = [];
  for (const { page, view, skipped, side } of sidesOf(screens)) {
    const measures = side?.measures;
    if (skipped || !measures || measures.error) {
      failures.push({ check: 'not-measured', page, view, detail: skipped ? `skipped: ${skipped}` : measures?.error ?? side?.error ?? 'the view has no measures' });
      continue;
    }
    for (const { a, b } of bar.same_column ?? []) {
      const first = Array.isArray(measures.boxes?.[a]) ? measures.boxes[a][0] : null;
      const second = Array.isArray(measures.boxes?.[b]) ? measures.boxes[b][0] : null;
      if (!first || !second) {
        failures.push({ check: 'not-measured', page, view, detail: `no visible ${!first ? a : b} box` });
        continue;
      }
      const leftOff = Math.abs(first.content_left - second.content_left);
      const widthOff = Math.abs(first.content_width - second.content_width);
      if (leftOff > tolerancePx || widthOff > tolerancePx) {
        failures.push({ check: 'same-column', page, view, a, b, [a]: first, [b]: second,
          detail: `${b} is ${second.content_width}px wide at ${second.content_left}px; ${a} is ${first.content_width}px wide at ${first.content_left}px` });
      }
    }
    if ((bar.no_sideways_scroll_views ?? []).includes(view) && measures.page_width - measures.window_width > tolerancePx) {
      failures.push({ check: 'sideways-scroll', page, view, detail: `the page is ${measures.page_width}px wide in a ${measures.window_width}px window` });
    }
    if (Array.isArray(measures.colours)) {
      for (const seen of measures.colours) {
        const nearest = nearestInLook(seen.srgb, colours);
        if (nearest.off > colourTolerance) {
          failures.push({ check: 'colour', page, view, property: seen.property, value: seen.value, srgb: seen.srgb, count: seen.count,
            where: seen.where, text: seen.text, nearest, detail: `${seen.property} ${seen.value} on ${seen.where} is no look colour (nearest ${nearest.of.join(' + ')}, ${nearest.off} off)` });
        }
      }
    } else if (measures.colours?.error) {
      failures.push({ check: 'not-measured', page, view, detail: `colours: ${measures.colours.error}` });
    }
  }
  return { passed: failures.length === 0, failures, tolerance_px: tolerancePx, colour_tolerance: colourTolerance, look_colours: colours.length };
}

/** The tool row's entry: one input { screens, look, bar }. */
export function judgeLiveScreens({ screens, look, bar } = {}) {
  return judgeLiveMeasures(screens, look, bar ?? {});
}

// Whether node was started with this file, compared by real path (the Workshop place is a link to its tree).
function startedAsThisProgram() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url)); } catch { return false; }
}

if (startedAsThisProgram()) {
  try {
    const [screens, look, bar] = process.argv.slice(2).map(text => JSON.parse(text));
    process.stdout.write(`${JSON.stringify(judgeLiveMeasures(screens, look, bar ?? {}))}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: String(error.message) })}\n`);
    process.exitCode = 1;
  }
}
