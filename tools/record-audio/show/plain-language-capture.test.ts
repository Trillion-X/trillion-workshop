import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// record-audio's recording screen is record-voice-and-meetings' RecordAudioPanel (3a4947f547 dropped record-audio's copy).
const source = readFileSync(join(__dirname, '..', '..', 'record-voice-and-meetings', 'show', 'RecordAudioPanel.tsx'), 'utf8');

describe('record-audio visible copy boundary', () => {
  it('sanitizes capture failures and keeps raw diagnostics off the recording screen', () => {
    expect(source).toContain("from '../../ui/show/safe-error-card/sanitize-error-text'");
    expect(source).toContain('errorWords(');
    expect(source).not.toContain('{diagnostics.slice');
  });
});
