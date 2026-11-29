import * as React from 'react';
import { Button } from '../../ui/show/button';
import { Card } from '../../ui/show/card';
import { Container } from '../../ui/show/container';
import { Text } from '../../ui/show/text';
import { mountReactSurface } from '../../ui/show/react-surface-mount/mount-react-surface';
import { runWorkshopTool } from '#workspace/workshop-tool-api';

const tool = 'tool:keep-tool-copies-in-step';
type Props = { surfaceInput?: Record<string, unknown> };
type Plan = { tools: Record<string, { state: string; upstream_commit?: string }> };
type Offered = { waiting?: { branch: string; created?: boolean }[]; refused?: unknown[]; conflicts?: unknown[] };

const stateWords: Record<string, string> = {
  'none-changed': 'Up to date', 'upstream-only': 'Update available', 'both-clean': 'Changes can be combined',
  'both-conflict': 'Needs review', 'project-only': 'Changed in this project', 'local-edit': 'Local edits', forked: 'Forked',
};

function ProjectTools({ repo, branch }: { repo: string; branch?: string }) {
  const [plan, setPlan] = React.useState<Plan | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const [offered, setOffered] = React.useState<Offered | null>(null);
  const pending = React.useRef(false);
  const read = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setPlan(null);
    setOffered(null);
    setMessage('');
    try {
      const { result } = await runWorkshopTool<Plan>(tool, { op: 'plan', repo, ...(branch ? { branch } : {}) });
      if (!result?.tools || typeof result.tools !== 'object') throw new Error('The project did not return its tool copies.');
      setPlan(result);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The project could not be read.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const offer = async () => {
    if (!plan || pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage('');
    try {
      const { result } = await runWorkshopTool<Offered>(tool, { op: 'apply', repo, plan, ...(branch ? { branch } : {}) });
      if (!result) throw new Error('The tool did not return a review receipt.');
      setOffered(result);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The update could not be offered.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const rows = Object.entries(plan?.tools ?? {}).sort(([left], [right]) => left.localeCompare(right));
  const hasUpdates = rows.some(([, value]) => ['upstream-only', 'both-clean'].includes(value.state));
  return (
    <Container layout="vertical" gap="md">
      <Text variant="title">Project tools</Text>
      {repo ? (
        <Container layout="vertical" gap="sm">
          {branch ? <Text variant="body" color="muted">Branch {branch}</Text> : null}
          <Container layout="horizontal" gap="sm" wrap="wrap">
            <Button variant="outline" disabled={busy} onClick={() => void read()}>{busy ? 'Working…' : plan ? 'Check again' : 'Check tool copies'}</Button>
            {hasUpdates ? <Button disabled={busy || Boolean(offered)} onClick={() => void offer()}>Offer updates for review</Button> : null}
          </Container>
          {plan && !rows.length ? <Text variant="body" color="muted">This project has no copied tools.</Text> : null}
          {rows.map(([name, value]) => (
            <Card key={name} variant="nested" padding="sm">
              <Container layout="horizontal" gap="sm" justifyContent="between" wrap="wrap">
                <Text variant="body">{name}</Text>
                <Text variant="body" color="muted">{stateWords[value.state] ?? value.state}</Text>
              </Container>
            </Card>
          ))}
          {offered ? <Container layout="vertical" gap="xs" role="status">
            {(offered.waiting ?? []).map(({ branch: name, created }) => <Text key={name} variant="body">{created ? 'Created' : 'Review branch'} {name}</Text>)}
            {offered.conflicts?.length ? <Text variant="body">{offered.conflicts.length} updates need conflict review.</Text> : null}
            {offered.refused?.length ? <Text variant="body">{offered.refused.length} updates were refused. Check the copies again before retrying.</Text> : null}
            {!offered.waiting?.length && !offered.conflicts?.length && !offered.refused?.length ? <Text variant="body">No review branch was created.</Text> : null}
          </Container> : null}
          {message ? <Container role="alert"><Text variant="body">{message}</Text></Container> : null}
        </Container>
      ) : <Text variant="body">Open this screen from a git project to see its tool copies.</Text>}
    </Container>
  );
}

export function mount(element: HTMLElement, props: Props) {
  const draw = ({ surfaceInput }: Props) => {
    const repo = typeof surfaceInput?.repo === 'string' ? surfaceInput.repo : '';
    const branch = typeof surfaceInput?.branch === 'string' ? surfaceInput.branch : undefined;
    return <ProjectTools key={JSON.stringify([repo, branch])} repo={repo} branch={branch} />;
  };
  const stop = mountReactSurface(element, draw(props));
  return Object.assign(stop, { update: (next: Props) => stop.render?.(draw(next)) });
}
