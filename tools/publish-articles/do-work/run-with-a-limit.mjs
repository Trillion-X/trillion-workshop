// tools/publish-articles/do-work/run-with-a-limit.mjs
//
// PURPOSE
//   Run many asks with at most `limit` in flight and give each its own time box, so one slow source never holds the rest
//   and a busy door is not asked 60 things at once. An ask that runs out its box answers { error } for that source only;
//   the others carry on and every source is answered.
//
// USE
//   const run = limiter(8); const answer = await run(() => ask(), 45000, 'what it was');
//   run(fn, boxMs, label): fn returns a promise of the ask's answer. The answer is that answer, or
//   { error: "LABEL took longer than N s" } when the box ran out (the ask is left to finish by itself and its answer is
//   dropped), or { error: the thrown message } when fn throws.
export function limiter(limit) {
  let active = 0;
  const waiting = [];
  const next = () => {
    while (active < limit && waiting.length) { active += 1; waiting.shift()(); }
  };
  return (fn, boxMs, label = 'a source') => new Promise(resolve => {
    waiting.push(() => {
      let done = false;
      let timer;
      const finish = value => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        active -= 1;
        resolve(value);
        next();
      };
      timer = setTimeout(() => finish({ error: `${label} took longer than ${Math.round(boxMs / 1000)} s` }), boxMs);
      Promise.resolve().then(fn).then(finish, error => finish({ error: String(error?.message ?? error).slice(0, 300) }));
    });
    next();
  });
}
