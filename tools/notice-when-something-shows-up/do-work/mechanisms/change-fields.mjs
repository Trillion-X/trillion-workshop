/**
 * The eight fields every source tells for one change, made in one place.
 *
 * A waiter that tells something-changed gives the router the same fields whatever it watches: where (the source's
 * name), place, change (added, changed or removed), at (an ISO time), key (the thing's own id), by (who made it, or
 * null), after (the thing as text) and kinds (the labels the workflows' fires_when read, as JSON text). A list read
 * also tells `before`. Before this file each leaf wrote its own object, so a ninth field or a changed rule had to be
 * made in six places.
 *
 * Pure: no clock, no host.
 */

const CHANGES = new Set(["added", "changed", "removed"]);

/** Text for a field that travels as text: a string stays, null stays, anything else is its JSON. */
function asText(value) {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** The kinds field: JSON text of a list of strings; text given is kept as it is; none given stays none (a list read
 *  with no kinds rules tells null, and the router reads that as no kinds). */
function kindsText(kinds) {
  if (kinds === undefined || kinds === null) return null;
  return typeof kinds === "string" ? kinds : JSON.stringify(kinds);
}

/**
 * @param {{where?: string, place: string, change: "added"|"changed"|"removed", at: string, key: string,
 *          by?: string|null, before?: *, after?: *, kinds?: string[]|string}} fields
 * @returns the detail object a leaf hands to its caller. `where` and `before` are left out when not given, because
 *   a leaf run from a waiter row gets `where` from the row, and only a list read has a `before`.
 */
export function changeFields({ where, place, change, at, key, by = null, before, after, kinds }) {
  if (!CHANGES.has(change)) throw new Error(`change must be added, changed or removed, not ${JSON.stringify(change)}`);
  return {
    ...(where === undefined ? {} : { where }),
    place: String(place ?? ""),
    change,
    at,
    key,
    by: by ?? null,
    ...(before === undefined ? {} : { before: asText(before) }),
    after: asText(after),
    kinds: kindsText(kinds),
  };
}

/**
 * One attach or detach of a thing known by an identity (a volume, a device): the event key names the identity, the
 * change and the moment it was seen, so each attachment is its own fact and one seen again after a restart is told again.
 */
export function attachmentChange(condition, who, observed, { place, kinds }, nowMs) {
  const change = condition === "became-reachable" ? "added" : "removed";
  const key = `${place}:${who}:${change}@${nowMs}`;
  return {
    event_key: key,
    detail: changeFields({ place, change, at: new Date(nowMs).toISOString(), key, by: null, after: JSON.stringify(observed), kinds }),
  };
}
