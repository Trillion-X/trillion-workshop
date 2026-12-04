/**
 * notice-when-something-shows-up/do-work/mechanisms/service-lists.mjs
 *
 * Purpose
 *   One waiting mechanism: read a list a service keeps (its bookings, messages,
 *   orders) every look_again_seconds, compare it with the last read, and report
 *   each thing added, changed or removed. It is for a service that cannot call
 *   out, and for a computer that slept while a service was calling: what changed
 *   meanwhile is still in the list, so nothing is lost, only late.
 *
 * Non-negotiable invariants
 *   - It names no service. Where the list is and how it is asked for is the
 *     waiter row's `request`; where each thing sits in the answer is its `shape`.
 *     A new service is a new row, never an edit here.
 *   - The credential is read from a descriptor (`credential_fd`) and placed only
 *     in the request headers the row names; it is never returned, logged or kept.
 *   - The kept state is one short fingerprint per thing in the last read, so the
 *     next read (after a restart too) tells only what differs. The first read
 *     tells nothing unless `tell_what_is_there_at_first` is true: what was
 *     already there did not change.
 *   - A thing missing from the next read is told as removed only when the row
 *     says the list is whole (`list_is_whole`), never for a list read in part.
 *   - A tell the engine refused stops the read; the state is not moved past it,
 *     so it is told again next time.
 *   - What kind of change a thing is (`kinds`) is decided here, by the row's
 *     `shape.kinds` rules, because only this read holds the whole thing: a fact
 *     field carries at most 1,000 bytes, and a booking or a message is larger. The
 *     kind names are the ones the person's workflows' fires_when conditions read;
 *     no kind is named in this code.
 *
 * Settings (mechanism_settings)
 *   where               the connection's name (no secret)
 *   credential_fd       the descriptor holding the credential (default 4; a waiter that names its own credential_name reads it from the descriptor the run gave it instead)
 *   request             { url, method?: "GET", headers?: { <name>: "<text with {credential}>" }, answer?: "json" | "sitemap" }
 *                       answer "sitemap": the list is a site's sitemap (the sitemaps.org protocol every site publishes for
 *                         search engines), read as { urls: [{ loc, lastmod }] }; a sitemap index's child sitemaps are read
 *                         too, each one page of most_pages. So "a page of any site went live or changed" is one row per
 *                         site, with no call from the site's repository or release.
 *   shape               { items: "<path to the list>" | ["<path>", ..], place: "<path>" | { value }, key: "<path>" | [..],
 *                         at?: "<path>", at_unit?: "seconds" | "ms" | "iso", next?: "<path to the next page's url>",
 *                         kinds?: [{ change?: "added" | "changed" | "removed", has?: "<path>", lacks?: "<path>", kinds: [..] }],
 *                         carry?: ["<path>", ..] | { <name>: "<path>" | ["<path>", ..] },
 *                         print?: ["<path>", ..] }
 *                       items: a list of paths reads each path's list and joins them in order. A path's `*` step goes
 *                         into each member of a list and gathers what the rest of the path finds into one flat list:
 *                         data.*.comments.data reads every post's comments as one list.
 *                       kinds: every rule whose change, has (a value is there) and lacks (no value is there) hold
 *                         adds its kinds; the fact's `kinds` is their list as JSON text, null when none holds.
 *                       carry: the values that make the fact's `after`, so a thing too large for one fact field still
 *                         carries the parts its readers need: a list of paths (each kept under its own path), or names
 *                         to paths, so a service's own field names become the words its readers read (a booking's start
 *                         under starts_at whatever the service calls it); left out, the whole thing.
 *                       print: the paths whose values make a thing's fingerprint, so a field that moves on
 *                         every read (a post's view count) does not tell the thing as changed; left out, the whole thing.
 *   list_is_whole       true when one read returns every thing that exists
 *   most_pages          the most pages one read follows (default 10)
 *   look_again_seconds  how long between reads (default 300)
 *   request_timeout_seconds  the most one page's request may take before it is given up and the pass ends with that
 *                       reason (default 30); a pass never waits on a service without a bound
 */
import { createHash } from "node:crypto";
import { readGivenCredential } from "./given-credential.mjs";
import { changeFields } from "./change-fields.mjs";

export const MECHANISM_REF = "package::notice-when-something-shows-up::mechanism::service-lists";
export const CARRIED_BYTES = 1000;

export const carried = (value) => {
  if (value === null || value === undefined) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return Buffer.byteLength(text) <= CARRIED_BYTES ? text : null;
};

export function describeMechanism() {
  return {
    mechanism_ref: MECHANISM_REF,
    detail_fields: ["where", "place", "change", "at", "key", "before", "after", "kinds"],
    conditions: ["became-reachable"],
  };
}

