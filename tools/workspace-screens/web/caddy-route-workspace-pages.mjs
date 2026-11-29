import { screenPageRoutes } from './scripts/workspace-pages.mjs';

// Match the build's screen routes without keeping a second list on the gateway.
// The owner receives the original path and chooses the page in its project.
export function route() {
  const paths = new Set(['/workspace', '/workspace.html', '/workspace/*', '/workshop/modules/*']);
  for (const { path, page } of screenPageRoutes()) {
    paths.add(path);
    paths.add(`/${page}`);
  }
  return `	@workspace_pages {
		method GET HEAD
		path ${[...paths].join(' ')}
	}
	handle @workspace_pages {
		{page_owner_proxy}
	}`;
}
