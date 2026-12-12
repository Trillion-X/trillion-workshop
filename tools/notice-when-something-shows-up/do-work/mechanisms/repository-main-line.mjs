#!/usr/bin/env node
/**
 * tools/notice-when-something-shows-up/do-work/mechanisms/repository-main-line.mjs
 *
 * Purpose
 *   One waiting mechanism: wait for a repository's main line to move, and say what
 *   the move did to the code in flattened words a formula can test. Any repository on
 *   a host whose compare API answers (GitHub today), with the repository, the branch,
 *   the park folder names and the thresholds all DATA in the waiter row.
 *
 * Non-negotiable invariants
 *   - It names no repository, no tool and no workflow. The row says which repository and
 *     branch; the kinds a workflow reads come from the row's thresholds, not from code.
 *   - Cost is DATA. A move becomes a fact only when a kind holds (a park folder took
 *     code in or out, or enough lines or files were removed). A move with no kind holding
 *     is read, its head kept, and told to nobody, so no AI run wakes for a small edit.
 *   - One fact per read covers the whole range from the last head kept to the new head.
 *     Its event key is the new head, so telling it again after a restart is one fact.
 *   - The kept state is one head commit id. A refused tell leaves the head where it was,
 *     so the same range is told again. A range that no longer exists (a force push) is
 *     not told; the head is reset to the new main line and the reset is reported as detail.
 *   - Public repositories need no credential. A private GitHub repository opts in
 *     to the credential the wake was given. It goes only to the GitHub API.
 *   - A private repository with no API credential is read over git: when the waiter was
 *     given a credential and use_github_credential is not true, the credential is a list of
 *     Git logins (a read-only deploy key, the shape add-a-tool-to-a-project's git-access.ts
 *     reads), main is fetched into a bare repository in the waiter's own folder, and the move
 *     is read with git diff between the kept head and the new head. The summary, the kinds,
 *     the fact and its event key are the compare path's; one key, no API token. The logins
 *     live only in this process and go only to the repositories they name.
 *   - Only this path starts git. The noticer's card declares git as named by input
 *     (invoke.programs_named_by_input), so a run has git only when its wake's input names it:
 *     a wake whose waiters include one that reads over git sets "programs": {"git": {}} beside
 *     "waiters", and every other wake names none, so a computer without git still runs it.
 *     Without the name the waiter is refused in words that say so (GIT_NOT_NAMED).
 *
 * Settings (mechanism_settings)
 *   repository              "owner/name", or the repository's https address (required)
 *   where                   the name the fact is told under, no secret (default: repository)
 *   api_base                the host's API root (default https://api.github.com)
 *   branch                  the main line (default "main")
 *   park_folders            folder names that mark code parked for a later home, glob-like with a
 *                           leading or trailing `*` (default ["from-*"]). A removed file under one
 *                           of them counts as parked; a renamed file into one counts as parked too.
 *   removed_lines_at_least  removed lines (deletions of removed files plus deletions of changed files) that
 *                           make a removal worth a kind (default 40)
 *   removed_files_at_least  removed files that make a removal worth a kind (default 2)
 *   park_at_least           parked files that make a park worth a kind (default 1)
 *   look_again_seconds      how long between reads (default 300)
 *   use_github_credential   read the mounted credential as a GitHub API token for a private repository (default false)
 *   git_address             where the git path fetches from (default https://github.com/<repository>.git; it must
 *                           be the address one of the Git logins names, or a local path, which needs none)
 *   watched_paths           file paths and folder prefixes (trailing slash) that make a move worth telling
 *
 * Kinds (the fact's `kinds`, JSON text, only when a kind holds)
 *   "old-code-parked"   a park folder took code in (renamed into it) or lost code under it (removed under it)
 *   "old-code-removed"  lines or files were removed past the thresholds above
 *   "watched-path-changed"   a watched path changed, or the comparison omitted paths
 *
 * Fact fields (detail): where, place ("main"), change ("moved"), at (the head's commit time),
 *   key (the new head commit id), before (JSON {"base": "<kept head>"}), after (JSON with the counts and
 *   the old -> new paths, cut to fit one field and marked `cut` when it was), kinds.
 *
 * Limits
 *   The compare API lists at most 300 files and 250 commits. A read past that is told with
 *   `truncated: true`; its counts are then lower bounds and the kinds still hold.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { readGivenCredential } from "./given-credential.mjs";
import { gitEnv, runGit, withGitAccess } from "../../../add-a-tool-to-a-project/read-data/git-access.ts";

export const MECHANISM_REF = "package::notice-when-something-shows-up::mechanism::repository-main-line";
export const FIELD_BYTES = 1000;
const FILES_PER_COMPARE = 300;

export function describeMechanism() {
  return {
    mechanism_ref: MECHANISM_REF,
    detail_fields: ["where", "place", "change", "at", "key", "before", "after", "kinds"],
    conditions: ["became-reachable"],
    // What a waiter row of this leaf tells when it names no emitted_record (emit-arrival-fact.mjs resolveMechanism): the
    // eight fields every source tells at where::something-changed, so workflow:route-each-row-change and the fact wakes
    // that hear {where} take a main-line move as they take any other change.
    emitted_record: {
      change_kind: "something-changed",
      address_label: "where::something-changed",
      path_labels: ["current-item", "something-changed"],
      payload_fields: ["where", "place", "change", "at", "key", "before", "after", "kinds"],
    },
  };
}

const whole = (value, fallback) => (Number.isInteger(Number(value)) && Number(value) >= 0 ? Number(value) : fallback);

export function readSettings(settings = {}) {
  const repository = typeof settings.repository === "string" ? settings.repository.trim().replace(/^https:\/\/[^/]+\//, "").replace(/\.git$/, "") : "";
  if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) throw new Error("repository must be owner/name");
  const apiBase = typeof settings.api_base === "string" && settings.api_base ? settings.api_base.replace(/\/+$/, "") : "https://api.github.com";
  const useCredential = settings.use_github_credential === true;
  if (useCredential && (apiBase !== "https://api.github.com" || !/^[\w.-]+\/[\w.-]+$/.test(repository))) {
    throw new Error("A GitHub credential needs the official GitHub API and a repository name.");
  }
  const watchedPaths = settings.watched_paths ?? [];
  if (!Array.isArray(watchedPaths) || watchedPaths.some(path =>
    typeof path !== "string" || !path || path.endsWith("//") ||
    path.replace(/\/$/, "").split("/").some(part => !part || part === "." || part === ".."))) {
    throw new Error("watched_paths needs repository-relative paths or folder prefixes ending in a slash.");
  }
  const gitAddress = typeof settings.git_address === "string" && settings.git_address.trim()
    ? settings.git_address.trim() : `https://github.com/${repository}.git`;
  return {
    repository,
    git_address: gitAddress,
    where: typeof settings.where === "string" && settings.where.trim() ? settings.where.trim() : repository,
    api_base: apiBase,
    use_github_credential: useCredential,
    watched_paths: watchedPaths,
    branch: typeof settings.branch === "string" && settings.branch ? settings.branch : "main",
    park_folders: Array.isArray(settings.park_folders) ? settings.park_folders.map(String) : ["from-*"],
    removed_lines_at_least: whole(settings.removed_lines_at_least, 40),
    removed_files_at_least: whole(settings.removed_files_at_least, 2),
    park_at_least: whole(settings.park_at_least, 1),
    look_again_ms: (Number(settings.look_again_seconds) > 0 ? Number(settings.look_again_seconds) : 300) * 1000,
    replay: settings.replay && typeof settings.replay.from === "string" && typeof settings.replay.to === "string" ? { from: settings.replay.from, to: settings.replay.to } : null,
  };
}

/** Whether one path segment matches a park folder glob (`from-*`, `*-old`, or exact). */
export function isParkSegment(segment, patterns) {
  return patterns.some((pattern) => {
    if (pattern.startsWith("*") && pattern.endsWith("*")) return segment.includes(pattern.slice(1, -1));
    if (pattern.endsWith("*")) return segment.startsWith(pattern.slice(0, -1));
    if (pattern.startsWith("*")) return segment.endsWith(pattern.slice(1));
    return segment === pattern;
  });
}

