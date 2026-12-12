/** A relative request names a file a source could import only when it does not end at a folder: `new URL('../../', import.meta.url)` names the
 *  Workshop's tools folder, which no workshop-imports.json declares (a declared path is a file name, never `tools/`), so it asks for nothing
 *  to declare. Dec 12 2026: such a request in a published tool's test made every offer of tools/workflows refuse with "Invalid Workshop
 *  source dependency declaration", and no copy of any tool was offered from then on. */
export const namesAFile = (specifier: string): boolean => !specifier.endsWith('/') && !/(^|\/)\.\.?$/.test(specifier) && specifier !== '.' && specifier !== '..';
