// tools/page-critic/on-this-computer/ask-the-design-judges.mjs (kept out of do-work, which the container tool:critique-a-public-page packs whole: this one runs on the person's computer beside their small model)
//
// Purpose
//   Asks calibrated small-model judges design questions about one rendered public page. Each judge is a rubric (a
//   grade_rule row's facts): what to read on the page, how the reading is written as a short state, one short
//   question, its known cases and which answers pass. The page is opened in a headless browser at each width the
//   rubric names; the rubric's reader measures the rendered page (boxes, colours, accent words, navigation links,
//   a hover card followed by a pointer), each reading becomes one state, and the state is asked through
//   tools/ask-a-small-model-for-a-verdict's judgeContent, which first scores the model on the rubric's own cases and
//   refuses a model that misses one. It is the Workshop tool tool:ask-the-design-judges-about-a-page.
//
//   echo '{"url": "...", "rubrics": [...], "providers": [...], "remember_file": "...", "open_by"?: {"text", "within", "by"?: "press" or "hover"}}' | node on-this-computer/ask-the-design-judges.mjs
//   signed in: <vault reader> read proof-sessions | node on-this-computer/ask-the-design-judges.mjs REQUEST.json
//   with "sign_in": {"kind": "held-session", "descriptor": 0} in the request (the engine's signed-in row mounts it on 4 instead)
//   prints one JSON line: { said, url, findings: [{ rubric, width, says, state, decided_by, answer?, confidence? }],
//   verdicts: [...every asked state...], calibration: [{ rubric, decided_by, correct, of }], not_applicable: [{ rubric, width, why }], not_read: [{ rubric, width, why }], refused: [{ rubric, why }] }
//
// Non-negotiable invariants
//   1. Every question, state wording, selector, width, comparison and passing answer is the rubric's DATA; this file
//      holds only the readers (how a rendered page is measured), picked by the rubric's reads.kind.
//   1a. Measured first, model second: a rubric with fails_when is decided by its comparison of the readings, never a
//      model (widths, colours against the look's tokens, control sizes, focus rings, hover-card timing); a rubric with
//      a question is asked of a small model only for what cannot be measured (motion feel, whether an accent is meant).
//   1b. A model rule asks the providers its own row names (rubric.providers), else the request's; a line is asked of a
//      rule once a run, however many widths and colour schemes show it, and only after every browser has closed.
//   1c. Each width's browser is taken through the computer's browser admission (tools/headless-browser/admission.mjs)
//      and released as soon as the page is read.
//   2. A rubric whose judge (or whose comparison) did not get every one of its known cases right gives no verdict: it is listed under refused with the
//      reason, never as a pass.
//   3. An optional rule applies only when all of the component selectors in its applies_when_present list are shown.
//      If the rule applies, a reading that cannot be made is listed under not_read, never as a pass.
//   4. The page is only read. The hover reader moves a pointer over the page; nothing is typed or sent, and the only press is
//      the one navigation control open_by names, to reach a screen that has no address of its own; open_by with by "hover"
//      rests the pointer on the named link instead, so the copy rules read a card that opens under it (a link preview).
//   5. However the run ends, the browser ends with it (tools/headless-browser/devtools.mjs).
//   6. A signed-in page (sign_in: { kind: 'held-session' }) gets only its own origin's cookies from the proof session mounted on
//      its descriptor (4, or 0 when a vault pipe feeds it); a cookie is never in the input, the answer or a log.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { readFileSync } from 'node:fs';
import { openBrowser } from '../../headless-browser/devtools.mjs';
import { acquireBrowserAdmission } from '../../headless-browser/admission.mjs';
import { judgeContent } from '../../ask-a-small-model-for-a-verdict/do-work/judge-content.mjs';
import { rememberedIn } from '../../ask-a-small-model-for-a-verdict/do-work/ask-for-a-verdict.mjs';
import { readHeldSessions, sessionFor } from '../../check-every-screen-at-every-width/held-session.mjs';
import { measuredFails, measuredCalibration, lineValues } from '../do-work/judge-words.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const fill = (template, values) => String(template).replace(/\{(\w+)\}/g, (whole, name) => (values[name] === undefined ? whole : String(values[name])));

const evaluate = async (page, expression) => {
  const { result, exceptionDetails } = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
};

// In-page helpers every reader shares: whether an element is shown, its box, and the first shown element of a list of selectors.
const IN_PAGE = String.raw`
  const shown = element => { const box = element.getBoundingClientRect(); const style = getComputedStyle(element); return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0; };
  const box = element => { const b = element.getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), width: Math.round(b.width), top: Math.round(b.top + scrollY), height: Math.round(b.height), middle_x: Math.round(b.left + b.width / 2), middle_y: Math.round(b.top + b.height / 2) }; };
  const firstShown = selectors => { for (const selector of selectors) for (const element of document.querySelectorAll(selector)) if (shown(element)) return element; return null; };
  const allShown = selectors => [...new Set(selectors.flatMap(selector => [...document.querySelectorAll(selector)]))].filter(shown);
  // Words drawn in a box of a pixel or two are for screen readers only (a visually hidden label), not shown copy, so
  // the shown words of an element leave out every such descendant (a plan line's "Included:" said to a screen reader).
  const hiddenLabel = element => { const b = element.getBoundingClientRect(); return b.width <= 2 || b.height <= 2; };
  const words = element => {
    let text = element.innerText || element.textContent || '';
    for (const inner of element.querySelectorAll('*')) {
      if (!hiddenLabel(inner) || (inner.parentElement !== element && hiddenLabel(inner.parentElement))) continue;
      const said = inner.innerText || inner.textContent || '';
      if (said.trim()) text = text.replace(said, ' ');
    }
    return text.trim().replace(/\s+/g, ' ');
  };
  // A scope is where to look, not a thing to see: an app's main can be a box of no height whose children are drawn.
  const inScopes = selectors => [...new Set(selectors.flatMap(selector => [...document.querySelectorAll(selector)]))];
`;
const inPage = (body, args) => `(() => { ${IN_PAGE} const args = ${JSON.stringify(args)}; ${body} })()`;

