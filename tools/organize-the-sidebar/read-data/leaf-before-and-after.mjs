// tools/organize-the-sidebar/read-data/leaf-before-and-after.mjs
//
// PURPOSE
//   The thing before and the thing after one leaf of a tree of any depth, read in the tree's own order: a course's lessons,
//   a series' courses, a list's lists. After the last leaf under a node comes the first leaf of that node's next sibling, and
//   so on up the tree; before the first leaf under a node comes the last leaf of its previous sibling. One walk serves a
//   tree of one level (lessons in a list) and a tree of any number of levels (series, course, section, lesson).
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure: the tree arrives as a parameter and nothing is read or written here.
//   2. A node's children are read through `childrenOf`, so the walk names no field of any tree. A node whose childrenOf
//      answers no array is a leaf; a list (an array, even an empty one) is never a leaf, so an empty list is passed over.
//   3. The walk stays inside the top-level node that holds the leaf (`within: 'root'`, the default): the leaf after the
//      last lesson of the last course of a series is none, never the first screen of the next sidebar list. `within: 'tree'`
//      walks the whole tree.
//   4. A leaf id that sits twice in the tree is read at its first place, and its neighbours are other leaves (never the
//      same id again); an id the tree does not hold has no neighbours.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

/** The leaves under `node` in order: the node itself when it is a leaf (no children list), none for an empty list. */
function leavesOf(node, childrenOf) {
  const children = childrenOf(node);
  return Array.isArray(children) ? children.flatMap(child => leavesOf(child, childrenOf)) : [node];
}

/**
 * The leaf before and the leaf after the leaf `id`, as { before, after } (each the tree's own node, or null).
 *   roots: the top-level nodes, in order.
 *   childrenOf(node): the node's children in order (an array, empty for an empty list), or undefined/null for a leaf.
 *   idOf(node): the node's id.
 */
export function leafBeforeAndAfter(roots, id, { childrenOf, idOf, within = 'root' }) {
  const none = { before: null, after: null };
  if (!Array.isArray(roots)) return none;
  const spans = within === 'tree' ? [roots.flatMap(root => leavesOf(root, childrenOf))] : roots.map(root => leavesOf(root, childrenOf));
  for (const leaves of spans) {
    const at = leaves.findIndex(leaf => idOf(leaf) === id);
    if (at < 0) continue;
    // A neighbour is another leaf: the same id met again further on is not a place to go.
    const other = leaf => idOf(leaf) !== id;
    return { before: leaves.slice(0, at).findLast(other) ?? null, after: leaves.slice(at + 1).find(other) ?? null };
  }
  return none;
}
