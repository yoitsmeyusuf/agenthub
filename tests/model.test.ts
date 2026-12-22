import { describe, it, expect } from 'vitest';
import { summarize, sessionId } from '../src/model.js';

describe('model', () => {
  it('summarize collapses and truncates', () => {
    expect(summarize('a\n\n  b\tc')).toBe('a b c');
    const s = summarize('x'.repeat(500));
    expect(s.length).toBe(160);
    expect(s.endsWith('…')).toBe(true);
  });
  it('sessionId namespaces by source', () => {
    expect(sessionId('opencode', 'ses_1')).toBe('opencode:ses_1');
  });
});
