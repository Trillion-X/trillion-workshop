import React from 'react';
import { mountReactSurface } from '../../ui/show/react-surface-mount';
import { ScreenLookFullSurface } from './ScreenLookFullSurface';

type MountArgs = {
  el: HTMLElement;
  props?: Record<string, unknown>;
};

export default function mount({ el, props = {} }: MountArgs) {
  return mountReactSurface(el, React.createElement(ScreenLookFullSurface, props));
}
