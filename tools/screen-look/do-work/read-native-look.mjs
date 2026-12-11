import { readCurrentWornLook, SAVED_NAMES } from '../../screen-looks/do-work/read-current-worn-look.mjs';
import workspaceRecords from '../../records-door/show/workspace/account-records.json' with { type: 'json' };
import looks from '../../choose-and-publish-screen-looks/src/workspace/looks.json' with { type: 'json' };
import lookOverTime from '../look-over-time.json' with { type: 'json' };
import whereLooksApply from '../where-looks-apply.json' with { type: 'json' };

const appData = { looks, look_over_time: lookOverTime, where_looks_apply: whereLooksApply };
const labels = SAVED_NAMES(appData);
const table = workspaceRecords.table;
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(table)) throw new Error('The workspace records table must have a plain name.');

/** Supply the signed-in device’s independently owned look values to the shared resolver. */
export async function readNativeLook({ time_zone, host, device, device_id, place } = {}, actions) {
  const result = await actions.run(workspaceRecords.tool, {
    credential_name: workspaceRecords.credential_name,
    sql: `select label, value::text as value from ${table} where label = any($1::text[])`,
    params: [labels],
  }).catch(error => {
    if (/\b42P01\b|relation [^\n]+ does not exist/.test(String(error?.message ?? error))) return { rows: [] };
    throw error;
  });
  if (!Array.isArray(result?.rows)) throw new Error('The workspace did not return its saved look records.');
  const saved = Object.fromEntries(result.rows.map(({ label, value }) => {
    if (!labels.includes(label) || typeof value !== 'string') throw new Error('The workspace returned an invalid saved look record.');
    return [label, JSON.parse(value)];
  }));
  return readCurrentWornLook({ time_zone, host, device, device_id, place, app_data: appData, saved });
}
