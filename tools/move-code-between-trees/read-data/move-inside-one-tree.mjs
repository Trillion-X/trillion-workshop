// tools/move-code-between-trees/read-data/move-inside-one-tree.mjs
//
// A move inside one tree: files go from one folder of a repository to another (the job a file does belongs to another
// tool), and every file that asked for a moved file, and every moved file that asked for anything, asks for the same
// file at its new place. The moves are a row (`moves`: [{ from, to }]; `names`: the tree's own import names, such as
// `#name`, that the root package.json points at a moved file's new place). Read from one commit (code-tree.mjs), so what
// is judged is exactly the base a landing edits.
//
//   movedText({ tree, row, path, text }) -> the text `path` holds after the move. `path` is where the file is after the
//     move; `text` is its bytes before (a moved file's bytes at its old place). A code file's requests are rewritten
//     with this tool's own request reader (imports.mjs); any other file has each moved path it names written as the new
//     path (a receipt, a list of files by path).
//   planInsideOneTree({ tree, row }) -> { write: [paths whose bytes change], remove: [old places] }
import { posix } from 'node:path';
import { aliasesOf, isCode, isRelative, replaceRequests, requestFor, requestsIn, resolveRequest } from './imports.mjs';
import { MoveRefusal } from './code-tree.mjs';

const TEXT = /\.(?:json|md|txt|ya?ml|html|css)$/;

const shells = new WeakMap();
/** The web shell the page builds against, as { owner, folder } read from the part.json that declares it (workspace_pages.shell). */
function shellOf(tree) {
  if (!shells.has(tree)) {
    let found = null;
    for (const path of tree.files) {
      if (!/^tools\/[^/]+\/part\.json$/.test(path)) continue;
      try {
        const folder = JSON.parse(tree.read(path).toString('utf8'))?.workspace_pages?.shell?.folder;
        if (typeof folder === 'string') found = { owner: path.split('/')[1], folder };
      } catch { /* a part.json that is not JSON declares nothing */ }
    }
    shells.set(tree, found);
  }
  return shells.get(tree);
}

/** The row's moves as maps both ways, refused when a move is not a plain file-to-file move inside the tree. */
export function movesOf(tree, row) {
  if (!Array.isArray(row?.moves) || !row.moves.length) throw new MoveRefusal('moves_missing', 'Give moves: [{ from, to }], one per file.');
  const forward = new Map();
  const back = new Map();
  for (const { from, to } of row.moves) {
    if (typeof from !== 'string' || typeof to !== 'string' || !from || !to || from === to) throw new MoveRefusal('move_unclear', `A move needs a from and a different to: ${JSON.stringify({ from, to })}.`);
    if (!tree.exists(from)) throw new MoveRefusal('file_missing', `${from} is not in the tree at ${tree.commit.slice(0, 10)}.`);
    // A file the move writes over is named by the row (`replaces`), never found by accident: it is the owner's shim or
    // earlier copy of the same file, and the move leaves the moved file's bytes at its place.
    if (tree.exists(to) && !row.replaces?.includes(to)) throw new MoveRefusal('place_taken', `${to} is already in the tree: a move does not write over a file unless the row names it in replaces.`);
    if (forward.has(from) || back.has(to)) throw new MoveRefusal('move_repeated', `${from} or ${to} is named by two moves.`);
    forward.set(from, to);
    back.set(to, from);
  }
  return { forward, back };
}

/** The package.json that governs `path` (the nearest one above it), as { folder, names(specifier) -> path or null }. */
function governingNames(tree, path, extra) {
  let folder = posix.dirname(path);
  for (;;) {
    const manifest = folder === '.' ? 'package.json' : `${folder}/package.json`;
    if (tree.exists(manifest)) {
      let parsed = null;
      try { parsed = JSON.parse(tree.read(manifest).toString('utf8')); } catch { parsed = null; }
      const own = aliasesOf(folder === '.' ? { imports: { ...(parsed?.imports ?? {}), ...extra } } : parsed);
      return specifier => { const named = own(specifier); return named ? posix.normalize(posix.join(folder, named)) : null; };
    }
    if (folder === '.') return () => null;
    folder = posix.dirname(folder);
  }
}

/**
 * A JSON file that lays files out for a run (package-files.json, and the `package_files` of a tool's card) holds lists of
 * items { package: <tool folder>, paths: [paths inside that folder], at }. A moved file's path moves to the item of the tool
 * that now holds it; an item left with no path goes. A folder path that holds a moved file is refused: it would lay out the
 * file's old place. The file keeps its own indent; one with no such list, or none naming a moved file, is returned as it was.
 */
export function movedLayouts(text, forward) {
  const found = JSON.parse(text);
  const where = path => { const [, tool, ...inside] = path.split('/'); return { tool, inside: inside.join('/') }; };
  const isItem = item => item && typeof item.package === 'string' && Array.isArray(item.paths);
  let changed = false;
  const visit = value => {
    if (Array.isArray(value) && value.some(isItem)) {
      const items = value.filter(isItem);
      for (const [from] of forward) {
        const { tool, inside } = where(from);
        for (const item of items) {
          const folder = item.package === tool && item.paths.find(held => inside.startsWith(`${held}/`));
          if (folder) throw new MoveRefusal('folder_laid_out', `${item.package}/${folder} is laid out as a folder that holds ${from}.`);
        }
      }
      const added = [];
      for (const item of items) {
        const kept = [];
        for (const held of item.paths) {
          const to = forward.get(`tools/${item.package}/${held}`);
          if (!to) { kept.push(held); continue; }
          const { tool, inside } = where(to);
          let target = added.find(entry => entry.package === tool) ?? items.find(entry => entry !== item && entry.package === tool);
          if (!target) { target = { package: tool, paths: [], at: `/opt/${tool}` }; added.push(target); }
          if (!target.paths.includes(inside)) target.paths.push(inside);
          changed = true;
        }
        item.paths = kept;
      }
      value.splice(0, value.length, ...value.filter(item => !isItem(item) || item.paths.length), ...added);
    } else if (value && typeof value === 'object') Object.values(value).forEach(visit);
  };
  visit(found);
  if (!changed) return text;
  const indent = text.match(/\n( +)\S/)?.[1].length ?? 1;
  return `${JSON.stringify(found, null, indent)}${text.endsWith('\n') ? '\n' : ''}`;
}

