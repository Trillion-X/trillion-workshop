// tools/start-a-computer/do-work/hold-a-computer-row.mjs
//
// One apply of a computer's row at a time. apply-a-computer-row.mjs holds the row from before it reads it until after its last
// write-back, as a PostgreSQL advisory lock taken on its own database session, kept open for the whole apply: the lock is the
// pair (hashtext of LOCK_CLASS, hashtext of the row's name), so it covers that one row and no other. A second apply of the same
// row is refused at once, never kept waiting, and its refusal names who holds the row and since when: the holder writes its
// words into its own session's last statement, which the database shows any session of the same login (pg_stat_activity). The
// lock ends with its session, so an apply that dies holds nothing afterwards. Before the row is written the holder checks it
// still holds the lock. A dry run and `differences` read and take no lock.
// The hold's session is idle for as long as the apply's own work takes (unpacking, rendering, ssh), often over ten minutes,
// so it turns the server's idle-session limit off for itself alone (`set idle_session_timeout = 0`) before it takes the lock:
// the limit stays for every other client of the database. TCP keepalives are not activity to PostgreSQL. (Dec 2 2026: the row
// database's server set idle_session_timeout = '10min' at 6:26 PM CST with its connection cap, and two applies, ended 7:35 PM
// and 11:36 PM CST, lost their hold to "terminating connection due to idle-session timeout" and wrote nothing; finding
// finding:row-apply-hold-killed-by-idle-session-timeout-2026-12-02.)
//
// The network between the applying computer and the database can lose the session, and then neither end may hear of it: the
// server keeps the dead session, and its lock, until its own TCP keepalive gives up (hours). So the hold beats and takes the
// row back. While the apply works the hold says its words again every BEAT_MS, one beat at a time; a flow that carries a
// statement each minute is never forgotten as quiet. A beat or check that fails is the loss, kept with its time, and the next
// beat (or check(), before the row is written) takes the row back on a new session: when the lock is still held by this hold's
// own earlier session, that session is ended first (only that one: the process this hold recorded, holding this row's lock),
// then the lock is taken. Taking it back is safe because nothing of this apply has reached the computer before check(), and the
// row write that follows only succeeds on the row as it was read (sqlRowStore.write): an apply that slipped in between and
// changed the row makes this one refuse. The hold's session acts as its own login (OWN_LOGIN), which may end its own sessions
// and see their words. When another apply holds the row, or the database cannot be reached, check() refuses
// and names when and why the hold was lost.
// (Dec 3 2026: the applying Mac reaches the row database through a mobile carrier's shared address. Measured at 4:20 AM CST,
// sessions quiet 2, 4 and 5 minutes answered and sessions quiet 6 and 14 minutes met "read ECONNRESET"; at 4:38 AM CST the
// carrier dropped for about a minute and both of two test holds died, a beating one included, while the server kept both
// sessions and their locks. Two applies of one computer's row, 1:5x and 2:16 AM CST, lost their hold about 7 minutes in, at
// check(): "read ECONNRESET", then "Connection terminated unexpectedly", and wrote nothing.)
//
// Why (Nov 25 2026): four lanes shared one computer's row by messaging each other "row free" and "done", and two applies
// still raced: a preview read a row another apply was about to change (4:08 AM CST), and two applies nearly overlapped
// (5:30 AM CST).

export const LOCK_CLASS = 'apply-a-computer-row';
const MARK = 'apply-a-computer-row holds ';

// The lock's two keys as the database's lock list shows them: each int4 hash read as an unsigned oid.
const HELD_BY = `select a.pid, a.query, a.backend_start, a.client_addr::text as client_addr
  from pg_locks l join pg_stat_activity a on a.pid = l.pid
  where l.locktype = 'advisory' and l.granted and l.objsubid = 2
    and l.classid::bigint = (hashtext($1)::bigint & 4294967295) and l.objid::bigint = (hashtext($2)::bigint & 4294967295)`;
