/** Only a site's own registered page may receive the project's selector. The page still checks its owner's session. */
export function projectPageAddress(origin, path, project) {
  if (typeof origin !== 'string' || !/^https?:\/\//.test(origin) || !URL.canParse(origin)) return null;
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return null;
  if (typeof project !== 'string' || !project.trim()) return null;
  const address = new URL(path, origin);
  if (address.origin !== origin) return null;
  address.searchParams.set('project_id', project);
  return address.href;
}
