// The one case of the Agents Hub surface input that draws a screen, so it alone runs on a document (vitest.config.mjs);
// the surface's other cases are surface-input.test.ts.
import { describe, expect, it } from 'vitest';
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { AgentEditView } from '../../../../../agents-hub/packages/agents-hub/show/AgentEditView';

describe('Agents Hub addressed surface input', () => {
  it('keeps a contextual assistant name without modifying the stored profile', () => {
    const agent = { id: 'profile:internal', label: 'Internal role', model_refs: [], tool_refs: [], instruction_refs: [], memory_refs: [] };
    render(React.createElement(AgentEditView, { agent, displayLabel: 'Assistant name', models: [], runtimes: [], providerOptions: [],
      capabilityConfig: { icons: [] } as never, instructionBlocks: [], tools: [], onSave: async () => {}, onClose: () => {} }));
    expect(screen.getByLabelText('Agent name')).toHaveProperty('value', 'Assistant name');
    expect(screen.getByLabelText('Agent name')).toHaveProperty('readOnly', true);
    expect(agent.label).toBe('Internal role');
    cleanup();
  });
});
