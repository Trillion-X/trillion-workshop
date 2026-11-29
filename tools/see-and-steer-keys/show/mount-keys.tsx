import * as React from 'react';
import { Button } from '../../ui/show/button';
import { Card } from '../../ui/show/card';
import { Container } from '../../ui/show/container';
import { Input } from '../../ui/show/input';
import { Text } from '../../ui/show/text';
import { mountReactSurface } from '../../ui/show/react-surface-mount/mount-react-surface';
import { readJson } from '#workspace/api';

type Props = { surfaceInput?: Record<string, unknown> };
type Names = { names: string[] };
type SavedHosts = { name: string; hosts: string[] };

const pathTo = (operation: string, computer: string) => `/work/api/door/${operation}?computer=${encodeURIComponent(computer)}`;
const readNames = (computer: string, signal: AbortSignal) => readJson<Names>(pathTo('secrets:names', computer), { signal }, false, { applyFocus: false });

function AllowedHosts({ computer, name, onBack }: { computer: string; name: string; onBack: () => void }) {
  const [draft, setDraft] = React.useState('');
  const [message, setMessage] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const pending = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => pending.current?.abort(), []);

  const hosts = [...new Set(draft.split(/[\s,]+/).filter(Boolean))];
  const save = async () => {
    if (pending.current || !hosts.length) return;
    const operation = new AbortController();
    pending.current = operation;
    setBusy(true);
    setMessage('');
    try {
      const kept = await readJson<SavedHosts>(pathTo('secrets:hosts', computer), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
        body: JSON.stringify({ name, hosts }),
        signal: operation.signal,
      }, false, { applyFocus: false });
      const { names } = await readNames(computer, operation.signal);
      if (kept.name !== name || !Array.isArray(kept.hosts) || !names.includes(name)) {
        throw new Error('The vault did not confirm this change.');
      }
      if (!operation.signal.aborted) setMessage(`Allowed hosts saved: ${kept.hosts.join(', ')}`);
    } catch (error) {
      if (!operation.signal.aborted) setMessage(error instanceof Error ? error.message : 'The vault did not confirm this change.');
    } finally {
      pending.current = null;
      if (!operation.signal.aborted) setBusy(false);
    }
  };

  return (
    <Card variant="nested" padding="md">
      <Container layout="vertical" gap="sm">
        <Text variant="heading">{name}</Text>
        <Text variant="body" color="muted">Enter every host you want to allow. Saving replaces the previous list.</Text>
        <Input aria-label="Allowed hosts" value={draft} onChange={event => setDraft(event.currentTarget.value)} placeholder="api.example.com" disabled={busy} />
        <Container layout="horizontal" gap="sm" justifyContent="end" wrap="wrap">
          <Button variant="outline" onClick={onBack} disabled={busy}>Back to keys</Button>
          <Button disabled={busy || !hosts.length} onClick={() => void save()}>{busy ? 'Saving…' : 'Replace allowed hosts'}</Button>
        </Container>
        {message ? <Container role="status"><Text variant="body">{message}</Text></Container> : null}
      </Container>
    </Card>
  );
}

function VaultKeys({ computer }: { computer: string }) {
  const [answer, setAnswer] = React.useState<Names | null>(null);
  const [failure, setFailure] = React.useState('');
  const [selected, setSelected] = React.useState('');
  const [revision, setRevision] = React.useState(0);
  React.useEffect(() => {
    const operation = new AbortController();
    void readNames(computer, operation.signal).then(data => {
      if (!operation.signal.aborted) setAnswer(data);
    }, error => {
      if (!operation.signal.aborted) setFailure(error instanceof Error ? error.message : 'The vault did not answer.');
    });
    return () => operation.abort();
  }, [computer, revision]);

  if (selected) return <AllowedHosts computer={computer} name={selected} onBack={() => setSelected('')} />;
  if (failure) return (
    <Container layout="vertical" gap="sm" role="alert">
      <Text variant="body">{failure}</Text>
      <Button variant="outline" onClick={() => { setFailure(''); setRevision(last => last + 1); }}>Try again</Button>
    </Container>
  );
  if (!answer) return <Container role="status"><Text variant="body">Reading keys…</Text></Container>;
  if (!answer.names.length) return <Text variant="body" color="muted">No keys are held on this computer.</Text>;
  return answer.names.map(name => (
    <Card key={name} variant="nested" padding="sm">
      <Container layout="horizontal" gap="sm" alignItems="center" justifyContent="between" wrap="wrap">
        <Text variant="body">{name}</Text>
        <Button variant="outline" size="sm" onClick={() => setSelected(name)}>Allowed hosts</Button>
      </Container>
    </Card>
  ));
}

function Keys({ initialComputer }: { initialComputer: string }) {
  const [computer, setComputer] = React.useState(initialComputer);
  const [draft, setDraft] = React.useState('');
  return (
    <Container layout="vertical" gap="md">
      <Text variant="title">Keys</Text>
      {computer ? <>
        <Text variant="body" color="muted">{computer}</Text>
        <VaultKeys key={computer} computer={computer} />
      </> : (
        <Container as="form" layout="vertical" gap="sm" onSubmit={event => { event.preventDefault(); setComputer(draft.trim()); }}>
          <Text variant="body">Which computer holds your keys?</Text>
          <Input aria-label="Computer ID" value={draft} onChange={event => setDraft(event.currentTarget.value)} placeholder="Computer ID" />
          <Button type="submit" disabled={!draft.trim()}>Show keys</Button>
        </Container>
      )}
    </Container>
  );
}

export function mount(element: HTMLElement, props: Props) {
  const draw = ({ surfaceInput }: Props) => {
    const computer = typeof surfaceInput?.computer === 'string' ? surfaceInput.computer : new URLSearchParams(element.ownerDocument.location?.search).get('computer') ?? '';
    return <Keys key={computer} initialComputer={computer} />;
  };
  const stop = mountReactSurface(element, draw(props));
  return Object.assign(stop, { update: (next: Props) => stop.render?.(draw(next)) });
}
