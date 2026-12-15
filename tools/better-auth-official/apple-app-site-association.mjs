// tools/better-auth-official/apple-app-site-association.mjs
//
// Purpose
//   The association file Apple reads at a sign-in's host (GET /.well-known/apple-app-site-association). `webcredentials`
//   names the apps that may use this host's passkeys. When only some of the registered apps handle the paths in
//   applink_paths, applink_apps narrows the shared list for links alone.
//
// Non-negotiable invariants
//   1. The apps come only from settings.apps.webcredentials ("<team id>.<bundle id>" each); nothing here types an app.
//   2. Null when the settings name no app, so the server answers nothing for the path, as before.
//   3. The applinks block requires at least one path and one eligible app.

/** The association document for settings.apps, or null when it names no app. */
export function appleAppSiteAssociation(apps) {
  const appIDs = apps?.webcredentials ?? [];
  if (!appIDs.length) return null;
  const paths = apps.applink_paths ?? [];
  const document = { webcredentials: { apps: appIDs } };
  const handlers = apps.applink_apps === undefined ? appIDs
    : appIDs.filter(id => Array.isArray(apps.applink_apps) && apps.applink_apps.includes(id));
  if (paths.length && handlers.length) document.applinks = { details: [{ appIDs: handlers, paths }] };
  return document;
}
