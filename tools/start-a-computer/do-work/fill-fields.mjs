// tools/start-a-computer/do-work/fill-fields.mjs
//
// The one way a template becomes text: each {field} is the row's own value (a list is joined with spaces), and a field the
// row does not give is refused, so a template never renders half-filled. Rendering what a computer runs and the init rows share it.
//
// A template names how a value is written where it lands with `{field|form}`, one of FORMS; the code names no template.
// `systemd` writes a list as the words of one systemd line (Environment=): a word that holds whitespace, a quote or a backslash
// is put in double quotes with each `"` and `\` escaped by a backslash, the way systemd's extract_first_word (EXTRACT_UNQUOTE |
// EXTRACT_CUNESCAPE) reads it back; a word that needs none stays as it is, so a unit whose values need no quoting renders the
// same bytes as before. A word that already starts with a double quote is one quoted word as written (an assignment's name
// never starts with a quote), and stays as it is. A value with a line break cannot be one line, and is refused.
// Why (Dec 3 2026): the words were joined with spaces and never quoted. Elestio's row named KEPT_PLACES as two files
// separated by a space; systemd read KEPT_PLACES as the first file and the second as a word of its own ("Invalid environment
// assignment, ignoring"), so the retained-trees file was dropped, and a place move then would have removed a commit folder
// the row's own check names. The row was hand-quoted at 6:04-6:22 PM CST.

const NEEDS_QUOTES = /[\s"\\]/;

/** One value as one systemd word. */
export const systemdWord = (value, where) => {
  const text = String(value);
  if (/[\n\r]/.test(text)) throw new Error(`${where}: a systemd value cannot hold a line break: ${JSON.stringify(text)}`);
  if (text.startsWith('"') || !NEEDS_QUOTES.test(text)) return text;
  return `"${text.replace(/[\\"]/g, character => `\\${character}`)}"`;
};

export const FORMS = {
  systemd: (value, where) => (Array.isArray(value) ? value : [value]).map(word => systemdWord(word, where)).join(' '),
};

export const fill = (template, values, where) => template.replace(/\{([a-z_]+)(?:\|([a-z_]+))?\}/g, (_, key, form) => {
  if (values[key] === undefined) throw new Error(`${where} needs ${key}`);
  if (form !== undefined) {
    if (!Object.hasOwn(FORMS, form)) throw new Error(`${where} names the form ${form}, which is none of ${Object.keys(FORMS).join(', ')}`);
    return FORMS[form](values[key], `${where} ${key}`);
  }
  return Array.isArray(values[key]) ? values[key].join(' ') : String(values[key]);
});
