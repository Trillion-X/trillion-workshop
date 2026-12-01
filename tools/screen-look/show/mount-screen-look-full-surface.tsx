import React from 'react';
import { mountReactSurface } from '../../ui/show/react-surface-mount';
import { ScreenLookFullSurface, type ScreenLookFullSurfaceProps } from './ScreenLookFullSurface';

type MountArgs = {
  el: HTMLElement;
  props?: ScreenLookFullSurfaceProps;
};

export function mount(element: HTMLElement, { answer = {} }: { answer?: ScreenLookFullSurfaceProps } = {}) {
  return mountReactSurface(element, React.createElement(ScreenLookFullSurface, answer));
}

export default function mountSurface({ el, props }: MountArgs) {
  return mount(el, { answer: props });
}
