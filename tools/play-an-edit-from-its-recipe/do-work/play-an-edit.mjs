/**
 * file: tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs
 *
 * PURPOSE: Show a person a piece's timeline head without exporting a video, and follow the head as it moves. The input is a
 * piece and a ref (`main`, or a version id to compare); the edit is read from the piece's version layer (head.mjs), its sources
 * are read from Files as byte ranges through the Files stream (files-road.mjs) and never copied, and the page plays one small
 * 540p preview built from the segment cache (preview-segments.mjs): only segments whose recipe changed since a version already
 * made are rendered, the join is stream copy, the sound is the final renderer's own. The picture and the sound are one file,
 * so one clock drives both and a seek moves both; captions and labels are drawn over it at the picture's time.
 *
 * Following the head: the owner's trigger records each ref move in row_changes and tells NOTIFY row_changes; this server keeps
 * one LISTEN of its own (row-listener.mjs), reads which refs moved, prepares each new head an open page watches and pushes it to
 * every such page over server-sent events; the page swaps to it, keeps its play position and names what landed. Nothing polls.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. No full video is exported: the only video bytes written are the changed segments (540p, kept by recipe key), the joined
 *    preview (stream copy, kept by key) and a small proxy of a caption layer a browser cannot play (a ProRes alpha .mov becomes
 *    a VP9 alpha .webm, once, named by its Files identity or its size and time).
 * 2. The grade is the real one: each segment is rendered by video-compose with the edit's own grade tables, read from the version.
 * 3. A source the version does not hold in Files (an absolute path on this computer) is used from that path and said to be
 *    "local only" on the page and in the plan; it is never presented as kept.
 * 4. Only the preview and the layer files the edit names are served, each by an id; no path from a request is ever opened.
 *    POST /head is answered only to this computer.
 * 5. A comment (POST /feedback) names the person only from the front door's header (--person-header), never from its body; the
 *    server listens on this computer only, so that header can come from nowhere but the front door.
 *
 * Every piece, one server: the bare address is the home view, every piece of the database whose main holds a saved edit, each
 * playing its main head's preview, grouped done, in progress, being checked (PIECES_SQL, read once until a ref moves). A page
 * that names `?piece=` (and or `?ref=`) plays that piece; with no piece named it is the started piece. Each piece reads Files
 * under its own label and keeps its own cache beside the started piece's (`<place>/<piece>/preview-cache`); heads load one
 * at a time. Export starts only for a piece that is done.
 *
 * Usage: node play-an-edit.mjs --piece PIECE --database DB --cache DIR [--ref main|VERSION_ID] [--port N] [--serve false]
 *        [--feedback-database DB --person-header NAME]: comments on the full view are kept as seeds in DB (feedbackRow); without a
 *        person the database is only read, for the comment pins.
 *        [--runs-database DB]: the database whose wf_runs the full view's run strip reads (progressOf).
 *        [--client-access FILE]: the owner's {client, database, team} binding, checked against every signed request.
 * A lead can explicitly select a subsequently released allowance with --files-caller LABEL[,LABEL...], one label per piece.
 * A workflow run names itself with --files-run RUN_FOLDER, and a run's step that names none is its run (WF_RUN, files-road.mjs
 * runFolderOfThisStep): its step's preview (--serve false) and its review player (the started piece) read under the run's own
 * preview label, preview-<run id>, released to that run once with no byte limit (files-road.mjs runReadLabel); every other piece
 * the player shows reads under its own label.
 * Output (stdout, first line): {"result": {"url", "head", ...}}; the server then runs until stopped. With --serve false nothing is
 * served: the version's preview is made from the cache, {"result": {"preview", "identity", "bytes", "version", ...}} is answered
 * (previewOfVersion), and the program ends: the file a check measures when a cut is handed in as a version.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createReadStream, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { SIDECAR, recordMadeFrom } from '../../content-identity/read-data/made-from.mjs';
import { compositeOfVersion, geometryOfEdit, overlayOfEdit, wordsOfEdit } from './version-parts.mjs';
import { previewEncode } from '../../media-composition/do-work/render-an-edit.mjs';
import { readSmallFromStream, runFolderOfThisStep, runReadLabel, startStream } from './files-road.mjs';
import { EDIT_PATH, askDatabase, readHead, readMovedHeads, writeDatabase } from './head.mjs';
import { identityCacheHere, openIdentityCache } from '../../live-namespace/do-work/local-identity-cache.mjs';
import { evictToBudget, touchPlayed } from './cache-budget.mjs';
import { listenForRows } from './row-listener.mjs';
import { workflowExporter } from './exporter.mjs';
import { pageModule } from './player-document.mjs';
import { playableFragment, preparePreview, quietSound } from './preview-segments.mjs';
import { cacheFileOf, captionLayerOf, captionSpecForLayer, dryRunDiff, keepLocalDigestsIn, mediaOf, namedFiles, pathResolver, playPlan, previewEdit, segmentKeys } from './recipe.mjs';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';
import { tasksOfRuns } from '../read-data/tasks-of-runs.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OVERLAY_RENDERER = fileURLToPath(new URL('../../render-a-motion-graphics-overlay/do-work/render_a_motion_graphics_overlay.py', import.meta.url));
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mp4': 'video/mp4', '.webm': 'video/webm', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

const refuse = message => { throw new Error(message); };
/** How much of a failed program's own words the answer carries, from their end, and of the command that ran it. */
const REASON_CHARS = 1200;
// How long a page asking for a version's sound `quiet` waits for it before it is answered silence (quietSound): a kept sound is
// answered at once, a sound still being made from its stems takes seconds.
const SOUND_WAIT_MS = 300;
const COMMAND_CHARS = 300;
/**
 * The answer of a failure. A program the player ran that failed (node's child_process error: `Command failed: COMMAND\nSTDERR`)
 * is said by its own reason first: the program, how it ended, and the end of what it wrote on its error stream, then the head of
 * the command. A caller that keeps only the start of the error keeps the reason. Dec 15 2026, 10:04 AM CST: checks#version-preview
 * kept the first 600 characters of `Command failed: ffmpeg -i ... -i ... -i ...`, so the refusal ffmpeg's guard wrote after the
 * command was never seen on either forehand run.
 */
export function answerOfError(error) {
  const said = String(error?.message ?? error);
  const ran = /^Command failed: ([^\n]*)/.exec(said);
  if (!ran) return { error: said };
  const reason = String(error.stderr ?? said.slice(ran[0].length)).trim();
  const program = ran[1].split(' ')[0];
  const ended = error.signal ? `was stopped by ${error.signal}` : `exited ${error.status ?? 'with no status'}`;
  const tail = reason.length > REASON_CHARS ? `...${reason.slice(-REASON_CHARS)}` : reason;
  const command = ran[1].length > COMMAND_CHARS ? `${ran[1].slice(0, COMMAND_CHARS)}...` : ran[1];
  return { error: `${program} ${ended}: ${tail || 'it wrote nothing on its error stream'} (command: ${command})`, program, exit: error.status ?? null, signal: error.signal ?? null, reason: tail };
}
/** The Files read label of a piece: each piece has its own allowance, released once by a lead, so one piece never spends another's. */
export const readLabel = piece => `play-an-edit-from-its-recipe:${piece}`;
// The label a version is read under and the run it is bound to: a workflow run's own preview label ({label, run} from
// files-road.mjs runReadLabel), else the piece's label or its released successor, bound to no run.
function readLabelFor(piece, caller) {
  if (caller && typeof caller === 'object' && typeof caller.label === 'string' && typeof caller.run === 'string') return { label: caller.label, run: caller.run };
  const first = readLabel(piece);
  if (caller == null || caller === first) return { label: first, run: null };
  if (typeof caller !== 'string' || caller.length > 80 ||
      !caller.startsWith(first) || !/^:[a-z0-9][a-z0-9-]*$/.test(caller.slice(first.length))) {
    refuse(`The Files read label must belong to ${piece}; use ${first} or its explicitly released successor.`);
  }
  return { label: caller, run: null };
}
// A comment typed on the full view is kept as one seed: a row of the owner's own `seeds` table (id, words, came_from, at,
// kept_at), the table and columns the shared composer keeps a message in (messages-screen send-to-seeds.json) and a chat
// message is kept in, so whatever acts on seeds takes it from there. The id is review:<client id>, so the same comment sent
// again answers the row already held only if its words, target and signed-in person are the same. The received time and
// proxy host can differ on a retry; they never redefine the comment. A reused id with a different payload is a conflict,
// not confirmation of the new words. The person is never read from the body: it is the header the front door sets after
// sign-in (`--person-header`), and a request without it keeps nothing.
export const FEEDBACK_SQL = 'with ins as (insert into seeds (id, words, came_from, at, kept_at) values ($1, $2, $3::jsonb, $4::timestamptz, now()) '
  + 'on conflict (id) do nothing returning id, kept_at) select id, kept_at::text as kept_at, true as matches from ins '
  + "union all select id, kept_at::text as kept_at, (words = $2 and (came_from - 'at' - 'host') = ($3::jsonb - 'at' - 'host')) as matches from seeds where id = $1 and not exists (select 1 from ins)";
export const FEEDBACK_WORDS_MOST = 4000;
const refused = (status, message) => Object.assign(new Error(message), { status });

// The prompt view (`/prompt`): what the person says on camera next, read from --database's own things rows. A script is its
// spoken lines (or its words, when it keeps them whole); a content idea is its hook and what it is about. A row the person has recorded (facts.recorded) is not shown
// again. The pieces the player follows (the effortless forehands series) come first, then every other script, then ideas.
export const PROMPTS_SQL = `select id, kind, title,
    case when kind = 'script' then coalesce((select jsonb_agg(line->>'text') from jsonb_array_elements(case when jsonb_typeof(facts->'lines') = 'array' then facts->'lines' else '[]'::jsonb end) line where coalesce(line->>'text', '') <> ''), jsonb_build_array(facts->>'words'))
         else jsonb_build_array(facts->>'hook', facts->>'core_idea') end as lines
  from things
  where kind in ('script', 'content_idea') and coalesce(state, '') in ('draft', 'working') and not (facts ? 'recorded')
  order by (coalesce(facts->>'piece', id) like '%effortless-forehands%') desc, (kind = 'script') desc, made_at desc
  limit 200`;
// Marks one prompt recorded, once: the content workflow reads facts.recorded ({at, by, via}) to pick the recording up.
export const PROMPT_RECORDED_SQL = `update things set facts = facts || jsonb_build_object('recorded', jsonb_build_object('at', now(), 'by', $2::text, 'via', 'prompt-screen')), changed_at = now()
  where id = $1 and kind in ('script', 'content_idea') and not (facts ? 'recorded')
  returning id, facts->'recorded'->>'at' as recorded_at`;
/** The prompts as the page shows them: each with at least one line to say. */
export const promptsOf = rows => rows.map(row => ({ id: row.id, kind: row.kind, title: row.title,
  lines: (Array.isArray(row.lines) ? row.lines : JSON.parse(row.lines ?? '[]')).filter(line => typeof line === 'string' && line.trim()) }))
  .filter(prompt => prompt.lines.length);

/** The row one comment keeps ({id, params} for FEEDBACK_SQL), or a refusal with its HTTP status. */
export function feedbackRow(asked, { person, at = new Date(), host = '', clientAccess = null }) {
  if (typeof person !== 'string' || !person.trim()) throw refused(401, 'Sign in to leave a comment.');
  const words = typeof asked?.words === 'string' ? asked.words.trim() : '';
  if (!words) throw refused(400, 'A comment has words.');
  if (words.length > FEEDBACK_WORDS_MOST) throw refused(400, `A comment is at most ${FEEDBACK_WORDS_MOST} characters.`);
  if (!/^[A-Za-z0-9-]{8,64}$/.test(asked.client_id ?? '')) throw refused(400, 'client_id is 8 to 64 letters, digits or dashes, made once by the page for each comment.');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(asked.piece ?? '')) throw refused(400, 'piece is the part after project_folder:.');
  if (!/^1f:[0-9a-f]{64}$/.test(asked.version ?? '')) throw refused(400, 'version is the version on the screen, 1f: and 64 hex digits.');
  if (asked.ref !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(asked.ref) && !/^1f:[0-9a-f]{64}$/.test(asked.ref)) throw refused(400, 'ref is a ref name such as main, or the version id.');
  const seconds = Number(asked.seconds);
  if (asked.seconds === undefined || asked.seconds === null || !Number.isFinite(seconds) || seconds < 0) throw refused(400, 'seconds is the position in the video, 0 or more.');
  const when = at.toISOString();
  const cameFrom = {
    source: 'review-player', channel: 'web', sender: person.trim(), at: when,
    thing: `project_folder:${asked.piece}`, piece: asked.piece, ref: asked.ref ?? 'main', version: asked.version,
    seconds: Math.round(seconds * 1000) / 1000, ...(host ? { host } : {}),
    ...(clientAccess ? { client: clientAccess.client, database: clientAccess.database } : {}),
  };
  const id = `review:${asked.client_id}`;
  return { id, params: [id, words, JSON.stringify(cameFrom), when] };
}
// Behind a front door on another computer, the server is reachable by more than its front door, so it checks every request itself:
// the door's sign-in hands each request the person's session pass in Authorization (Bearer, an EdDSA JWT its sign-in signs, the
// same pass the door gives a signed-in engine page), and the server answers only a pass its keys sign, for its issuer and audience,
// not yet expired. The person is the pass's email, else its subject. Keys are read from the sign-in's public key list once, and
// again when a pass names a key not yet read (at most once a minute). With `admit` (email addresses), a sign-in anyone may join
// admits only those people: the pass must name one of them as its email and say that address is proven (Better Auth's
// `emailVerified`, or OIDC's `email_verified`), so an account made with someone's address but never proven is refused.
// A pass that is not valid answers null (not signed in: 401). A valid pass of a person the player does not admit answers that
// person with `granted: false` (signed in, not shared with them: 403), so a signed-in account is never told to sign in.
export const NOT_SHARED = 'This piece is not shared with you.';
const fromBase64Url = text => Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
export function passChecker({ keys, issuer = null, audience = null, admit = null, teamClaim = null }, readKeys = async url => (await fetch(url)).json(), now = () => Date.now()) {
  const admitted = admit === null ? null : new Set(admit.map(address => address.toLowerCase()));
  const known = new Map();
  let readAt = -Infinity;
  const read = async () => {
    readAt = now();
    for (const key of (await readKeys(keys))?.keys ?? []) {
      if (key.kty !== 'OKP' || key.crv !== 'Ed25519' || typeof key.kid !== 'string' || known.has(key.kid)) continue;
      known.set(key.kid, await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: key.x }, { name: 'Ed25519' }, false, ['verify']));
    }
  };
  return async authorization => {
    const token = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(authorization ?? ''));
    if (!token) return null;
    let header, payload;
    try { header = JSON.parse(fromBase64Url(token[1])); payload = JSON.parse(fromBase64Url(token[2])); } catch { return null; }
    if (!header || !payload || header.alg !== 'EdDSA' || typeof header.kid !== 'string') return null;
    if (!known.has(header.kid) && now() - readAt > 60000) await read().catch(() => {});
    const key = known.get(header.kid);
    if (!key) return null;
    const signed = await crypto.subtle.verify({ name: 'Ed25519' }, key, fromBase64Url(token[3]), Buffer.from(`${token[1]}.${token[2]}`));
    if (!signed) return null;
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp * 1000 <= now()) return null;
    if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || payload.nbf * 1000 > now())) return null;
    if (issuer !== null && payload.iss !== issuer) return null;
    if (audience !== null && ![payload.aud].flat().includes(audience)) return null;
    const person = typeof payload.email === 'string' && payload.email ? payload.email : payload.sub;
    if (typeof person !== 'string' || !person) return null;
    if (admitted !== null && !(typeof payload.email === 'string' && admitted.has(payload.email.toLowerCase())
      && (payload.emailVerified === true || payload.email_verified === true))) return { person, subject: payload.sub, granted: false };
    if (teamClaim === null) return { person, subject: payload.sub };
    // Only the verified pass supplies membership. An absent claim is a signed-in nonmember, never an implicit grant.
    const teams = payload[teamClaim] ?? [];
    if (typeof payload.sub !== 'string' || !payload.sub.trim() || !Array.isArray(teams)
      || teams.some(team => typeof team !== 'string' || !team.trim())) return null;
    return { person, subject: payload.sub, teams: [...teams], expiresAt: payload.exp * 1000 };
  };
}

