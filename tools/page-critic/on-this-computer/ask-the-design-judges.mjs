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
//   echo '{"url": "...", "rubrics": [...], "providers": [...], "remember_file": "..."}' | node on-this-computer/ask-the-design-judges.mjs
//   prints one JSON line: { said, url, findings: [{ rubric, width, says, state, decided_by, answer?, confidence? }],
//   verdicts: [...every asked state...], calibration: [{ rubric, decided_by, correct, of }], not_applicable: [{ rubric, width, why }], not_read: [{ rubric, width, why }], refused: [{ rubric, why }] }
//
// Non-negotiable invariants
//   1. Every question, state wording, selector, width, comparison and passing answer is the rubric's DATA; this file
//      holds only the readers (how a rendered page is measured), picked by the rubric's reads.kind.
//   1a. Measured first, model second: a rubric with fails_when is decided by its comparison of the readings, never a
//      model (widths, colours against the look's tokens, control sizes, focus rings, hover-card timing); a rubric with
//      a question is asked of a small model only for what cannot be measured (motion feel, whether an accent is meant).
//   2. A rubric whose judge (or whose comparison) did not get every one of its known cases right gives no verdict: it is listed under refused with the
//      reason, never as a pass.
//   3. An optional rule applies only when all of the component selectors in its applies_when_present list are shown.
//      If the rule applies, a reading that cannot be made is listed under not_read, never as a pass.
//   4. The page is only read. The hover reader moves a pointer over the page; nothing is clicked, typed or sent.
//   5. However the run ends, the browser ends with it (tools/headless-browser/devtools.mjs).
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { readFileSync } from 'node:fs';
import { openBrowser } from '../../headless-browser/devtools.mjs';
import { judgeContent } from '../../ask-a-small-model-for-a-verdict/do-work/judge-content.mjs';
import { rememberedIn } from '../../ask-a-small-model-for-a-verdict/do-work/ask-for-a-verdict.mjs';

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
  const words = element => (element.innerText || element.textContent || '').trim().replace(/\s+/g, ' ');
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

  // Each pressable control's own box. reads: { controls: [selectors] }
  async controls(page, reads) {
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
};

// The page is opened once per width and read only after the browser says it has loaded, then left to settle.
async function openAt(page, url, width, settleMs) {
  await page.send('Emulation.setDeviceMetricsOverride', { width: width.width, height: width.height, deviceScaleFactor: 1, mobile: width.width < 600 });
  const loaded = new Promise(done => page.on(({ method }) => { if (method === 'Page.loadEventFired') done(); }));
  await page.send('Page.navigate', { url });
  await Promise.race([loaded, wait(settleMs * 20)]);
  await wait(settleMs);
}

// A measured rule is decided by numbers, never a model: fails_when is a list of comparisons that must all hold, each
// { value, op, than } (a literal) or { value, op, than_value } (another reading value). ops: lt, gt, eq, ne, not_in.
const OPS = { lt: (a, b) => a < b, gt: (a, b) => a > b, eq: (a, b) => a === b, ne: (a, b) => a !== b, not_in: (a, b) => Array.isArray(b) && !b.includes(a) };
function measuredFails(rule, values) {
  return rule.fails_when.every(({ value, op, than, than_value: thanValue }) => {
    if (!OPS[op]) throw new Error(`fails_when op must be one of ${Object.keys(OPS).join(', ')}`);
    return OPS[op](values[value], thanValue === undefined ? than : values[thanValue]);
  });
}
// A measured rule is trusted only when its comparison gives every one of its known cases ({ values, expect: fails? }) right.
function measuredCalibration(rule) {
  const cases = Array.isArray(rule.calibration) ? rule.calibration : [];
  if (!cases.length) return { passed: false, why: `rule ${rule.id} has no known cases` };
  if (!cases.some(one => one.expect) || !cases.some(one => !one.expect)) return { passed: false, why: `rule ${rule.id} needs known cases that fail and cases that pass` };
  const wrong = cases.filter(one => measuredFails(rule, one.values) !== one.expect);
  return { passed: !wrong.length, correct: cases.length - wrong.length, of: cases.length, why: wrong.length ? `rule ${rule.id} got ${wrong.length} of ${cases.length} known cases wrong` : null };
}

export async function askTheDesignJudges({ url, rubrics, providers, widths, remember_file: rememberFile, settle_ms: settleMs = 1500, browser }) {
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('url is required: the page to judge, like https://example.com/');
  if (!Array.isArray(rubrics) || !rubrics.length) throw new Error('rubrics is required: the grade_rule rows (their facts) to ask');
  if (!Array.isArray(widths) || !widths.length) throw new Error('widths is required: [{ id, width, height }], the window sizes to read the page at');
  const remember = rememberedIn(rememberFile);
  const report = { url, findings: [], verdicts: [], calibration: [], not_applicable: [], not_read: [], refused: [] };
  const refused = new Set();
  const calibrated = new Set();
  for (const width of widths) {
    const page = await openBrowser(browser || process.env.BROWSER_EXECUTABLE || 'chromium', width);
    try {
      await page.send('Page.enable');
      await openAt(page, url, width, settleMs);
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
            report.not_applicable.push({ rubric: rubric.id, width: width.id, why: `no shown component for ${missing.join(', ')}` });
            continue;
          }
          read = await reader(page, rubric.reads, width);
        } catch (error) {
          report.not_read.push({ rubric: rubric.id, width: width.id, why: String(error?.message ?? error).slice(0, 200) });
          continue;
        }
        if (!read.readings.length) { report.not_read.push({ rubric: rubric.id, width: width.id, why: read.why }); continue; }
        // A judge answers one short concept; a reading the rubric does not ask about (reads.ask_only_when names
        // the values it must have, like { count: 1 }) is never sent to it.
        const asked = read.readings.filter(reading => Object.entries(rubric.reads.ask_only_when ?? {}).every(([name, value]) => reading.values[name] === value));
        for (const reading of asked) {
          const state = fill(rubric.state, reading.values);
          let row;
          if (measured) {
            row = { rubric: rubric.id, width: width.id, state, decided_by: 'measured', accepted: !measuredFails(rubric, reading.values) };
          } else {
            let verdict;
            try {
              verdict = await judgeContent({ rubric, content: state, providers, passes: rubric.passes ?? 1, remember });
            } catch (error) {
              report.refused.push({ rubric: rubric.id, why: String(error?.message ?? error).slice(0, 400) });
              refused.add(rubric.id);
              break;
            }
            row = { rubric: rubric.id, width: width.id, state, decided_by: verdict.answered_by ?? 'model', answer: verdict.answer, confidence: verdict.confidence ?? null, band: verdict.band ?? null, accepted: verdict.accepted };
          }
          report.verdicts.push(row);
          if (!row.accepted) report.findings.push({ ...row, says: fill(rubric.says, reading.values), where: reading.where });
        }
      }
    } finally {
      page.close();
    }
  }
  report.said = report.findings.length
    ? `${report.findings.length} design finding(s) on ${url}; ${report.refused.length} judge(s) refused, ${report.not_read.length} reading(s) not made.`
    : `No design finding on ${url}; ${report.refused.length} judge(s) refused, ${report.not_read.length} reading(s) not made.`;
  return report;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  try {
    process.stdout.write(`${JSON.stringify(await askTheDesignJudges(input))}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: String(error?.message ?? error) })}\n`);
    process.exitCode = 1;
  }
}
