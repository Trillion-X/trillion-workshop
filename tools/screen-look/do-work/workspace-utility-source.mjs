// The utility compiler must see Screen Look's theme and variants before it
// expands classes. Appending the raw @theme afterwards leaves controls unpainted.
// Production and source previews use this same input, with the owner's CSS.
export function workspaceUtilitySource(screenLookCss) {
  if (typeof screenLookCss !== 'string' || !screenLookCss.trim()) throw new TypeError('The Screen Look CSS is required.');
  return `@layer base, components;\n@import "tailwindcss/theme";\n@import "tailwindcss/preflight" layer(base);\n@tailwind utilities;\n${screenLookCss}`;
}

// The top-level @theme blocks and @custom-variant lines of a sheet: the theme and variants classes are written against,
// without the sheet's own rules.
export function screenLookThemeOf(sheet) {
  const kept = [];
  for (let at = 0; at < sheet.length;) {
    const next = sheet.slice(at).search(/@theme\b|@custom-variant\b/);
    if (next < 0) break;
    const start = at + next;
    let end = start;
    for (let depth = 0; end < sheet.length; end += 1) {
      const c = sheet[end];
      if (c === '{') depth += 1;
      else if (c === '}' && --depth === 0) { end += 1; break; }
      else if (c === ';' && depth === 0) { end += 1; break; }
    }
    kept.push(sheet.slice(start, end));
    at = end;
  }
  return kept.join('\n');
}

// Only the utilities a set of class words names, against Screen Look's theme and variants: no reset and none of the
// look's own rules, so it can be laid after a sheet that already carries them (an owned page's built/global.css).
export function workspaceUtilitiesOnlySource(screenLookCss) {
  if (typeof screenLookCss !== 'string' || !screenLookCss.trim()) throw new TypeError('The Screen Look CSS is required.');
  return `@layer theme, base, components, utilities;\n@import "tailwindcss/theme" layer(theme);\n@tailwind utilities;\n${screenLookThemeOf(screenLookCss)}`;
}

// The words of a source file that may be class names (the Workshop web build's method): every run of characters between
// spaces and quotes, and between spaces, backticks and braces. Tailwind keeps only the words that are utilities.
export function classCandidates(text) {
  return [...(text.match(/[^\s"'`]+/g) ?? []), ...(text.match(/[^\s"`{}]+/g) ?? [])];
}