export function readSettings(settings = {}) {
  const number = (value, fallback) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
  return {
    where: typeof settings.where === "string" ? settings.where : "",
    credential_fd: Number.isInteger(Number(settings.credential_fd)) && Number(settings.credential_fd) >= 0 ? Number(settings.credential_fd) : 4,
    request: settings.request ?? null,
    shape: settings.shape ?? null,
    list_is_whole: settings.list_is_whole === true,
    tell_what_is_there_at_first: settings.tell_what_is_there_at_first === true,
    most_pages: number(settings.most_pages, 10),
    request_timeout_ms: number(settings.request_timeout_seconds, 30) * 1000,
    look_again_ms: number(settings.look_again_seconds, 300) * 1000,
  };
}

export function at(value, path) {
  if (Array.isArray(path)) {
    for (const one of path) { const found = at(value, one); if (found !== undefined && found !== null) return found; }
    return undefined;
  }
  if (typeof path !== "string" || path === "") return value;
  return walk(value, path.split("."));
}

/** One path's steps from `value`. A `*` step goes into each member of the list it stands on and gathers what the rest of
 *  the path finds in each into one list (a list found past a further `*` is spread into it), so a list kept inside
 *  another list (each post's comments, each comment's replies) is read as one flat list. A `*` on a non-list finds nothing. */
function walk(value, steps) {
  let current = value;
  for (let index = 0; index < steps.length; index += 1) {
    if (current === null || current === undefined) return undefined;
    if (steps[index] !== "*") { current = current[steps[index]]; continue; }
    if (!Array.isArray(current)) return undefined;
    const rest = steps.slice(index + 1);
    if (!rest.length) return current;
    return current.flatMap((member) => {
      const found = walk(member, rest);
      if (found === undefined || found === null) return [];
      return Array.isArray(found) ? found : [found];
    });
  }
  return current;
}

/** The list a read answers at the row's `shape.items`: one path, or a list of paths whose lists are read in that order and
 *  joined (each post's comments and each comment's replies are one list). Undefined when a path holds no list. */
export function itemsAt(answer, items) {
  if (!Array.isArray(items)) return at(answer, items);
  const lists = items.map((path) => at(answer, path));
  return lists.every(Array.isArray) ? lists.flat() : undefined;
}

const fingerprint = (item) => createHash("sha256").update(JSON.stringify(item)).digest("base64url").slice(0, 16);
/** The print rule of a state kept before states named their rule: the whole thing. */
const WHOLE_THING = fingerprint(null);

function isoOf(value, unit) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  const time = unit !== "iso" && Number.isFinite(number) ? new Date(unit === "ms" ? number : number * 1000) : new Date(value);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}

const present = (value) => value !== undefined && value !== null && value !== "";

/** The kinds the row's `shape.kinds` rules give one change of `item` (null for a removed thing), as JSON text or null. */
export function kindsOf(rules, change, item) {
  if (!Array.isArray(rules)) return null;
  const kinds = [];
  for (const rule of rules) {
    if (rule?.change !== undefined && rule.change !== change) continue;
    if (rule?.has !== undefined && !present(at(item ?? {}, rule.has))) continue;
    if (rule?.lacks !== undefined && present(at(item ?? {}, rule.lacks))) continue;
    for (const kind of Array.isArray(rule?.kinds) ? rule.kinds : []) if (typeof kind === "string" && !kinds.includes(kind)) kinds.push(kind);
  }
  return kinds.length ? JSON.stringify(kinds) : null;
}

/** What the fact's `after` carries of `item`: the row's `shape.carry` values when it names them, else the whole thing. */
export function carriedOf(carry, item) {
  if (carry === undefined || carry === null) return carried(item);
  const named = Array.isArray(carry) ? carry.map((path) => [path, path]) : Object.entries(carry);
  return carried(Object.fromEntries(named.map(([name, path]) => [name, at(item, path) ?? null])));
}

/** Read the list by running a reader tool the row names (`request.tool`: {name, input}) instead of fetching a url: the
 *  list comes from the tool's own answer at `shape.items`, so a source no service lists over HTTP (a camera card's
 *  index, a phone, a photo library) is read by the one tool that knows it and told as every list is. `runTool` is the
 *  carrier's (the engine's tools:run over the run's door); a tool that answers an error is a pass that ends with its
 *  words, read again when due. The tool is named by the row and may be run only if the run's right names it. */