const TAKE = 'select pg_try_advisory_lock(hashtext($1), hashtext($2)) as got, pg_backend_pid() as pid';
// Ends this hold's own earlier session ($3) only while it holds this row's lock, waiting up to 5 s for it to end.
const END_EARLIER = `select pg_terminate_backend(held.pid, 5000) as ended from (${HELD_BY}) held where held.pid = $3`;

const refused = message => Object.assign(new Error(message), { exit: 3, row_held: true });

/** The statement that keeps the hold's own session open however long it is idle: for this session alone. */
export const KEEP_OPEN = 'set idle_session_timeout = 0';

/** The hold's session acts as its own login, not as a role the database sets for it: a login can see and end its own sessions
 * (pg_stat_activity, pg_terminate_backend) and no others. Measured Dec 3 2026: under the role the row database sets, the hold
 * read its own earlier session's words as hidden and was refused ending it ("permission denied to terminate process"). */
export const OWN_LOGIN = 'set role none';

/** How often the holding session says its words again while the apply works: well inside the 5 minutes a carrier forgot in. */
export const BEAT_MS = 60_000;

/** How long a statement on a taken session may go unanswered before the session counts as lost and is ended at this end. */
export const ANSWER_MS = 20_000;

// The statement's answer, or the session ended at this end when none comes within ANSWER_MS: whatever waits on a dead session
// then fails at once, instead of riding TCP's own retries for minutes.
const answered = (client, statement) => new Promise((done, fail) => {
  const late = setTimeout(() => {
    const error = new Error(`no answer from the database in ${ANSWER_MS / 1000} s`);
    fail(error);
    client.connection?.stream?.destroy?.(error);
  }, ANSWER_MS);
  late.unref?.();
  statement.then(done, fail).finally(() => clearTimeout(late));
});

/** The holder's words from the last statement of the session that holds the row, or null when they are not there. */
export function holderIn(query) {
  const at = typeof query === 'string' ? query.indexOf(MARK) : -1;
  if (at < 0) return null;
  const rest = query.slice(at + MARK.length);
  const end = rest.lastIndexOf("' as holding");
  try { return JSON.parse((end < 0 ? rest : rest.slice(0, end)).replaceAll("''", "'")); } catch { return null; }
}

/** Why a second apply is refused: who holds the row and since when, from the holding session. */
export function heldWords(name, holding) {
  const holder = holderIn(holding?.query);
  const since = holder?.since ?? (holding?.backend_start ? new Date(holding.backend_start).toISOString() : 'an unknown time');
  const who = holder ? `${holder.by} (process ${holder.pid} on ${holder.host}${holder.log_folder ? `, logs in ${holder.log_folder}` : ''})`
    : `database session ${holding?.pid ?? 'unknown'}${holding?.client_addr ? ` from ${holding.client_addr}` : ''}`;
  return `the ${name} row is being applied by ${who} since ${since}; one apply of a row at a time, so this one was refused and wrote nothing. Ask again once it ends.`;
}

/**
 * Hold the row `name` for one apply, or refuse at once. `connect()` answers a connected pg client of its own session (one
 * client per session, never shared with other statements); `holder` is { by, pid, host, log_folder? }; `now()` is ms; the hold
 * beats every `beatMs` on `timers` (setInterval and clearInterval; the global ones unless a test hands its own).
 * Answers { holder, retaken, check(), beginEffects(), effectsLost, release() }: check() refuses when the row cannot be held again before it is written;
 * `retaken` lists each loss the hold came back from ({ lost_at, cause, retaken_at }); release() ends it.
 * A caller that opts into beginEffects() first waits for any current beat/retake, then freezes reacquisition. A later loss
 * is uncertain evidence, never a new lease authorizing a rollback. This is not a fence against uncoordinated host writers.
 */