/** Whether a path has a park folder anywhere above its file name. */
export function underPark(path, patterns) {
  const folders = String(path).split("/").slice(0, -1);
  return folders.some((segment) => isParkSegment(segment, patterns));
}

/** Text of at most FIELD_BYTES bytes, with `cut: true` when it had to be shortened. */
export function fitField(value) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) <= FIELD_BYTES) return { text, cut: false };
  let list = [...(value.moves ?? [])];
  let removed = [...(value.removed ?? [])];
  for (;;) {
    const candidate = { ...value, moves: list, removed, cut: true };
    const next = JSON.stringify(candidate);
    if (Buffer.byteLength(next) <= FIELD_BYTES) return { text: next, cut: true };
    if (removed.length) removed = removed.slice(0, -1);
    else if (list.length) list = list.slice(0, -1);
    else return { text: JSON.stringify({ counts: value.counts, cut: true }).slice(0, FIELD_BYTES), cut: true };
  }
}

/** Read a compare answer into the flattened counts, paths and kinds. Pure: no network. */
export function summarize(compare, own) {
  const files = Array.isArray(compare.files) ? compare.files : [];
  const counts = { files: files.length, removed_files: 0, renamed_files: 0, added_files: 0, modified_files: 0, removed_lines: 0, parked_files: 0, commits: whole(compare.total_commits, 0) };
  const moves = [];
  const removed = [];
  for (const file of files) {
    const status = file.status;
    const deletions = whole(file.deletions, 0);
    if (status === "removed") {
      counts.removed_files += 1;
      counts.removed_lines += deletions;
      removed.push(file.filename);
      if (underPark(file.filename, own.park_folders)) counts.parked_files += 1;
    } else if (status === "renamed") {
      counts.renamed_files += 1;
      counts.removed_lines += deletions;
      moves.push({ old: file.previous_filename, new: file.filename });
      if (underPark(file.filename, own.park_folders)) counts.parked_files += 1;
    } else if (status === "added") counts.added_files += 1;
    else if (status === "modified" || status === "changed") {
      counts.modified_files += 1;
      counts.removed_lines += deletions;
    }
  }
  const truncated = !Array.isArray(compare.files) || files.length >= FILES_PER_COMPARE;
  const kinds = [];
  if (counts.parked_files >= own.park_at_least) kinds.push("old-code-parked");
  if (counts.removed_lines >= own.removed_lines_at_least || counts.removed_files >= own.removed_files_at_least) kinds.push("old-code-removed");
  const watches = (file) => typeof file === "string" && own.watched_paths.some(path =>
    path.endsWith("/") ? file.startsWith(path) : file === path);
  if (own.watched_paths.length && (truncated || files.some(file => watches(file.filename) || watches(file.previous_filename)))) {
    kinds.push("watched-path-changed");
  }
  return { counts: { ...counts, truncated }, moves, removed, kinds };
}

