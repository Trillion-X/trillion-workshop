// tools/ui/show/run-the-screen-an-ai-wrote/kept-screens/keep-screens.mjs
//
// PURPOSE
//   The two requests the page that runs the screen an AI wrote makes (its owner's words name them as `keep` and as a
//   request in `order`): keep a screen for one kind of operation, and read back the newest one kept for it. A screen
//   is one ordinary row of the caller's own records, whoever made it: the maker is a fact on the row (made_by), never
//   a branch or a second store. Where the rows live is the caller's own store, reached through the records door the
//   run is handed (the owner map decides), so no host, database or table is named here.
//
//   keepScreen({ operation, code, made_by, id? }, { door })   keep it; answers { id, record, operation, made_by, kept_at,
//                                                              first_kept }. id is the BLAKE3 identity of the code
//                                                              (`1f:` and 64 hex digits); an id sent with the request,
//                                                              bare or with `1f:`, must be that identity.
//   readKeptScreen({ operation }, { door })                   answers { operation, rows } where rows holds the newest
//                                                              kept screen as { id, code, made_by, kept_at }, or none.
//
//   The same code kept again for the same operation is one row: its kept_at is moved to now, so it becomes the newest,
//   and the first maker stays on it. Code over the cap, an empty or non-text field, or an id that is not the code's
//   identity is refused with words and nothing is written.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import data from './kept-screens.json' with { type: 'json' };
import { makeHashCodeHexFromBytes } from '../../../../content-identity/read-data/identity.mjs';

const bytesOf = text => new TextEncoder().encode(text);
const refuse = words => { throw new Error(words); };
const said = (name, most) => data.words[name].replace('{most}', most);

const textOf = (name, value, most, size) => {
  if (typeof value !== 'string' || !value.trim() || size(value) > most) refuse(said(name, most));
  return value;
};
const operationOf = value => textOf('operation', value, data.most_operation_chars, text => [...text].length).trim();
const codeOf = value => textOf('code', value, data.most_code_bytes, text => bytesOf(text).length);
const makerOf = value => textOf('made_by', value, data.most_made_by_chars, text => [...text].length).trim();

const prefixOf = operation => `${data.id_start}${makeHashCodeHexFromBytes(bytesOf(operation)).slice(3)}:`;
const expectedOf = before => (!before ? null : before.identity ? { type: data.record_type, identity: before.identity } : { type: data.record_type, value: before.value });

/** Keep a screen for an operation. Answers { id, record, operation, made_by, kept_at, first_kept }. */
export async function keepScreen(input = {}, { door, now = () => new Date() } = {}) {
  const operation = operationOf(input.operation);
  const code = codeOf(input.code);
  const madeBy = makerOf(input.made_by);
  const identity = makeHashCodeHexFromBytes(bytesOf(code));
  if (input.id !== undefined && input.id !== identity && input.id !== identity.slice(3)) refuse(data.words.identity);
  const record = `${prefixOf(operation)}${identity}`;
  const before = await door.readRecord(data.record_type, record);
  const keptAt = now().toISOString();
  const value = { operation, code, language: data.language, made_by: before?.value?.made_by ?? madeBy, identity, kept_at: keptAt };
  await door.write([{ id: record, type: data.record_type, value, expected: expectedOf(before) }], { key: `${record}:${keptAt}` });
  return { id: identity, record, operation, made_by: value.made_by, kept_at: keptAt, first_kept: !before };
}

/** The newest screen kept for an operation. Answers { operation, rows }: rows is one { id, code, made_by, kept_at }, or empty. */
export async function readKeptScreen({ operation } = {}, { door } = {}) {
  const asked = operationOf(operation);
  let newest = null;
  for await (const record of door.list({ type: data.record_type, prefix: prefixOf(asked) })) {
    const value = record.value;
    if (typeof value?.code !== 'string' || typeof value.kept_at !== 'string') continue;
    if (!newest || value.kept_at > newest.value.kept_at || (value.kept_at === newest.value.kept_at && record.id > newest.id)) newest = record;
  }
  return { operation: asked, rows: newest ? [{ id: newest.value.identity, code: newest.value.code, made_by: newest.value.made_by, kept_at: newest.value.kept_at }] : [] };
}
