// The SVG sources the provider-icon rows name by asset id. They are data: a new logo is one line of the JSON file. The AIs'
// logos stay in the one file that holds them (tools/screens/read-data/provider-icons.json), as `ai:<name>`.
import sources from './provider-icon-assets.json' with { type: 'json' };
import ais from '../../../screens/read-data/provider-icons.json' with { type: 'json' };

export const AI_ICON_NAMES: readonly string[] = Object.keys(ais.icons);
export const BUNDLED_PROVIDER_ICON_SOURCES: Readonly<Record<string, string>> = {
  ...sources,
  ...Object.fromEntries(Object.entries(ais.icons).map(([name, { svg }]) => [`ai:${name}`, svg])),
};
