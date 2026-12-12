// tools/ui/show/run-the-screen-an-ai-wrote/draw-the-answer.tsx
//
// PURPOSE
//   What the page draws when no screen came for an answer: no code with the call, none kept for its kind of operation and
//   none declared by the tool it ran. The answer is drawn as the shared designed view of a value (schema-value-view's
//   SchemaValueView): a list of records becomes a list of rows with their labels, one record a card of labelled facts, words
//   a paragraph, nothing an empty state. Raw JSON is never shown: the view has no raw-data toggle and hides ids and hashes.
//
//   drawTheAnswer(box, value)  draws `value` into `box` and answers the function that takes the drawing down again.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every element is a shared part (SchemaValueView and the parts it draws with); nothing here draws markup of its own.
//   2. Nothing here names a tool, an operation or a field: the value's shape picks the view (result-views.json).
//   3. The page's own words decide when this is drawn (runner.mjs); this file only draws.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { createRoot } from 'react-dom/client';
import { Container } from '../container';
import { SchemaValueView } from '../schema-value-view/SchemaValueView';

/** Draws the answer as the shared designed view. Answers the function that takes it down. */
export function drawTheAnswer(box: HTMLElement, value: unknown): () => void {
  const root = createRoot(box);
  root.render(<Container layout="vertical" gap="md" padding="md"><SchemaValueView value={value} /></Container>);
  return () => root.unmount();
}