export async function holdComputerRow(name, { connect, holder, now = () => Date.now(), beatMs = BEAT_MS, timers = globalThis }) {
  const words = { ...holder, since: new Date(now()).toISOString() };
  const at = () => new Date(now()).toISOString();
  const mark = client => client.query(`select ${client.escapeLiteral(MARK + JSON.stringify(words))} as holding`);
  let session = null, lost = null, taken = null, busy = null, effects = false, released = false;
  const retaken = [];
  const lose = error => { if (!released && !lost) lost = { error, at: at() }; };
  const effectsLost = () => effects && lost ? { lost_at: lost.at, cause: lost.error.message } : null;
  const uncertain = () => Object.assign(refused(`the hold on the ${name} row was lost after its effect phase began; preserve the row and read back the machine before another apply.`), {
    row_hold_lost_after_effects: true, hold_loss: effectsLost(),
  });

  // The row taken on a new session, after ending this hold's own earlier session (`earlier`, a process id) if that still holds it.
  const take = async earlier => {
    const client = await connect();
    client.on('error', error => { if (session?.client === client) lose(error); });
    try {
      await client.query(KEEP_OPEN);
      await client.query(OWN_LOGIN);
      let { rows: [got] } = await client.query(TAKE, [LOCK_CLASS, name]);
      if (got?.got !== true && earlier) {
        await client.query(END_EARLIER, [LOCK_CLASS, name, earlier]);
        ({ rows: [got] } = await client.query(TAKE, [LOCK_CLASS, name]));
      }
      if (got?.got !== true) {
        const { rows: [holding] } = await client.query(HELD_BY, [LOCK_CLASS, name]);
        throw refused(heldWords(name, holding));
      }
      await mark(client);
      return { client, pid: got.pid };
    } catch (error) {
      await client.end().catch(() => {});
      throw error;
    }
  };
  // After a loss: the row on a new session, or `taken` when another apply has it; a database still out of reach stays lost.
  const retake = async () => {
    if (effects) return;
    const gone = session;
    try { session = await take(gone.pid); } catch (error) {
      if (error.row_held) taken = error;
      return;
    }
    retaken.push({ lost_at: lost.at, cause: lost.error.message, retaken_at: at() });
    lost = null;
    answered(gone.client, gone.client.end()).catch(() => {});
  };

  session = await take(null);
  // The beat: one at a time, the words again, or after a loss the row taken back.
  const beat = timers.setInterval(() => {
    if (busy || taken || (effects && lost)) return;
    busy = (lost ? retake() : answered(session.client, mark(session.client)).catch(lose)).finally(() => { busy = null; });
  }, beatMs);
  beat.unref?.();
  return {
    holder: words,
    retaken,
    get effectsLost() { return effectsLost(); },
    async beginEffects() {
      await busy;
      effects = true;
      await this.check();
    },
    async check() {
      await busy;
      for (let tries = 0; ; tries++) {
        if (effects && (lost || taken)) throw uncertain();
        if (!lost && !taken) {
          try {
            const { client } = session;
            const { rows } = await answered(client, client.query(`${HELD_BY} and l.pid = pg_backend_pid()`, [LOCK_CLASS, name]));
            if (rows.length !== 1) throw refused(`this apply no longer holds the ${name} row; nothing more was written.`);
            await answered(client, mark(client));
            return;
          } catch (error) {
            if (effects) { lose(error); throw uncertain(); }
            if (error.row_held || tries) throw error;
            lose(error);
          }
        }
        const cause = lost ? `the hold on the ${name} row was lost at ${lost.at} (${lost.error.message})` : '';
        if (!taken) await retake();
        if (taken) throw refused(`${cause || `the hold on the ${name} row was lost`}, and ${taken.message}`);
        if (lost) throw refused(`${cause} and could not be taken again; nothing more was written.`);
      }
    },
    // Never throws: ending the session ends the lock, whatever the unlock answered, and the apply's own outcome stands.
    async release() {
      timers.clearInterval(beat);
      await busy;
      released = true;
      const { client } = session;
      if (!lost) await answered(client, client.query('select pg_advisory_unlock(hashtext($1), hashtext($2))', [LOCK_CLASS, name])).catch(() => {});
      await answered(client, client.end()).catch(() => {});
    },
  };
}
