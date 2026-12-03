// Screen Look is one look: every token is defined once, in the one token sheet (show/look-bridges.css), from the worn
// look's roles. Any other stylesheet under show/ (a part) defines no root custom property and writes no colour: no
// #hex, no rgb()/rgba()/hsl()/hsla()/hwb()/lab()/lch()/oklab()/oklch()/color(), and no named colour. A part reads a
// role (var(--text-primary)), or mixes roles (color-mix(in srgb, var(--text-primary) 12%, transparent)); transparent,
// currentColor, inherit, initial and unset are not colours of their own and stay allowed.
// Before this test (Dec 3 2026): 16 part files carried :root tokens and 1,510 literal colours sat in 78 part files, and
// app-navigation.css's --accent:#6c4cf4 painted a site's article links purple instead of the accent its look rows chose.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const show = join(dirname(fileURLToPath(import.meta.url)), '..', 'show');
const BASE = 'look-bridges.css';

// Every CSS named colour (CSS Color Module Level 4, 148 names). System colours (Canvas, Highlight, ...) are the
// device's own, which forced-colours styles must use, so they are not listed.
const NAMED = 'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen'.split(' ');
const LITERALS = [
  { what: 'hex colour', re: /#[0-9a-fA-F]{3,8}(?![\w-])/g },
  { what: 'colour function', re: /(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/gi },
  { what: 'named colour', re: new RegExp(`(?<![\\w-])(?:${NAMED.join('|')})(?![\\w-])`, 'gi') },
];

export function partFiles(folder = show) {
  const out = [];
  (function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.css')) out.push(relative(folder, path));
    }
  })(folder);
  return out.filter((file) => file !== BASE);
}

// Comments, quoted strings and url(...) carry words, not paint: they are blanked (newlines kept for line numbers).
function blankWords(text) {
  const blank = (match) => match.replace(/[^\n]/g, ' ');
  return text
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, blank)
    .replace(/url\([^)]*\)/gi, blank);
}

/** Findings in one part's text: each { line, what, text }. */
export function findingsInPart(text) {
  const clean = blankWords(text);
  const lineAt = (index) => clean.slice(0, index).split('\n').length;
  const findings = [];
  // Every innermost block: its prelude (the selector or at-rule) and its declarations.
  const block = /([^{};]*)\{([^{}]*)\}/g;
  let rule;
  while ((rule = block.exec(clean))) {
    const [, prelude, body] = rule;
    const bodyStart = rule.index + rule[0].indexOf('{') + 1;
    if (/:root(?![\w-])/.test(prelude) && /(?:^|[;\s])--[\w-]+\s*:/.test(body)) {
      findings.push({ line: lineAt(rule.index + prelude.search(/\S|$/)), what: 'root custom property', text: prelude.trim() });
    }
    let at = 0;
    for (const declaration of body.split(';')) {
      const colon = declaration.indexOf(':');
      if (colon >= 0) {
        const value = declaration.slice(colon + 1);
        const valueStart = bodyStart + at + colon + 1;
        for (const { what, re } of LITERALS) {
          for (const hit of value.matchAll(re)) findings.push({ line: lineAt(valueStart + hit.index), what, text: hit[0] });
        }
      }
      at += declaration.length + 1;
    }
  }
  return findings.sort((a, b) => a.line - b.line);
}

test('the finder sees root tokens and every kind of literal colour, and nothing else', () => {
  const found = findingsInPart([
    '/* #fff in words */ :root{--a:var(--b)}',
    '.x[data-tone="red"],.tone-red{color:var(--record-kind-red);background:color-mix(in srgb,var(--text-primary) 8%,transparent)}',
    '.y{border:1px solid #e5e5e5;box-shadow:0 1px 2px rgba(0,0,0,.1);color:White;fill:currentColor}',
    '.z{background:url(#grad) no-repeat;content:"#000";outline-color:transparent}',
    '@media (max-width:700px){html:root{--rail:0}.w{--tone:oklch(0.5 0.1 200)}}',
  ].join('\n'));
  assert.deepEqual(found.map(({ line, what, text }) => `${line} ${what} ${text}`), [
    '1 root custom property :root',
    '3 hex colour #e5e5e5',
    '3 colour function rgba(',
    '3 named colour White',
    '5 root custom property html:root',
    '5 colour function oklch(',
  ]);
});

test('no part outside the one token sheet defines a root token or writes a colour', () => {
  const files = partFiles();
  assert.ok(files.length > 50, `the parts are read from ${show}`);
  const report = [];
  for (const file of files) {
    for (const { line, what, text } of findingsInPart(readFileSync(join(show, file), 'utf8'))) {
      report.push(`show/${file}:${line}: ${what} ${text}`);
    }
  }
  assert.deepEqual(report, [], `${report.length} findings. A part reads a look role or mixes roles; a colour or token no role covers is added to show/${BASE}.\n${report.join('\n')}`);
});

test('the one token sheet defines the names parts read in place of their old root blocks', () => {
  const base = readFileSync(join(show, BASE), 'utf8');
  for (const name of ['--accent', '--accent-soft', '--rail', '--record-kind-blue', '--notification-tone-blue', '--usage-meter-1', '--check-size', '--motion-scale']) {
    assert.match(base, new RegExp(`(?:^|[\\s{;])${name}\\s*:`), `${BASE} defines ${name}`);
  }
  // The worn look's accent is the one accent: no fixed colour stands in for it.
  assert.match(base, /--accent:\s*var\(--accent-primary\)/);
});

test('the embedded shell carries the one token sheet and is the generator output of its current parts', async () => {
  const { embeddedShellCss } = await import('../scripts/make-embedded-shell-css.mjs');
  const { EMBEDDED_SHELL_CSS } = await import('../embedded-shell-css.mjs');
  assert.equal(EMBEDDED_SHELL_CSS, embeddedShellCss(), 'run node tools/screen-look/scripts/make-embedded-shell-css.mjs');
  assert.match(EMBEDDED_SHELL_CSS, /--accent:\s*var\(--accent-primary\)/);
});
