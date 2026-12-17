#!/usr/bin/env node
// tools/check-where-work-is-kept/do-work/check-where-work-is-kept.mjs
//
// What an AI keeps goes into the person's Trillion lists, never onto disk. This judges one tool call before it runs:
// it finds every path the call would write (a Write or Edit's file_path; in a Bash command each redirect target and
// what every command in do-work/commands-that-write.json writes by argument), places
// each one, and passes or refuses the call. A refusal names, for each refused path, the list to keep it in and the
// exact row that keeps it there, as the person's own row.
//
// Where a write may go is the caller's DATA (the rules), never this file's:
//
//   { source_repositories: ["owner/name", ...],   a checkout whose origin names one of these holds source
//     source_checkouts: [{ path, name }],         a checkout with no origin, named by its folder, holds source too
//     source_checkouts_from: { file, list, path_field, under? },   the same rows read from a declaration the person
//                                                 keeps: `list` is the dotted key of its rows in `file`, `path_field`
//                                                 each row's folder (joined to `under`, default ~, unless it starts
//                                                 there); only folders that are checkouts count
//     scratch_homes_from: { file, list, path_field, scratch_field, under? },   the scratch folders of work places that are
//                                                 not repositories, read from a declaration the person keeps: each row
//                                                 of `list` names its folder in `path_field` and the scratch folder
//                                                 inside it in `scratch_field` (a dotted key); a write there passes
//     scratch: ".git/scratch",                    the one place under a checkout's .git an AI may write
//     new_files_refused: [{ why, pattern, except?, list? }],   a NEW file in a checkout whose path matches is refused
//     list_copies: [{ folder, list }],            folders the list-copy sync writes; an AI writing there is refused
//     list_copy_sync: "regular expression",       a Bash command matching it is the sync itself and passes whole
//     refused_places: [{ place, why, list? }],    places outside every declared checkout that are refused
//     lists: { "<list id>": { type, id_prefix?, value } },   how a record of each list is written
//     default_list: "<list id>",
//     classifier?: { rubric | rubrics_file + rubric_id, providers?, remember_file?, passes?, timeout_seconds,
//                    pass_answers: [...], lists_by_answer?: { answer: list id }, most_paths? },
//     says?: "the sentence a refusal ends with" }
//
// A path is placed in this order: under /dev it writes nothing kept and is not judged; in a checkout whose origin is
// a declared source repository it passes when tracked, when it is the checkout's scratch, or when it is new, not
// ignored and matches no `new_files_refused` row; in a `list_copies` folder it is refused naming that list; in a
// `refused_places` place (the longest matching place wins) it is refused naming its list. Any other path (and any
// path a command names with a variable this file cannot read) is unplaced: the classifier model is asked, through
// tools/ask-a-small-model-for-a-verdict (`ask`), with a timeout. A model that fails, times out or is not configured
// passes the path with a warning: a broken model never blocks all work.
//
//   node check-where-work-is-kept.mjs --root FOLDER [--file-path PATH] [--command COMMAND] --rules-json RULES
//   node check-where-work-is-kept.mjs --root FOLDER --input-on-stdin < { rules, call: { tool_name, tool_input } }
//
// The first is what tools/check-every-tool-call's listed guard runs (it fills {tool_input.file_path} and
// {tool_input.command}): exit 0 passes in silence, 2 refuses with the plain words on stderr, 1 passes with a warning
// on stderr (a model that failed, rules that could not be read). The second is the Workshop tool: { result } on the
// last line, a refusal being a result like any other.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ASK = join(HERE, '..', '..', 'ask-a-small-model-for-a-verdict', 'do-work', 'ask-a-small-model.mjs');

// ---------------------------------------------------------------------------------------------------------------
// Reading a shell command: heredoc bodies left out, then words, operators and redirects, quotes taken off.

function withoutHeredocBodies(command) {
  const lines = String(command).split('\n');
  const kept = [];
  let waiting = [];
  for (const line of lines) {
    if (waiting.length) {
      const { word, tabs } = waiting[0];
      if ((tabs ? line.replace(/^\t+/, '') : line) === word) waiting.shift();
      continue;
    }
    kept.push(line);
    for (const match of line.matchAll(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g)) waiting.push({ word: match[3], tabs: match[1] === '-' });
  }
  return kept.join('\n');
}

