import { TOP_LEVEL_LAYOUT_STATE_VALUE_ADDRESS_LABEL as windowLayout } from '../../../arrange-screens-in-panes/do-work/save-layout-state';
import { makeHashCodeHexFromBytes } from '../../../content-identity/read-data/identity.mjs';
import { validateApplicationLayoutState } from '../../../screen-arrangement/read-data/application-layout-state-contribution';
import { readPlaceableSurfaces } from '../../../ui/show/placeable-surface-intent/placeable-surface-record';
import { requireOfferedLayoutParts } from './arrangement-parts.mjs';
import arrangement from '../src/workspace/screen-own-arrangement.json';
import type { RecordsWriteBody, RecordsWriteReply } from '../src/workspace/records-source';
import type { LayoutState, TabMeta } from '../../../arrange-screens-in-panes/read-data/layout-types';
import type { PlaceableSurfaceRecord } from '../../../ui/show/placeable-surface-intent/placeable-surface-record';

type Query = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

// The host owns the database and supplies the authenticated actor. No action input carries an owner.
type Host = {
  query: Query;
  modules: ReadonlyArray<{ key: string }>;
  offered: (owner: string) => Promise<unknown>;
  /** For tabs opened on a host-authorized record with input outside a catalog entry. */
  allowsInvocation?: (owner: string, tab: TabMeta, parts: readonly PlaceableSurfaceRecord[]) => boolean;
};

type LayoutWrite = { surface?: string; layout: unknown; expected_identity?: string | null };
type LayoutEntry = RecordsWriteBody['writes'][number];
const nested = arrangement.kept_prefix;
const encoder = new TextEncoder();

function needOwner(owner: string) {
  if (typeof owner !== 'string' || !owner.trim()) throw new TypeError('A signed-in owner is required.');
}

export function isMemberLayoutLabel(label: string): boolean {
  return typeof label === 'string' && (label === windowLayout || (label.startsWith(nested) && label.length > nested.length));
}

/** Keep layouts in the app's database. PostgreSQL json preserves the key order the records transport hashes for compare-and-set. */
export function memberArrangements({ query, modules, offered, allowsInvocation }: Host) {
  const registered = new Set(modules.map(module => module.key));
  const offeredParts = async (owner: string) => readPlaceableSurfaces(await offered(owner)).filter(part => {
    const entry = part.packageEntry;
    return !part.disabled && entry && registered.has(`${entry.packageName}/${entry.entryName}`);
  });

  async function readLayouts(owner: string, labels: readonly string[]) {
    needOwner(owner);
    const wanted = labels.filter(isMemberLayoutLabel);
    const { rows } = wanted.length ? await query(
      'SELECT surface, layout::text AS layout FROM screen_arrangements WHERE owner = $1 AND surface = ANY($2::text[])',
      [owner, wanted],
    ) : { rows: [] };
    return { records: Object.fromEntries(rows.map(row => [row.surface, JSON.parse(String(row.layout))])) };
  }

  function checked(owner: string, entry: LayoutEntry, parts: readonly PlaceableSurfaceRecord[]): LayoutEntry & { payload: LayoutState | null } {
    if (!isMemberLayoutLabel(entry.address_label)) throw new TypeError('Choose an arrangement as the write address.');
    if (entry.expected_identity !== undefined && entry.expected_identity !== null && typeof entry.expected_identity !== 'string') {
      throw new TypeError('The expected layout identity must be text or null.');
    }
    if (entry.address_label.startsWith(nested)) {
      const screen = entry.address_label.slice(nested.length);
      if (!parts.some(part => screen === part.id || screen.startsWith(`${part.id}::`))) {
        throw new TypeError('Choose a screen the app offers as the arrangement to save.');
      }
      if (entry.payload === null) return { ...entry, payload: null };
    }
    const payload = validateApplicationLayoutState(entry.payload);
    requireOfferedLayoutParts(payload, parts, {
      allowsInvocation: (tab: TabMeta, parts: readonly PlaceableSurfaceRecord[]) => {
        const entry = tab.packageEntry;
        return !tab.target && entry && registered.has(`${entry.packageName}/${entry.entryName}`)
          && allowsInvocation?.(owner, tab, parts) === true;
      },
    });
    return { ...entry, payload };
  }

  async function writeLayouts(owner: string, { writes }: RecordsWriteBody): Promise<RecordsWriteReply> {
    needOwner(owner);
    const parts = await offeredParts(owner);
    return writeChecked(owner, writes.map(entry => checked(owner, entry, parts)));
  }

  async function writeChecked(owner: string, valid: LayoutEntry[]): Promise<RecordsWriteReply> {
    const conflicts: NonNullable<RecordsWriteReply['conflicts']> = [];
    let written = 0;
    for (const { address_label: surface, payload, expected_identity: expected } of valid) {
      const json = JSON.stringify(payload);
      const held = async () => (await query(
        'SELECT layout::text AS layout FROM screen_arrangements WHERE owner = $1 AND surface = $2', [owner, surface],
      )).rows[0]?.layout as string | undefined;
      const current = expected === undefined || expected === null ? undefined : await held();
      const matches = current !== undefined && makeHashCodeHexFromBytes(encoder.encode(current)) === expected;
      const result = expected === undefined
        ? await query(`INSERT INTO screen_arrangements (owner, surface, layout) VALUES ($1, $2, $3)
            ON CONFLICT (owner, surface) DO UPDATE SET layout = EXCLUDED.layout, updated_at = now() RETURNING surface`, [owner, surface, json])
        : expected === null
          ? await query(`INSERT INTO screen_arrangements (owner, surface, layout) VALUES ($1, $2, $3)
              ON CONFLICT (owner, surface) DO NOTHING RETURNING surface`, [owner, surface, json])
          : matches
            ? await query(`UPDATE screen_arrangements SET layout = $3, updated_at = now()
                WHERE owner = $1 AND surface = $2 AND layout::text = $4 RETURNING surface`, [owner, surface, json, current])
            : { rows: [] };
      if (result.rows.length) {
        written += 1;
      } else {
        const value = await held();
        conflicts.push({ address: surface, current: value === undefined ? { found: false } : { found: true, value: JSON.parse(value) } });
      }
    }
    return { written, conflicts };
  }

  return {
    readLayouts,
    writeLayouts,
    async listScreenParts(owner: string) {
      needOwner(owner);
      const parts = await offeredParts(owner);
      return { parts: parts.map(({ id, label, packageEntry, materialTarget }) => ({ id, label, packageEntry, materialTarget })) };
    },
    async saveMyLayout(owner: string, { surface, layout, expected_identity }: LayoutWrite) {
      needOwner(owner);
      const parts = await offeredParts(owner);
      if (surface !== undefined && (typeof surface !== 'string' || !parts.some(part => part.id === surface))) {
        throw new TypeError('Choose a screen the app offers as the arrangement to save.');
      }
      const entry = checked(owner, { address_label: surface === undefined ? windowLayout : `${nested}${surface}`, payload: layout, expected_identity }, parts);
      return writeChecked(owner, [entry]);
    },
  };
}
