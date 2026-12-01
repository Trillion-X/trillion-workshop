// tools/screens/show/visual-layer-intent/index.ts
//
// Public surface of drop-to-layer authoring.

export {
  readVisualLayerDrop,
  canPaintDataTransfer,
  subjectAddressRef,
  createVisualLayerSubjectResolver,
} from './visual-layer-intent';
export type { VisualLayerDrop } from './visual-layer-intent';
export { isVisualLayerStackRecord } from './visual-layer-types';
export type {
  AddressRef, CapabilityInvocation, CapabilityRef, VisualLayerComposite,
  VisualLayerDescriptor, VisualLayerFrame, VisualLayerOrder, VisualLayerStackRecord,
} from './visual-layer-types';