// [{ kind: 'word', text, dynamic } | { kind: 'op', text } | { kind: 'redirect', text }]. `dynamic` marks a word whose
// value this file cannot know: a variable other than HOME, TMPDIR or PWD, or a command substitution.
export function tokens(command) {
  const source = withoutHeredocBodies(command);
  const out = [];
  let at = 0;
  let word = null;
  const finish = () => { if (word !== null) out.push({ kind: 'word', text: word.text, dynamic: word.dynamic }); word = null; };
  const add = (piece, dynamic = false) => { word ??= { text: '', dynamic: false }; word.text += piece; word.dynamic ||= dynamic; };
  const substitution = (start) => { // $( ... ) with nesting; returns the index after it
    let depth = 0;
    for (let i = start; i < source.length; i += 1) {
      if (source[i] === '(') depth += 1;
      else if (source[i] === ')' && (depth -= 1) === 0) return i + 1;
    }
    return source.length;
  };
  const variable = (start) => { // $NAME or ${NAME...}: [text, end, known]
    const braced = source[start + 1] === '{';
    const match = braced ? /^\$\{([A-Za-z_][A-Za-z0-9_]*)[^}]*\}/.exec(source.slice(start)) : /^\$([A-Za-z_][A-Za-z0-9_]*|[0-9#?@*$!-])/.exec(source.slice(start));
    if (!match) return ['$', start + 1, true];
    return [match[0], start + match[0].length, ['HOME', 'TMPDIR', 'PWD'].includes(match[1]) && (!braced || match[0] === `\${${match[1]}}`)];
  };
  while (at < source.length) {
    const ch = source[at];
    if (ch === '\\' && at + 1 < source.length) {
      if (source[at + 1] !== '\n') add(source[at + 1]);
      at += 2;
    } else if (ch === "'") {
      const end = source.indexOf("'", at + 1);
      add(source.slice(at + 1, end < 0 ? source.length : end));
      at = end < 0 ? source.length : end + 1;
    } else if (ch === '"') {
      let i = at + 1;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\\' && i + 1 < source.length) { add(source[i + 1]); i += 2; } else if (source[i] === '$' && source[i + 1] === '(') {
          const end = substitution(i + 1); add(source.slice(i, end), true); i = end;
        } else if (source[i] === '$') { const [piece, end, known] = variable(i); add(piece, !known); i = end; } else if (source[i] === '`') {
          const end = source.indexOf('`', i + 1); add(source.slice(i, end < 0 ? source.length : end + 1), true); i = end < 0 ? source.length : end + 1;
        } else { add(source[i]); i += 1; }
      }
      word ??= { text: '', dynamic: false };
      at = i + 1;
    } else if (ch === '$' && source[at + 1] === '(') {
      const end = substitution(at + 1); add(source.slice(at, end), true); at = end;
    } else if (ch === '$') {
      const [piece, end, known] = variable(at); add(piece, !known); at = end;
    } else if (ch === '`') {
      const end = source.indexOf('`', at + 1); add(source.slice(at, end < 0 ? source.length : end + 1), true); at = end < 0 ? source.length : end + 1;
    } else if (ch === '#' && word === null) {
      const end = source.indexOf('\n', at); at = end < 0 ? source.length : end;
    } else if (/\s/.test(ch)) {
      finish();
      if (ch === '\n') out.push({ kind: 'op', text: '\n' });
      at += 1;
    } else {
      const rest = source.slice(at);
      const redirect = /^(?:[0-9]*>&[0-9-]*|[0-9]*<&[0-9-]*|&>>?|[0-9]*>>?\|?|[0-9]*<<<?-?|[0-9]*<>?)/.exec(rest);
      const fd = word !== null && !word.dynamic && /^[0-9]+$/.test(word.text) && /^[<>]/.test(rest);
      if (redirect) {
        const prefix = fd ? word.text : '';
        if (fd) word = null; else finish();
        out.push({ kind: 'redirect', text: prefix + redirect[0] });
        at += redirect[0].length;
      } else if (/^(\|\||&&|;;|[|;&()])/.test(rest)) {
        const op = /^(\|\||&&|;;|[|;&()])/.exec(rest)[0];
        finish();
        out.push({ kind: 'op', text: op });
        at += op.length;
      } else { add(ch); at += 1; }
    }
  }
  finish();
  return out;
}

// [{ words: [token], redirects: [{ op, target }], piped_from }]: the simple commands of a command line, in order.
function simpleCommands(command) {
  const list = [];
  let current = { words: [], redirects: [], separator: null };
  const all = tokens(command);
  for (let i = 0; i < all.length; i += 1) {
    const one = all[i];
    if (one.kind === 'op') {
      if (current.words.length || current.redirects.length) list.push(current);
      current = { words: [], redirects: [], separator: one.text };
    } else if (one.kind === 'redirect') {
      const target = all[i + 1]?.kind === 'word' && !/&/.test(one.text.replace(/^&>/, '')) && !/<</.test(one.text) ? all[(i += 1)] : null;
      if (one.text.startsWith('<<') || /^[0-9]*<</.test(one.text)) { if (all[i + 1]?.kind === 'word') i += 1; continue; }
      current.redirects.push({ op: one.text, target });
    } else current.words.push(one);
  }
  if (current.words.length || current.redirects.length) list.push(current);
  return list;
}