async function readListFromTool(own, runTool) {
  const { name, input } = own.request.tool;
  if (typeof name !== "string" || name === "") throw new Error("This waiter row's request.tool names no tool.");
  if (!own.shape?.items) throw new Error("This waiter row names no items path.");
  if (typeof runTool !== "function") throw new Error("This run cannot run a reader tool: its carrier gave no runTool.");
  const answer = await runTool(name, input ?? {});
  if (answer?.error) throw new Error(`The reader tool ${name} answered an error: ${String(answer.error).slice(0, 300)}`);
  const found = itemsAt(answer, own.shape.items);
  if (!Array.isArray(found)) throw new Error(`The reader tool ${name} answered no list at the row's items path.`);
  return { items: found, whole: own.list_is_whole };
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const xmlText = (text) => text.trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1").replace(/&(amp|lt|gt|quot|apos);/g, (whole, name) => ENTITIES[name]);
const tagText = (block, tag) => { const found = block.match(new RegExp(`<(?:[\\w-]+:)?${tag}>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`)); return found ? xmlText(found[1]) : null; };
const blocks = (text, tag) => [...text.matchAll(new RegExp(`<(?:[\\w-]+:)?${tag}[\\s>][\\s\\S]*?</(?:[\\w-]+:)?${tag}>`, "g"))].map((found) => found[0]);

/** A sitemap's words as a list: { urls: [{ loc, lastmod }], sitemaps: [child sitemap address] } (sitemaps.org protocol). */
export function sitemapOf(text) {
  if (!/<(?:[\w-]+:)?(urlset|sitemapindex)[\s>]/.test(text)) throw new Error("The answer is not a sitemap: it holds no urlset or sitemapindex.");
  return {
    urls: blocks(text, "url").map((block) => ({ loc: tagText(block, "loc"), lastmod: tagText(block, "lastmod") })).filter((one) => one.loc),
    sitemaps: blocks(text, "sitemap").map((block) => tagText(block, "loc")).filter(Boolean),
  };
}

/** Read every page of the list once. Answers {items} or throws with words. */
export async function readList(own, credential, fetchImpl = fetch, runTool = null) {
  if (own.request?.tool) return readListFromTool(own, runTool);
  if (!own.request?.url || !own.shape?.items) throw new Error("This waiter row names no request url or no items path.");
  const headers = Object.fromEntries(Object.entries(own.request.headers ?? {}).map(([name, value]) => [name, String(value).replaceAll("{credential}", credential)]));
  const items = [];
  let url = own.request.url;
  const children = [];
  for (let page = 0; url && page < own.most_pages; page += 1) {
    let response;
    try {
      response = await fetchImpl(url, { method: own.request.method ?? "GET", headers, signal: AbortSignal.timeout(own.request_timeout_ms) });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") throw new Error(`The service did not answer within ${own.request_timeout_ms / 1000} seconds, so this pass ends.`);
      throw error;
    }
    if (!response.ok) throw new Error(`The service answered ${response.status} for its list.`);
    const answer = own.request.answer === "sitemap" ? sitemapOf(await response.text()) : await response.json();
    const found = itemsAt(answer, own.shape.items);
    if (!Array.isArray(found)) throw new Error("The service's answer holds no list at the row's items path.");
    items.push(...found);
    // A sitemap index names child sitemaps: each is read as the next page.
    if (own.request.answer === "sitemap") children.push(...answer.sitemaps);
    url = own.shape.next ? at(answer, own.shape.next) : (children.shift() ?? null);
  }
  return { items, whole: own.list_is_whole && !url && !children.length };
}

/** What differs between the kept fingerprints and this read: each change's fact fields, oldest first. */
export function compare({ own, seen, items, whole, readAt = new Date() }) {
  const now = {};
  const changes = [];
  for (const item of items) {
    const key = at(item, own.shape.key);
    if (key === undefined || key === null) continue;
    const id = String(key);
    const print = fingerprint(Array.isArray(own.shape.print) ? own.shape.print.map((path) => at(item, path) ?? null) : item);
    now[id] = print;
    if (seen[id] === print) continue;
    const place = typeof own.shape.place === "object" && own.shape.place !== null && "value" in own.shape.place ? own.shape.place.value : at(item, own.shape.place);
    changes.push({
      key: id, print,
      detail: changeFields({ where: own.where, place, change: seen[id] === undefined ? "added" : "changed",
        at: isoOf(own.shape.at ? at(item, own.shape.at) : null, own.shape.at_unit) ?? readAt.toISOString(),
        key: id, before: null, after: carriedOf(own.shape.carry, item), kinds: kindsOf(own.shape.kinds, seen[id] === undefined ? "added" : "changed", item) }),
    });
  }
  if (whole) {
    for (const id of Object.keys(seen)) {
      if (id in now) continue;
      const place = typeof own.shape.place === "object" && own.shape.place !== null && "value" in own.shape.place ? own.shape.place.value : "";
      changes.push({ key: id, print: null, detail: changeFields({ where: own.where, place, change: "removed", at: readAt.toISOString(), key: id, before: null, after: null, kinds: kindsOf(own.shape.kinds, "removed", null) }) });
    }
  }
  changes.sort((a, b) => a.detail.at.localeCompare(b.detail.at));
  return { changes, now };
}

/**
 * Read, compare and report, until stopped.
 * @param {object} settings the descriptor row's mechanism_settings
 * @param {object} handlers onTransition, signal, state ({seen}), keepState, and for tests: credential, fetch, now
 */
export async function watchForTransitions(settings, handlers) {
  const own = readSettings(settings);
  const signal = handlers.signal;
  const keepState = handlers.keepState ?? (async () => {});
  const credential = handlers.credential ?? (own.request?.tool ? null : readGivenCredential(handlers, own.credential_fd));
  let state = handlers.state?.seen ? handlers.state : null;
  const printRule = fingerprint(Array.isArray(own.shape.print) ? own.shape.print : null);
  const now = () => handlers.now?.() ?? Date.now();
  const wait = (ms) => new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  try {
    // A run the engine starts again (its wake's time budget ended) keeps the state of the last run, read_at included:
    // the next read waits out the rest of look_again_seconds instead of reading at once. On Nov 21 2026 seven treg
    // waiters with look_again_seconds 1800 read about every 15 minutes, once per restart, at twice the intended cost.
    if (Number.isFinite(state?.read_at)) await wait(state.read_at + own.look_again_ms - now());
    // A kept state's fingerprints were made under one print rule: shape.print, or the whole thing when it names none.
    // The state keeps the rule itself (print) beside its fingerprint (print_rule). When the row's rule changes, the
    // things are first compared under the OLD rule and every difference is told as a change (a refused tell stops the
    // pass and keeps the old rule, so it is told again next read); only after every one is told is everything kept under
    // the new rule. So naming or changing print never tells every thing as changed and never drops a change not yet told
    // (Nov 22 2026: the TidyCal waiter told 16 old bookings as moved when their booking type was edited at 7:36 PM CST,
    // and the first silent reread on naming print swallowed booking 10712394's refused 12:47 AM cancel). A state whose
    // old rule cannot be read back (it kept a print_rule but not the rule) is adopted silently, and the count is said.
    const newPrint = Array.isArray(own.shape.print) ? own.shape.print : null;
    const ruleFingerprintOf = (kept) => ("print" in kept ? fingerprint(kept.print ?? null) : (kept.print_rule ?? WHOLE_THING));
    const oldPrintOf = (kept) => {
      if ("print" in kept) return { known: true, print: kept.print ?? null };
      if (kept.print_rule === undefined || kept.print_rule === WHOLE_THING) return { known: true, print: null };
      return { known: false };
    };
    const keptAs = (seen, read_at, print) => ({ seen, read_at, print_rule: fingerprint(print), print });
    while (!signal?.aborted) {
      const { items, whole } = await readList(own, credential, handlers.fetch ?? fetch, handlers.runTool);
      const readAt = new Date(now());
      const read_at = readAt.getTime();
      const moved = state !== null && ruleFingerprintOf(state) !== printRule;
      const old = moved ? oldPrintOf(state) : { known: true, print: newPrint };
      if (state === null && !own.tell_what_is_there_at_first) {
        state = keptAs(compare({ own, seen: {}, items, whole: false, readAt }).now, read_at, newPrint);
        await keepState(state);
      } else if (moved && !old.known) {
        console.error(`service-lists: ${own.where}: the kept state does not say the print rule its fingerprints were made under, so ${items.length} things were adopted under the new rule without telling`);
        state = keptAs(compare({ own, seen: {}, items, whole: false, readAt }).now, read_at, newPrint);
        await keepState(state);
      } else {
        const pass = moved ? { ...own, shape: { ...own.shape, print: old.print ?? undefined } } : own;
        const seen = { ...(state?.seen ?? {}) };
        const { changes } = compare({ own: pass, seen, items, whole, readAt });
        let everyOneTold = true;
        for (const one of changes) {
          if (signal?.aborted) return;
          const next = { ...seen };
          if (one.print === null) delete next[one.key]; else next[one.key] = one.print;
          const told = await handlers.onTransition({ condition: "became-reachable", observed_identity: { where: own.where, place: one.detail.place },
            event_key: `${own.where}:${one.detail.place}:${one.key}:${one.detail.change}:${one.print ?? one.detail.at}`, state: keptAs(next, read_at, old.print), detail: one.detail });
          if (told === false) { everyOneTold = false; break; }
          Object.assign(seen, next); for (const id of Object.keys(seen)) if (!(id in next)) delete seen[id];
        }
        state = moved && everyOneTold
          ? keptAs(compare({ own, seen: {}, items, whole: false, readAt }).now, read_at, newPrint)
          : keptAs(seen, read_at, old.print);
        await keepState(state);
      }
      if (signal?.aborted) return;
      await wait(own.look_again_ms);
    }
  } finally {
    if (state) await keepState(state).catch(() => {});
  }
}