// A rule may use the presence of its component containers to apply to optional sections across page types.
// Keep those conditions independent of the actual reading selectors: a missing heading in a present section is unknown.
async function missingContext(page, rule) {
  const selectors = rule.applies_when_present;
  if (selectors === undefined) return [];
  if (!Array.isArray(selectors) || !selectors.length || selectors.some(selector => typeof selector !== 'string' || !selector.trim())) {
    throw new Error('applies_when_present must be a non-empty list of CSS selectors');
  }
  return evaluate(page, inPage('return args.filter(selector => !firstShown([selector]));', selectors));
}

// A visible border box is not a pointer target: ::before/::after may enlarge it, while clipping or another
// control may remove part of it. Chromium owns both the pseudo-element geometry and hit testing. Ask it for
// those observations instead of reconstructing CSS layout. W3C's size condition is a solid axis-aligned square,
// not the bounding box of an arbitrary shape: https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.
// The rule requests its minimum in DATA. A successful reading witnesses that square at CSS-pixel centres and
// just inside its boundary. A bounding region too small proves a failure; a larger region without a witnessed
// square is unknown. In particular, failed samples never become a claim that no other square can fit.
async function controlHitAreas(page, reads) {
  const minimum = reads.minimum_hit_size;
  if (!Number.isFinite(minimum) || minimum <= 0) throw new Error('minimum_hit_size must be a positive CSS-pixel size');
  const group = 'page-critic-control-hit-areas';
  await page.send('DOM.enable');
  const readings = [], notRead = [];
  try {
    const listed = await page.send('Runtime.evaluate', { objectGroup: group, returnByValue: false,
      expression: inPage("return allShown(args.controls).filter(control => getComputedStyle(control).display !== 'inline');", reads) });
    if (listed.exceptionDetails) throw new Error(listed.exceptionDetails.text);
    const { result: properties } = await page.send('Runtime.getProperties', { objectId: listed.result.objectId, ownProperties: true });
    for (const property of properties.filter(one => /^\d+$/.test(one.name))) {
      const objectId = property.value.objectId;
      await page.send('Runtime.callFunctionOn', { objectId, functionDeclaration: "function () { this.scrollIntoView({block:'center',inline:'center',behavior:'instant'}); }" });
      const { node } = await page.send('DOM.describeNode', { objectId, depth: -1, pierce: true });
      const pseudoBoxes = [];
      let hasShadowContent = false;
      const pending = [node];
      while (pending.length) {
        const owner = pending.pop();
        if (owner.shadowRoots?.length) hasShadowContent = true;
        pending.push(...owner.children ?? []);
        for (const pseudo of owner.pseudoElements ?? []) {
          if (!['before', 'after'].includes(pseudo.pseudoType)) continue;
          const { object } = await page.send('DOM.resolveNode', { backendNodeId: owner.backendNodeId, objectGroup: group });
          const style = await page.send('Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true,
            arguments: [{ value: '::' + pseudo.pseudoType }],
            functionDeclaration: "function (pseudo) { const s=getComputedStyle(this,pseudo); return s.display !== 'none' && s.visibility !== 'hidden' && s.pointerEvents !== 'none'; }" });
          if (!style.result.value) continue;
          const { model } = await page.send('DOM.getBoxModel', { backendNodeId: pseudo.backendNodeId });
          pseudoBoxes.push(model.border);
        }
      }
      const observed = await page.send('Runtime.callFunctionOn', { objectId, returnByValue: true,
        functionDeclaration: observeControlHitArea.toString(), arguments: [{ value: minimum }, { value: pseudoBoxes }, { value: hasShadowContent }] });
      if (observed.exceptionDetails) throw new Error(observed.exceptionDetails.exception?.description ?? observed.exceptionDetails.text);
      const reading = observed.result.value;
      if (reading.unknown) notRead.push({ where: reading.text, why: reading.unknown });
      else readings.push({ values: reading, where: reading.text });
    }
  } finally {
    await page.send('Runtime.releaseObjectGroup', { objectGroup: group });
  }
  return { readings, not_read: notRead, why: 'no shown control the selectors name' };
}