async function readJson(url, fetchImpl, credential) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "notice-when-something-shows-up" };
  if (credential) headers.authorization = `Bearer ${credential}`;
  const response = await fetchImpl(url, { headers, ...(credential ? { redirect: "error" } : {}) });
  if (!response.ok) {
    const error = new Error(`${url} answered ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

/** Watch the main line: read the head, then each move since the kept head, and tell each move that holds a kind.
 *  Handlers: onTransition, signal, state ({head}), keepState, and for tests: fetch, now. */
/** Tell one move (base to head, from the compare answer) when a kind holds; the same transition the live read tells. */
async function tellMove(own, handlers, base, head, answer, one) {
  const fitted = fitField({ counts: one.counts, moves: one.moves, removed: one.removed.slice(0, 50) });
  const commit = answer.commits?.at(-1) ?? null;
  return handlers.onTransition({
    condition: "became-reachable",
    observed_identity: { where: own.where, place: own.branch },
    event_key: `${own.where}:${own.branch}:${head}`,
    state: { head },
    detail: {
      where: own.where,
      place: own.branch,
      change: "moved",
      at: commit?.commit?.committer?.date ?? new Date(handlers.now?.() ?? Date.now()).toISOString(),
      key: head,
      before: JSON.stringify({ base }),
      after: fitted.text,
      kinds: JSON.stringify(one.kinds),
    },
  });
}

/** A replay (the row's `replay: {from, to}`): read the one move from one commit to another, tell it when a kind holds,
 *  and return. Its fact is keyed by the `to` commit, so a restart tells the same fact again and the engine admits it once. */
async function replayOnce(own, handlers, readMove) {
  const { from, to } = own.replay;
  const answer = await readMove(from, to);
  const one = summarize(answer, own);
  if (one.kinds.length) await tellMove(own, handlers, from, to, answer, one);
}

/** The words a waiter is refused with when the credential it was given is no list of Git logins. */
export const NOT_GIT_LOGINS = "The credential this waiter was given is not a list of Git logins, so the main line cannot be read over git. " +
  "Give the vault name of a list of Git logins (each {repo, ssh: {endpoint, private_key, host_key}} or {repo, username, password}) " +
  "that names this repository, or set use_github_credential: true and give a GitHub API token instead.";

/** The words a waiter that reads over git is refused with when its run has no git: its wake's input did not name it. */
export const GIT_NOT_NAMED = "This waiter reads the main line over git, and this run has no git. The noticer's card declares git as " +
  "named by input: give the wake's input \"programs\": {\"git\": {}} beside its waiters, on a computer that has git; or set " +
  "use_github_credential: true and give a GitHub API token instead.";

/** One git command in the bare repository, with the Git logins bound to this call alone; its stdout as text. */
function git(bare, args) {
  const done = runGit(["-C", bare, ...args], { env: gitEnv(), encoding: "utf8", maxBuffer: 1 << 26 });
  if (done.error) throw done.error;
  if (done.status !== 0) {
    throw new Error(`git ${args[0]} answered ${done.status}: ${String(done.stderr).trim().split("\n").at(-1) ?? ""}`);
  }
  return done.stdout;
}

/** The move from `base` to `head` as the compare answer's shape: files (filename, status, deletions, previous_filename),
 *  total_commits and the head's commit time. A base the bare repository does not hold (a rewritten main) is told with no
 *  file list, which summarize() reads as truncated, so a watched path still holds. */
export function gitCompare(bare, base, head) {
  const holds = runGit(["-C", bare, "cat-file", "-e", `${base}^{commit}`], { env: gitEnv() }).status === 0;
  const when = git(bare, ["log", "-1", "--format=%cI", head]).trim();
  const commits = [{ commit: { committer: { date: when } } }];
  if (!holds) return { files: undefined, total_commits: 0, commits, base_missing: true };
  const names = git(bare, ["diff", "-M", "--name-status", "-z", base, head]).split("\0");
  const files = [];
  for (let i = 0; i < names.length - 1;) {
    const code = names[i++];
    if (code.startsWith("R")) {
      files.push({ status: "renamed", previous_filename: names[i++], filename: names[i++], deletions: 0 });
    } else {
      const status = code === "A" || code.startsWith("C") ? "added" : code === "D" ? "removed" : "modified";
      files.push({ status, filename: names[i++], deletions: 0 });
    }
  }
  const counts = git(bare, ["diff", "-M", "--numstat", "-z", base, head]).split("\0");
  const deleted = new Map();
  for (let i = 0; i < counts.length - 1;) {
    const [, removed, path] = counts[i++].split("\t");
    const name = path === "" ? (i++, counts[i++]) : path;
    deleted.set(name, Number(removed) || 0);
  }
  for (const file of files) file.deletions = deleted.get(file.filename) ?? 0;
  const total = Number(git(bare, ["rev-list", "--count", `${base}..${head}`]).trim()) || 0;
  return { files, total_commits: total, commits };
}

/** Read the main line over git: fetch the branch into a bare repository in the waiter's own folder and answer its head. */
function gitReader(own, handlers, logins) {
  if (!handlers.folder) throw new Error("Reading the main line over git needs the waiter's own folder; this carrier keeps none.");
  if (runGit(["--version"], { env: gitEnv() }).error?.code === "ENOENT") {
    throw Object.assign(new Error(GIT_NOT_NAMED), { reason: "git-not-named" });
  }
  const bare = join(handlers.folder, "main-line.git");
  mkdirSync(bare, { recursive: true });
  const bound = (work) => withGitAccess(logins, work);
  // Always init: asking whether it is a repository would find an enclosing one and fetch into that instead. Init again
  // on a bare repository changes nothing.
  bound(() => git(bare, ["init", "--bare", "-q"]));
  const ref = `refs/remotes/main-line/${own.branch}`;
  return {
    head: () => bound(() => {
      git(bare, ["fetch", "-q", "--no-tags", "--force", own.git_address, `+refs/heads/${own.branch}:${ref}`]);
      return git(bare, ["rev-parse", ref]).trim();
    }),
    compare: (base, head) => bound(() => gitCompare(bare, base, head)),
  };
}

/** The Git logins the waiter was given, checked by their one owner; refused in words that name what to change. */
function gitLogins(handlers) {
  const value = readGivenCredential(handlers, 4);
  try {
    withGitAccess(value, () => null);
  } catch {
    throw Object.assign(new Error(NOT_GIT_LOGINS), { reason: "not-git-logins" });
  }
  return value;
}

export async function watchForTransitions(settings, handlers) {
  const own = readSettings(settings);
  const signal = handlers.signal;
  const keepState = handlers.keepState ?? (async () => {});
  const fetchImpl = handlers.fetch ?? fetch;
  const credential = own.use_github_credential ? readGivenCredential(handlers, 4) : null;
  if (own.use_github_credential && !credential) throw new Error("The GitHub credential is empty.");
  const read = (url) => readJson(url, fetchImpl, credential);
  // Given a credential but no API token: a private repository read over git with its Git logins.
  const overGit = !own.use_github_credential && (handlers.credentialFd != null || handlers.credentialMounted === true)
    ? gitReader(own, handlers, gitLogins(handlers)) : null;
  const headUrl = `${own.api_base}/repos/${own.repository}/commits/${encodeURIComponent(own.branch)}`;
  const readHead = overGit ? async () => overGit.head() : async () => (await read(headUrl)).sha;
  const readMove = overGit ? async (base, head) => overGit.compare(base, head)
    : (base, head) => read(`${own.api_base}/repos/${own.repository}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);
  // A replay reads its one move the way every move of this waiter is read. Over git it fetches the branch first, so both
  // commits are in the bare repository. Dec 9 2026, 11:27 PM CST (dec8-a12): a replay of a private repository read with
  // Git logins asked the compare API instead, which answered 404, and the missed commits were never told.
  if (own.replay) {
    if (overGit) await readHead();
    return replayOnce(own, handlers, readMove);
  }
  let state = handlers.state?.head ? handlers.state : null;
  try {
    while (!signal?.aborted) {
      const head = await readHead();
      if (state === null) {
        state = { head };
        await keepState(state);
      } else if (head !== state.head) {
        const base = state.head;
        let answer = null;
        try {
          answer = await readMove(base, head);
        } catch (error) {
          if (own.watched_paths.length) throw error;
          if (error.status !== 404 && error.status !== 422) throw error;
        }
        if (answer === null) {
          state = { head };
          await keepState(state);
        } else {
          const one = summarize(answer, own);
          if (one.kinds.length) {
            const told = await tellMove(own, handlers, base, head, answer, one);
            if (told !== false) {
              state = { head };
              await keepState(state);
            }
          } else {
            state = { head };
            await keepState(state);
          }
        }
      }
      if (signal?.aborted) return;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, own.look_again_ms);
        signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
  } finally {
    if (state) await keepState(state).catch(() => {});
  }
}
