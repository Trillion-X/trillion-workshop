// A setting which the publisher does not carry goes into the exact request the
// place row names. Request conditions are data, shared by native and tool sends.
// A required first request with the wrong shape is refused before it leaves;
// later, different requests (for example a follow-up image) are left alone.
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const atPath = (value, path) => path.reduce((at, key) => at?.[key], value);

export function injectingSend(send, {
  url_includes: urlIncludes, path_ends_with: pathEnds, body_path: path,
  body_matches: bodyMatches = [], require_first_match: requireFirstMatch = false,
  mismatch_says: mismatchSays = 'This setting does not apply to this request. Nothing was sent.',
}, value, seen = { count: 0 }, { refusal = Error } = {}) {
  const matches = url => urlIncludes !== undefined ? String(url).includes(urlIncludes)
    : URL.canParse(String(url)) && new URL(String(url)).pathname.endsWith(pathEnds);
  return async (url, init = {}) => {
    if (String(init.method ?? 'GET').toUpperCase() !== 'POST' || !matches(url)) return send(url, init);
    let body;
    try { body = typeof init.body === 'string' ? JSON.parse(init.body) : null; }
    catch { throw new refusal('The request for this setting must have a JSON body. Nothing was sent.'); }
    const applicable = object(body) && bodyMatches.every(check => atPath(body, check.path) === check.value);
    if (!applicable) {
      if (requireFirstMatch && seen.count === 0) throw new refusal(mismatchSays);
      return send(url, init);
    }
    let at = body;
    for (const key of path.slice(0, -1)) at = at[key] = object(at[key]) ? at[key] : {};
    at[path.at(-1)] = value;
    seen.count += 1;
    return send(url, { ...init, body: JSON.stringify(body) });
  };
}
