// A computer row's `prepare` module for a unit that serves the screen runner as its door's view. The unit names
// `screen_files: [{ path, words }]`: the file the page is written to on the computer and the owner's words for it (see
// README.md, "The owner's words"). Each page is made here, by make-screen-document.mjs, and joins the unit's `files`, so the
// row holds the words and never the 32 KB page they make. The words are the row's: how this account's view calls this
// account's tools.
import { makeScreenDocument } from './make-screen-document.mjs';

export async function prepare(unit) {
  const { screen_files: screens, ...rest } = unit;
  if (!Array.isArray(screens) || !screens.length) throw new Error(`unit ${unit.unit} names prepare-the-door-screen and no screen_files`);
  const files = [...(rest.files ?? [])];
  for (const [index, screen] of screens.entries()) {
    if (typeof screen?.path !== 'string' || !screen.path.startsWith('/') || screen.words === null || typeof screen.words !== 'object' || Array.isArray(screen.words)) {
      throw new Error(`unit ${unit.unit} screen_files[${index}] gives a path (absolute) and the owner's words (an object)`);
    }
    if (files.some(file => file.path === screen.path)) throw new Error(`unit ${unit.unit} writes ${screen.path} twice`);
    files.push({ path: screen.path, text: await makeScreenDocument(screen.words) });
  }
  return { unit: { ...rest, files } };
}
