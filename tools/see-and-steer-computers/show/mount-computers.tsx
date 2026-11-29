import * as React from 'react';
import { Button } from '../../ui/show/button';
import { Card } from '../../ui/show/card';
import { Container } from '../../ui/show/container';
import { Textarea } from '../../ui/show/input';
import { Text } from '../../ui/show/text';
import { mountReactSurface } from '../../ui/show/react-surface-mount/mount-react-surface';
import { runWorkshopTool } from '#workspace/workshop-tool-api';

type Props = { surfaceInput?: Record<string, unknown> };
type Computer = { name: string; address: string; os: string; arch: string; what_this_is: string | null };
const readComputers = 'SELECT name, address, os, arch, what_this_is FROM computer ORDER BY name';
const changeNote = `UPDATE computer SET what_this_is = $2
  WHERE name = $1 AND what_this_is IS NOT DISTINCT FROM $3
  RETURNING name, address, os, arch, what_this_is`;

async function rowsOf(database: string, sql: string, params: unknown[] = []): Promise<Computer[]> {
  const { result } = await runWorkshopTool<{ rows: Computer[] }>('tool:run-sql-in-my-database', { database, sql, params });
  if (!Array.isArray(result?.rows)) throw new Error('The owner database did not return computer rows.');
  return result.rows;
}

function Computers({ database }: { database: string }) {
  const [rows, setRows] = React.useState<Computer[] | null>(null);
  const [computer, select] = React.useState<Computer | null>(null);
  const [draft, setDraft] = React.useState('');
  const [message, setMessage] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const pending = React.useRef(false);

  const read = async () => {
    if (!database || pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage('');
    try { setRows(await rowsOf(database, readComputers)); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'The computers could not be read.'); }
    finally { pending.current = false; setBusy(false); }
  };

  const save = async () => {
    if (!computer || pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage('');
    try {
      const changed = await rowsOf(database, changeNote, [computer.name, draft, computer.what_this_is]);
      const list = await rowsOf(database, readComputers);
      setRows(list);
      const kept = list.find(row => row.name === computer.name);
      if (!changed.length || !kept || kept.what_this_is !== draft) {
        if (kept) { select(kept); setDraft(kept.what_this_is ?? ''); }
        else select(null);
        throw new Error('This computer row changed. Read it again before saving.');
      }
      select(kept);
      setMessage('Computer note saved.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The note could not be saved.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <Container layout="vertical" gap="md">
      <Text variant="title">Computers</Text>
      {!database ? <Text variant="body">Open this screen from a project with a computer list.</Text> : null}
      {database && !computer ? <Container layout="vertical" gap="sm">
        <Button variant="outline" disabled={busy} onClick={() => void read()}>{busy ? 'Reading…' : rows ? 'Refresh' : 'Show computers'}</Button>
        {rows?.length === 0 ? <Text variant="body" color="muted">This project has no computer rows.</Text> : null}
        {rows?.map(row => (
          <Card key={row.name} variant="nested" padding="sm">
            <Container layout="horizontal" gap="sm" justifyContent="between" wrap="wrap">
              <Container layout="vertical" gap="xs">
                <Text variant="body">{row.name}</Text>
                <Text variant="caption" color="muted">{row.what_this_is || [row.address, row.os, row.arch].filter(Boolean).join(' · ')}</Text>
              </Container>
              <Button variant="outline" size="sm" onClick={() => { select(row); setDraft(row.what_this_is ?? ''); setMessage(''); }}>Edit note</Button>
            </Container>
          </Card>
        ))}
      </Container> : null}
      {computer ? <Card variant="nested" padding="md">
        <Container layout="vertical" gap="sm">
          <Text variant="heading">{computer.name}</Text>
          <Text variant="caption" color="muted">{[computer.address, computer.os, computer.arch].filter(Boolean).join(' · ')}</Text>
          <Textarea aria-label="What this computer is for" value={draft} disabled={busy} onChange={event => setDraft(event.currentTarget.value)} />
          <Container layout="horizontal" gap="sm" wrap="wrap">
            <Button variant="outline" disabled={busy} onClick={() => { select(null); setMessage(''); }}>Back to computers</Button>
            <Button disabled={busy || draft === (computer.what_this_is ?? '')} onClick={() => void save()}>{busy ? 'Saving…' : 'Save note'}</Button>
          </Container>
        </Container>
      </Card> : null}
      {message ? <Container role="status"><Text variant="body">{message}</Text></Container> : null}
    </Container>
  );
}

export function mount(element: HTMLElement, props: Props) {
  const draw = ({ surfaceInput }: Props) => {
    const database = typeof surfaceInput?.database === 'string' ? surfaceInput.database : '';
    return <Computers key={database} database={database} />;
  };
  const stop = mountReactSurface(element, draw(props));
  return Object.assign(stop, { update: (next: Props) => stop.render?.(draw(next)) });
}
