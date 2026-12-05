// Read-only evidence for the existing native task-service owner. Run only through the committed steps file.
// The canonical process reader supplies argv, never environment. Only a live direct Node wake-sessions entry is
// reported, with its program and entrypoint; further arguments are counted, never returned. Installed source is
// hashed, never imported. The three fixed settings files supply only provider ids, the task-store held NAME and
// reset timestamps. Claude settings supply route origins, feature flags and hook hashes only, never credential values
// or commands. No credential file, Keychain, vault, task store, worker start or service control is accessed.
// O_NOFOLLOW rejects a symlink at the final file component; ancestor directories are not qualified as symlink-free.
// These are current observations, not proof of loaded module bytes or permission to replace a task/process owner.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readProcessSnapshotSync } from '../../running-programs/read-data/process-snapshot.mjs';

const PROVIDERS = ['codex', 'claude'];
const HARNESS = '/tools/keep-and-wake-ai-sessions-on-this-computer/harness/';
const SOURCES = ['wake-sessions.mjs', 'take-open-work.mjs', 'take-open-work.json', 'chosen-ai.mjs'];
const MAX_BYTES = 2 * 1024 * 1024;
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value ?? {}, key);

function bytesOf(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { status: 'not-a-regular-file' };
    if (stat.size > MAX_BYTES) return { status: 'over-byte-bound' };
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    return length <= MAX_BYTES ? { status: 'read', bytes: buffer.subarray(0, length),
      mtime_ms: Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null } : { status: 'over-byte-bound' };
  } catch (error) { return { status: error.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function jsonOf(file) {
  const read = bytesOf(file);
  if (!read.bytes) return { status: read.status, value: {} };
  try {
    const value = JSON.parse(read.bytes.toString('utf8'));
    return plain(value) ? { status: 'read', value } : { status: 'not-an-object', value: {} };
  } catch { return { status: 'invalid-json', value: {} }; }
}

const sourceHash = file => {
  const read = bytesOf(file);
  return read.bytes ? { status: 'read', sha256: createHash('sha256').update(read.bytes).digest('hex'), mtime_ms: read.mtime_ms }
    : { status: read.status, mtime_ms: null };
};
const merge = (base, over) => Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(over)])]
  .map(key => [key, !own(over, key) ? base[key] : plain(base[key]) && plain(over[key]) ? merge(base[key], over[key]) : over[key]]));
const resetAt = value => {
  const until = typeof value === 'string' ? value : plain(value) ? value.until : null;
  return typeof until === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(until)
    && Number.isFinite(Date.parse(until)) ? until : null;
};
const loginNames = auth => Array.isArray(auth?.claude_token_names) ? auth.claude_token_names
  : Array.isArray(auth?.codex_logins) ? auth.codex_logins : typeof auth?.codex_login === 'string' ? [auth.codex_login] : [];

