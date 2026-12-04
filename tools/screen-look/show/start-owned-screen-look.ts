import { linkSharedStyles } from '/pages/tool:screens/load-screen.mjs';
import { readSavedLabels, startRecords } from '../../workspace-screens/web/src/workspace/records';
import { remoteRecordsSource, setWorkspaceRecordsSource, type RecordsRead } from '../../workspace-screens/web/src/workspace/records-source';
import { hasLocalScreenAnswers, readLocalScreenAnswer } from '../../ui/show/local-screen-answers/local-screen-answers';
import looks from '../../choose-and-publish-screen-looks/src/workspace/looks.json';
import { applyChosenScreenLook } from './apply-chosen-screen-look';

const names = ['global.css', 'look-bridges.css', 'surfaces.css', 'fonts.css', 'dashboard.css', 'command-palette.css', 'split-arranger.css', 'notifications.css', 'composer.css'];
const labels = [
  'screen-look', 'screen-look-own-themes', 'workspace-preference:screen-look.corner-button',
  'workspace-preference:screen-look.follow-system', 'workspace-preference:screen-look-over-time',
];

export async function startOwnedScreenLook(records: Record<string, unknown> = {}) {
  const themes = looks.themes.map(record => record.payload);
  setWorkspaceRecordsSource(remoteRecordsSource({
    read: async requested => {
      const allowed = requested.filter(label => labels.includes(label));
      if (!allowed.length || !hasLocalScreenAnswers()) return { records: {} };
      return readLocalScreenAnswer<RecordsRead>('look.read', { labels: allowed });
    },
    write: async () => { throw Object.assign(new Error('This screen cannot save account changes from this window yet.'), { status: 403 }); },
  }));
  startRecords({ 'package::screen-look::published-records': themes, ...records });
  applyChosenScreenLook(themes, looks.start_with);
  await linkSharedStyles(document, names.map(name => ({ tool: 'tool:screen-look', address: `/pages/tool:screen-look/${name === 'global.css' ? 'built/' : ''}${name}` })));
  if (hasLocalScreenAnswers()) void readSavedLabels(labels).then(held => {
    const selected = held['screen-look'];
    const own = held['screen-look-own-themes'];
    if (Array.isArray(selected) && typeof selected[0]?.name === 'string') {
      applyChosenScreenLook([...themes, ...(Array.isArray(own) ? own : [])], selected[0].name);
    }
  }).catch(() => { /* The shipped look stays in place if the account does not answer. */ });
}