// How each command says where it writes: do-work/commands-that-write.json, one row per command, read once. No command
// has a branch here: a command that writes and has no row is a missing row.
const COMMANDS = JSON.parse(readFileSync(join(HERE, 'commands-that-write.json'), 'utf8'));
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

// One command's arguments read against its row: { present: Set of options given, values: { option: [token] },
// operands: [token] }. A short option may be one letter of a cluster (-xzf); the first letter that takes a value ends
// the cluster, its value attached (-ofile) or the next word. A long option takes its value as --name=value or the
// next word. `--` ends the options.
function readArguments(args, withValue) {
  const present = new Set();
  const values = {};
  const operands = [];
  const keep = (option, token) => { present.add(option); if (token) (values[option] ??= []).push(token); };
  let options = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const word = arg.text;
    if (!options || word === '-' || !word.startsWith('-') || arg.dynamic) { operands.push(arg); continue; }
    if (word === '--') { options = false; continue; }
    if (word.startsWith('--')) {
      const at = word.indexOf('=');
      const option = at < 0 ? word : word.slice(0, at);
      if (at >= 0) keep(option, { ...arg, text: word.slice(at + 1) });
      else if (withValue.includes(option)) keep(option, args[(i += 1)]);
      else keep(option);
      continue;
    }
    for (let c = 1; c < word.length; c += 1) {
      const option = `-${word[c]}`;
      if (!withValue.includes(option)) { keep(option); continue; }
      keep(option, c < word.length - 1 ? { ...arg, text: word.slice(c + 1) } : args[(i += 1)]);
      break;
    }
  }
  return { present, values, operands };
}

// The row for a command line's words, and the words after the command (and its subcommand): { row, args, globals } or
// null. `globals` holds the values of the options given before the subcommand (git -C DIR, --work-tree=DIR).
function rowFor(words) {
  const name = basename(words[0].text);
  for (const row of COMMANDS.commands) {
    if (!row.names.includes(name)) continue;
    if (!row.subcommand) return { row, args: words.slice(1), globals: {} };
    let i = 1;
    const globals = {};
    const withValue = row.global_options_with_value ?? [];
    while (i < words.length && words[i].text.startsWith('-')) {
      const word = words[i].text;
      const at = word.indexOf('=');
      if (word.startsWith('--') && at > 0) { (globals[word.slice(0, at)] ??= []).push({ ...words[i], text: word.slice(at + 1) }); i += 1; } else if (withValue.includes(word)) { if (words[i + 1]) (globals[word] ??= []).push(words[i + 1]); i += 2; } else i += 1;
    }
    if (row.subcommand.every((part, at) => words[i + at]?.text === part)) return { row, args: words.slice(i + row.subcommand.length), globals };
  }
  return null;
}