// This function runs inside the actual page with this bound to the selected control. It performs no click or
// page action. The small grid is requested only for a size rule, and stops as soon as a minimum square is seen.
function observeControlHitArea(minimum, pseudoBoxes, hasShadowContent) {
  const control = this;
  const visible = control.getBoundingClientRect();
  const text = (control.innerText || control.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (hasShadowContent) return { text, unknown: 'shadow content may extend the pointer target; this reader has no complete target geometry for it' };
  const bounds = rect => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
  const boxes = [bounds(visible), ...[...control.querySelectorAll('*')].filter(element => getComputedStyle(element).pointerEvents !== 'none').flatMap(element => [...element.getClientRects()].map(bounds)),
    ...pseudoBoxes.map(quad => ({ left: Math.min(quad[0], quad[2], quad[4], quad[6]), right: Math.max(quad[0], quad[2], quad[4], quad[6]),
      top: Math.min(quad[1], quad[3], quad[5], quad[7]), bottom: Math.max(quad[1], quad[3], quad[5], quad[7]) }))];
  if (boxes.some(box => Object.values(box).some(value => !Number.isFinite(value)))) return { text, unknown: 'the browser did not provide finite target geometry' };
  const ancestors = [];
  for (let ancestor = control.parentElement; ancestor; ancestor = ancestor.parentElement) ancestors.push(ancestor);
  const clips = [{ left: 0, top: 0, right: innerWidth, bottom: innerHeight }];
  // clientWidth/clientLeft are local coordinates. Under a transform they cannot be used as screen coordinates;
  // retain the larger possible region and let the actual hit test answer or remain unknown.
  if ([control, ...ancestors].every(element => getComputedStyle(element).transform === 'none')) {
    for (const ancestor of ancestors) {
      const style = getComputedStyle(ancestor), rect = ancestor.getBoundingClientRect();
      const clip = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
      if (style.overflowX !== 'visible') { clip.left = rect.left + ancestor.clientLeft; clip.right = clip.left + ancestor.clientWidth; }
      if (style.overflowY !== 'visible') { clip.top = rect.top + ancestor.clientTop; clip.bottom = clip.top + ancestor.clientHeight; }
      clips.push(clip);
    }
  }
  const clipped = boxes.map(box => clips.reduce((at, clip) => ({ left: Math.max(at.left, clip.left), right: Math.min(at.right, clip.right),
    top: Math.max(at.top, clip.top), bottom: Math.min(at.bottom, clip.bottom) }), box)).filter(box => box.right > box.left && box.bottom > box.top);
  const possible = clipped.length ? { left: Math.min(...clipped.map(box => box.left)), top: Math.min(...clipped.map(box => box.top)),
    right: Math.max(...clipped.map(box => box.right)), bottom: Math.max(...clipped.map(box => box.bottom)) } : { left: 0, top: 0, right: 0, bottom: 0 };
  const width = possible.right - possible.left, height = possible.bottom - possible.top;
  const base = { text, visible_width: visible.width, visible_height: visible.height, minimum_hit_size: minimum };
  if (width < minimum || height < minimum) return { ...base, width, height, smaller: Math.min(width, height), size_read_as: 'upper bound on the available target' };
  const hit = (x, y) => {
    const element = document.elementFromPoint(x, y);
    if (!element || !control.contains(element)) return false;
    for (let child = element; child && child !== control; child = child.parentElement) {
      if (child.matches('a[href],button,input,select,textarea,[role="button"],[role="link"]')) return false;
    }
    return true;
  };
  const inset = Math.min(1 / 64, minimum / 4);
  const offsets = [inset, ...Array.from({ length: Math.ceil(minimum) }, (_, index) => index + 0.5).filter(value => value < minimum - inset), minimum - inset];
  const seen = new Set();
  for (const box of [...clipped, possible]) {
    if (box.right - box.left < minimum || box.bottom - box.top < minimum) continue;
    const starts = [[(box.left + box.right - minimum) / 2, (box.top + box.bottom - minimum) / 2],
      [box.left, box.top], [box.right - minimum, box.top], [box.left, box.bottom - minimum], [box.right - minimum, box.bottom - minimum]];
    for (const [left, top] of starts) {
      const key = `${left},${top}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (offsets.every(y => offsets.every(x => hit(left + x, top + y)))) {
        return { ...base, width: minimum, height: minimum, smaller: minimum, size_read_as: 'observed minimum hit square', hit_square: { left, top, size: minimum }, hit_sample_spacing: 1 };
      }
    }
  }
  return { text, unknown: `the potential target is large enough, but no ${minimum}px hit square was observed; clipping, occlusion or a nonrectangular target needs review` };
}

// Whether a page a card opens has a picture of its own: its og:image, or a picture inside its main element. A picture before
// the main element (the site's navigation) or after it (a footer mark) is on every page and is not the item's (Dec 4 2026:
// one site's footer wordmark made every listing page it links read as pictured).
export function hasAPictureOfItsOwn(html) {
  const main = String(html).match(/<(?:main)\b[\s\S]*?<\/(?:main)\s*>/i)?.[0] ?? '';
  return /<meta[^>]+property=["']og:image["'][^>]+content=["'][^"']+/i.test(html) || /<(img|video|picture)\b/i.test(main);
}

// Each reader answers a list of readings ({ values } fills the rubric's state template) or [] with why nothing was read.
const READERS = {
  // Two named blocks' edges, like a wide picture above and the text column under it. reads: { boxes: { name: [selectors] } }
  async boxes(page, reads, width) {
    const read = await evaluate(page, inPage(`
      const found = {};
      for (const [name, selectors] of Object.entries(args.boxes)) { const element = firstShown(selectors); if (!element) return { missing: name }; found[name] = box(element); }
      return { found };`, reads));
    if (read.missing) return { readings: [], why: `no shown element for ${read.missing}` };
    const values = { page_width: width.width };
    for (const [name, at] of Object.entries(read.found)) for (const [key, value] of Object.entries(at)) values[`${name}_${key}`] = value;
    return { readings: [{ values, where: read.found }] };
  },

  // The colour of each text link, beside the brand colours the page's own tokens hold. reads: { links: [selectors], brand_tokens: [names] }
  async 'link-colours'(page, reads) {
    const read = await evaluate(page, inPage(`
      const probe = document.createElement('span'); document.body.append(probe);
      const brand = args.brand_tokens.filter(name => getComputedStyle(document.documentElement).getPropertyValue(name).trim()).map(name => { probe.style.color = 'var(' + name + ')'; return getComputedStyle(probe).color; });
      probe.remove();
      const seen = new Map();
      for (const link of allShown(args.links)) { const colour = getComputedStyle(link).color; if (!seen.has(colour)) seen.set(colour, words(link).slice(0, 60)); }
      return { brand: [...new Set(brand.filter(Boolean))], links: [...seen].map(([colour, text]) => ({ colour, text })) };`, reads));
    if (!read.links.length) return { readings: [], why: 'no shown link the selectors name' };
    return { readings: read.links.map(link => ({ values: { brand_colours: read.brand.join(', '), brand_list: read.brand, colour: link.colour, text: link.text }, where: link.text })) };
  },

  // The words of a title painted in another colour than the title itself. reads: { titles: [selectors] }
  async 'accent-words'(page, reads) {
    const read = await evaluate(page, inPage(`
      const out = [];
      for (const title of allShown(args.titles)) {
        const base = getComputedStyle(title).color;
        const walker = document.createTreeWalker(title, NodeFilter.SHOW_TEXT);
        const colours = new Map();
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.textContent.trim(); if (!text) continue;
          const colour = getComputedStyle(node.parentElement).color; colours.set(colour, ((colours.get(colour) || '') + ' ' + text).trim());
        }
        // An accent is a part of the title in another colour than the rest; a title painted in one colour has none.
        if (colours.size < 2) continue;
        const counts = [...colours].map(([colour, text]) => [colour, text, text.split(' ').length]).sort((a, b) => b[2] - a[2]);
        const rest = colours.has(base) ? base : counts[0][0];
        out.push({ title: words(title), accent: counts.filter(([colour]) => colour !== rest).map(([, text]) => text).join(' ') });
      }
      return out;`, reads));
    if (!read.length) return { readings: [], why: 'no shown title has words in another colour' };
    return { readings: read.map(one => ({ values: one, where: one.title })) };
  },

  // The links a navigation shows and where each sits across it, as a zone word. reads: { navs: [selectors], links: selector, zones: [{ word, from, to }] }
  async 'nav-links'(page, reads) {
    const read = await evaluate(page, inPage(`
      const out = [];
      for (const nav of allShown(args.navs)) {
        const bar = box(nav); if (!bar.width) continue;
        const links = [...nav.querySelectorAll(args.links)].filter(shown).map(link => ({ text: words(link).slice(0, 40), share: Math.round(100 * (box(link).middle_x - bar.left) / bar.width) }));
        if (links.length) out.push({ label: nav.getAttribute('aria-label') || '', links });
      }
      return out;`, reads));
    if (!read.length) return { readings: [], why: 'no shown navigation with a shown link' };
    const zone = share => (reads.zones.find(one => share >= one.from && share <= one.to) ?? { word: `${share}% of the way across` }).word;
    return {
      readings: read.map(nav => ({
        values: { count: nav.links.length, label: nav.label, first_share: nav.links[0].share, links: nav.links.map(link => `"${link.text}" ${zone(link.share)}`).join(', ') },
        where: nav.label,
      })),
    };
  },

  // A card opened by resting a pointer on a trigger, then the pointer moved onto the card's target, like Play.
  // reads: { triggers: [selectors], cards: [selectors], target: [selectors], open_ms, step_ms, steps }
  async 'hover-card'(page, reads) {
    const trigger = await evaluate(page, inPage(`const element = firstShown(args.triggers); if (!element) return null; element.scrollIntoView({ block: 'center' }); return box(element);`, reads));
    if (!trigger) return { readings: [], why: 'no shown trigger the selectors name' };
    await wait(reads.step_ms);
    const at = await evaluate(page, inPage(`const element = firstShown(args.triggers); return { x: element.getBoundingClientRect().left + 4, y: element.getBoundingClientRect().top + element.getBoundingClientRect().height / 2 };`, reads));
    const move = (x, y) => page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, pointerType: 'mouse' });
    await move(at.x, at.y);
    // How long the card takes to show after the pointer arrives, polled every poll_ms up to open_ms.
    const rested = Date.now();
    let openedAfter = null;
    while (Date.now() - rested <= reads.open_ms) {
      if (await evaluate(page, inPage(`return Boolean(firstShown(args.cards));`, reads))) { openedAfter = Date.now() - rested; break; }
      await wait(reads.poll_ms);
    }
    const card = await evaluate(page, inPage(`
      const element = firstShown(args.cards); if (!element) return null;
      const style = getComputedStyle(element); const target = (args.target.map(selector => element.querySelector(selector)).find(Boolean)) || element;
      const b = target.getBoundingClientRect();
      return { transition: style.transitionProperty + ' ' + style.transitionDuration, animation: style.animationName + ' ' + style.animationDuration, to: { x: b.left + b.width / 2, y: b.top + b.height / 2 } };`, reads));
    if (!card) return { readings: [{ values: { opened: 'did not open', opened_after_ms: -1, transition: 'none', animation: 'none', after_move: 'never open' }, where: 'trigger' }] };
    for (let step = 1; step <= reads.steps; step++) {
      await move(at.x + (card.to.x - at.x) * step / reads.steps, at.y + (card.to.y - at.y) * step / reads.steps);
      await wait(reads.step_ms);
    }
    const stillOpen = await evaluate(page, inPage(`return Boolean(firstShown(args.cards));`, reads));
    await move(0, 0);
    return { readings: [{ values: { opened: 'opened', opened_after_ms: openedAfter, transition: card.transition, animation: card.animation, after_move: stillOpen ? 'still open' : 'closed' }, where: 'trigger' }] };
  },

  // Each pressable control's own box. A size rule may additionally request an observed hit square with
  // minimum_hit_size. The minimum belongs to the rule's DATA; labels and other rules need no hit-test work.
  async controls(page, reads) {
    if (reads.minimum_hit_size !== undefined) return controlHitAreas(page, reads);
    // A link set inside a sentence (display inline) is exempt from the size rule (WCAG 2.5.8, its inline exception).
    const read = await evaluate(page, inPage(`return allShown(args.controls).filter(control => getComputedStyle(control).display !== 'inline').map(control => { const at = box(control); return { text: (words(control) || control.getAttribute('aria-label') || '').slice(0, 40), width: at.width, height: at.height, smaller: Math.min(at.width, at.height) }; });`, reads));
    if (!read.length) return { readings: [], why: 'no shown control the selectors name' };
    return { readings: read.map(control => ({ values: control, where: control.text })) };
  },

  // Whether each control draws a focus ring when focused from the keyboard (:focus-visible forced through DevTools).
  // reads: { controls: [selectors], most }
  async 'focus-ring'(page, reads) {
    await page.send('DOM.enable');
    await page.send('CSS.enable');
    const { root } = await page.send('DOM.getDocument', { depth: -1 });
    const readings = [];
    const seen = new Set();
    for (const selector of reads.controls) {
      const { nodeIds } = await page.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector });
      for (const nodeId of nodeIds.filter(id => !seen.has(id)).slice(0, reads.most)) {
        seen.add(nodeId);
        const look = async () => {
          const { object } = await page.send('DOM.resolveNode', { nodeId });
          const { result } = await page.send('Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true, functionDeclaration: `function () { const b = this.getBoundingClientRect(); if (!b.width || !b.height) return null; const s = getComputedStyle(this); const seen = colour => !/^(transparent|rgba\\(.*,\\s*0\\))$/.test(colour); return { text: (this.innerText || this.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 40), outline: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 && seen(s.outlineColor) ? s.outlineStyle + ' ' + s.outlineWidth + ' ' + s.outlineColor : 'none', shadow: s.boxShadow }; }` });
          return result.value;
        };
        const resting = await look();
        if (!resting) continue;
        await page.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['focus', 'focus-visible'] });
        const focused = await look();
        await page.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
        // A ring is shown when focus draws a visible outline, or a box shadow the resting control does not have.
        const ring = focused.outline !== 'none' || (focused.shadow !== 'none' && focused.shadow !== resting.shadow) ? 'shown' : 'none';
        readings.push({ values: { text: resting.text, ring }, where: resting.text });
      }
    }
    if (!readings.length) return { readings: [], why: 'no shown control the selectors name' };
    return { readings };
  },

  // Every shown piece of words inside the scopes: its text, how many words, whether it is a whole sentence, whether it
  // sits right above or below a heading (a label line), whether its own box cuts it off, and whether it ends in an
  // ellipsis or opens with a joining word. reads: { scopes: [selectors], skip_inside: [selectors], headings: selector,
  // heading_scale, include_headings, skip_tags: [tag names never read as a line], most_words, joining_words: [words], most }
  async 'text-lines'(page, reads) {
    const read = await evaluate(page, inPage(`
      const skip = args.skip_inside.join(', ');
      const out = []; const seen = new Set();
      // A heading is a heading element, or a block whose words are at least heading_scale times this line's size and bold.
      const looksLikeHeading = (element, size) => { if (!element || !shown(element)) return false; if (element.matches(args.headings)) return true; const style = getComputedStyle(element); return Boolean(words(element)) && parseFloat(style.fontSize) >= args.heading_scale * size && Number(style.fontWeight) >= 600; };
      const heading = (element, size) => element && (looksLikeHeading(element, size) || [...element.children].some(child => looksLikeHeading(child, size)));
      const near = element => {
        const size = parseFloat(getComputedStyle(element).fontSize);
        for (let node = element, up = 0; node && up < 3; node = node.parentElement, up++) {
          if (heading(node.previousElementSibling, size)) return 'below a heading';
          if (heading(node.nextElementSibling, size)) return 'above a heading';
          if (node.parentElement && node.parentElement.children.length > 3) break;
        }
        return 'none';
      };
      // The words shown before each line, in page order, so a judge can tell whether a thing the line names was introduced.
      const trail = [];
      const lineValues = ${lineValues.toString()};
      for (const scope of inScopes(args.scopes)) for (const element of [scope, ...scope.querySelectorAll('*')]) {
        if (seen.has(element) || !shown(element)) continue;
        if (![...element.childNodes].some(node => node.nodeType === 3 && node.textContent.trim())) continue;
        seen.add(element);
        if (hiddenLabel(element)) continue;
        const before = trail.slice(-args.before_words).join(' ');
        trail.push(...[...element.childNodes].filter(node => node.nodeType === 3).map(node => node.textContent).join(' ').trim().split(/\\s+/).filter(Boolean));
        if ((!args.include_headings && element.closest(args.headings)) || (skip && element.closest(skip)) || (args.skip_tags ?? []).includes(element.tagName.toLowerCase())) continue;
        const text = words(element); if (!text) continue;
        const style = getComputedStyle(element);
        const values = lineValues(text, args.joining_words);
        const cut = (style.overflow !== 'visible' || style.textOverflow === 'ellipsis' || style.webkitLineClamp !== 'none') && (element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1);
        out.push({ ...values, tag: element.tagName.toLowerCase(), before, next_to_heading: near(element),
          capitals: values.capitals || /^upper/.test(style.textTransform), clipped: cut });
        if (out.length >= args.most) break;
      }
      return out;`, { before_words: 60, ...reads }));
    const lines = read.filter(line => line.words <= reads.most_words);
    if (!lines.length) return { readings: [], why: 'no shown words inside the scopes' };
    return { readings: lines.map(line => ({ values: line, where: line.text.slice(0, 60) })) };
  },

  // Lists of cards (sibling links that each hold more than one line of words) and whether each card shows a picture;
  // for a list whose cards are not all pictured, whether the pages the bare cards open have a picture of their own
  // (hasAPictureOfItsOwn: its og:image or a picture inside its main element). A lazy picture inside a list is loaded first,
  // as a reader who scrolls to it sees it, so a card is never called bare only because this reader did not scroll.
  // reads: { lists: [selectors], cards: selector, pictures: selector, most_opened }
  async 'card-pictures'(page, reads, width, url) {
    await evaluate(page, inPage(`const lazy = allShown(args.lists).flatMap(list => [...list.querySelectorAll('img[loading=lazy]')]);
      for (const image of lazy) image.loading = 'eager';
      return Promise.race([Promise.all(lazy.map(image => image.decode().catch(() => null))), new Promise(done => setTimeout(done, 10000))]).then(() => lazy.length);`, reads));
    const lists = await evaluate(page, inPage(`
      // A picture counts only when it has loaded and is drawn: a broken or empty picture is no picture.
      const drawn = card => [...card.querySelectorAll(args.pictures)].some(picture => shown(picture) && (picture.tagName !== 'IMG' || (picture.complete && picture.naturalWidth > 0)))
        || /url\\(/.test(getComputedStyle(card).backgroundImage);
      const nameOf = list => (list.getAttribute('aria-label') || (list.previousElementSibling && list.previousElementSibling.matches('h1, h2, h3, h4') ? words(list.previousElementSibling) : '')
        || words(list.closest('section')?.querySelector('h1, h2, h3, h4') ?? document.createElement('i'))).slice(0, 60);
      const seenSets = new Set();
      return allShown(args.lists).map(list => {
        const cards = [...list.querySelectorAll(args.cards)].filter(shown).filter(card => (card.innerText || '').trim().split('\\n').filter(Boolean).length > 1);
        const key = cards.map(card => card.href).sort().join(' ');
        if (cards.length < 2 || seenSets.has(key)) return null;
        seenSets.add(key);
        return { name: nameOf(list), cards: cards.map(card => ({ text: words(card).slice(0, 60), href: card.href || '', pictured: drawn(card) })) };
      }).filter(Boolean);`, reads));
    if (!lists.length) return { readings: [], why: 'no shown list of two or more cards' };
    const readings = [];
    for (const list of lists) {
      const bare = list.cards.filter(card => !card.pictured);
      let itemsPictured = 0;
      for (const card of bare.slice(0, reads.most_opened)) {
        if (!card.href || new URL(card.href).origin !== new URL(url).origin) continue;
        try {
          const html = await (await fetch(card.href, { signal: AbortSignal.timeout(15000) })).text();
          if (hasAPictureOfItsOwn(html)) itemsPictured += 1;
        } catch { /* a page that cannot be opened is not counted as pictured */ }
      }
      readings.push({ values: { list: list.name, cards: list.cards.length, pictured: list.cards.length - bare.length, bare: bare.length, items_pictured: itemsPictured, first_bare: bare[0]?.text ?? '' }, where: list.name || list.cards[0].text });
    }
    return { readings };
  },

  // Groups of sibling blocks that each show a price, and how many rows they fall into across the page.
  // reads: { price: regex source, scopes: [selectors], side_by_side_share, card_height, most_groups }
  async 'price-rows'(page, reads) {
    const read = await evaluate(page, inPage(`
      const price = new RegExp(args.price);
      // Priced cards are sibling blocks meant to sit side by side: each narrower than side_by_side_share of the row's
      // width and at least card_height px tall. A stack of full-width sections or of lines inside one card is no row.
      const groups = [];
      for (const scope of inScopes(args.scopes)) for (const parent of scope.querySelectorAll('*')) {
        if (!shown(parent)) continue;
        const width = parent.getBoundingClientRect().width;
        const cards = [...parent.children].filter(shown).filter(child => price.test(words(child)))
          .filter(child => { const b = child.getBoundingClientRect(); return b.width <= args.side_by_side_share * width && b.height >= args.card_height; });
        if (cards.length >= 2) groups.push({ parent, cards });
      }
      // A group inside a card of another group is part of that card, not a row of its own.
      const outer = groups.filter(group => !groups.some(other => other !== group && other.cards.some(card => card.contains(group.parent))));
      return outer.slice(0, args.most_groups).map(({ cards }) => ({
        blocks: cards.length, rows: new Set(cards.map(child => Math.round(child.getBoundingClientRect().top / 8))).size,
        first: words(cards[0]).slice(0, 60) }));`, reads));
    if (!read.length) return { readings: [], why: 'no group of two or more priced blocks' };
    return { readings: read.map(group => ({ values: group, where: group.first })) };
  },
};

// The page is opened once per width and read only after the browser says it has loaded, then left to settle. A width
// with color_scheme is read with the browser saying that scheme is preferred (prefers-color-scheme), so a page is judged
// in its light and its dark look. Answers how the page answered: { status } (HTTP), or { failed } when it did not load.
async function openAt(page, url, width, settleMs, cookies) {
  await page.send('Emulation.setDeviceMetricsOverride', { width: width.width, height: width.height, deviceScaleFactor: 1, mobile: width.width < 600 });
  if (width.color_scheme) await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: width.color_scheme }] });
  // A signed-in page gets its own origin's held cookies before it is opened; they are never printed or returned.
  if (cookies) {
    await page.send('Network.enable');
    await page.send('Network.setCookies', { cookies: cookies.map(({ name, value, domain, path, secure, httpOnly, expires }) => ({ name, value, url: domain ? undefined : new URL(url).origin, domain, path: path ?? '/', secure, httpOnly, ...(expires > 0 ? { expires } : {}) })) });
  }
  const loaded = new Promise(done => page.on(({ method }) => { if (method === 'Page.loadEventFired') done(); }));
  const { errorText } = await page.send('Page.navigate', { url });
  if (errorText) return { failed: errorText };
  await Promise.race([loaded, wait(settleMs * 20)]);
  await wait(settleMs);
  return { status: await evaluate(page, `performance.getEntriesByType('navigation')[0]?.responseStatus ?? null`) };
}

// How a measured rule decides (fails_when and its known cases) has one home: ../do-work/judge-words.mjs, which the
// writers of page words also call before they accept words.

export async function askTheDesignJudges({ url, rubrics, providers, widths, remember_file: rememberFile, settle_ms: settleMs = 1500, browser, sign_in: signIn, open_by: openBy }) {
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('url is required: the page to judge, like https://example.com/');
  if (!Array.isArray(rubrics) || !rubrics.length) throw new Error('rubrics is required: the grade_rule rows (their facts) to ask');
  if (!Array.isArray(widths) || !widths.length) throw new Error('widths is required: [{ id, width, height, color_scheme? }], the window sizes to read the page at');
  if (widths.some(width => width.color_scheme !== undefined && !['light', 'dark'].includes(width.color_scheme))) throw new Error('a width\'s color_scheme is light or dark');
  const started = performance.now();
  if (openBy !== undefined && (typeof openBy?.text !== 'string' || !openBy.text || !Array.isArray(openBy.within) || !openBy.within.length || ![undefined, 'press', 'hover'].includes(openBy.by))) throw new Error('open_by is { text, within: [selectors], by?: "press" or "hover" }: the control to press, or the link to rest the pointer on, before reading');
  if (signIn !== undefined && (signIn?.kind !== 'held-session' || ![undefined, 0, 4].includes(signIn.descriptor))) throw new Error('sign_in is { kind: "held-session", descriptor?: 4 or 0 }: where the proof session is mounted');
  // The page's origin's cookies, read once from the held proof session (check-every-screen-at-every-width/held-session.mjs).
  const cookies = signIn ? sessionFor(await readHeldSessions({ fd: signIn.descriptor ?? 4 }), url) : null;
  const remember = rememberedIn(rememberFile);
  const report = { url, findings: [], verdicts: [], calibration: [], not_applicable: [], not_read: [], refused: [], answered: [], timings: [] };
  const refused = new Set();
  const calibrated = new Set();
  const answers = new Map();
  const questions = [];
  for (const width of widths) {
    const widthStarted = performance.now();
    const scheme = width.color_scheme ?? null;
    // The browser is taken through the computer's browser admission and held only while the page is read; every model
    // question is asked after the last width's browser has closed, so model time never holds a browser.
    const release = await acquireBrowserAdmission();
    let page;
    try {
      page = await openBrowser(browser || process.env.BROWSER_EXECUTABLE || 'chromium', width);
      await page.send('Page.enable');
      const answered = await openAt(page, url, width, settleMs, cookies);
      report.answered.push({ width: width.id, color_scheme: scheme, ...answered });
      // A page that did not load, or answered an error (a 404, a 500), has nothing of its own to judge: every rule is
      // unknown there, never a pass, and the answer is the finding the caller acts on.
      if (answered.failed || answered.status >= 400) {
        const why = answered.failed ? `the page did not load: ${answered.failed}` : `the page answered HTTP ${answered.status}`;
        for (const rubric of rubrics) if (!rubric.widths || rubric.widths.includes(width.id)) report.not_read.push({ rubric: rubric.id, width: width.id, color_scheme: scheme, why });
        continue;
      }
      // Rules that name the same reader with the same reads share one reading of the page.
      const readings = new Map();
      // A screen with no address of its own (an app's tab) is reached by pressing its one navigation control, and a card
      // that opens under a resting pointer (a link preview) by resting the pointer on its link (by: 'hover'), each named by
      // its words inside the given containers; a control that is not there is a refusal for every rule, never a pass.
      if (openBy) {
        const found = `const control = allShown(args.within.map(selector => selector + ' a, ' + selector + ' button')).find(element => words(element) === args.text);`;
        let pressed;
        if (openBy.by === 'hover') {
          const at = await evaluate(page, inPage(`${found} if (!control) return null; control.scrollIntoView({ block: 'center' }); const b = control.getBoundingClientRect(); return { x: b.left + Math.min(4, b.width / 2), y: b.top + b.height / 2 };`, openBy));
          if (at) await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y, pointerType: 'mouse' });
          pressed = Boolean(at);
        } else {
          pressed = await evaluate(page, inPage(`${found} if (control) control.click(); return Boolean(control);`, openBy));
        }
        if (!pressed) {
          // At a width where the control is folded away the screen cannot be reached: every rule is unknown there.
          for (const rubric of rubrics) if (!rubric.widths || rubric.widths.includes(width.id)) report.not_read.push({ rubric: rubric.id, width: width.id, color_scheme: scheme, why: `open_by: no shown control "${openBy.text}" inside ${openBy.within.join(', ')}` });
          continue;
        }
        await wait(settleMs * 2);
      }
      // The hover reader moves the pointer, so it reads after every other reader on the one opened page.
      const ordered = [...rubrics].sort((a, b) => Number(a.reads?.kind === 'hover-card') - Number(b.reads?.kind === 'hover-card'));
      for (const rubric of ordered) {
        if (refused.has(rubric.id)) continue;
        if (rubric.widths && !rubric.widths.includes(width.id)) continue;
        const reader = READERS[rubric.reads?.kind];
        if (!reader) { report.refused.push({ rubric: rubric.id, why: `reads.kind must be one of ${Object.keys(READERS).join(', ')}` }); refused.add(rubric.id); continue; }
        const measured = Array.isArray(rubric.fails_when);
        if (measured && !calibrated.has(rubric.id)) {
          const score = measuredCalibration(rubric);
          report.calibration.push({ rubric: rubric.id, decided_by: 'measured', ...score });
          if (!score.passed) { report.refused.push({ rubric: rubric.id, why: score.why }); refused.add(rubric.id); continue; }
          calibrated.add(rubric.id);
        }
        let read;
        try {
          const missing = await missingContext(page, rubric);
          if (missing.length) {
            report.not_applicable.push({ rubric: rubric.id, width: width.id, color_scheme: scheme, why: `no shown component for ${missing.join(', ')}` });
            continue;
          }
          const key = `${rubric.reads.kind} ${JSON.stringify(rubric.reads)}`;
          if (!readings.has(key)) readings.set(key, reader(page, rubric.reads, width, url));
          read = await readings.get(key);
        } catch (error) {
          report.not_read.push({ rubric: rubric.id, width: width.id, color_scheme: scheme, why: String(error?.message ?? error).slice(0, 200) });
          continue;
        }
        for (const missing of read.not_read ?? []) report.not_read.push({ rubric: rubric.id, width: width.id, color_scheme: scheme, ...missing });
        // A rule about a part many pages do not have (a list of cards, a pricing row) says so with reads.none_means_not_applicable:
        // finding none of it is then not applicable, never unknown and never a pass.
        if (!read.readings.length) { if (!read.not_read?.length) (rubric.reads.none_means_not_applicable ? report.not_applicable : report.not_read).push({ rubric: rubric.id, width: width.id, color_scheme: scheme, why: read.why }); continue; }
        // A judge answers one short concept; a reading the rubric does not ask about (reads.ask_only_when names
        // the values it must have, like { count: 1 }) is never sent to it.
        const asked = read.readings.filter(reading => Object.entries(rubric.reads.ask_only_when ?? {}).every(([name, value]) => reading.values[name] === value));
        for (const reading of asked) {
          const state = fill(rubric.state, reading.values);
          let row;
          if (measured) {
            row = { rubric: rubric.id, width: width.id, color_scheme: scheme, state, decided_by: 'measured', accepted: !measuredFails(rubric, reading.values) };
          } else {
            questions.push({ rubric, width: width.id, color_scheme: scheme, state, says: fill(rubric.says, reading.values), where: reading.where });
            continue;
          }
          report.verdicts.push(row);
          if (!row.accepted) report.findings.push({ ...row, says: fill(rubric.says, reading.values), where: reading.where });
        }
      }
    } finally {
      page?.close();
      await release();
      report.timings.push({ width: width.id, color_scheme: scheme, ms: Math.round(performance.now() - widthStarted) });
    }
  }
  // Model questions, after every browser has closed. A rule row may name where its own model answers (its providers);
  // the request's providers serve the rest. One line is asked of one rule once a run, whatever width or colour scheme
  // showed it; a rule whose model refuses is refused whole, and its other lines are not asked.
  const modelsStarted = performance.now();
  for (const question of questions) {
    const { rubric } = question;
    if (refused.has(rubric.id)) continue;
    const key = `${rubric.id}\n${question.state}`;
    if (!answers.has(key)) answers.set(key, judgeContent({ rubric, content: question.state, providers: rubric.providers ?? providers, passes: rubric.passes ?? 1, remember }));
    let verdict;
    try {
      verdict = await answers.get(key);
    } catch (error) {
      report.refused.push({ rubric: rubric.id, why: String(error?.message ?? error).slice(0, 400) });
      refused.add(rubric.id);
      continue;
    }
    const row = { rubric: rubric.id, width: question.width, color_scheme: question.color_scheme, state: question.state, decided_by: verdict.answered_by ?? 'model', answer: verdict.answer, confidence: verdict.confidence ?? null, band: verdict.band ?? null, accepted: verdict.accepted };
    report.verdicts.push(row);
    if (!row.accepted) report.findings.push({ ...row, says: question.says, where: question.where });
  }
  if (questions.length) report.timings.push({ models: answers.size, ms: Math.round(performance.now() - modelsStarted) });
  report.elapsed_ms = Math.round(performance.now() - started);
  report.said = report.findings.length
    ? `${report.findings.length} design finding(s) on ${url}; ${report.refused.length} judge(s) refused, ${report.not_read.length} reading(s) not made.`
    : `No design finding on ${url}; ${report.refused.length} judge(s) refused, ${report.not_read.length} reading(s) not made.`;
  return report;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  // The request comes from the file named first on the command line, else standard input (which then cannot carry a session).
  const input = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8'));
  try {
    process.stdout.write(`${JSON.stringify(await askTheDesignJudges(input))}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: String(error?.message ?? error) })}\n`);
    process.exitCode = 1;
  }
}
