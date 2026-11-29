import * as React from 'react';
import { Button } from '../../ui/show/button';
import { Card } from '../../ui/show/card';
import { Container } from '../../ui/show/container';
import { Input } from '../../ui/show/input';
import { Text } from '../../ui/show/text';
import { mountReactSurface } from '../../ui/show/react-surface-mount/mount-react-surface';

type Ai = { client_id: string; name: string | null; ended_text: string | null; ended_by: string | null; idle_limit_days: number | null };
type OwnerAnswer = { ais: Ai[] };
const connectedPath = '/api/auth/connected';

async function ownerRequest<T>(path: string, init: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, credentials: 'same-origin', cache: 'no-store' });
  const answer = await response.json();
  if (!response.ok) throw new Error(typeof answer?.message === 'string' ? answer.message : 'Sign in again to manage connected AIs.');
  return answer;
}

function ConnectedAis({ ownClient }: { ownClient: string }) {
  const [rows, setRows] = React.useState<Ai[] | null>(null);
  const [selected, select] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState('');
  const [message, setMessage] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [revision, retry] = React.useState(0);
  const write = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => write.current?.abort(), []);

  const read = async (signal: AbortSignal) => {
    const answer = await ownerRequest<OwnerAnswer>(connectedPath, { signal });
    if (!Array.isArray(answer.ais)) throw new Error('The sign-in service did not return connected AIs.');
    return answer.ais.filter(ai => ai.client_id !== ownClient);
  };
  React.useEffect(() => {
    const request = new AbortController();
    void read(request.signal).then(list => { if (!request.signal.aborted) setRows(list); }, error => {
      if (!request.signal.aborted) setMessage(error instanceof Error ? error.message : 'Connected AIs could not be read.');
    });
    return () => request.abort();
  }, [ownClient, revision]);

  const current = rows?.find(ai => ai.client_id === selected);
  const days = draft.trim() ? Number(draft) : null;
  const valid = days === null || (Number.isSafeInteger(days) && days > 0);
  const save = async () => {
    if (!current || !valid || write.current) return;
    const request = new AbortController();
    write.current = request;
    setBusy(true);
    setMessage('');
    try {
      await ownerRequest(`${connectedPath}/limit`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientId: current.client_id, days }), signal: request.signal,
      });
      const list = await read(request.signal);
      if (list.find(ai => ai.client_id === current.client_id)?.idle_limit_days !== days) throw new Error('The sign-in service did not confirm the new limit.');
      if (!request.signal.aborted) { setRows(list); setMessage('Access limit saved.'); }
    } catch (error) {
      if (!request.signal.aborted) setMessage(error instanceof Error ? error.message : 'The access limit could not be saved.');
    } finally {
      write.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  };

  return (
    <Container layout="vertical" gap="md">
      <Text variant="title">AIs</Text>
      {message ? <Container role="status"><Text variant="body">{message}</Text></Container> : null}
      {!rows ? (message ? <Button variant="outline" onClick={() => { setMessage(''); retry(value => value + 1); }}>Try again</Button> : <Text variant="body">Reading connected AIs…</Text>) : null}
      {rows?.length === 0 ? <Text variant="body" color="muted">No AI apps are connected to this sign-in.</Text> : null}
      {current ? (
        <Card variant="nested" padding="md">
          <Container layout="vertical" gap="sm">
            <Text variant="heading">{current.name || current.client_id}</Text>
            <Text variant="body" color="muted">End access after this many days without use. Leave it blank to keep access until you end it.</Text>
            <Input aria-label="Days without use" type="number" min={1} step={1} value={draft} disabled={busy} onChange={event => setDraft(event.currentTarget.value)} />
            <Container layout="horizontal" gap="sm" wrap="wrap">
              <Button variant="outline" disabled={busy} onClick={() => { select(null); setMessage(''); }}>Back to AIs</Button>
              <Button disabled={busy || !valid || days === current.idle_limit_days} onClick={() => void save()}>{busy ? 'Saving…' : 'Save access limit'}</Button>
            </Container>
          </Container>
        </Card>
      ) : rows?.map(ai => (
        <Card key={ai.client_id} variant="nested" padding="sm">
          <Container layout="horizontal" gap="sm" alignItems="center" justifyContent="between" wrap="wrap">
            <Container layout="vertical" gap="xs">
              <Text variant="body">{ai.name || ai.client_id}</Text>
              <Text variant="caption" color="muted">{ai.ended_text || (ai.ended_by ? 'Access ended' : 'Connected')}</Text>
            </Container>
            <Button variant="outline" size="sm" onClick={() => { select(ai.client_id); setDraft(ai.idle_limit_days === null ? '' : String(ai.idle_limit_days)); setMessage(''); }}>Access limit</Button>
          </Container>
        </Card>
      ))}
    </Container>
  );
}

export function mount(element: HTMLElement) {
  const ownClient = new URL('/workspace/client.json', element.ownerDocument.location?.href).href;
  return mountReactSurface(element, <ConnectedAis ownClient={ownClient} />);
}
