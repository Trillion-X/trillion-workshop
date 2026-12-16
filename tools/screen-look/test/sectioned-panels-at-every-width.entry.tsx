// The entry sectioned-panels-at-every-width.test.mjs bundles: the shared grouped panels with three pages and an action.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { SectionedPanels } from '../../ui/show/sectioned-panels/SectionedPanels.tsx';

const groups = [
  { id: 'one', label: 'Yours', items: [{ id: 'account', label: 'Account' }, { id: 'calendar', label: 'Calendar' }] },
  { id: 'two', label: 'Session', items: [{ id: 'notifications', label: 'Notifications' }, { id: 'sign-out', label: 'Log out', action: 'navigate' }] },
];
const words = { close: 'Close settings', previous: 'Previous', next: 'Next', back: 'Back to settings' };

function Shell({ opened }: { opened: boolean }) {
  const [page, setPage] = React.useState('account');
  return <SectionedPanels label="Settings" groups={groups} value={page} onValueChange={setPage} onClose={() => {}}
    words={words} opened={opened} renderPanel={id => <p>{`The ${id} page`}</p>} />;
}

export const mount = (element: HTMLElement, opened: boolean) => createRoot(element).render(<Shell opened={opened} />);