const within = (parent, child) => {
  const part = relative(parent, child);
  return part === '' || !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`);
};
const flag = value => value == null ? 'unset' : value === true || value === 'true' ? 'true'
  : value === false || value === 'false' ? 'false' : 'other';
const originOf = value => {
  if (value == null) return { status: 'unset', origin: null };
  if (typeof value !== 'string' || value.length > 4096) return { status: 'invalid', origin: null };
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol)
      ? { status: 'configured', origin: url.origin } : { status: 'unsupported-scheme', origin: null };
  } catch { return { status: 'invalid', origin: null }; }
};

function envProjection(value) {
  const env = plain(value) ? value : {};
  const keys = Object.keys(env).filter(key => /^[A-Z_][A-Z0-9_]{0,79}$/.test(key)).sort();
  return { keys: keys.slice(0, 128), keys_truncated: keys.length > 128,
    anthropic_base_url: originOf(env.ANTHROPIC_BASE_URL), enable_tool_search: flag(env.ENABLE_TOOL_SEARCH) };
}

function hookProjection(value) {
  if (value == null) return { status: 'unset', events: [] };
  if (!plain(value)) return { status: 'invalid', events: [] };
  const entries = Object.entries(value);
  const events = entries.filter(([name]) => /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(name)).slice(0, 32)
    .map(([event, groups]) => {
      const hooks = Array.isArray(groups) ? groups.slice(0, 128).flatMap(group => Array.isArray(group?.hooks) ? group.hooks.slice(0, 128) : []) : [];
      const commands = hooks.filter(hook => hook?.type === 'command' && typeof hook.command === 'string');
      return { event, configured_groups: Array.isArray(groups) ? groups.length : null,
        command_count: commands.length, command_sha256: commands.slice(0, 128)
          .map(hook => createHash('sha256').update(hook.command).digest('hex')),
        truncated: Array.isArray(groups) && (groups.length > 128 || groups.some(group => Array.isArray(group?.hooks) && group.hooks.length > 128)) || commands.length > 128 };
    });
  return { status: 'configured', events, events_truncated: entries.length > events.length };
}

// Explicit configuration is data, not permission to inspect arbitrary files. Stay inside the person's physical
// home, accept JSON settings only, refuse credential-looking paths and symlink leaves, and retain the 2 MiB bound.
function boundedSettingsPath(value, personHome) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\0\r\n]/.test(value)) return { status: 'invalid-path' };
  const expanded = value === '~' ? personHome : value.startsWith('~/') ? join(personHome, value.slice(2)) : value;
  if (!isAbsolute(expanded)) return { status: 'relative-path-refused' };
  const file = resolve(expanded);
  if (!within(resolve(personHome), file)) return { status: 'outside-home-refused' };
  if (!file.endsWith('.json') || /(?:^|[/\\._-])(?:auth|credentials?|tokens?|secrets?|vault|keychain|logins?)(?:[/\\._-]|$)/i.test(relative(personHome, file)))
    return { status: 'non-settings-path-refused' };
  try {
    if (!within(realpathSync(personHome), realpathSync(dirname(file)))) return { status: 'outside-home-refused' };
  } catch (error) { return { status: error.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
  return { status: 'bounded', file };
}

function claudeSettingsFile(role, file, personHome) {
  const bounded = boundedSettingsPath(file, personHome);
  if (bounded.status !== 'bounded') return { role, status: bounded.status };
  const read = jsonOf(bounded.file);
  if (read.status !== 'read') return { role, status: read.status };
  return { role, status: 'read', env: envProjection(read.value.env),
    api_key_helper_present: typeof read.value.apiKeyHelper === 'string' && Boolean(read.value.apiKeyHelper.trim()),
    hooks: hookProjection(read.value.hooks), disable_all_hooks: flag(read.value.disableAllHooks) };
}

function claudeRouteAt(configured, kept, personHome) {
  const files = [claudeSettingsFile('user', join(personHome, '.claude/settings.json'), personHome)];
  const working = configured.working_folder;
  const expanded = working === '~' ? personHome : typeof working === 'string' && working.startsWith('~/') ? join(personHome, working.slice(2)) : working;
  const workingBounded = typeof expanded === 'string' && isAbsolute(expanded) && within(resolve(personHome), resolve(expanded));
  if (workingBounded) {
    files.push(claudeSettingsFile('project', join(expanded, '.claude/settings.json'), personHome));
    files.push(claudeSettingsFile('project-local', join(expanded, '.claude/settings.local.json'), personHome));
  }
  if (kept.claude_settings_file != null) files.push(claudeSettingsFile('explicit', kept.claude_settings_file, personHome));
  const providers = Array.isArray(configured.ais) ? configured.ais.filter(row => row?.id === 'claude') : [];
  return { scope: 'declared-settings-only', process_environment_observed: false, availability_tested: false,
    effective_route_proved: false, working_folder_status: workingBounded ? 'inside-home' : working == null ? 'unset' : 'outside-or-invalid',
    explicit_settings_configured: kept.claude_settings_file != null,
    provider_rows: providers.slice(0, 8).map(row => ({ env: envProjection(row.env),
      work_mcp: row.work_mcp == null ? 'absent' : 'configured' })),
    provider_rows_truncated: providers.length > 8, files };
}

function settingsAt(harness, personHome) {
  const shared = jsonOf(join(harness, 'take-open-work.json'));
  const helper = jsonOf(join(harness, 'wake-sessions.json'));
  // A changed worker layout needs its own reviewed observation. Claude settings have a separate bounded reader.
  if (shared.status !== 'read' || helper.status !== 'read'
    || shared.value.state_folder !== '~/.trillion/take-open-work'
    || helper.value.folder !== '~/.trillion/wake-sessions' || helper.value.settings_file !== 'settings.json'
    || own(helper.value, 'taker_state_folder')) return { status: 'unsupported-or-unreadable-settings-layout' };
  const row = jsonOf(join(personHome, '.trillion/take-open-work/take-open-work.computer.json'));
  const local = jsonOf(join(personHome, '.trillion/wake-sessions/settings.json'));
  const kept = { ...row.value, ...local.value }; // chosen-ai.mjs: the local choice wins, field by field.
  const configured = merge(shared.value, row.value); // readSettings: the row may override the state's folder.
  if (configured.state_folder !== shared.value.state_folder) return { status: 'unsupported-state-folder' };
  const resting = jsonOf(join(personHome, '.trillion/take-open-work/resting.json'));
  const invalid = [];
  const chosen = PROVIDERS.includes(kept.chosen_ai) ? kept.chosen_ai : null;
  if (kept.chosen_ai != null && chosen === null) invalid.push('chosen_ai');
  const then = Array.isArray(kept.then_ai) ? kept.then_ai.filter(id => PROVIDERS.includes(id)) : [];
  if (kept.then_ai != null && (!Array.isArray(kept.then_ai) || then.length !== kept.then_ai.length)) invalid.push('then_ai');
  const store = typeof kept.tasks_store === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(kept.tasks_store)
    ? kept.tasks_store : null;
  if (kept.tasks_store != null && store === null) invalid.push('tasks_store');
  return {
    status: [row, local, resting].every(read => ['read', 'missing'].includes(read.status)) && !invalid.length ? 'read' : 'incomplete',
    files: { computer: row.status, local: local.status, resting: resting.status },
    chosen_ai: chosen, then_ai: then, tasks_store_credential_name: store,
    claude_route: claudeRouteAt(configured, kept, personHome),
    ...(invalid.length ? { invalid_fields: invalid } : {}),
    // Report the saved timestamps, without inferring availability or exposing pooled login names/reason text.
    resting: Object.fromEntries(PROVIDERS.map(id => {
      const names = loginNames(configured.ai_auth?.[id]).filter(name => typeof name === 'string');
      return [id, { provider_until: resetAt(resting.value[id]), configured_pool_size: names.length,
        pooled_login_until: names.map(name => resetAt(resting.value[name])) }];
    })),
  };
}

export function observeNativeTaskService({ snapshot = readProcessSnapshotSync(), personHome = homedir(), now = new Date() } = {}) {
  const programs = snapshot?.list_complete === true && Array.isArray(snapshot.programs) ? snapshot.programs : [];
  const services = programs.filter(program => program.command_complete === true && !program.zombie && !program.exited
    && Array.isArray(program.argv) && basename(program.argv[0] ?? '') === 'node'
    && typeof program.argv[1] === 'string' && isAbsolute(program.argv[1])
    && program.argv[1].endsWith(`${HARNESS}wake-sessions.mjs`)).map(program => {
    const harness = dirname(program.argv[1]);
    return { pid: program.pid, started_at_ms: Number.isFinite(program.started_at_ms) ? program.started_at_ms : null,
      command: program.argv.slice(0, 2), command_scope: 'program-and-entrypoint',
      omitted_argument_count: program.argv.length - 2,
      copied_sources: Object.fromEntries(SOURCES.map(name => [name, sourceHash(join(harness, name))])),
      settings: settingsAt(harness, personHome) };
  });
  return { schema: 'native-task-service-observation/v1', observed_at: now.toISOString(),
    process_list_complete: snapshot?.list_complete === true,
    unreadable_command_count: programs.filter(program => program.command_complete !== true).length,
    loaded_module_bytes_observed: false, services };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = process.argv[2];
  if (process.argv.length !== 3 || !isAbsolute(output) || !output.endsWith('.json')) {
    process.stderr.write('Give one absolute JSON output path through the committed observation steps file.\n');
    process.exitCode = 1;
  } else {
    const observation = observeNativeTaskService();
    writeFileSync(output, `${JSON.stringify(observation, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    process.stdout.write(JSON.stringify({ observed_services: observation.services.length,
      process_list_complete: observation.process_list_complete, loaded_module_bytes_observed: false }) + '\n');
  }
}
