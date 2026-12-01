import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FILTER_TOGGLE_HASH, FILTER_TOGGLE_SCRIPT } from '../../src/lib/ui/filter-toggle.mjs';

describe('filter toggle script', () => {
  it('is allowed by its own CSP hash', () => {
    const digest = createHash('sha256').update(FILTER_TOGGLE_SCRIPT, 'utf8').digest('base64');
    expect(FILTER_TOGGLE_HASH).toBe(`sha256-${digest}`);
  });

  it('is one line that can sit inside a <script> element', () => {
    expect(FILTER_TOGGLE_SCRIPT).not.toMatch(/\n/);
    expect(FILTER_TOGGLE_SCRIPT.toLowerCase()).not.toContain('</script');
  });
});