const fileName = (text, strip) => {
  const name = basename(String(text).split(/[?#]/)[0].replace(/\/+$/, ''));
  return strip && name.endsWith(strip) ? name.slice(0, -strip.length) : name;
};

// What one simple command writes: [{ word, how, cwd }] where word is a token ({ text, dynamic }) or a made one and cwd
// (a token or null) is where its relative path starts, when the command moves it.
function writesOf(simple) {
  const found = simple.redirects.filter((one) => one.target && /^(?:[0-9]*>|&>|[0-9]*<>)/.test(one.op))
    .map((one) => ({ word: one.target, how: `redirect ${one.op}`, cwd: null }));
  let words = simple.words.filter((one, at, all) => !(ASSIGNMENT.test(one.text) && all.slice(0, at).every((w) => ASSIGNMENT.test(w.text))));
  const skip = new RegExp(COMMANDS.wrappers.skip_words_matching);
  const wrapperOf = (word) => (word && Object.hasOwn(COMMANDS.wrappers.options_with_value, basename(word.text))
    ? COMMANDS.wrappers.options_with_value[basename(word.text)] : null);
  for (let wrapper = wrapperOf(words[0]); wrapper; wrapper = wrapperOf(words[0])) {
    words = words.slice(1);
    while (words.length && skip.test(words[0].text)) words = words.slice(wrapper.includes(words[0].text) ? 2 : 1);
  }
  if (!words.length) return found;
  const match = rowFor(words);
  if (!match) return found;
  const { row, globals } = match;
  const cwd = row.cwd_option ? globals[row.cwd_option]?.[0] ?? null : null;
  let args = match.args;
  if (row.bundled_first_word && /^[A-Za-z]+$/.test(args[0]?.text ?? '')) args = [{ ...args[0], text: `-${args[0].text}` }, ...args.slice(1)];
  const read = readArguments(args, row.options_with_value ?? []);
  const operands = read.operands;
  const elsewhere = (one) => row.local_only && !one.dynamic && /^[^/]*:/.test(one.text); // host:path names another computer
  const any = (names) => (names ?? []).some((name) => read.present.has(name));
  const first = (names) => (names ?? []).map((name) => read.values[name]?.[0]).find(Boolean);
  const how = [words[0].text, ...(row.subcommand ?? [])].map((part) => basename(part)).join(' ');
  for (const spec of row.writes) {
    if (spec.when && !any(spec.when)) continue;
    if (spec.unless && any(spec.unless)) continue;
    if (spec.min_operands !== undefined && operands.length < spec.min_operands) continue;
    if (spec.max_operands !== undefined && operands.length > spec.max_operands) continue;
    let made = [];
    if (spec.option) made = spec.option.flatMap((name) => read.values[name] ?? []);
    else if (spec.global_option) made = spec.global_option.flatMap((name) => globals[name] ?? []);
    else if (spec.key) made = operands.filter((one) => one.text.startsWith(`${spec.key}=`)).map((one) => ({ ...one, text: one.text.slice(spec.key.length + 1) }));
    else if (spec.operands === 'all') made = operands.slice(spec.skip_operands ?? 0);
    else if (spec.operands === 'last') made = operands.slice(-1);
    else if (Number.isInteger(spec.operands)) made = operands.slice(spec.operands, spec.operands + 1);
    else if (spec.operand_name !== undefined) made = operands.slice(spec.operand_name, spec.operand_name + 1).map((one) => ({ ...one, text: fileName(one.text, spec.strip_suffix) }));
    else if (spec.url_name) {
      const url = operands.find((one) => /^[a-z]+:\/\//i.test(one.text));
      made = [{ text: (url && fileName(url.text)) || 'index.html', dynamic: url?.dynamic ?? false }];
    } else if (spec.literal !== undefined) made = [{ text: spec.literal, dynamic: false }];
    const under = first(spec.under_option);
    for (const one of made) {
      if (!one || COMMANDS.not_a_path.includes(one.text) || elsewhere(one)) continue;
      let word = spec.append ? { ...one, text: `${one.text.replace(/\/$/, '')}${spec.append}` } : one;
      if (under && !isAbsolute(word.text) && !word.text.startsWith('~')) word = { text: `${under.text.replace(/\/$/, '')}/${word.text}`, dynamic: under.dynamic || word.dynamic };
      found.push({ word, how, cwd });
    }
  }
  return found;
}

// The bodies of the command substitutions a shell would run: $( ... ) (nested parentheses kept) and `...`, outside single
// quotes. A quoted argument that only mentions one ('... `cpio -p dir` ...') runs nothing.
function substitutions(source) {
  const found = [];
  let doubled = false; // inside "...", where a ' is only a letter and $( ) and ` ` still run
  for (let at = 0; at < source.length; at += 1) {
    const ch = source[at];
    if (ch === '\\') { at += 1; continue; }
    if (ch === '"') { doubled = !doubled; continue; }
    if (ch === "'" && !doubled) { const end = source.indexOf("'", at + 1); at = end < 0 ? source.length : end; continue; }
    if (ch === '`') { const end = source.indexOf('`', at + 1); found.push(source.slice(at + 1, end < 0 ? source.length : end)); at = end < 0 ? source.length : end; continue; }
    if (ch === '$' && source[at + 1] === '(') {
      let depth = 0;
      let end = at + 1;
      for (; end < source.length; end += 1) {
        if (source[end] === '(') depth += 1;
        else if (source[end] === ')' && (depth -= 1) === 0) break;
      }
      found.push(source.slice(at + 2, end));
      at = end;
    }
  }
  return found;
}

function expandKnown(textValue, home, cwd) {
  return textValue.replace(/^~(?=\/|$)/, home).replace(/\$\{?HOME\}?/g, home).replace(/\$\{?TMPDIR\}?/g, (process.env.TMPDIR || '/tmp').replace(/\/$/, ''))
    .replace(/\$\{?PWD\}?/g, cwd);
}

// [{ path, how, unreadable? }]: every path the call writes, made absolute against `cwd` (a `cd` earlier in the same
// command line moves it). A path naming a variable or command this file cannot read keeps its text, with unreadable.
export function writtenPaths(call, { cwd, home = homedir() } = {}) {
  const input = call?.tool_input ?? {};
  const tool = call?.tool_name ?? (input.command ? 'Bash' : 'Write');
  const absolute = (value) => normalize(resolve(cwd, expandKnown(value, home, cwd)));
  if (tool !== 'Bash') {
    const path = input.file_path ?? input.notebook_path ?? input.path;
    return typeof path === 'string' && path ? [{ path: absolute(path), how: tool }] : [];
  }
  const out = [];
  // What a command substitution runs writes too: `f=$(mktemp)` makes a file. Text in single quotes is not run.
  for (const inner of substitutions(withoutHeredocBodies(input.command ?? ''))) {
    out.push(...writtenPaths({ tool_name: 'Bash', tool_input: { command: inner } }, { cwd, home }));
  }
  let here = cwd;
  for (const simple of simpleCommands(input.command ?? '')) {
    const words = simple.words;
    if (words[0]?.text === 'cd' || words[0]?.text === 'pushd') {
      const to = words[1];
      if (to && !to.dynamic && to.text !== '-') here = normalize(resolve(here, expandKnown(to.text, home, here)));
      else if (!to) here = home;
      continue;
    }
    for (const { word, how, cwd: moved } of writesOf(simple)) {
      if (word.dynamic || moved?.dynamic) { out.push({ path: word.text, how, unreadable: true }); continue; }
      const start = moved ? normalize(resolve(here, expandKnown(moved.text, home, here))) : here;
      out.push({ path: normalize(resolve(start, expandKnown(word.text, home, start))), how });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Placing one path.

// A folder is a checkout only when its .git is a repository: a folder holding HEAD, or a worktree's `gitdir:` file. A
// stray folder named .git (Dec 4 2026: a test made .claude/.git/scratch inside ai-command-center) is not one, so it
// cannot hide the checkout around it.
function isRepository(dotGit) {
  try {
    if (statSync(dotGit).isDirectory()) return existsSync(join(dotGit, 'HEAD'));
    return readFileSync(dotGit, 'utf8').startsWith('gitdir:');
  } catch {
    return false;
  }
}

function checkoutOf(path) {
  let at = path;
  for (;;) {
    if (basename(at) !== '.git' && isRepository(join(at, '.git'))) return at;
    const up = dirname(at);
    if (up === at) return null;
    at = up;
  }
}

function originOf(checkout) {
  const origin = spawnSync('git', ['-C', checkout, 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  return origin.status === 0 ? origin.stdout.trim().replace(/\.git$/, '').replace(/\/$/, '') : '';
}

function declared(origin, rules) {
  const url = origin.toLowerCase();
  return (rules.source_repositories ?? []).find((name) => url.endsWith(`/${name.toLowerCase()}`) || url.endsWith(`:${name.toLowerCase()}`));
}

// A checkout with no origin that the rules name by its folder (`source_checkouts`: [{ path, name }], `~` the home
// folder): the name it is placed under, or undefined.
const realOr = (path) => { try { return realpathSync(path); } catch { return path; } };
const fromHome = (path, home) => String(path).replace(/^~(?=\/|$)/, home);

// The folders of `source_checkouts_from`: a declaration kept elsewhere (the person's own DATA), read once per process,
// so a folder declared there holds source with no second list to edit. A declaration that cannot be read throws.
const declarations = new Map();
function foldersDeclaredIn(from, home) {
  const under = fromHome(from.under ?? '~', home).replace(/\/$/, '');
  const file = fromHome(from.file, home);
  const key = `${file}\0${from.list}\0${from.path_field}\0${under}`;
  if (declarations.has(key)) return declarations.get(key);
  let rows = JSON.parse(readFileSync(file, 'utf8'));
  for (const step of String(from.list).split('.')) rows = rows?.[step];
  if (!Array.isArray(rows)) throw new Error(`${file} has no list at ${from.list}`);
  const folders = rows.map((row) => String(row?.[from.path_field] ?? '')).filter(Boolean)
    .map((value) => (value === under || value.startsWith(`${under}/`) ? value : join(under, value)).replace(/\/$/, ''));
  declarations.set(key, folders);
  return folders;
}

// The declared folders that are checkouts, each { path, name }; a folder that is not a checkout (a pass-through place,
// a single program file, one not made yet) is skipped.
function checkoutsDeclaredIn(from, home) {
  return foldersDeclaredIn(from, home).filter((folder) => isRepository(join(folder, '.git')))
    .map((folder) => ({ path: folder, name: basename(realOr(folder)) }));
}

// A declared folder that does not exist yet may be made as itself, which is its first clone. Nothing inside it passes
// until it is a checkout, so only the clone fills it (Dec 16 2026: the declared root /dev/freefall/ could not be cloned
// because the home-folder row refused every path that was not already a checkout).
function declaredFolderNotYetMade(path, rules, home) {
  if (!rules.source_checkouts_from || existsSync(path)) return undefined;
  const folder = path.replace(/\/$/, '');
  return foldersDeclaredIn(rules.source_checkouts_from, home).find((declared) => declared === folder);
}

// The scratch homes of `scratch_homes_from`: a declaration the person keeps of the work places whose scratch is a folder
// that is not a repository (a folder holding only `.git/scratch` has no HEAD, so no checkout holds it). Each row of
// `list` in `file` names its folder in `path_field` (joined to `under`, default ~) and the scratch folder inside it in
// `scratch_field` (a dotted key); a row with no scratch folder declares no home. Read once per process.
const scratchHomes = new Map();
function scratchHomesDeclaredIn(from, home) {
  const under = fromHome(from.under ?? '~', home).replace(/\/$/, '');
  const file = fromHome(from.file, home);
  const key = `${file}\0${from.list}\0${from.path_field}\0${from.scratch_field}\0${under}`;
  if (scratchHomes.has(key)) return scratchHomes.get(key);
  let rows = JSON.parse(readFileSync(file, 'utf8'));
  for (const step of String(from.list).split('.')) rows = rows?.[step];
  if (!Array.isArray(rows)) throw new Error(`${file} has no list at ${from.list}`);
  const dotted = (row, field) => String(field).split('.').reduce((value, step) => value?.[step], row);
  const homes = rows.map((row) => [String(row?.[from.path_field] ?? ''), String(dotted(row, from.scratch_field) ?? '')])
    .filter(([folder, scratch]) => folder && scratch && scratch !== '.' && !scratch.startsWith('/') && !scratch.split('/').includes('..'))
    .map(([folder, scratch]) => join(folder === under || folder.startsWith(`${under}/`) ? folder : join(under, folder), scratch));
  scratchHomes.set(key, homes);
  return homes;
}

function declaredScratchHome(path, rules, home) {
  if (!rules.scratch_homes_from) return undefined;
  return scratchHomesDeclaredIn(rules.scratch_homes_from, home).find((folder) => path === folder || path.startsWith(`${folder}/`));
}

function declaredCheckout(checkout, rules, home) {
  const real = realOr(checkout);
  const rows = [...(rules.source_checkouts ?? []), ...(rules.source_checkouts_from ? checkoutsDeclaredIn(rules.source_checkouts_from, home) : [])];
  return rows.find((row) => realOr(fromHome(row.path, home)) === real)?.name;
}

// The declared checkout a path is in, inner first: a clone inside a declared checkout's scratch is placed in the
// declared checkout around it when the clone itself is not declared.
function declaredCheckoutOf(path, rules, home) {
  for (let checkout = checkoutOf(path); checkout; checkout = checkoutOf(dirname(checkout))) {
    const repository = declared(originOf(checkout), rules) ?? declaredCheckout(checkout, rules, home);
    if (repository) return { checkout, repository };
  }
  return null;
}

const segments = (path) => path.split('/').filter(Boolean);

function segmentMatches(pattern, value) {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === value;
  return new RegExp(`^${pattern.split('*').map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`).test(value);
}

// Whether `place` (segments, `*` one segment, `**` any number) matches the start of `path`.
function placeHolds(place, path) {
  const walk = (p, v) => {
    if (p === place.length) return true;
    if (place[p] === '**') { for (let skip = v; skip <= path.length; skip += 1) if (walk(p + 1, skip)) return true; return false; }
    return v < path.length && segmentMatches(place[p], path[v]) && walk(p + 1, v + 1);
  };
  return walk(0, 0);
}

function placeOf(text, home) {
  return segments(text.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?/, home));
}

// { verdict: 'pass' | 'refuse' | 'unplaced' | 'not-kept', why, list?, checkout?, repository? }
export function placePath(path, rules, { home = homedir() } = {}) {
  if (path === '/dev' || path.startsWith('/dev/')) return { verdict: 'not-kept', why: 'a device, which keeps nothing' };
  const found = declaredCheckoutOf(path, rules, home);
  if (found) {
    const { checkout, repository } = found;
    const relative = path === checkout ? '' : path.slice(checkout.length + 1);
    const scratch = (rules.scratch ?? '.git/scratch').replace(/\/$/, '');
    if (relative === scratch || relative.startsWith(`${scratch}/`)) return { verdict: 'pass', why: `${repository}'s scratch`, checkout, repository };
    if (relative === '.git' || relative.startsWith('.git/')) return { verdict: 'unplaced', why: `inside ${repository}'s .git but not its scratch`, checkout, repository };
    if (!relative) return { verdict: 'pass', why: `${repository}'s checkout`, checkout, repository };
    if (spawnSync('git', ['-C', checkout, 'ls-files', '--error-unmatch', '--', relative], { stdio: 'ignore' }).status === 0) {
      return { verdict: 'pass', why: `${repository}'s tracked source`, checkout, repository };
    }
    if (spawnSync('git', ['-C', checkout, 'check-ignore', '-q', '--', relative], { stdio: 'ignore' }).status === 0) {
      return { verdict: 'unplaced', why: `ignored by ${repository}, so never its source`, checkout, repository };
    }
    const refused = (rules.new_files_refused ?? []).find((row) => new RegExp(row.pattern).test(relative) && !(row.except && new RegExp(row.except).test(relative)));
    if (refused) return { verdict: 'refuse', why: `a new ${refused.why} in ${repository}, which is not its source`, list: refused.list, checkout, repository };
    return { verdict: 'pass', why: `new source of ${repository}`, checkout, repository };
  }
  const unmade = declaredFolderNotYetMade(path, rules, home);
  if (unmade) return { verdict: 'pass', why: `the first clone of the declared checkout ${unmade}` };
  const scratchHome = declaredScratchHome(path, rules, home);
  if (scratchHome) return { verdict: 'pass', why: `the declared work place's scratch ${scratchHome}` };
  const pathParts = segments(path);
  const copy = (rules.list_copies ?? []).find((row) => placeHolds(placeOf(row.folder, home), pathParts));
  if (copy) return { verdict: 'refuse', why: `the copy of ${copy.list} that the list-copy sync writes; write the row and the sync makes the file`, list: copy.list };
  const place = (rules.refused_places ?? []).map((row) => ({ row, parts: placeOf(row.place, home) }))
    .filter(({ parts }) => placeHolds(parts, pathParts)).sort((a, b) => b.parts.length - a.parts.length)[0];
  if (place) return { verdict: 'refuse', why: place.row.why, list: place.row.list };
  return { verdict: 'unplaced', why: checkoutOf(path) ? 'in a repository no rule declares a source owner of' : 'in no place the rules name' };
}

// ---------------------------------------------------------------------------------------------------------------
// The row that keeps it instead, as the person's own row.

const slug = (value) => String(value).toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'kept';

function fill(value, names) {
  if (typeof value === 'string') return value.replace(/\{(name|path|file)\}/g, (_, key) => names[key]);
  if (Array.isArray(value)) return value.map((one) => fill(one, names));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, fill(one, names)]));
  return value;
}

export function keepInstead(path, listId, rules) {
  const list = listId && rules.lists?.[listId] ? listId : rules.default_list;
  const row = rules.lists?.[list];
  if (!row) return { list: list ?? null, keep: null };
  const names = { name: slug(basename(path)), path, file: basename(path) };
  const prefix = row.id_prefix ?? `${row.type}:`;
  return { list, keep: { id: `${prefix}${names.name}`, type: row.type, value: fill(row.value ?? { text: '<what you were writing>' }, names) } };
}

// ---------------------------------------------------------------------------------------------------------------
// The classifier: tools/ask-a-small-model-for-a-verdict `ask`, run as its own program with a timeout.

export function askTheModel(request, timeoutSeconds) {
  return new Promise((done) => {
    let out = '';
    let err = '';
    let settled = false;
    const finish = (answer) => { if (!settled) { settled = true; clearTimeout(timer); done(answer); } };
    let child;
    try {
      child = spawn(process.execPath, [ASK, 'ask'], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      finish({ error: `the model tool could not start: ${error.message}` });
      return;
    }
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ error: `the model did not answer within ${timeoutSeconds} s` }); }, timeoutSeconds * 1000);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => finish({ error: `the model tool could not start: ${error.message}` }));
    child.on('close', () => {
      const last = out.trim().split('\n').at(-1) ?? '';
      try {
        const answer = JSON.parse(last);
        finish(answer.result ? { verdict: answer.result } : { error: answer.error ?? 'the model tool gave no result' });
      } catch {
        const said = err.trim().split('\n').filter((line) => /error/i.test(line)).at(-1) ?? err.trim().split('\n').at(-1);
        finish({ error: `the model tool gave no answer${said ? `: ${said.trim()}` : ''}` });
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

function classifierContent(one, call) {
  const input = call?.tool_input ?? {};
  return [`path written: ${one.path}`, `written by: ${one.how}`, `why the rules could not place it: ${one.why}`,
    input.command ? `command: ${String(input.command).slice(0, 2000)}` : null,
    typeof input.content === 'string' ? `first lines written:\n${input.content.slice(0, 600)}` : null].filter(Boolean).join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// One call judged.

export async function judgeCall({ call, root, rules, home = homedir(), ask = askTheModel }) {
  const command = call?.tool_input?.command;
  if (typeof command === 'string' && rules.list_copy_sync && new RegExp(rules.list_copy_sync).test(command)) {
    return { valid: true, judged: 0, passed: [], refused: [], warnings: [], unjudged: 'the command is the list-copy sync' };
  }
  const found = writtenPaths(call, { cwd: root, home });
  const passed = [];
  const refused = [];
  const warnings = [];
  const unplaced = [];
  for (const one of found) {
    const place = one.unreadable ? { verdict: 'unplaced', why: 'it names a value only the shell knows' } : placePath(one.path, rules, { home });
    if (place.verdict === 'not-kept') continue;
    if (place.verdict === 'pass') passed.push({ path: one.path, how: one.how, why: place.why });
    else if (place.verdict === 'refuse') refused.push({ path: one.path, how: one.how, why: place.why, ...keepInstead(one.path, place.list, rules) });
    else unplaced.push({ ...one, why: place.why });
  }
  const classifier = rules.classifier;
  for (const [at, one] of unplaced.entries()) {
    if (!classifier) { warnings.push(`${one.path}: ${one.why}, and no classifier is set; passed`); passed.push({ path: one.path, how: one.how, why: 'unplaced, no classifier' }); continue; }
    if (at >= (classifier.most_paths ?? 5)) { warnings.push(`${one.path}: ${one.why}; more unplaced paths than the classifier is asked about; passed`); passed.push({ path: one.path, how: one.how, why: 'unplaced, not asked' }); continue; }
    const { timeout_seconds: timeoutSeconds = 20, pass_answers: passAnswers = [], lists_by_answer: listsByAnswer = {}, most_paths: mostPaths, ...request } = classifier;
    void mostPaths;
    const answer = await ask({ passes: 1, ...request, content: classifierContent(one, call) }, timeoutSeconds);
    if (answer.error || !answer.verdict) {
      warnings.push(`${one.path}: ${one.why}; the classifier could not judge it (${answer.error ?? 'no verdict'}), so it passed`);
      passed.push({ path: one.path, how: one.how, why: 'unplaced, classifier failed' });
      continue;
    }
    const said = answer.verdict.answer;
    const list = listsByAnswer[said] ?? (rules.lists?.[said] ? said : null);
    if (passAnswers.includes(said) || said === true) passed.push({ path: one.path, how: one.how, why: `the classifier answered ${JSON.stringify(said)}` });
    else if (list || said === false) refused.push({ path: one.path, how: one.how, why: `the classifier read it as ${JSON.stringify(said)}, ${one.why}`, ...keepInstead(one.path, list, rules) });
    else {
      warnings.push(`${one.path}: the classifier answered ${JSON.stringify(said)}, which names no list and no passing answer; passed`);
      passed.push({ path: one.path, how: one.how, why: `the classifier answered ${JSON.stringify(said)}` });
    }
  }
  return { valid: !refused.length, judged: passed.length + refused.length, passed, refused, warnings };
}

export function refusalWords(result, rules) {
  const lines = ['Work an AI keeps goes into the person\'s Trillion lists, never onto disk.'];
  for (const one of result.refused) {
    lines.push(`  ${one.path} (${one.how}): ${one.why}.`);
    if (one.keep) lines.push(`    Keep it in ${one.list} instead, as the person's own row: ${JSON.stringify(one.keep)}`);
    else lines.push('    Keep it in the person\'s Trillion list for it (the rules name no list for this place).');
  }
  lines.push(rules.says ?? 'A file write passes only for a declared source repository\'s source, that repository\'s .git/scratch, or a list copy the list-copy sync makes.');
  return `${lines.join('\n')}\n`;
}

function option(args, name) {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

const isEntry = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };

if (process.argv[1] && isEntry()) {
  const args = process.argv.slice(2);
  const root = option(args, '--root') || resolve(process.env.WF_WORK_PLACE ?? '.');
  const home = process.env.HOME || homedir();
  if (args.includes('--input-on-stdin')) {
    try {
      const input = JSON.parse((await text(process.stdin)) || '{}');
      if (!input.rules || typeof input.rules !== 'object') throw new Error('give rules: { source_repositories, refused_places, lists, default_list, ... }');
      if (!input.call || typeof input.call !== 'object' || !input.call.tool_input) throw new Error('give call: { tool_name, tool_input: { file_path } or { command } }');
      console.log(JSON.stringify({ result: await judgeCall({ call: input.call, root, rules: input.rules, home }) }));
    } catch (error) {
      console.log(JSON.stringify({ error: String(error?.message ?? error) }));
      process.exitCode = 1;
    }
    process.exit();
  }
  try {
    const rules = JSON.parse(option(args, '--rules-json') ?? 'null');
    if (!rules || typeof rules !== 'object') throw new Error('give --rules-json: { source_repositories, refused_places, lists, default_list, ... }');
    const command = option(args, '--command') ?? '';
    const filePath = option(args, '--file-path') ?? '';
    const call = command ? { tool_name: 'Bash', tool_input: { command } } : filePath ? { tool_name: 'Write', tool_input: { file_path: filePath } } : null;
    if (!call) process.exit(0);
    const result = await judgeCall({ call, root, rules, home });
    if (!result.valid) {
      process.stderr.write(refusalWords(result, rules));
      process.exitCode = 2;
    } else if (result.warnings.length) {
      process.stderr.write(`check-where-work-is-kept passed with warnings:\n${result.warnings.map((line) => `  ${line}`).join('\n')}\n`);
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`check-where-work-is-kept could not judge, so the call passed: ${String(error?.message ?? error)}\n`);
    process.exitCode = 1;
  }
}