/** One deployment's client/database/team relationship, supplied by its owner; membership stays in Better Auth's teamMember. */
export function clientAccessFor(binding, database) {
  if (binding === null) return null;
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)
    || Object.keys(binding).some(key => !['client', 'database', 'team', 'team_claim'].includes(key))
    || ['client', 'database', 'team'].some(key => typeof binding[key] !== 'string' || !binding[key].trim() || binding[key] !== binding[key].trim())
    || (binding.team_claim !== undefined && (typeof binding.team_claim !== 'string' || !binding.team_claim.trim() || binding.team_claim !== binding.team_claim.trim()))) {
    refuse('client access is {client, database, team}, each a nonempty exact id; optional team_claim names the sign-in team claim.');
  }
  if (binding.database !== database) refuse('The client access database must equal this player\'s database.');
  return Object.freeze({ client: binding.client, database: binding.database, team: binding.team, team_claim: binding.team_claim ?? 'team_ids' });
}

/**
 * The --pass-grants policy, {database, grants: [{issuer, audience, keys, subjects}]}, as one pass check. During a move each issuer
 * verifies its own subjects against its own keys, and a matching email at another issuer never grants access. A subject is a pass
 * subject (it opens every piece) or {subject, pieces_whose_subject}: it opens only the pieces whose row names that subject
 * (things.facts.subject), so a proof account opens its own test pieces and never a student's. The first issuer that grants the
 * subject admits it; a pass some issuer verified but none grants is signed in and refused (granted: false).
 */
export function grantsChecker(policy, database, checkerOf = passChecker) {
  if (policy?.database !== database || !Array.isArray(policy.grants) || !policy.grants.length) refuse('Expected grants for the selected database.');
  const exact = value => typeof value === 'string' && value.length > 0 && value === value.trim();
  const scopeOf = entry => (exact(entry) ? [entry, null]
    : entry && typeof entry === 'object' && !Array.isArray(entry) && Object.keys(entry).sort().join() === 'pieces_whose_subject,subject'
      && exact(entry.subject) && exact(entry.pieces_whose_subject) ? [entry.subject, entry.pieces_whose_subject] : null);
  const seen = new Set();
  const checks = policy.grants.map(({ issuer, audience, keys, subjects }) => {
    const scopes = Array.isArray(subjects) ? subjects.map(scopeOf) : [];
    if (![issuer, audience, keys].every(exact) || !issuer.startsWith('https://') || new URL(keys).origin !== new URL(issuer).origin
      || seen.has(issuer) || !scopes.length || scopes.includes(null) || new Set(scopes.map(([subject]) => subject)).size !== scopes.length) {
      refuse('Each issuer needs its own audience, public keys and subjects; a subject is a pass subject or {subject, pieces_whose_subject}, each once.');
    }
    seen.add(issuer);
    const allowed = new Map(scopes);
    const verify = checkerOf({ keys, issuer, audience });
    return async authorization => {
      const user = await verify(authorization);
      if (!user) return user;
      if (!allowed.has(user.subject)) return { ...user, granted: false };
      const only = allowed.get(user.subject);
      return only === null ? user : { ...user, piecesWhoseSubject: only };
    };
  });
  return async authorization => {
    let refused = null;
    for (const check of checks) {
      const user = await check(authorization);
      if (user && user.granted !== false) return user;
      refused ??= user;
    }
    return refused;
  };
}

// What a grant scoped to one subject's pieces may reach: the page and its look (every grant), the paths that name a piece (only its
// own pieces), and nothing of the owner's own (prompts, script lines, export, head moves). /m/ files come only from its pieces' lines.
const EVERY_GRANT_PATHS = new Set(['/', '/page.mjs', '/look.css', '/stages.js', '/stages.css', '/feedback.json', '/access.json', '/home.json', '/home-events', '/feedback']);
const PIECE_PATHS = new Set(['/plan.json', '/versions.json', '/events', '/progress.json', '/stages.json', '/final.mp4', '/tile.mp4', '/still.jpg', '/preview.mp4', '/piece.mp4', '/sound.mp4']);
/** Whether a scoped grant (`pieces`: the set of pieces it opens) may reach this address; `pieceOf(url)` is the piece it names. */
export const scopedMayReach = (url, pieces, pieceOf) => EVERY_GRANT_PATHS.has(url.pathname) || /^\/m\//.test(url.pathname)
  || (PIECE_PATHS.has(url.pathname) && pieces.has(pieceOf(url)));
/** The file a plan's layer address names: `m/<id>` as the page reads it (relative to the page, so a front door may serve it under a
 *  path), or `/m/<id>` as plans written before Dec 11 2026 named it; a remote address is itself. Null when no file is served by that id. */
export const servedFileOf = (files, address) => (/^https?:\/\//.test(address) ? address : files.get(String(address).replace(/^\/?m\//, '')) ?? null);
const hexOf = identity => identity.replace(':', '-');
const CAPTION_REQUEST_PATH = 'src/rebuild/timeline/caption-request.json';
/** The plan the version was cut from (its goal and each segment's composition), kept beside the edit by the edit step's keeper. */
const PLAN_PATH = 'src/rebuild/timeline/plan.json';
const alphaPreviewEncoding = ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '38',
  '-auto-alt-ref', '0', '-row-mt', '1', '-deadline', 'realtime', '-cpu-used', '8'];
const captionDraws = new Map();

function drawCaptionOverlay(request) {
  return new Promise((done, fail) => {
    const child = execFile('python3', ['-B', OVERLAY_RENDERER], { timeout: 180000 }, (error, stdout, stderr) => {
      if (error) return fail(new Error(`The saved caption layer could not be drawn: ${(stderr || stdout || error.message).trim().split('\n').at(-1)}`));
      done();
    });
    child.stdin.on('error', () => {}); // A renderer that refuses input answers on exit.
    child.stdin.end(JSON.stringify(request));
  });
}

/** A caption layer a browser cannot play (ProRes with alpha) as a VP9 alpha proxy, made once per layer identity, size and time. */
function playableOverlay(source, cache, identity) {
  const remote = /^https?:\/\//.test(source);
  if (!remote && extname(source).toLowerCase() !== '.mov') return { path: source, made: false };
  if (remote && !identity) return { path: source, made: false };
  const stamp = remote ? identity.replace(':', '-') : `${statSync(source).size}-${Math.round(statSync(source).mtimeMs)}`;
  const proxy = join(cache, `overlay-${stamp}.webm`);
  if (existsSync(proxy)) return { path: proxy, made: false };
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', source, '-an', '-vf', 'scale=540:-2', ...alphaPreviewEncoding, proxy]);
  return { path: proxy, made: true };
}

/**
 * A version can name its caption layer by its saved text recipe instead of keeping a rendered movie (captionLayerOf: whatever other
 * overlays it holds). The layer is drawn with the version's clip geometry (`geometry`, clip_geometry.py's {frame, clips}), so each caption
 * box is placed by the framing of the shot under it (render-a-motion-graphics-overlay boxed_words), and with its length fitted to the
 * layer (captionSpecForLayer); the preview is kept under the caption recipe, that geometry and that length together. The recipe is any
 * overlay request the renderer draws (captions, an end card, a lower third), the same requests continue-an-existing-cut draws.
 * `faces` (the computer's own, from --faces) names, for a face file the recipe names that this computer may not hold (a Mac
 * system face on a Linux server), the open-licence face drawn in its place; the preview is kept under that choice too.
 */