/**
 * The import names the page build answers for every tool's page file (the web shell's package.json `imports`), before the move
 * and after it (the row's `names` point a name at a new place). { before(spec), after(spec) } give a tree path or null.
 */
function shellNames(tree, row) {
  const shell = shellOf(tree);
  const manifest = shell && `tools/${shell.owner}/${shell.folder}/package.json`;
  if (!manifest || !tree.exists(manifest)) return { before: () => null, after: () => null };
  let parsed = {};
  try { parsed = JSON.parse(tree.read(manifest).toString('utf8')); } catch { parsed = {}; }
  const folder = posix.dirname(manifest);
  const placed = names => { const own = aliasesOf({ imports: names }); return spec => { const named = own(spec); return named ? posix.normalize(posix.join(folder, named)) : null; }; };
  const kept = Object.fromEntries(Object.entries(parsed.imports ?? {}));
  const moved = Object.fromEntries(Object.entries(row.names ?? {}).map(([name, target]) => [name, posix.relative(folder, target).replace(/^(?!\.)/, './')]));
  return { before: placed(kept), after: placed({ ...kept, ...moved }) };
}

export function movedText({ tree, row, path, text, moves = movesOf(tree, row) }) {
  const { forward, back } = moves;
  const origin = back.get(path) ?? path;
  if (!isCode(path)) {
    if (!TEXT.test(path)) return text;
    let out = path.endsWith('.json') ? movedLayouts(text, forward) : text;
    for (const [from, to] of forward) out = out.split(from).join(to);
    return out;
  }
  const before = path => tree.exists(path);
  const after = path => back.has(path) || (tree.exists(path) && !forward.has(path));
  const names = Object.fromEntries(Object.entries(row.names ?? {}).map(([name, target]) => [name, `./${target}`]));
  const namesBefore = governingNames(tree, origin, {});
  const namesAfter = governingNames(tree, path, names);
  const shellPage = shellNames(tree, row);
  const changes = [];
  for (const request of requestsIn(text)) {
    const { specifier } = request;
    const named = !isRelative(specifier) && (namesBefore(specifier) || shellPage.before(specifier));
    let target = isRelative(specifier) ? resolveRequest(origin, specifier, before) : named ? resolveRequest('_', `./${named}`, before) : null;
    // A tool's page file may ask for a file its own folder does not hold: the page answers it with the web shell's file at the
    // same place (tools/<tool>/<shell folder>/src/<rest> -> the shell owner's <shell folder>/src/<rest>, the shell being the part.json that declares workspace_pages.shell). Only a request for a moved file is
    // changed, and it is written as the real path from where the file is.
    const shell = !target && isRelative(specifier) ? shellOf(tree) : null;
    const sibling = shell && origin.match(new RegExp(`^tools/(?!${shell.owner}/)[^/]+/${shell.folder}/src/`));
    if (sibling) {
      const asked = resolveRequest(origin.replace(sibling[0], `tools/${shell.owner}/${shell.folder}/src/`), specifier, before);
      if (asked && forward.has(asked)) target = asked;
    }
    if (!target) continue;
    const moved = forward.get(target) ?? target;
    if (!isRelative(specifier)) {
      // A name stays when it still reaches the same file from where the file is now.
      const stillAt = [namesAfter(specifier), shellPage.after(specifier)].filter(Boolean);
      if (stillAt.some(still => resolveRequest('_', `./${still}`, after) === moved)) continue;
    } else if (path === origin && moved === target) continue;
    const written = requestFor(path, moved, isRelative(specifier) ? specifier : `./${posix.basename(named)}`, target);
    if (written !== specifier) changes.push({ start: request.start, end: request.end, specifier: written });
  }
  return changes.length ? replaceRequests(text, changes) : text;
}

/** Every path whose bytes the move changes (each new place, and each file that asks for a moved file), and the old places. */
export function planInsideOneTree({ tree, row }) {
  const moves = movesOf(tree, row);
  // Every new place is written; a file that stays is written when the move changes its bytes.
  const write = [...moves.back.keys()];
  const unread = [];
  // A move row names the places it moves from; it is the record of the move and is never rewritten by it.
  const paths = [...tree.files].filter(path => !moves.forward.has(path) && !moves.back.has(path) && !/(?:^|\/)move-rows\//.test(path) && (isCode(path) || TEXT.test(path))
    && !/(?:^|\/)(?:node_modules|built|built-stored-bytes)\//.test(path));
  tree.readMany(paths);
  for (const path of paths) {
    const text = tree.read(path).toString('utf8');
    let changed;
    try { changed = movedText({ tree, row, path, text, moves }) !== text; }
    catch { unread.push(path); continue; }
    if (changed) write.push(path);
  }
  // A code file the request reader cannot parse is named, never passed over in silence.
  return { write: write.sort(), remove: [...moves.forward.keys()].sort(), unread: unread.sort() };
}
