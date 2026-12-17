// tools/use-your-tools-from-a-shell/read-data/support-folder.mjs
//
// Purpose
//   The one way any tool, recipe or service on a computer names a place it keeps: a path under {support}, this computer's support
//   folder for the site installed here (command.json `support`: {CLI}_SUPPORT, else macOS Library/Application Support/{site_name},
//   Linux the XDG state folder named for {cli}, Windows LOCALAPPDATA/{site_name}). Published in part.json `public`, so a tool
//   imports it by this address and never types a home dot-folder of its own.
//
// Non-negotiable invariants
//   1. One owner: the command's own settings and resolver (command.mjs supportFolder, expand); nothing here decides a folder.
//   2. The site is the one installed on this computer (speakAsInstalledSite); with none, the command's own name is used.
import { expand, speakAsInstalledSite, supportFolder } from '../do-work/command.mjs';
import settings from '../do-work/command.json' with { type: 'json' };

/** A place in the settings' shape ({support}/..., the home folder's own notation, or absolute) as an absolute path here. */
export function supportPlace(path, options = {}) {
  speakAsInstalledSite(options);
  return expand(path, options.home, { rules: settings, ...options });
}

/** This computer's support folder for the installed site. */
export function supportRoot(options = {}) {
  speakAsInstalledSite(options);
  return supportFolder({ rules: settings, ...options });
}

/** The command's own places, by their settings name (state_folder, key_file, ...): what a tool reads of the command's state. */
export const commandPlace = (name, options = {}) => supportPlace(settings[name], options);