export function withFaces(settings, faces) {
  if (!faces) return settings;
  const swap = value => (typeof value === 'string' ? faces[value] ?? value : Array.isArray(value) ? value.map(swap)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, swap(inner)])) : value);
  return swap(settings);
}
async function savedCaptionPreview({ cache, caption, recipe, encode, overlay, draw, geometry, faces = null }) {
  const settings = withFaces(recipe.settings, faces);
  if (!settings || !Array.isArray(recipe.spec?.events) || recipe.spec.events.length === 0 ||
      recipe.spec.events.some(event => typeof event?.type !== 'string')) {
    refuse('The saved overlay recipe needs inline settings and events the renderer draws.');
  }
  const spec = captionSpecForLayer(recipe.spec, overlay, encode);
  const placed = makeHashCodeHexFromBytes(Buffer.from(JSON.stringify({ geometry, length: spec.duration_s, ...(faces ? { faces } : {}) }))).slice(3, 19);
  const file = join(cache, `caption-preview-v2-${hexOf(caption.identity)}-${placed}.webm`);
  if (existsSync(file)) return { path: file, made: false };
  if (captionDraws.has(file)) { await captionDraws.get(file); return { path: file, made: false }; }

  const pending = (async () => {
    const out = mkdtempSync(join(cache, 'caption-render-'));
    try {
      const { height } = previewEncode(encode.width, encode.height);
      await draw({ assets: out, out, settings, spec: {
        id: spec.id, canvas: spec.canvas, duration_s: spec.duration_s, safe_zone: spec.safe_zone, events: spec.events, geometry, geometry_at_s: overlay.start,
        subtitles: false, encode: ['-vf', `scale=-2:${height}`, ...alphaPreviewEncoding, '-f', 'webm'],
      } });
      const produced = join(out, 'overlay.mov');
      if (!(statSync(produced, { throwIfNoEntry: false })?.size > 0)) refuse('The caption renderer made no playable layer.');
      const receipt = `${produced}.made-from.json`;
      if (existsSync(receipt)) renameSync(receipt, `${file}.made-from.json`);
      renameSync(produced, file);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  })();
  captionDraws.set(file, pending);
  try {
    await pending;
    return { path: file, made: true };
  } finally {
    captionDraws.delete(file);
  }
}

/** Answer one request for a file with HTTP Range, so a seek reads only the bytes it needs. */
export function sendFile(request, response, path) {
  const size = statSync(path).size;
  const headers = { 'Content-Type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '');
  if (!range) {
    response.writeHead(200, { ...headers, 'Content-Length': size });
    createReadStream(path).pipe(response);
    return;
  }
  const start = range[1] === '' ? Math.max(0, size - Number(range[2])) : Number(range[1]);
  const end = range[1] === '' || range[2] === '' ? size - 1 : Math.min(Number(range[2]), size - 1);
  if (start > end || start >= size) {
    response.writeHead(416, { 'Content-Range': `bytes */${size}` });
    response.end();
    return;
  }
  response.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
  createReadStream(path, { start, end }).pipe(response);
}

/** Answer one request for a file the Files stream serves, passing the Range asked for and the stream's answer through as they are. */
/**
 * `immutable`: the address names a file by its identity, so a page may keep the bytes and play them again (a looping tile) without
 * asking again; every read that reaches the stream counts against the piece's read allowance.
 */
export async function relayRange(request, response, address, { immutable = false } = {}) {
  const asked = /^bytes=\d*-\d*$/.test(request.headers.range ?? '') ? { range: request.headers.range } : {};
  // A page that seeks or leaves closes its request; the read from the stream stops with it, so no byte is read for nobody.
  const leaving = new AbortController();
  response.on('close', () => leaving.abort());
  try {
    const answer = await fetch(address, { headers: asked, signal: leaving.signal });
    const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': immutable && answer.ok ? 'private, max-age=31536000, immutable' : 'no-store' };
    for (const name of ['content-length', 'content-range', 'x-files-refusal']) if (answer.headers.get(name)) headers[name] = answer.headers.get(name);
    response.writeHead(answer.status, headers);
    if (!answer.body) { response.end(); return; }
    for await (const chunk of answer.body) if (!response.write(chunk)) await new Promise(done => { response.once('drain', done); response.once('close', done); });
    response.end();
  } catch (error) {
    if (!leaving.signal.aborted) throw error;
  }
}

/** Every name in a value that a grade filter reads a table from (`lut3d=file=a.cube`). */
function tableNames(value, found = new Set()) {
  if (typeof value === 'string') for (const match of value.matchAll(/file=([^,:\s"]+)/g)) found.add(match[1]);
  else if (Array.isArray(value)) value.forEach(item => tableNames(item, found));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => tableNames(item, found));
  return found;
}

/** Every string in a value, for finding which names the version holds in Files. */
function allStrings(value, found = new Set()) {
  if (typeof value === 'string') found.add(value);
  else if (Array.isArray(value)) value.forEach(item => allStrings(item, found));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => allStrings(item, found));
  return found;
}

const IDENTITY = /^1f:[0-9a-f]{64}$/;

/** This computer's identity cache (local-identity-cache.mjs), opened once; no cache when this computer keeps none. */
let identityCacheHereOpened = null;
function identityCacheOfThisComputer() {
  identityCacheHereOpened ??= openIdentityCache(identityCacheHere());
  return identityCacheHereOpened;
}

/** A saved file written once under the identity it is named by. */
async function keepOnce(file, identity, readBytes) {
  if (existsSync(file)) return;
  mkdirSync(dirname(file), { recursive: true });
  const bytes = await readBytes(identity);
  if (makeHashCodeHexFromBytes(bytes) !== identity) refuse(`The bytes read for ${identity} are not that file.`);
  writeFileSync(file, bytes);
}

/**
 * One version of the piece opened for reading: its edit and the file-map entries the edit names read from the version, its saved
 * tables written under the version's own folder, and the stream addresses of the recordings it names. The player's preview and
 * the export's full-size render both start from this, so a version is read one way.
 */
export async function openVersion({ database, piece, ref, cache, filesCaller, prefetched = null, known = null }, reads = { readHead, readSmallFromStream, startStream, identityCache: identityCacheOfThisComputer() }) {
  const { label, run } = readLabelFor(piece, filesCaller);
  const started = Date.now();
  const head = await reads.readHead({ database, piece, ref, prefetched, known });
  const headRead = Date.now();
  // One stream for the head, opened (or, for the player's own stream of this label, told the new names) with the two edits, and told
  // every other file of the head once they are known: the small files are read through it as well as the sources. Never the engine's
  // command road, which spawned and waited for a program twice for each file, with the whole server stopped meanwhile.
  const edits = [head.editIdentity, head.parentEditIdentity].filter(value => typeof value === 'string' && IDENTITY.test(value));
  const stream = await reads.startStream(edits, label, run);
  // A small file is read from Files once, by its identity, and kept: every head that holds it (an edit changes a field, a grade
  // table not at all) reads it from the cache, so a new head costs only the files that are new. Before Files, this computer's
  // identity cache (local-identity-cache.mjs) is asked: an edit kept from this computer is there the moment it was kept.
  const readSmall = async identity => {
    const kept = join(cache, 'small', identity.replace(':', '-'));
    if (existsSync(kept)) return readFileSync(kept);
    const here = reads.identityCache?.get(identity) ?? null;
    const bytes = here && makeHashCodeHexFromBytes(here) === identity ? here
      : reads.readSmallFromStream ? await reads.readSmallFromStream(identity, stream) : await reads.readSmall(identity);
    if (makeHashCodeHexFromBytes(bytes) !== identity) refuse(`The bytes read for ${identity} are not that file.`);
    if (bytes !== here) reads.identityCache?.put(identity, bytes);
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, bytes);
    return bytes;
  };
  const dir = join(cache, 'heads', hexOf(head.head));
  const editFile = join(dir, 'edit.json');
  // The edit and its parent's edit are read together.
  const parentFile = head.parentEditIdentity ? join(dir, 'parent-edit.json') : null;
  await Promise.all([keepOnce(editFile, head.editIdentity, readSmall), parentFile ? keepOnce(parentFile, head.parentEditIdentity, readSmall) : null]);
  const edit = JSON.parse(readFileSync(editFile, 'utf8'));
  const editsRead = Date.now();
  const names = [...allStrings(edit), ...tableNames(edit)];
  if (edit.video_overlays?.length) names.push(CAPTION_REQUEST_PATH);
  head.files = head.readFiles ? await head.readFiles(names) : head.files ?? {};
  const held = [...new Set(Object.values(head.files).filter(value => typeof value === 'string' && IDENTITY.test(value)))].filter(value => !edits.includes(value));
  if (held.length) stream.admit(held);
  const streamOpened = Date.now();
  const root = join(dir, 'root');
  mkdirSync(root, { recursive: true });
  for (const name of tableNames(edit)) {
    const text = head.files[name];
    if (typeof text !== 'string') continue;
    const file = join(root, name);
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      if (IDENTITY.test(text)) {
        // A table is read from Files once by its identity and shared by every head that holds it.
        // Linked, not copied: every head that holds the table shares the one kept file (a head cost 8.3 MB of copies before).
        await readSmall(text);
        linkSync(join(cache, 'small', text.replace(':', '-')), file);
      } else writeFileSync(file, text);
    }
  }
  const tables = tableNames(edit);
  const remote = new Map();
  const wanted = [];
  for (const name of allStrings(edit)) {
    const held = head.files[name];
    if (typeof held === 'string' && IDENTITY.test(held) && !tables.has(name) && name !== EDIT_PATH) { wanted.push([name, held]); }
  }
  for (const [name, identity] of wanted) remote.set(name, { identity, url: stream.address(identity) });
  // A grade table is written under this head's own folder, so its path and time differ for every head; its recipe key follows its identity.
  for (const name of tables) { const held = head.files[name]; if (typeof held === 'string' && IDENTITY.test(held)) remote.set(name, { identity: held, url: null }); }
  const identity = head.files[CAPTION_REQUEST_PATH];
  const caption = IDENTITY.test(identity ?? '') ? { identity, read: () => readSmall(identity) } : null;
  const planned = head.files[PLAN_PATH];
  const plan = IDENTITY.test(planned ?? '') ? { identity: planned, read: () => readSmall(planned) } : null;
  const read = Date.now();
  // What this version's file map was asked and held: the next move's head read answers these names from its difference to this one.
  return { started, head, headRead, editsRead, streamOpened, read, stream, dir, editFile, edit, parentFile, root, remote, caption, versionPlan: plan,
    known: { id: head.head, files: head.files } };
}

/**
 * Everything the page needs for one version of the piece: the version opened (openVersion), its preview prepared (its pieces keyed
 * and the cached ones found, nothing rendered), the dry-run diff against the parent, and the plan. The pieces are made as a page
 * asks for them (`piece`, `sound`), and `finish()` makes the rest and the flat file. `reads` are the readers (the defaults are the
 * real ones; a test hands in its own).
 */
export async function loadHead(request, reads = { readHead, readSmallFromStream, startStream, preparePreview, identityCache: identityCacheOfThisComputer() }) {
  const { cache } = request;
  const { started, head, headRead, editsRead, streamOpened, read, stream, editFile, edit, parentFile, root, remote, caption, versionPlan, known } = await openVersion(request, reads);

  const preparing = Date.now();
  const preview = await reads.preparePreview({ editFile, cache, out: null, root, remote });
  const resolveFile = pathResolver(editFile, root, remote);
  const preparedAt = Date.now();
  let operations = [];
  let dry = null;
  if (parentFile) {
    const parent = JSON.parse(readFileSync(parentFile, 'utf8'));
    const made = new Set(segmentKeys(previewEdit(edit, previewEncode), resolveFile).filter(item => existsSync(join(cache, cacheFileOf(item.key)))).map(item => item.key));
    dry = dryRunDiff(parent, edit, resolveFile, previewEncode, made);
    operations = dry.operations;
  }

  const diffed = Date.now();
  // The layer files the page draws over the picture: a remote one is read from the stream, a local one is served by id.
  const files = new Map();
  const localOnly = [];
  const layerAddress = new Map();
  let captionProxiesMade = 0;
  const captionRecipe = caption ? JSON.parse((await caption.read()).toString('utf8')) : null;
  const captionLayer = captionRecipe ? captionLayerOf(edit, captionRecipe) : null;
  for (const item of mediaOf(edit, resolveFile)) {
    const overlay = (edit.video_overlays ?? []).find(row => row.source_path === item.name);
    const identity = resolveFile.identityOf(item.name);
    let served;
    if (item.path) {
      if (!identity) localOnly.push({ name: item.name });
      served = overlay ? playableOverlay(item.path, cache, identity) : { path: item.path, made: false };
    } else if (captionLayer && overlay === captionLayer) {
      const geometry = (reads.geometryOfEdit ?? geometryOfEdit)(edit, resolveFile, join(cache, `geometry-${hexOf(head.head)}.json`));
      served = await savedCaptionPreview({ cache, caption, recipe: captionRecipe, encode: edit.encode, overlay, draw: reads.drawCaption ?? drawCaptionOverlay, geometry, faces: reads.faces ?? null });
    } else {
      localOnly.push({ name: item.name, missing: true });
      continue;
    }
    if (served.made) captionProxiesMade += 1;
    if (/^https?:\/\//.test(served.path)) layerAddress.set(item.name, served.path);
    else { const id = `${hexOf(head.head).slice(3, 11)}-${files.size}`; files.set(id, served.path); layerAddress.set(item.name, `m/${id}`); }
  }
  const plan = playPlan(edit, name => layerAddress.get(name) ?? null, operations);
  for (const segment of edit.spine?.segments ?? []) {
    for (const name of [segment.source, ...(segment.sources ?? []).map(part => part.source)]) {
      if (typeof name === 'string' && name && !resolveFile.identityOf(name) && !localOnly.some(entry => entry.name === name)) localOnly.push({ name });
    }
  }
  const finished = Date.now();
  let finishing = null;
  const state = {
    head: head.head,
    plan: {
      ...plan,
      piece: head.thing,
      ref: head.ref,
      head: head.head,
      edit_identity: head.editIdentity,
      generation: head.generation,
      parent: head.parent,
      operations,
      dry_run: dry ? { empty: dry.empty, rerender: dry.preview.rerender, reused: dry.preview.reused } : null,
      local_only: localOnly,
      // What the page plays: each segment's picture by its key, start and length on the version's timeline, and whether it has sound.
      // `slices`: the page may ask for the piece from a frame first (`at`), the SLICE_SECONDS from there, then the whole piece.
      pieces: preview.pieces.map(({ key, start: at, seconds, slices }) => ({ key, start: at, seconds, slices })),
      fps: preview.fps,
      sound: preview.sound !== null,
      copies: preview.copies,
      // The flat file's making, filled in when finish() has made it.
      prepared: null,
      timing_ms: { read_version_and_files: read - started, prepare_plan: finished - read, total: finished - started, steps: { read_head_row: headRead - started, read_edits: editsRead - headRead, read_files: streamOpened - editsRead, read_edit_and_tables: read - streamOpened, key_pieces: preparedAt - preparing, dry_run_diff: diffed - preparedAt, layers: finished - diffed } },
    },
    files,
    known,
    recipe: { edit, root, resolveFile, caption, versionPlan },
    // The flat file, once finish() has made it.
    preview: null,
    // The cache files this head plays from (its segments and their fragments, its sound, its flat file once made) and draws over the
    // picture (caption proxies): they are touched as played, and kept while a page holds the head.
    used: [...preview.used, ...[...files.values()].filter(path => path.startsWith(cache))],
    captionProxiesMade,
    /**
     * One segment's picture as the fragment a page appends (its file), made now if the cache does not hold it. With `at` (a frame of
     * the segment), the SLICE_SECONDS from that frame when the segment is not made yet and can be shown in parts, else the whole one.
     * Answers the fragment and the segment frame it starts at.
     */
    piece: async (key, at = null) => {
      const index = preview.pieces.findIndex(item => item.key === key);
      if (index < 0) throw Object.assign(new Error(`${key} is not a piece of version ${head.head}.`), { status: 404 });
      const part = at === null ? null : preview.slice(index, at);
      return part ? { file: await part.file, frame: part.frame, frames: part.frames, slice: true } : { file: await playableFragment(await preview.segment(index)), frame: 0, slice: false };
    },
    /** The version's sound as the fragment a page appends, cut to the version's length. */
    // With `quiet`, silence of the version's length when its sound is not made within SOUND_WAIT_MS (quietSound): the page shows
    // the picture with it and asks for the sound again. Answers the fragment and whether it is that silence.
    sound: async (quiet = false) => {
      if (preview.sound === null) throw Object.assign(new Error(`Version ${head.head} has no sound.`), { status: 404 });
      const made = preview.soundFile();
      const file = quiet ? await Promise.race([made, new Promise(done => setTimeout(done, SOUND_WAIT_MS, null))]) : await made;
      return file === null ? { file: await quietSound(preview.seconds, cache), quiet: true } : { file: await playableFragment(file, preview.seconds), quiet: false };
    },
    /** Every segment, the sound and the flat file, once; the flat file is the one tiles, checks and phones read. */
    finish: () => (finishing ??= preview.finish().then(made => {
      state.preview = made.out;
      state.used = [...new Set([...state.used, ...(made.files_used ?? [])])];
      state.plan.prepared = { segments: made.segments, rendered: made.rendered.map(item => item.id), reused: made.segments_reused, flat_reused: made.flat_reused, bytes: made.bytes, mbps: made.mbps, rendered_seconds: made.rendered.map(item => [item.id, item.seconds]), steps_ms: made.timing_ms ?? null, finished_ms: Date.now() - started };
      return state;
    })),
    stop: () => { if (!stream?.shared) stream?.stop(); },
  };
  return state;
}

/**
 * The preview of one version of the piece, made from the segment cache and not served: the file a check measures when the cut
 * it is handed is a version {piece, ref, version} rather than an exported file (Brian, 9:32 PM CST Dec 9 2026: "like premiere
 * pro, for every edit I ... am not seeing a million different exported shit"; a file is made only by Export). It is the same
 * preview the page plays for that version, kept only in the cache under its recipe key, never handed in and never kept in
 * Files, and made again from the recipe when the cache has let it go. `ref` is a version id (or a ref name, read at its head).
 */
export async function previewOfVersion({ database, piece, ref, cache, filesCaller, checksOut = null }, reads) {
  mkdirSync(cache, { recursive: true });
  keepLocalDigestsIn(cache);
  const state = await (await loadHead({ database, piece, ref, cache, filesCaller }, reads)).finish();
  try {
    touchPlayed(state.used);
    const bytes = readFileSync(state.preview);
    const identity = makeHashCodeHexFromBytes(bytes);
    // What made this file is recorded by the tool that makes it: the preview's own record names the version it plays (its recipe),
    // the version's saved edit it was read from, and these exact bytes, so a check that measures it reads the version from the record.
    recordMadeFrom(state.preview, {
      tool: 'tool:play-an-edit-from-its-recipe', recipe: state.head, inputs: [{ identity: state.plan.edit_identity }], output: identity,
      piece: state.plan.piece, ref: state.plan.ref, version: state.head,
    });
    // The version's own parts a check reads beside the picture: its saved edit, and the cutter's timeline of that edit (each spine segment's
    // start and length in the cut, as the preview was joined), written beside the preview by the recipe key it is kept under.
    const edit = `${state.preview}.edit.json`, timeline = `${state.preview}.timeline.json`;
    writeFileSync(edit, `${JSON.stringify(state.recipe.edit)}\n`);
    writeFileSync(timeline, `${JSON.stringify({ segments: state.plan.segments.map(item => ({ seg: item.id, kind: item.kind, start: item.start, dur: item.seconds })) })}\n`);
    // The geometry of every clip and the cut's timed words, made from this version's recipe (version-parts.mjs): a part that cannot be made
    // is named with its reason and left out, never made up, so the check that needs it reports it not run in those words.
    const geometry = `${state.preview}.geometry.json`, words = `${state.preview}.words.json`, parts = { edit, timeline }, partsNotMade = {};
    // Where each file the edit names is read from, the recipe's own resolution, so a check that reads a source itself (comparison-sync reads
    // each cell in its source window) reads the bytes this preview was made from: its path on this computer, or for a file Files holds its
    // identity ({identity}). Never the stream address: that stream belongs to this process and closes with it (Dec 11 2026, the forehand
    // short's crop-opening was named http://127.0.0.1:56006/... and the checks that ran after could not read it). It is a part like the others,
    // named in parts, so checks#gather hands it as the measure's `files` (grade_files_not_held_by_identity reads it).
    try {
      const where = ([name, path]) => [name, /^https?:\/\//.test(path) ? { identity: state.recipe.resolveFile.identityOf?.(name) ?? null } : path];
      writeFileSync(`${state.preview}.files.json`, `${JSON.stringify(Object.fromEntries(namedFiles(state.recipe.edit, state.recipe.resolveFile).map(where)))}\n`);
      parts.files = `${state.preview}.files.json`;
    } catch (error) { partsNotMade.files = String(error.message ?? error).slice(0, 400); }
    // The plan the version was cut from, as the version holds it: a check reads each segment's composition as the reason for its framing.
    if (state.recipe.versionPlan) {
      try { writeFileSync(`${state.preview}.plan.json`, await state.recipe.versionPlan.read()); parts.plan = `${state.preview}.plan.json`; } catch (error) { partsNotMade.plan = String(error.message ?? error).slice(0, 400); }
    }
    for (const [name, file, make] of [['geometry', geometry, () => geometryOfEdit(state.recipe.edit, state.recipe.resolveFile, geometry)],
      ['words', words, () => wordsOfEdit(state.preview, words)]]) {
      try { make(); parts[name] = file; } catch (error) { partsNotMade[name] = String(error.message ?? error).slice(0, 400); }
    }
    // the caption layer's own recipe, as the version holds it (caption-request.json), is read before any path on disk
    let versionRequest = null;
    if (state.recipe.caption) { try { versionRequest = JSON.parse((await state.recipe.caption.read()).toString('utf8')); } catch { versionRequest = null; } }
    Object.assign(parts, overlayOfEdit(state.recipe.edit, `${state.preview}.overlay-spec.json`, undefined, versionRequest, parts.geometry ? JSON.parse(readFileSync(parts.geometry, 'utf8')) : null, state.recipe.resolveFile));
    // For a checks run (checksOut, its own folder): the picture the checks measure is the flat with every layer the page lays over it burned
    // in (version-parts.mjs compositeOfVersion), made once there under its recipe's identity; the flat in the shared cache is named beside it.
    let measured = { preview: state.preview, identity, bytes: bytes.length };
    if (checksOut) {
      const held = new Map();
      for (const name of [...(state.recipe.edit.video_overlays ?? []).map(row => row.source_path), ...(state.recipe.edit.image_overlays ?? []).map(row => row.image_path)]) {
        const at = typeof name === 'string' ? state.recipe.resolveFile(name) : null;
        const kept = typeof name === 'string' ? state.recipe.resolveFile.identityOf?.(name) : null;
        if (at && kept) held.set(at, kept);
      }
      const media = address => servedFileOf(state.files, address);
      const identityOf = file => held.get(file) ?? makeHashCodeHexFromBytes(readFileSync(file));
      const made = compositeOfVersion({ flat: state.preview, flatIdentity: identity, plan: state.plan, media, out: resolve(checksOut), identityOf });
      recordMadeFrom(made.file, { tool: 'tool:play-an-edit-from-its-recipe', recipe: state.head, inputs: [{ identity }, { identity: state.plan.edit_identity }], output: made.identity,
        piece: state.plan.piece, ref: state.plan.ref, version: state.head });
      measured = { preview: made.file, identity: made.identity, bytes: statSync(made.file).size, flat: { preview: state.preview, identity, bytes: bytes.length } };
    }
    return {
      parts, parts_not_made: partsNotMade,
      ...measured,
      piece: state.plan.piece, ref: state.plan.ref, version: state.head, generation: state.plan.generation,
      seconds: Math.round(state.plan.seconds * 1000) / 1000, local_only: state.plan.local_only, prepared: state.plan.prepared,
      timing_ms: state.plan.timing_ms,
    };
  } finally { state.stop(); }
}

/**
 * The Files read label each piece reads under, from the labels a lead released: the one that belongs to the piece
 * (`play-an-edit-from-its-recipe:PIECE` or its released successor `...:PIECE:NAME`), else the piece's own first label.
 * `callers` is one label or several separated by commas.
 */
export function labelOfPiece(piece, callers) {
  const first = readLabel(piece);
  const given = String(callers ?? '').split(',').map(item => item.trim()).filter(Boolean);
  return given.find(item => item === first || item.startsWith(`${first}:`)) ?? first;
}

/** A piece's preview cache: the started piece's own, and for any other piece the folder beside it of the same shape. */
export function cacheOfPiece({ piece, cache }, other) {
  if (other === piece) return cache;
  const tail = `/${piece}/preview-cache`;
  if (!cache.endsWith(tail)) refuse(`Only ${piece} can be played: its cache ${cache} is not <place>/${piece}/preview-cache, so no other piece's cache is known.`);
  return join(cache.slice(0, -tail.length), other, 'preview-cache');
}

const FLAT_NAME = /^flat-[0-9a-z-]+\.mp4$/;
/** Where a piece's cache names the preview made for a head: a pointer written each time the player loads the head. */
const pointerOf = (folder, head) => join(folder, 'preview-of', hexOf(head));
/** Name, in a piece's cache, the preview just made or reused for a head, so a tile can find it without rendering or reading Files. */
export function notePreviewOf(folder, head, preview) {
  if (typeof preview !== 'string' || dirname(preview) !== folder ||!FLAT_NAME.test(basename(preview))) return;
  mkdirSync(join(folder, 'preview-of'), { recursive: true });
  writeFileSync(pointerOf(folder, head), basename(preview));
}
/**
 * The preview already made for a head in a piece's cache, or null. It never renders and never reads Files: the file is the one
 * the player noted when it loaded the head, or one whose made-from record names the head as its version (an edit run's preview,
 * previewOfVersion). A head with neither has no tile to play until its preview is made.
 */
export function keptPreviewOf(folder, head) {
  if (!IDENTITY.test(head ?? '') || !existsSync(folder)) return null;
  const pointer = pointerOf(folder, head);
  const named = existsSync(pointer) ? readFileSync(pointer, 'utf8').trim() : '';
  if (FLAT_NAME.test(named) && existsSync(join(folder, named))) return join(folder, named);
  for (const name of readdirSync(folder)) {
    if (!name.endsWith(SIDECAR) || !FLAT_NAME.test(name.slice(0, -SIDECAR.length))) continue;
    try {
      const record = JSON.parse(readFileSync(join(folder, name), 'utf8'));
      const file = join(folder, name.slice(0, -SIDECAR.length));
      if (record.version === head && existsSync(file)) return file;
    } catch { /* a record that cannot be read names nothing */ }
  }
  return null;
}

/** The newest preview a piece's cache holds of any of its versions, or null (a still is taken from it when the head's cannot be). */
export function newestPreviewOf(folder) {
  if (!existsSync(folder)) return null;
  const flats = readdirSync(folder).filter(name => FLAT_NAME.test(name)).map(name => join(folder, name));
  return flats.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}
const stillName = head => `still-${hexOf(head)}.jpg`;
/** Put a still made under its pending name in place; the ffmpeg wrapper's own record of the pending file gives way to the still's. */
const placeStill = (pending, out) => { renameSync(pending, out); rmSync(`${pending}${SIDECAR}`, { force: true }); };
const STILL_HEIGHT = 540;
const ffmpegStill = (args, cwd) => new Promise((done, failed) => {
  execFile(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd, timeout: 90000 }, (error, stdout, stderr) => (error ? failed(new Error(`ffmpeg could not take the still: ${String(stderr).trim() || error.message}`)) : done()));
});
/** The ffmpeg picture filter of one clip of an edit for its still: its crop, its grade, and the still's height. */
export function stillFilterOf(segment) {
  const crop = segment.crop && ['w', 'h', 'x', 'y'].every(key => Number.isFinite(segment.crop[key])) ? [`crop=${segment.crop.w}:${segment.crop.h}:${segment.crop.x}:${segment.crop.y}`] : [];
  const grade = typeof segment.grade === 'string' && segment.grade.trim() ? [segment.grade.trim()] : [];
  return [...crop, ...grade, `scale=-2:${STILL_HEIGHT}`, 'format=yuvj420p'].join(',');
}
/**
 * One still of a version for a home tile that has no preview of that version yet: the first frame of the edit's first clip, with
 * its crop and grade, read by byte range from Files through the version's stream (openVersion), never the whole recording. It is
 * made once per version and kept in the piece's cache as still-<version>.jpg with its made-from record. When the clip cannot be
 * read (no read allowance left for the piece), the still is the first frame of the newest preview the cache holds of an earlier
 * version, made from local bytes; with neither, there is no still.
 */
export async function stillOfVersion(request, reads) {
  const { cache, ref: head } = request;
  if (!IDENTITY.test(head ?? '')) refuse('A still is of a version: 1f: and 64 hex digits.');
  const out = join(cache, stillName(head));
  if (existsSync(out)) return out;
  mkdirSync(cache, { recursive: true });
  const pending = `${out}.${process.pid}.jpg`;
  let opened = null;
  try { opened = await openVersion(request, reads); } catch (error) { opened = { error }; }
  // The first clip is the first segment's own source, or a split's first panel (its source is a file name or an identity).
  const clips = (opened.edit?.spine?.segments ?? []).flatMap(segment => (Array.isArray(segment?.sources) ? segment.sources.slice(0, 1) : [segment]));
  const sourceOf = item => (typeof item?.source !== 'string' ? null : opened.remote?.get(item.source)?.url ? opened.remote.get(item.source)
    : IDENTITY.test(item.source) && opened.stream ? { identity: item.source, url: opened.stream.address(item.source) } : null);
  const clip = clips.find(sourceOf);
  let failed = opened.error ?? null;
  if (clip) {
    const source = sourceOf(clip);
    try {
      await ffmpegStill(['-ss', String(Number(clip.in) || 0), '-i', source.url, '-frames:v', '1', '-vf', stillFilterOf(clip), '-q:v', '4', pending], opened.root);
      placeStill(pending, out);
      recordMadeFrom(out, { tool: 'tool:play-an-edit-from-its-recipe', recipe: head, inputs: [{ identity: source.identity }, { identity: opened.head.editIdentity }], made_as: 'home tile still: first frame of the first clip' });
      return out;
    } catch (error) { failed = error; }
  }
  const earlier = newestPreviewOf(cache);
  if (!earlier) throw failed ?? new Error(`${head} has no clip to take a still from, and its piece's cache holds no preview.`);
  await ffmpegStill(['-i', earlier, '-frames:v', '1', '-vf', `scale=-2:${STILL_HEIGHT},format=yuvj420p`, '-q:v', '4', pending], cache);
  placeStill(pending, out);
  recordMadeFrom(out, { tool: 'tool:play-an-edit-from-its-recipe', recipe: head, inputs: [earlier], made_as: 'home tile still: first frame of an earlier version\'s preview' });
  return out;
}

/**
 * What the home view shows of every piece, newest first: its name, its stage, the head its main is at, and its final when it has
 * one: the newest deliverable render the pursuit keeps in Files that is the head's own (the head's note names its identity, or the
 * render names the head among what it was made from). Read once until a ref moves. `subject` is the piece row's facts.subject, the
 * one a grant scoped to a subject's pieces opens (grantsChecker).
 */
export const PIECES_SQL = `select substr(h.thing, 16) as piece, t.title, t.facts->>'subject' as subject, h.head, v.generation, v.made_at, fin.identity as final,
  exists (select 1 from ref_heads a where a.thing = h.thing and a.head = h.head and (a.ref like 'release/accepted/%' or a.ref like 'approved/%')) as done,
  exists (select 1 from ref_heads r where r.thing = h.thing and r.head = h.head and r.ref like 'review/%') as checking
from ref_heads h join versions v on v.id = h.head and v.thing = h.thing join things t on t.id = h.thing
left join lateral (select f.identity from things f where f.kind = 'render' and f.facts->>'role' = 'deliverable' and f.identity is not null
  and (position(f.identity in v.note::text) > 0 or jsonb_exists(coalesce(f.facts->'recipe_of', '[]'::jsonb), h.head)) order by f.made_at desc limit 1) fin on true
where h.ref = 'main' and h.thing like 'project_folder:%' and jsonb_exists(v.content->'files', $1)
order by v.made_at desc`;
// A named final is immutable, even after the piece's main ref moves. Resolve only a deliverable belonging to a version of
// this piece through the same relationship the home list reads; an arbitrary Files identity grants no access.
export const FINAL_OF_PIECE_SQL = `select f.identity from things f
where f.kind = 'render' and f.facts->>'role' = 'deliverable' and f.identity = $2
  and exists (select 1 from versions v where v.thing = $1
    and (position(f.identity in v.note::text) > 0 or jsonb_exists(coalesce(f.facts->'recipe_of', '[]'::jsonb), v.id)))
limit 1`;
export const VERSION_CHOICES_SQL = `with recursive line as (
  select v.id, v.generation, v.parents, v.note, v.made_by, v.made_at from versions v where v.thing = $1 and v.id = $2
  union select p.id, p.generation, p.parents, p.note, p.made_by, p.made_at from versions p join line l on p.id = any(l.parents) where p.thing = $1)
select v.id, v.generation, v.note->>'editorial_version' as label, v.made_by, v.made_at, fin.identity as final from line v
left join lateral (select f.identity from things f where f.kind = 'render' and f.facts->>'role' = 'deliverable' and f.identity is not null
  and (position(f.identity in v.note::text) > 0 or jsonb_exists(coalesce(f.facts->'recipe_of', '[]'::jsonb), v.id)) order by f.made_at desc limit 1) fin on true
order by v.made_at desc limit 80`;
const STAGES = ['done', 'working', 'checking'];
/** A piece's one short name: its title, or its id in words when the title is only the id. */
export const nameOfPiece = row => (row.title && row.title !== `project_folder:${row.piece}` ? row.title : row.piece.replace(/[-_]+/g, ' ').replace(/^./, letter => letter.toUpperCase()));
/** The home list from the rows: done first (accepted, approved, or exported: its final is kept), then in progress, then being checked. */
export function piecesOfRows(rows) {
  const pieces = rows.map(row => ({ piece: row.piece, name: nameOfPiece(row), head: row.head, generation: Number(row.generation), made_at: row.made_at,
    final: IDENTITY.test(row.final ?? '') ? row.final : null, stage: row.done || IDENTITY.test(row.final ?? '') ? 'done' : row.checking ? 'checking' : 'working',
    ...(typeof row.subject === 'string' && row.subject ? { subject: row.subject } : {}) }));
  return STAGES.flatMap(stage => pieces.filter(item => item.stage === stage));
}

/**
 * Where one version of a piece is in its making, as the owners' rows hold it, for the full view's marks (no words are shown):
 * - checks: every required check of a video (piece_required_checks, kind Video: the player plays video timelines) with the newest
 *   verdict for this version (piece_check_verdicts by the piece's thing and the version id): passed, failed, not-run (a verdict
 *   whose result says it was not measured) or not-reached (no verdict);
 * - runs: the edit runs that made the version (render things whose recipe_of lists it, made_by_run) and the check runs of its
 *   verdicts, with status and times from the runs database's wf_runs, when one is named;
 * - versions: every version of the piece and when it was made;
 * - feedback: comments on the piece (seeds whose came_from names it, from the feedback database) at their time and second, and
 *   the messages the piece's version notes cite (any *source_message), at the time their UUIDv7 id carries.
 */
export const VIDEO_CHECK_KIND = 'Video';
export const VERSION_SQL = "select v.id, v.note->>'piece_id' as piece_id, v.note as note, v.made_at from versions v where v.thing = $1 and v.id = $2";
export const VERSIONS_SQL = 'select id, generation, made_at, note from versions where thing = $1 order by made_at';
export const CHECKS_SQL = `select r.check_id, c.passed, c.run, c.at, c.evidence->'result'->>'status' as status, c.evidence->'spans' as spans
from piece_required_checks r left join lateral (select passed, run, at, evidence from piece_check_verdicts c
  where c.check_id = r.check_id and c.piece = $2 and c.file_identity = $3 order by at desc, passed asc limit 1) c on true
where r.kind = $1 and r.required order by r.check_id`;
export const EDIT_RUNS_SQL = "select distinct facts->'made_by_run'->>'run' as run from things where kind = 'render' and jsonb_exists(coalesce(facts->'recipe_of', '[]'::jsonb), $1) and facts->'made_by_run'->>'run' is not null";
export const RUNS_SQL = 'select run_id, workflow, status, started_at, updated_at from wf_runs where run_id = any($1)';
const FEEDBACK_SCOPE_SQL = " and ($2::text is null or (came_from->>'database' = $2 and came_from->>'client' = $3))";
export const FEEDBACK_OF_PIECE_SQL = "select id, at, came_from->>'version' as version, came_from->>'seconds' as seconds from seeds where came_from->>'piece' = $1" + FEEDBACK_SCOPE_SQL + " order by at";
const RUN_ID = /([0-9]+-[0-9]+-workflow_[A-Za-z0-9_.-]+)\/?$/;
/** A run id from a run's id or its folder path. */
export const runIdOf = value => RUN_ID.exec(String(value ?? ''))?.[1] ?? null;
/** The time a UUIDv7 carries (its first 48 bits, milliseconds since 1970), or null for any other id. */
export function timeOfUuid7(value) {
  const hex = /([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i.exec(String(value ?? ''));
  return hex ? new Date(parseInt(hex[1] + hex[2], 16)).toISOString() : null;
}
/** Every value of a note under a key that ends in source_message. */
export const sourceMessagesOf = note => Object.entries(note && typeof note === 'object' ? note : {}).filter(([key, value]) => /source_message$/.test(key) && typeof value === 'string').map(([, value]) => value);
/** One check's state from its newest verdict row. */
export const checkState = row => (row.passed === true ? 'passed' : row.passed === null || row.passed === undefined ? 'not-reached' : /not[- ]run|not measured/i.test(row.status ?? '') ? 'not-run' : 'failed');

/** Read where a version is in its making (see VIDEO_CHECK_KIND above). `ask(database, sql, params)` reads; nothing is written. */
export async function progressOf({ database, runsDatabase = null, feedbackDatabase = null, piece, version, clientAccess = null }, ask) {
  const thing = `project_folder:${piece}`;
  const [row] = await ask(database, VERSION_SQL, [thing, version]);
  if (!row) refuse(`${thing} has no version ${version}.`);
  const [checks, editRuns, versions] = await Promise.all([
    row.piece_id ? ask(database, CHECKS_SQL, [VIDEO_CHECK_KIND, row.piece_id, version]) : [],
    ask(database, EDIT_RUNS_SQL, [version]),
    ask(database, VERSIONS_SQL, [thing]),
  ]);
  const runIds = [...new Set([...editRuns.map(item => item.run), row.note?.original_edit_run, ...checks.map(item => item.run)].map(runIdOf).filter(Boolean))];
  const runs = runsDatabase && runIds.length ? await ask(runsDatabase, RUNS_SQL, [runIds]) : [];
  const comments = feedbackDatabase ? await ask(feedbackDatabase, FEEDBACK_OF_PIECE_SQL, [piece, clientAccess?.database ?? null, clientAccess?.client ?? null]) : [];
  const cited = versions.flatMap(item => sourceMessagesOf(item.note).map(id => ({ id, at: timeOfUuid7(id), version: item.id, seconds: null }))).filter(item => item.at);
  return {
    piece, version, made_at: row.made_at,
    checks: checks.map(item => {
      const state = checkState(item);
      // The verdict keeper owns measured interval provenance. Only its typed failed intervals leave that owner; raw
      // evidence, source paths, prose and point-only locations are never a second source of timeline coordinates.
      const spans = state === 'failed' && Array.isArray(item.spans) ? item.spans
        .filter(span => span?.passed === false && Number.isFinite(span.start_s) && Number.isFinite(span.end_s) && span.start_s >= 0 && span.end_s > span.start_s)
        .map(({ start_s, end_s }) => ({ start_s, end_s, passed: false })) : [];
      return { check: item.check_id, state, at: item.at ?? null, ...(spans.length ? { spans } : {}) };
    }),
    runs: runs.map(item => ({ run: item.run_id, workflow: item.workflow, status: item.status, started_at: item.started_at, updated_at: item.updated_at })),
    versions: versions.map(item => ({ id: item.id, generation: Number(item.generation), made_at: item.made_at })),
    feedback: [...comments.map(item => ({ id: item.id, at: item.at, version: item.version ?? null, seconds: item.seconds === null || item.seconds === undefined ? null : Number(item.seconds) })), ...cited]
      .sort((a, b) => String(a.at).localeCompare(String(b.at))),
  };
}

/**
 * A piece's making as task-page data (tools/see-what-is-being-worked-on/task-page, the shape readTaskPage answers), so the full
 * view draws it with the task page's own Now and History (one component, not a copy):
 * - the piece is the root; under it each run that worked on it, and under each run the run's own step rows (the runs database's
 *   calendar_tasks `record:calendar-task:step-wf-<run>:...`, with their task_changes);
 * - the runs are the ones the owners' rows name with the piece: every version note's *_run, the render things made from a version
 *   (made_by_run), every check verdict of the piece, and the runs database's idea_resolutions, piece_gate_decisions and
 *   packaging_candidates rows of the piece; their status and times come from wf_runs;
 * - the checks of the version on the screen (progressOf) sit under one node, each with its verdict's status and time;
 * - each comment on the piece (the feedback database's seeds that name it) sits under one node, at the time it was made.
 * Statuses are the runs database's task_statuses rows; a run's or a check's state is said by one of their names (STATUS_OF).
 * With no runs database named there is nothing to draw (no statuses), and the answer says so.
 */
export const STATUS_OF = Object.freeze({
  run: { completed: 'Done', failed: 'Broken', cancelled: 'Not needed', paused: 'Waiting', waiting: 'Waiting', running: 'In progress' },
  check: { passed: 'Done', failed: 'Broken', 'not-run': 'Blocked', 'not-reached': 'Not started' },
  stage: { done: 'Done', waiting: 'Waiting', reached: 'Not started' },
});
export const ALL_VERSION_RUNS_SQL = `select distinct r from (
  select facts->'made_by_run'->>'run' as r from things where kind = 'render' and exists (select 1 from versions v where v.thing = $1 and jsonb_exists(coalesce(facts->'recipe_of', '[]'::jsonb), v.id))
  union select value #>> '{}' from versions v, jsonb_each(coalesce(v.note, '{}'::jsonb)) where v.thing = $1 and key ~ '_run$' and jsonb_typeof(value) = 'string'
  union select run from piece_check_verdicts where piece = $2) runs where r is not null`;
/** Read associated runs, definitions and answers only after admitting their ownership in SQL. In client mode, a run must
 *  have the exact input database ($4) and piece ($2/$3), or be explicitly named by the configured client's own owner rows
 *  ($1) without a contradictory complete pair. Shared piece labels and request words confer no client authority.
 *  Unconfigured deployments retain their existing discovery. JSON projection reads older schemas without caching absent
 *  columns, so a running reader sees a later normal recorder upgrade without a restart or an inferred historical backfill. */
export const runsOfPieceSql = ({ pieceColumn = true, clientScoped = false } = {}) => `with named as (select unnest($1::text[]) as run
    ${clientScoped ? `union select run_id from wf_runs r where to_jsonb(r)->>'piece' in ($2, $3) and to_jsonb(r)->>'input_database' = $4` : `
    union select run from idea_resolutions where piece in ($2, $3) and run is not null
    union select run from piece_gate_decisions where piece in ($2, $3) and run is not null
    union select run from packaging_candidates where piece in ($2, $3) and run is not null
    ${pieceColumn ? "union select run_id from wf_runs r where to_jsonb(r)->>'piece' in ($2, $3)" : ''}
    union select run_id from wf_runs where strpos(request, $2) > 0 or strpos(request, $3) > 0`}),
  runs as (select run_id, workflow, status, waiting, started_at, updated_at, request,
    to_jsonb(r)->>'piece' as piece, to_jsonb(r)->>'input_database' as input_database from wf_runs r where run_id in (select run from named)
    ${clientScoped ? `and (nullif(btrim(to_jsonb(r)->>'piece'), '') is null or nullif(btrim(to_jsonb(r)->>'input_database'), '') is null
      or (to_jsonb(r)->>'piece' in ($2, $3) and to_jsonb(r)->>'input_database' = $4))` : ''}),
  definitions as (select recipe, (select jsonb_agg(jsonb_build_object('id', s->>'id', 'names', (select coalesce(jsonb_agg(distinct m[1]), '[]'::jsonb)
      from regexp_matches(s::text, '"(workflow:[A-Za-z0-9._-]+)"', 'g') m where m[1] in (select workflow from runs))) order by n)
      from jsonb_array_elements(definition->'steps') with ordinality as t(s, n)) as steps
    from workflow_recipes where recipe in (select workflow from runs)),
  answered as (select run, step, max(at) as at from answers_by_closure where run in (select run_id from runs) group by run, step)
select json_build_object('runs', (select json_agg(runs order by started_at) from runs), 'definitions', (select json_agg(definitions) from definitions),
  'answered', (select json_agg(answered order by at) from answered),
  'statuses', (select json_agg(s order by place) from (select name, mark, tone, counts_as_done, closed, place from task_statuses) s)) as data`;
export const COMMENTS_OF_PIECE_SQL = "select id, words, at from seeds where came_from->>'piece' = $1" + FEEDBACK_SCOPE_SQL + " order by at";
const spokenRun = workflow => String(workflow ?? '').replace(/^workflow[:_]/, '').replace(/[-_]+/g, ' ');
// Postgres emits timestamptz in the connection's time zone; synthetic events previously used UTC.
// Use one fixed-width UTC representation for chronological sorting, retaining Postgres microseconds.
const iso = value => {
  if (!value) return null;
  const utc = new Date(value).toISOString();
  const fractional = typeof value === 'string' ? /\.(\d{1,6})(?:Z|[+-]\d{2}:?\d{2})$/i.exec(value)?.[1] : null;
  const micros = (fractional ?? utc.slice(20, 23)).padEnd(6, '0');
  return utc.slice(0, 20) + micros + 'Z';
};
/** A step's stage: the part of its id before the first #, the step a workflow's own sub-steps hang from. */
const stageOf = step => String(step ?? '').split('#')[0];
/** A workflow's stages in the order its definition lists them, each with the steps under it (their definitions). */
export function stagesOfDefinition(steps) {
  const stages = new Map();
  for (const step of Array.isArray(steps) ? steps : []) {
    const name = stageOf(step?.id);
    if (!name) continue;
    if (!stages.has(name)) stages.set(name, []);
    stages.get(name).push(step);
  }
  return stages;
}

export async function stagesOf({ database, runsDatabase = null, feedbackDatabase = null, piece, version, clientAccess = null }, ask) {
  if (!runsDatabase) return { tasks: [], statuses: [], shows: [], changes: [], unread: [{ ids: [piece], label: piece, error: 'The workflow progress source has not been configured' }] };
  // Each database is read in its own turn (the reads share one kept connection, one statement at a time).
  const thing = `project_folder:${piece}`;
  const [row] = await ask(database, VERSION_SQL, [thing, version]);
  if (!row) refuse(`${thing} has no version ${version}.`);
  const pieceThing = row.piece_id ?? `thing:${piece}`;
  const checks = (row.piece_id ? await ask(database, CHECKS_SQL, [VIDEO_CHECK_KIND, row.piece_id, version]) : []).map(item => ({ check: item.check_id, state: checkState(item), at: item.at ?? null }));
  const named = (await ask(database, ALL_VERSION_RUNS_SQL, [thing, pieceThing])).map(item => runIdOf(item.r)).filter(Boolean);
  const params = [[...new Set(named)], pieceThing, thing];
  if (clientAccess) params.push(clientAccess.database);
  const [{ data } = {}] = await ask(runsDatabase, runsOfPieceSql({ clientScoped: Boolean(clientAccess) }), params);
  // A request that names the piece only inside a longer name (part-3 in part-30) is not the piece's.
  const namesWhole = (text, name) => new RegExp(`(^|[^A-Za-z0-9_-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9_-])`).test(text ?? '');
  const runs = (data?.runs ?? []).filter(run => {
    if (clientAccess) {
      const complete = typeof run.piece === 'string' && run.piece.trim() && typeof run.input_database === 'string' && run.input_database.trim();
      const matches = run.input_database === clientAccess.database && [pieceThing, thing].includes(run.piece);
      return complete ? matches : named.includes(run.run_id);
    }
    return named.includes(run.run_id) || !run.request || namesWhole(run.request, pieceThing) || namesWhole(run.request, thing)
      || !(String(run.request).includes(pieceThing) || String(run.request).includes(thing));
  });
  const native = runs.length ? await tasksOfRuns(ask, runsDatabase, runs.map(run => run.run_id)) : null;
  const prefixOfRun = run => `record:calendar-task:step-wf-${run.run_id}:`;
  const nativeById = new Map((native?.tasks ?? []).map(task => [task.id, task]));
  const tasksForRun = run => (native?.tasks ?? []).filter(task => task.id.startsWith(prefixOfRun(run)));
  const hasTaskStage = (run, name) => tasksForRun(run).some(task => stageOf(task.id.slice(prefixOfRun(run).length)) === name);
  const stageParent = (run, name) => nativeById.has(prefixOfRun(run) + name) ? prefixOfRun(run) + name
    : hasTaskStage(run, name) ? `run:${run.run_id}` : `stage:${run.run_id}:${name}`;
  const answered = data?.answered ?? [], statuses = data?.statuses ?? [];
  const stagesOfWorkflow = new Map((data?.definitions ?? []).map(item => [item.recipe, stagesOfDefinition(item.steps)]));
  const comments = feedbackDatabase ? await ask(feedbackDatabase, COMMENTS_OF_PIECE_SQL, [piece, clientAccess?.database ?? null, clientAccess?.client ?? null]) : [];
  const made = { made_at: row.made_at, checks };
  const root = `piece:${piece}`, checksNode = `checks:${version}`, commentsNode = `comments:${piece}`;
  const firstAt = [made.made_at, ...runs.map(item => item.started_at), ...comments.map(item => item.at)].map(iso).filter(Boolean).sort()[0] ?? new Date().toISOString();
  const tasks = [], changes = [];
  const add = (task, at, status) => { tasks.push({ plain_title: null, plain_detail: null, waiting_on: null, evidence: null, assignees: [], taken_by: null, ...task }); changes.push({ task: task.id, at, kind: 'made', status }); };
  add({ id: root, title: nameOfPiece({ piece, title: null }), parent: null, status: 'In progress' }, firstAt, 'In progress');
  // A run sits under the stage of another run of the piece whose steps name its workflow (the content run's edit stage names
  // the edit workflow), the earliest such run; any other run sits under the piece.
  const stageNaming = (outer, workflow) => [...(stagesOfWorkflow.get(outer.workflow) ?? new Map())].find(([, steps]) => JSON.stringify(steps).includes(`"${workflow}"`))?.[0];
  const parentOf = run => {
    const outer = runs.filter(item => item.run_id !== run.run_id && item.workflow !== run.workflow && stageNaming(item, run.workflow))
      .sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)))[0];
    return outer ? stageParent(outer, stageNaming(outer, run.workflow)) : root;
  };
  for (const run of runs) {
    const status = STATUS_OF.run[run.status] ?? 'Unknown';
    const startedAt = iso(run.started_at) ?? firstAt;
    add({ id: `run:${run.run_id}`, title: spokenRun(run.workflow), parent: parentOf(run), status }, startedAt, 'In progress');
    if (run.updated_at && status !== 'In progress') changes.push({ task: `run:${run.run_id}`, at: iso(run.updated_at), kind: 'status', status });
    // Its stages: the workflow's own, in its order (or, with no kept definition, the ones it answered), each done when a step
    // of it was answered, waiting when the run waits on it, else not started.
    const own = answered.filter(item => item.run === run.run_id);
    const waiting = new Set((Array.isArray(run.waiting) ? run.waiting : []).map(stageOf));
    const names = [...(stagesOfWorkflow.get(run.workflow)?.keys() ?? new Set(own.map(item => stageOf(item.step))))];
    for (const name of names) {
      // A published task's current state and history belong to its owner, even while the workflow waits for its answer.
      if (hasTaskStage(run, name)) continue;
      const done = own.filter(item => stageOf(item.step) === name).map(item => iso(item.at)).sort().pop();
      const state = waiting.has(name) ? STATUS_OF.stage.waiting : done ? STATUS_OF.stage.done : STATUS_OF.stage.reached;
      const id = `stage:${run.run_id}:${name}`;
      add({ id, title: name.replace(/[-_]+/g, ' '), parent: `run:${run.run_id}`, status: state }, startedAt, STATUS_OF.stage.reached);
      if (done || waiting.has(name)) changes.push({ task: id, at: done ?? iso(run.updated_at) ?? startedAt, kind: 'status', status: state });
    }
    for (const task of tasksForRun(run)) tasks.push({ ...task,
      parent: nativeById.has(task.parent) ? task.parent : `run:${run.run_id}` });
  }
  // Do not manufacture a task's creation or transition from a workflow's updated_at or an answered closure.
  changes.push(...(native?.changes ?? []).map(change => ({ ...change, at: iso(change.at) })));
  if (made.checks.length) {
    add({ id: checksNode, title: 'Checks', parent: root, status: made.checks.every(item => item.state === 'passed') ? 'Done' : 'In progress' }, iso(made.made_at) ?? firstAt, 'In progress');
    for (const check of made.checks) {
      const status = STATUS_OF.check[check.state];
      add({ id: `check:${version}:${check.check}`, title: check.check.replace(/[-_]+/g, ' '), parent: checksNode, status }, iso(made.made_at) ?? firstAt, 'Not started');
      if (check.at) changes.push({ task: `check:${version}:${check.check}`, at: iso(check.at), kind: 'status', status });
    }
  }
  if (comments.length) {
    add({ id: commentsNode, title: 'Comments', parent: root, status: 'Done' }, iso(comments[0].at), 'Done');
    for (const comment of comments) add({ id: `comment:${comment.id}`, title: String(comment.words ?? ''), parent: commentsNode, status: 'Done' }, iso(comment.at), 'Done');
  }
  return {
    tasks, shows: native?.shows ?? [], facts: native?.facts ?? [], fact_kinds: native?.fact_kinds ?? [],
    statuses: statuses.map(item => ({ name: item.name, mark: item.mark, tone: item.tone ?? null, counts_as_done: item.counts_as_done === true, closed: item.closed === true, place: Number(item.place) })),
    changes: changes.filter(item => item.at).sort((a, b) => a.at.localeCompare(b.at)),
  };
}

/**
 * The look the player's pages wear, as one stylesheet of Screen Look variables (tools/screen-look): the piece owner's worn look
 * when the owner's database keeps one (a things row of kind screen_look whose facts are the worn look's store answer, {worn,
 * looks}: what wornLook reads), else the look every Trillion page wears (PAGE_LOOK). No look is named here: a client's look
 * is DATA on the client's own row. Read once per server start.
 */
export const OWNER_LOOK_SQL = "select facts from things where kind = 'screen_look' order by coalesce((facts->>'changed_at')::timestamptz, now()) desc limit 1";
export async function lookOfOwner(database, ask) {
  const { PAGE_LOOK, wornLook } = await import('../../screen-look/read-data/page-look.mjs');
  const { lookVariablesCss, lookFontFacesCss } = await import('../../screen-look/read-data/look-document-css.js');
  let chosen = PAGE_LOOK;
  try { const [row] = await ask(database, OWNER_LOOK_SQL, []); if (row?.facts) chosen = wornLook(row.facts); } catch { /* no owner look: the Trillion look */ }
  return `${lookVariablesCss(chosen.palette)}\n:root{color-scheme:${chosen.scheme}}\n${lookFontFacesCss(chosen.palette)}`;
}

export async function startPlayer({ database, piece, ref = 'main', cache, port = 0, budgetBytes = null, filesCaller, filesRun = null, feedbackDatabase = null, personHeader = null, passCheck = null, runsDatabase = null, clientAccess = null, faces = null }, reads) {
  clientAccess = clientAccessFor(clientAccess, database);
  if (clientAccess && (typeof passCheck !== 'function' || personHeader !== null)) refuse('Client access requires the signed pass checker, without a person header.');
  if (clientAccess) await (reads?.readHead ?? readHead)({ database, piece, ref });
  mkdirSync(cache, { recursive: true });
  // A head's own folder (its edit, its parent edit, links to its grade tables) is made again by its next load, so none is kept
  // across a start; the heavy files (segments, sounds, joined previews) stay under the budget below.
  rmSync(join(cache, 'heads'), { recursive: true, force: true });
  // One Files stream for each read label: the first head of a piece opens it, every later head of that piece names its new
  // recordings to it, so a head no longer pays to start a stream (2 to 9 s) and one piece never reads under another's label.
  const streams = new Map();
  const streamOf = (identities, label, run = null) => {
    const opened = (streams.get(label) ?? Promise.resolve(null)).catch(() => null).then(async have => {
      if (have && (have.alive?.() ?? true)) { have.admit?.(identities); return have; }
      return (reads?.startStream ?? startStream)(identities, label, run);
    });
    streams.set(label, opened);
    return opened.then(open => ({ address: open.address, admit: more => open.admit?.(more), stop() {}, shared: true }));
  };
  // A real player reads small files through its stream and this computer's identity cache; a test hands in its own readers.
  const readers = { readHead, preparePreview, ...(reads === undefined ? { readSmallFromStream, identityCache: identityCacheOfThisComputer() } : reads), faces, startStream: streamOf };
  // Heads load one at a time: a home view asks for every piece at once, and each load may render segments.
  let turn = Promise.resolve();
  const inTurn = work => { const run = turn.then(work); turn = run.catch(() => {}); return run; };
  // The started piece of a run's review reads under the run's own label ({label, run} from runReadLabel); every other piece under its own.
  const callerOf = of => (filesRun && of === piece ? filesRun : labelOfPiece(of, filesCaller));
  // `moved` is a head the move's own read already found ({prefetched: its row, known: what the shown version's file map held}).
  const loadOne = (of, name, version = null, moved = null) => inTurn(() => loadTracked(of, { database, piece: of, ref: version ?? name, cache: cacheOfPiece({ piece, cache }, of), filesCaller: callerOf(of), ...(moved ?? {}) }, readers));
  let loading = 0;
  const lineFiles = () => new Set([...lines.values()].flatMap(line => line.state?.used ?? []));
  /** Load a head, touch what it plays from, and, when nothing else is loading, bring its piece's cache back inside its budget. */
  async function loadTracked(of, request, readers) {
    // Prove ownership before creating or evicting any sibling cache. Reuse that exact head for this load.
    if (clientAccess) {
      const head = await readers.readHead({ database: request.database, piece: request.piece, ref: request.ref });
      readers = { ...readers, readHead: async () => head };
    }
    const folder = request.cache;
    mkdirSync(folder, { recursive: true });
    // Making room comes first. When it cannot (the files pages are playing are over the budget by themselves), a new head,
    // which would write more into the cache, is refused, and the reason is what the caller reads back.
    if (budgetBytes !== null && loading === 0) {
      const room = evictToBudget({ folder, budgetBytes, protect: lineFiles() });
      if (!room.met) {
        throw new Error(`The preview cache ${folder} holds ${(room.after / 1e6).toFixed(1)} MB that open pages are playing, over its ${(budgetBytes / 1e6).toFixed(0)} MB budget, so a new head is refused. Close a page or raise the budget (scratch-roots work_place.caches).`);
      }
    }
    loading += 1;
    // The files of the head just loaded are kept too: no line holds it yet when the eviction below runs.
    let loaded = [];
    try {
      const state = await loadHead(request, readers);
      loaded = state.used;
      touchPlayed(state.used);
      return state;
    } finally {
      loading -= 1;
      if (loading === 0 && budgetBytes !== null) {
        const kept = new Set([...lineFiles(), ...loaded]);
        const result = evictToBudget({ folder, budgetBytes, protect: kept });
        if (result.evicted.length) process.stderr.write(`cache ${(result.before / 1e6).toFixed(1)} MB over ${(budgetBytes / 1e6).toFixed(0)} MB: removed ${result.evicted.length} least recently played files, now ${(result.after / 1e6).toFixed(1)} MB\n`);
      }
    }
  }
  const page = readFileSync(join(HERE, 'player.html'));
  // The same page as a module for a pane that mounts it (the workspace's review screen), so that pane plays with this server's page.
  const pageScript = pageModule(page);
  // One line for each piece and ref the pages ask for: its state, the pages watching it, and the move being made (one at a time;
  // a move asked for while one runs is made after it). A load that failed is kept as failed until a ref of its piece moves or
  // RETRY_FAILED_MS pass (a lead may release a read allowance meanwhile, which no row change announces).
  const lines = new Map();
  const RETRY_FAILED_MS = 5 * 60 * 1000;
  const lineOf = (of, name) => {
    const key = `${of} ${name}`;
    if (!lines.has(key)) lines.set(key, { piece: of, ref: name, state: null, loading: null, failed: null, watchers: new Set(), working: null, again: null });
    return lines.get(key);
  };
  const PIECE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  const pieceOf = url => {
    const named = url.searchParams.get('piece') || piece;
    if (!PIECE_NAME.test(named)) refuse(`${JSON.stringify(named.slice(0, 80))} is not a piece name.`);
    return named;
  };
  const refOf = url => url.searchParams.get('ref') || (pieceOf(url) === piece ? ref : 'main');
  // A version's other segments, its sound and its flat file are made once the page has its first picture (the piece handler), which
  // is made first and alone; a watched version whose page asks for no picture is finished after FIRST_ASK_MS, and one no page watches
  // at once. A page's ask can wait behind the browser's few connections to one server, so the wait is longer than any such queue.
  // Its flat file is noted for the home tiles, and its times are written to the error stream (one JSON line) for whoever measures it.
  const FIRST_ASK_MS = 5000;
  // A version is finished, noted and written once, by whichever ask comes first (the first piece, or the moment after its load).
  const finishing = new WeakSet();
  const finishLater = (of, state, waitMs) => {
    const go = () => !finishing.has(state) && finishing.add(state) && state.finish().then(done => {
      notePreviewOf(cacheOfPiece({ piece, cache }, of), done.head, done.preview);
      touchPlayed(done.used);
      process.stderr.write(`${JSON.stringify({ finished: { piece: of, head: done.head, at: new Date().toISOString(), prepared: done.plan.prepared } })}\n`);
    }, error => process.stderr.write(`${of} ${state.head} was not finished: ${error.message}\n`));
    if (waitMs > 0) setTimeout(go, waitMs).unref(); else go();
  };
  // The head event carries the head's plan, so a page asks for its first piece the moment it hears it, with no read of plan.json between.
  const landed = line => ({ piece: line.piece, ref: line.state.plan.ref, head: line.state.head, generation: line.state.plan.generation, parent: line.state.plan.parent, operations: line.state.plan.operations, prepared: line.state.plan.prepared, timing_ms: line.state.plan.timing_ms, plan: line.state.plan, at: new Date().toISOString() });
  const tellAll = (watchers, event, data) => { for (const response of watchers) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  const tell = (line, event, data) => tellAll(line.watchers, event, data);

  /** The state of a piece's ref, made the first time it is asked for. */
  async function stateOf(of, name) {
    const line = lineOf(of, name);
    if (line.failed && Date.now() < line.failed.until) throw line.failed.error;
    if (!line.state) {
      line.loading ??= loadOne(of, name).then(next => { line.state = next; finishLater(of, next, line.watchers.size ? FIRST_ASK_MS : 0); return next; }, error => { line.failed = { error, until: Date.now() + RETRY_FAILED_MS }; throw error; }).finally(() => { line.loading = null; });
      await line.loading;
    }
    return line.state;
  }

  /** Move a piece's ref to the head it is at now (or the version named, with its row when the move's read found it), once at a time. */
  async function follow(of, name, version, prefetched = null) {
    const line = lineOf(of, name);
    line.failed = null;
    await stateOf(of, name);
    if (line.working) { line.again = version ?? null; return line.working; }
    line.working = (async () => {
      try {
        // The row was read against the version then shown; a line that moved since reads its head again.
        const moved = prefetched && line.state.known?.id === prefetched.shown ? { prefetched, known: line.state.known } : null;
        const next = await loadOne(of, name, version, moved);
        if (next.head === line.state.head) { next.stop(); return { moved: false, ref: name, head: line.state.head }; }
        const old = line.state;
        line.state = next;
        tell(line, 'head', landed(line));
        finishLater(of, next, line.watchers.size ? FIRST_ASK_MS : 0);
        old.stop();
        return { moved: true, ref: name, head: next.head };
      } finally {
        line.working = null;
        if (line.again !== null) { const queued = line.again; line.again = null; follow(of, name, queued).catch(() => {}); }
      }
    })();
    return line.working;
  }

  // A served file by its id, from the lines of the pieces given (every line when `pieces` is null).
  const fileFor = (id, pieces = null) => {
    for (const line of lines.values()) if ((pieces === null || pieces.has(line.piece)) && line.state?.files.has(id)) return line.state.files.get(id);
    return null;
  };
  const first = await stateOf(piece, ref);

  // Hear each ref move as the owner's trigger records it (NOTIFY row_changes, payload the row's position), so an open page swaps
  // within moments with no workflow hop and no polling. A real run listens by default; a test hands in `listen` and `ask`. The
  // second argument holds only a test's readers: a computer's own settings (its face map) are options, because any value there
  // means "a test" and turns the listener off (Dec 15 2026: the review service, started with --faces, never heard a ref move).
  const hearing = reads === undefined ? { listen: listenForRows, ask: askDatabase } : { listen: reads.listen, ask: reads.ask };
  const ask = hearing.ask ?? askDatabase;
  const exporters = new Map();
  const exporterOf = of => {
    if (!exporters.has(of)) exporters.set(of, reads?.exporter ?? workflowExporter({ database, piece: of }));
    return exporters.get(of);
  };
  let heard = 0;
  const OUT_OF_ORDER_WINDOW = 64;
  // What a page can choose to play and what the home view shows. Each is read once and kept until a ref moves, which is the only
  // thing that changes the lines. A version's ancestry never changes, but a kept final can arrive later, so its list with
  // deliverables is kept briefly by head. Opening choices does not render a video or read media from Files.
  let piecesRead = null;
  const homeWatchers = new Set();
  const readPieces = () => (piecesRead ??= ask(database, PIECES_SQL, [EDIT_PATH]).then(piecesOfRows).catch(error => { piecesRead = null; throw error; }));
  const linesRead = new Map();
  const readLines = of => {
    if (!linesRead.has(of)) linesRead.set(of, ask(database, "select h.ref, h.head, v.generation, v.note->>'editorial_version' as label from ref_heads h join versions v on v.id = h.head and v.thing = h.thing where h.thing = $1 order by (h.ref = 'main') desc, h.ref", [`project_folder:${of}`]).catch(error => { linesRead.delete(of); throw error; }));
    return linesRead.get(of);
  };
  const versionsOfHead = new Map();
  const VERSION_CHOICES_KEPT_MS = 15000;
  const readLineVersions = (of, head) => {
    const key = `${of} ${head}`;
    const kept = versionsOfHead.get(key);
    if (!kept || kept.until < Date.now()) {
      const entry = { until: Date.now() + VERSION_CHOICES_KEPT_MS, answer: null };
      entry.answer = ask(database, VERSION_CHOICES_SQL, [`project_folder:${of}`, head]).catch(error => { if (versionsOfHead.get(key) === entry) versionsOfHead.delete(key); throw error; });
      versionsOfHead.set(key, entry);
      if (versionsOfHead.size > 64) versionsOfHead.delete(versionsOfHead.keys().next().value);
    }
    return versionsOfHead.get(key).answer;
  };
  /** Refs of these pieces moved or were made: their lines and the home list are read again on the next ask, and every open page is told. */
  const linesChanged = pieces => {
    piecesRead = null;
    tellAll(homeWatchers, 'pieces', { at: new Date().toISOString() });
    for (const of of pieces) linesRead.delete(of);
    for (const line of lines.values()) if (pieces.includes(line.piece)) { line.failed = null; tell(line, 'choices', { at: new Date().toISOString() }); }
  };
  /** Every open line is read once: what moved while nothing was listening is found now. */
  const catchUp = async () => {
    linesChanged([...new Set([...lines.values()].map(line => line.piece))]);
    const top = Number((await hearing.ask(database, 'select coalesce(max(position), 0) as top from row_changes', []))[0]?.top ?? 0);
    heard = Math.max(heard, top);
    await Promise.all([...lines.values()].map(line => follow(line.piece, line.ref, null).catch(() => {})));
  };
  /** A change was recorded: the refs of every piece that moved in it are followed. Rows commit out of order, so a short window
   *  before the last position is read again; a ref whose head did not change moves nothing. */
  // The same read finds the head each open line moved to (head.mjs readMovedHeads), so a move is one round trip to the database.
  const changed = async position => {
    const shown = [...lines.values()].filter(line => line.state).map(line => ({ thing: `project_folder:${line.piece}`, ref: line.ref, shown: line.state.head }));
    const noticed = Date.now();
    const { moved: rows, heads } = await readMovedHeads({ database, after: Math.max(0, Math.min(heard, position) - OUT_OF_ORDER_WINDOW), lines: shown }, hearing.ask);
    if (heads.length) process.stderr.write(`${JSON.stringify({ heard: { position, at: new Date(noticed).toISOString(), read_ms: Date.now() - noticed, heads: heads.map(row => row.id) } })}\n`);
    heard = Math.max(heard, position, ...rows.map(row => Number(row.position)));
    const moved = rows.map(row => ({ piece: /^ref:project_folder:([^#]+)#/.exec(row.source ?? '')?.[1], ref: row.ref })).filter(row => row.piece);
    if (moved.length > 0) linesChanged([...new Set(moved.map(row => row.piece))]);
    const open = [...new Set(moved.map(row => `${row.piece} ${row.ref}`))].filter(key => lines.has(key)).map(key => lines.get(key));
    await Promise.all(open.map(line => {
      const head = heads.find(row => row.thing === `project_folder:${line.piece}` && row.ref === line.ref);
      // A line with a head shown and none in the read is at that head already; a line still loading reads its head itself.
      if (head) return follow(line.piece, line.ref, head.id, { ...head, shown: shown.find(item => item.thing === head.thing && item.ref === head.ref).shown });
      return line.state ? null : follow(line.piece, line.ref, null);
    }));
  };
  const listener = hearing.listen
    ? hearing.listen({ database, onOpen: catchUp, onNotify: changed, onTrouble: error => process.stderr.write(`${error.message}\n`) })
    : null;
  // A request a front door on this computer passes on also comes from the loopback, so one it forwarded (X-Forwarded-For) is not this computer's own.
  const thisComputer = request => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress) && request.headers['x-forwarded-for'] === undefined;
  const progressRead = new Map();
  const readMaking = (key, of, keepMs, read) => {
    let entry = progressRead.get(key);
    if (!entry || entry.until < Date.now()) {
      entry = { piece: of, until: Date.now() + keepMs, answer: null };
      entry.answer = read().catch(error => { if (progressRead.get(key) === entry) progressRead.delete(key); throw error; });
      progressRead.set(key, entry);
    }
    return entry.answer;
  };
  // Both views include piece-wide comments, so a confirmed save changes every cached version of that piece.
  const commentsChanged = of => {
    for (const [key, entry] of progressRead) if (entry.piece === of) progressRead.delete(key);
  };
  const stills = new Map();
  const PROGRESS_KEPT_MS = 60 * 1000;
  const STAGES_KEPT_MS = 15 * 1000;
  let look = null;
  const json = (response, status, value) => { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value)); };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    try {
      const signedIn = passCheck ? await passCheck(request.headers.authorization) : null;
      if (passCheck && !signedIn) { json(response, 401, { error: 'Sign in to see these videos.' }); return; }
      // Signed in, but nothing here is shared with this person: a refusal, never a request to sign in again.
      if (signedIn?.granted === false) { json(response, 403, { error: NOT_SHARED }); return; }
      // A grant scoped to one subject's pieces (grantsChecker) reaches those pieces and the page that plays them, nothing else.
      const scope = typeof signedIn?.piecesWhoseSubject === 'string'
        ? new Set((await readPieces()).filter(item => item.subject === signedIn.piecesWhoseSubject).map(item => item.piece)) : null;
      if (scope && !scopedMayReach(url, scope, pieceOf)) { json(response, 403, { error: NOT_SHARED }); return; }
      if (clientAccess && (!Array.isArray(signedIn.teams) || !signedIn.teams.includes(clientAccess.team))) {
        json(response, 403, { error: 'This account cannot review this client\'s work.' }); return;
      }
      if (clientAccess && (!Number.isFinite(signedIn.expiresAt) || signedIn.expiresAt <= Date.now())) {
        json(response, 401, { error: 'Sign in again to see these videos.' }); return;
      }
      if (clientAccess && ['/events', '/home-events'].includes(url.pathname)) {
        // A long-lived event stream cannot outlive the signed membership that admitted it.
        const expiry = setTimeout(() => response.end(), Math.min(signedIn.expiresAt - Date.now(), 2147483647));
        expiry.unref();
        response.on('close', () => clearTimeout(expiry));
      }
      if (url.pathname === '/') {
        // One page: at the bare address it is the home view (every piece at once); naming a piece or a ref plays it.
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(page);
      } else if (url.pathname === '/page.mjs') {
        response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(pageScript);
      } else if (url.pathname === '/prompt') {
        // The same page in its prompt view: big words to read on camera (a teleprompter mirrored from a phone), for the owner only.
        if (clientAccess) { response.writeHead(404); response.end(); return; }
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(page);
      } else if (url.pathname === '/prompts.json') {
        if (clientAccess) { response.writeHead(404); response.end(); return; }
        json(response, 200, { prompts: promptsOf(await ask(database, PROMPTS_SQL, [])) });
      } else if (url.pathname === '/prompts/recorded' && request.method === 'POST') {
        // Only a signed-in person marks a prompt recorded, and the mark names them.
        const person = signedIn ? signedIn.person : (personHeader ? request.headers[personHeader.toLowerCase()] : null);
        if (clientAccess || !person) { response.writeHead(clientAccess ? 404 : 401); response.end(); return; }
        let body = '';
        for await (const chunk of request) { body += chunk; if (body.length > 1000) { json(response, 413, { error: 'The body is {id}.' }); return; } }
        let id;
        try { ({ id } = JSON.parse(body)); } catch { json(response, 400, { error: 'The body is JSON: {id}.' }); return; }
        if (typeof id !== 'string' || !/^thing:[a-z0-9_:.-]+$/i.test(id)) { json(response, 400, { error: 'id is the prompt\'s thing id.' }); return; }
        const kept = (await (reads?.write ?? writeDatabase)(database, PROMPT_RECORDED_SQL, [id, person]))[0];
        if (!kept) { json(response, 409, { error: 'That prompt is not waiting to be recorded.' }); return; }
        json(response, 200, { id: kept.id, recorded_at: kept.recorded_at });
      } else if (url.pathname === '/script-lines.json' || url.pathname === '/script-line') {
        if (typeof clientAccess !== 'undefined' && clientAccess) { response.writeHead(404); response.end(); return; }
        const person = signedIn?.person ?? (personHeader && request.headers[personHeader.toLowerCase()]);
        if (!person) { response.writeHead(401); response.end(); return; }
        if (url.pathname === '/script-lines.json') {
          json(response, 200, { prompts: await ask(database, `select s.id, s.title, s.changed_at::text as revision, s.facts->'lines' as segments,
          s.facts->>'idea' as idea, i.title as topic, i.facts->>'pillar' as pillar,
          coalesce(s.facts->>'structure',i.facts->>'structure',s.facts->>'template',i.facts->>'hook_template') as structure,
          coalesce(s.facts->>'teaching',i.facts->>'teaching',i.facts->>'core_idea',i.facts->>'buyer_question') as teaching,
          s.facts->>'made_in_run' as run, s.facts->>'about' as about, s.facts->>'review_state' as review
        from things s left join things i on i.id=s.facts->>'idea' and i.kind='content_idea'
        where s.kind='script' and s.state in ('draft','working') and not s.facts?'recorded'
          and jsonb_typeof(s.facts->'lines')='array'
        order by s.made_at desc, s.id limit 200`, []) });
          return;
        }
        if (request.method !== 'POST' || request.headers['content-type']?.split(';')[0] !== 'application/json') {
          response.writeHead(415); response.end(); return;
        }
        let raw = '';
        request.setEncoding('utf8');
        for await (const chunk of request) {
          raw += chunk;
          if (raw.length > 24000) { response.writeHead(413); response.end(); return; }
        }
        let input;
        try { input = JSON.parse(raw); } catch {}
        const { id, index, line, revision, text, color, label, pause, delivery, parent = '' } = input ?? {};
        if (!Number.isSafeInteger(index) || index < 0 || ![id,line,revision,text,label,color,delivery,parent].every(v=>typeof v==='string')
          || parent.length>180 || !line || !text.trim() || text.length>12000 || label.length>120 || delivery.length>100 || !/^#[a-f0-9]{6}$/i.test(color)
          || !Number.isFinite(pause) || pause<0 || pause>120 || !Number.isFinite(Date.parse(revision))) {
          json(response,400,{error:'Check the line and pause length.'}); return;
        }
        const saved = await (reads?.write ?? writeDatabase)(database,`update things set facts=jsonb_set(facts,array['lines',$2::text],
          (facts->'lines'->($2::int)) || $3::jsonb || jsonb_build_object('edited_by',$4::text,'edited_at',now())),
          changed_at=clock_timestamp()
        where id=$1 and kind='script' and state in ('working','draft') and not facts?'recorded'
          and changed_at=$5::timestamptz and facts->'lines'->($2::int)->>'id'=$6
          and ($7::text='' or ($7::text<>$6 and exists (select 1 from jsonb_array_elements(facts->'lines') with ordinality x(node,n)
            where n<=$2::int and node->>'id'=$7::text)))
        returning changed_at::text as revision, facts->'lines'->($2::int) as segment`,
          [id,String(index),JSON.stringify({text,color,label,pause_seconds:pause,delivery,parent:parent||null}),person,revision,line,parent]);
        json(response,saved.length ? 200 : 409,saved[0] ?? {error:'This script changed. Reload before editing.'});
      } else if (url.pathname === '/access.json') {
        // Reach this point only through the same admission as the player. A
        // client binding or a grant scoped to one subject's pieces never serves the owner's recording script.
        if (!signedIn) { json(response, 401, { access_refs: [] }); return; }
        json(response, 200, { access_refs: typeof clientAccess === 'undefined' || clientAccess || scope ? ['video.review'] : ['video.review', 'video.prompt'] });
      } else if (url.pathname === '/home.json') {
        const pieces = await readPieces();
        json(response, 200, { pieces: scope ? pieces.filter(item => scope.has(item.piece)) : pieces });
      } else if (url.pathname === '/home-events') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        response.write(': open\n\n');
        homeWatchers.add(response);
        request.on('close', () => homeWatchers.delete(response));
      } else if (url.pathname === '/plan.json') {
        json(response, 200, (await stateOf(pieceOf(url), refOf(url))).plan);
      } else if (url.pathname === '/versions.json') {
        // What a person can choose to play: every line (ref) of the piece, and the versions of the line the page is on
        // (a ref name, or a version id whose own history is listed), newest first.
        const of = pieceOf(url);
        const refs = await readLines(of);
        const shown = refOf(url);
        const head = /^1f:[0-9a-f]{64}$/.test(shown) ? shown : refs.find(line => line.ref === shown)?.head ?? null;
        json(response, 200, { piece: of, refs, line: shown, versions: head === null ? [] : await readLineVersions(of, head) });
      } else if (url.pathname === '/export' && request.method === 'POST') {
        // Export is the accept workflow, started for a piece that is done and the version the page shows; this server renders nothing.
        if (!thisComputer(request)) { response.writeHead(403); response.end(); return; }
        const of = pieceOf(url);
        if ((await readPieces()).find(item => item.piece === of)?.stage !== 'done') { json(response, 409, { error: `${of} is not approved; only an approved piece is exported.` }); return; }
        json(response, 200, await exporterOf(of).start({ database, piece: of, ref: refOf(url) }));
      } else if (url.pathname === '/export.json') {
        const run = url.searchParams.get('run') ?? '';
        if (!/^[0-9]+-[0-9]+-[A-Za-z0-9_.-]+$/.test(run)) { json(response, 400, { error: 'run is the id of an export run' }); return; }
        json(response, 200, await exporterOf(pieceOf(url)).status(run));
      } else if (url.pathname === '/events') {
        const of = pieceOf(url), name = refOf(url);
        const line = lineOf(of, name);
        await stateOf(of, name);
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        response.write(`event: head\ndata: ${JSON.stringify(landed(line))}\n\n`);
        line.watchers.add(response);
        request.on('close', () => line.watchers.delete(response));
      } else if (url.pathname === '/head' && request.method === 'POST') {
        if (!thisComputer(request)) { response.writeHead(403); response.end(); return; }
        let body = '';
        for await (const chunk of request) body += chunk;
        let asked = {};
        try { asked = body ? JSON.parse(body) : {}; } catch { json(response, 400, { error: 'The body is JSON: {"ref": "main", "head": "1f:..."} or nothing.' }); return; }
        json(response, 200, await follow(pieceOf(url), asked.ref ?? refOf(url), asked.head ?? null));
      } else if (url.pathname === '/feedback' && request.method === 'POST') {
        // Comments are on only when the server was started with the database that keeps them and the header that names the person.
        if (!feedbackDatabase || !(personHeader || passCheck)) { response.writeHead(404); response.end(); return; }
        let body = '';
        for await (const chunk of request) { body += chunk; if (body.length > FEEDBACK_WORDS_MOST * 8) { json(response, 413, { error: 'A comment is too long.' }); return; } }
        let asked;
        try { asked = JSON.parse(body); } catch { json(response, 400, { error: 'The body is JSON: {client_id, piece, ref, version, seconds, words}.' }); return; }
        try {
          const person = signedIn ? signedIn.person : request.headers[personHeader.toLowerCase()];
          const row = feedbackRow(asked, { person, host: request.headers['x-forwarded-host'] ?? request.headers.host ?? '', clientAccess });
          if (scope && !scope.has(asked.piece)) { json(response, 403, { error: NOT_SHARED }); return; }
          if (clientAccess && !(await ask(database, VERSION_SQL, [`project_folder:${asked.piece}`, asked.version])).length) {
            json(response, 404, { error: 'This version is not part of this client\'s work.' }); return;
          }
          const kept = (await (reads?.write ?? writeDatabase)(feedbackDatabase, FEEDBACK_SQL, row.params))[0];
          if (kept?.matches === false) { json(response, 409, { error: 'This comment id already belongs to different words, a different moment, or another person.' }); return; }
          if (kept?.id !== row.id || kept?.matches !== true) { json(response, 502, { error: `${feedbackDatabase} did not confirm this exact comment.` }); return; }
          commentsChanged(asked.piece);
          json(response, 200, { id: kept.id, kept_at: kept.kept_at });
        } catch (error) { json(response, error.status ?? 500, { error: error.message }); }
      } else if (url.pathname === '/progress.json') {
        // Where the version on the screen is in its making; read once a minute at most for each version (checks land without a ref move).
        const of = pieceOf(url), version = url.searchParams.get('version') ?? '';
        if (!IDENTITY.test(version)) { json(response, 400, { error: 'version is the version on the screen, 1f: and 64 hex digits.' }); return; }
        const key = `${of} ${version}`;
        json(response, 200, await readMaking(key, of, PROGRESS_KEPT_MS,
          () => progressOf({ database, runsDatabase, feedbackDatabase, piece: of, version, clientAccess }, ask)));
      } else if (url.pathname === '/stages.json') {
        // The piece's making as task-page data (stagesOf); the task page asks again every few seconds, so one read is kept briefly.
        const of = pieceOf(url), version = url.searchParams.get('version') ?? '';
        if (!IDENTITY.test(version)) { json(response, 400, { error: 'version is the version on the screen, 1f: and 64 hex digits.' }); return; }
        const key = `stages ${of} ${version}`;
        json(response, 200, await readMaking(key, of, STAGES_KEPT_MS,
          () => stagesOf({ database, runsDatabase, feedbackDatabase, piece: of, version, clientAccess }, ask)));
      } else if (url.pathname === '/look.css') {
        // The look the pages wear: the piece owner's own worn look when its database keeps one, else the Trillion look (lookOfOwner).
        look ??= lookOfOwner(database, ask);
        response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(await look);
      } else if (url.pathname === '/stages.js' || url.pathname === '/stages.css') {
        // The task page's Now and History, bundled for this page (do-work/build-stages-view.mjs); the files are kept in pages/.
        sendFile(request, response, join(HERE, '..', 'pages', url.pathname.slice(1)));
      } else if (url.pathname === '/feedback.json') {
        json(response, 200, { on: Boolean(feedbackDatabase && (personHeader || passCheck)) });
      } else if (url.pathname === '/final.mp4') {
        // A done piece's final, read from Files by byte range under the piece's own label; nothing is rendered or copied.
        const of = pieceOf(url);
        const namedFinal = url.searchParams.get('final');
        if (namedFinal !== null && !IDENTITY.test(namedFinal)) { json(response, 400, { error: 'final is a kept deliverable identity, 1f: and 64 hex digits.' }); return; }
        let final = (await readPieces()).find(item => item.piece === of)?.final;
        if (namedFinal !== null && namedFinal !== final) {
          const held = (await ask(database, FINAL_OF_PIECE_SQL, [`project_folder:${of}`, namedFinal]))[0];
          final = held?.identity === namedFinal ? namedFinal : null;
        }
        if (!final) { response.writeHead(404, { 'Cache-Control': 'no-store' }); response.end(); return; }
        const caller = callerOf(of);
        const stream = await streamOf([final], caller.label ?? caller, caller.run ?? null);
        await relayRange(request, response, stream.address(final), { immutable: !clientAccess && namedFinal === final });
      } else if (url.pathname === '/tile.mp4') {
        // A home tile plays only a preview already made for the head; it never renders and never reads Files.
        const of = pieceOf(url), head = url.searchParams.get('head');
        if (clientAccess && !(await ask(database, VERSION_SQL, [`project_folder:${of}`, head])).length) {
          json(response, 404, { error: 'This version is not part of this client\'s work.' }); return;
        }
        const kept = keptPreviewOf(cacheOfPiece({ piece, cache }, of), head);
        if (!kept) { response.writeHead(404, { 'Cache-Control': 'no-store' }); response.end(); return; }
        touchPlayed([kept]);
        sendFile(request, response, kept);
      } else if (url.pathname === '/still.jpg') {
        // A tile with no preview of its head shows this still instead (stillOfVersion), made once per version, one at a time.
        const of = pieceOf(url), head = url.searchParams.get('head') ?? '';
        if (!IDENTITY.test(head)) { json(response, 400, { error: 'head is the version on the tile, 1f: and 64 hex digits.' }); return; }
        if (clientAccess && !(await ask(database, VERSION_SQL, [`project_folder:${of}`, head])).length) {
          json(response, 404, { error: 'This version is not part of this client\'s work.' }); return;
        }
        const key = `${of} ${head}`;
        if (!stills.has(key)) stills.set(key, inTurn(() => stillOfVersion({ database, piece: of, ref: head, cache: cacheOfPiece({ piece, cache }, of), filesCaller: callerOf(of) }, readers)).catch(error => { stills.delete(key); throw error; }));
        sendFile(request, response, await stills.get(key));
      } else if (url.pathname === '/preview.mp4') {
        const shown = await (await stateOf(pieceOf(url), refOf(url))).finish();
        touchPlayed([shown.preview]);
        sendFile(request, response, shown.preview);
      } else if (url.pathname === '/piece.mp4' || url.pathname === '/sound.mp4') {
        // What the page plays: one segment's picture (by its key) or the sound of the head it names, as a fragment for its
        // MediaSource, made now when the cache does not hold it. Only the line's own head is served: a page asking for a head the
        // line has moved past is answered 409 and follows the newer head its events bring.
        const of = pieceOf(url);
        const shown = await stateOf(of, refOf(url));
        if (url.searchParams.get('head') !== shown.head) { json(response, 409, { error: `${url.searchParams.get('head')} is not the head of this line; it is ${shown.head}.` }); return; }
        const at = /^\d+$/.test(url.searchParams.get('at') ?? '') ? Number(url.searchParams.get('at')) : null;
        const asked = Date.now();
        // A piece answers the segment frame its fragment starts at (X-Piece-Frame: 0 for the whole segment, the slice's first frame
        // else); a sound asked `quiet=1` says when it is the silence standing in for a sound still being made (X-Sound-Quiet).
        const answer = url.pathname === '/sound.mp4' ? { ...(await shown.sound(url.searchParams.get('quiet') === '1')), frame: 0 } : await shown.piece(url.searchParams.get('key') ?? '', at);
        // The rest of the version is made once the page has its first picture; a sound answered first (it is kept, or silence
        // stands in) never starts it, or the rest would be rendering while the picture the page waits on is made (Dec 16 2026: a
        // sound answered in 91 ms started a 24.4 s segment beside a 3 s slice, and the slice took 5.4 s instead of about 1).
        if (url.pathname === '/piece.mp4') finishLater(of, shown, 0);
        touchPlayed([answer.file]);
        response.setHeader('X-Piece-Frame', String(answer.frame));
        if (answer.slice) { response.setHeader('X-Piece-Slice', '1'); response.setHeader('X-Piece-Frames', String(answer.frames)); }
        if (answer.quiet) response.setHeader('X-Sound-Quiet', '1');
        // How long each piece took to answer, one JSON line for whoever measures the player.
        process.stderr.write(`${JSON.stringify({ served: { piece: of, head: shown.head, what: url.pathname.slice(1), key: url.searchParams.get('key'), at, slice: answer.slice ?? false, quiet: answer.quiet ?? false, ms: Date.now() - asked } })}\n`);
        sendFile(request, response, answer.file);
      } else if (/^\/m\/[0-9a-f]{8}-\d+$/.test(url.pathname) && fileFor(url.pathname.slice(3), scope)) {
        sendFile(request, response, fileFor(url.pathname.slice(3), scope));
      } else {
        response.writeHead(404);
        response.end();
      }
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      json(response, error.status ?? 500, { error: error.message });
    }
  });
  server.on('close', () => { listener?.stop(); for (const opened of streams.values()) opened.then(open => open?.stop(), () => {}); });
  return new Promise(done => server.listen(port, '127.0.0.1', () => done({ server, url: `http://127.0.0.1:${server.address().port}/`, state: first, follow: (name, version) => follow(piece, name, version) })));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Map();
  for (let at = 2; at < process.argv.length; at += 2) args.set(process.argv[at].replace(/^--/, ''), process.argv[at + 1]);
  try {
    for (const name of ['piece', 'database', 'cache']) if (!args.get(name)) refuse('usage: play-an-edit.mjs --piece PIECE --database DB --cache DIR [--ref main|VERSION_ID] [--port N] [--budget-mb N] [--serve false [--checks-out DIR]] [--files-run RUN_FOLDER] [--feedback-database DB (--pass-keys URL [--pass-issuer I --pass-audience A] [--pass-admit EMAILS] | --person-header NAME)] [--client-access FILE] [--faces FILE] [--runs-database DB]');
    const serve = args.get('serve') ?? 'true';
    const filesCaller = args.get('files-caller');
    for (const label of String(filesCaller ?? '').split(',').map(item => item.trim()).filter(Boolean)) {
      if (!label.startsWith(`${readLabel('')}`) || !/^[A-Za-z0-9][A-Za-z0-9._-]*(:[a-z0-9][a-z0-9-]*)?$/.test(label.slice(readLabel('').length))) refuse(`${label} is not a Files read label of a piece (play-an-edit-from-its-recipe:PIECE or a released successor PIECE:NAME).`);
    }
    if (!['true', 'false'].includes(serve)) refuse('--serve is true (the player, the default) or false (make the version\'s preview, answer its file and stop).');
    // A workflow run's step reads under its run's own label whether or not it names --files-run (files-road.mjs runFolderOfThisStep).
    const filesRun = args.get('files-run') ?? runFolderOfThisStep() ?? undefined;
    if (filesRun !== undefined && filesCaller !== undefined) refuse('--files-run RUN_FOLDER replaces --files-caller: the run\'s piece reads under the run\'s own label, also when a run\'s step starts the player.');
    if (serve === 'false') {
      const checksOut = args.get('checks-out');
      const caller = filesRun !== undefined ? runReadLabel(resolve(filesRun)) : labelOfPiece(args.get('piece'), filesCaller);
      const made = await previewOfVersion({ database: args.get('database'), piece: args.get('piece'), ref: args.get('ref') ?? 'main', cache: resolve(args.get('cache')), filesCaller: caller, checksOut });
      process.stdout.write(`${JSON.stringify({ result: made })}\n`);
      process.exit(0);
    }
    const budget = args.get('budget-mb');
    if (budget !== undefined && !(Number(budget) >= 0)) refuse('--budget-mb is a number of megabytes, 0 or more.');
    const database = args.get('database'), piece = args.get('piece');
    const ref = args.get('ref') ?? 'main', cache = resolve(args.get('cache'));
    const feedbackDatabase = args.get('feedback-database') ?? null, personHeader = args.get('person-header') ?? null;
    if (feedbackDatabase !== null && !/^[a-z0-9_]+$/.test(feedbackDatabase)) refuse('--feedback-database is the held name of the database whose seeds table keeps the comments.');
    const grantsPath = args.get('pass-grants');
    let checkGrants = null;
    if (args.has('pass-grants')) {
      if (!grantsPath || ['pass-keys', 'pass-issuer', 'pass-audience', 'pass-admit', 'person-header', 'client-access'].some(key => args.has(key))) {
        refuse('--pass-grants needs a file and cannot be combined with another access policy.');
      }
      checkGrants = grantsChecker(JSON.parse(readFileSync(grantsPath, 'utf8')), database, passChecker);
    }
    const passKeys = args.get('pass-keys') ?? null;
    if (passKeys !== null && !/^https:\/\/[^\s]+$/.test(passKeys)) refuse('--pass-keys is the https address of the sign-in\'s public key list (its /api/auth/jwks).');
    if (personHeader !== null && passKeys !== null) refuse('--person-header and --pass-keys are two ways to name the person; give one.');
    // Without a signed-in person the comment icon stays off (POST /feedback answers 404); the database is then only read, for the
    // full view's comment pins.
    if (personHeader !== null && !/^[A-Za-z0-9-]+$/.test(personHeader)) refuse('--person-header is the name of the header the front door sets after sign-in.');
    const runsDatabase = args.get('runs-database') ?? null;
    if (runsDatabase !== null && !/^[a-z0-9_]+$/.test(runsDatabase)) refuse('--runs-database is the held name of the database whose wf_runs table keeps the workflow runs.');
    const admit = args.get('pass-admit') ?? null;
    const admitList = admit === null ? null : admit.split(',');
    if (admitList !== null && (passKeys === null || admitList.some(address => !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(address)))) {
      refuse('--pass-admit is the comma-separated email addresses a pass must name (proven), with --pass-keys.');
    }
    const accessFile = args.get('client-access') ?? null;
    const clientAccess = clientAccessFor(accessFile === null ? null : JSON.parse(readFileSync(accessFile, 'utf8')), database);
    if (accessFile !== null && (!clientAccess || !passKeys || !args.get('pass-issuer') || !args.get('pass-audience'))) {
      refuse('--client-access needs a client/database/team JSON file and --pass-keys, --pass-issuer and --pass-audience.');
    }
    const passCheck = checkGrants ?? (passKeys === null ? null : passChecker({ keys: passKeys, issuer: args.get('pass-issuer') ?? null, audience: args.get('pass-audience') ?? null, admit: admitList, teamClaim: clientAccess?.team_claim ?? null }));
    // --faces FILE: this computer's face map, {"<face file a recipe names>": "<open-licence face file drawn instead>"}, for faces
    // it may not hold (a Mac system face on a Linux server); each face drawn instead must be on this computer.
    const facesFile = args.get('faces') ?? null;
    const faces = facesFile === null ? null : JSON.parse(readFileSync(facesFile, 'utf8'));
    if (faces !== null && (typeof faces !== 'object' || Array.isArray(faces) || Object.values(faces).some(file => typeof file !== 'string' || !existsSync(file)))) {
      refuse('--faces is a JSON file of {"<face a recipe names>": "<face file on this computer>"}, each drawn-instead file present.');
    }
    const { url, state, server } = await startPlayer({ database, piece, ref, cache, port: Number(args.get('port') ?? 0), budgetBytes: budget === undefined ? null : Number(budget) * 1e6, filesCaller, filesRun: filesRun === undefined ? null : runReadLabel(resolve(filesRun)), feedbackDatabase, personHeader, passCheck, runsDatabase, clientAccess, faces });
    if (ref === 'main' && cache.endsWith(`/${piece}/preview-cache`)) {
      const registration = join(cache, 'player.json');
      const pending = `${registration}.${process.pid}`;
      try {
        writeFileSync(pending, JSON.stringify({ url, piece: state.plan.piece, database }));
        renameSync(pending, registration);
      } catch (error) {
        rmSync(pending, { force: true });
        server.close();
        throw error;
      }
    }
    process.stdout.write(`${JSON.stringify({ result: { url, piece: state.plan.piece, ref: state.plan.ref, head: state.head, generation: state.plan.generation, segments: state.plan.segments.length, seconds: Math.round(state.plan.seconds * 1000) / 1000, prepared: state.plan.prepared, local_only: state.plan.local_only, caption_proxies_made: state.captionProxiesMade, timing_ms: state.plan.timing_ms } })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify(answerOfError(error))}\n`);
    process.exit(1);
  }
}

