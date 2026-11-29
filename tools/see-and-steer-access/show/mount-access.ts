import { mountDoorGrantScreen } from '#workspace/door-grant-screen';

type Props = { surfaceInput?: Record<string, unknown> };

export function mount(element: HTMLElement, props: Props) {
  let computer = props.surfaceInput?.computer;
  let stop = mountDoorGrantScreen(element, props);
  const dispose = () => stop();
  return Object.assign(dispose, { update(next: Props) {
    if (computer === next.surfaceInput?.computer) return;
    stop();
    computer = next.surfaceInput?.computer;
    stop = mountDoorGrantScreen(element, next);
  } });
}
