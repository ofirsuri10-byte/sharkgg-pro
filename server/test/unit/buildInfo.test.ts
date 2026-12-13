import { describe, expect, it } from 'vitest';

import { runningCommit } from '../../src/lib/buildInfo';

describe('runningCommit (/health commit)', () => {
  it('returns the full Render commit SHA', () => {
    const sha = '5e6e0e5a1b2c3d4e5f60718293a4b5c6d7e8f901';
    expect(runningCommit({ RENDER_GIT_COMMIT: sha })).toBe(sha);
  });
  it('trims whitespace and lower-cases', () => {
    expect(runningCommit({ RENDER_GIT_COMMIT: ' 5E6E0E5 \n' })).toBe('5e6e0e5');
  });
  it('is null when unset or empty (local dev)', () => {
    expect(runningCommit({})).toBeNull();
    expect(runningCommit({ RENDER_GIT_COMMIT: '' })).toBeNull();
  });
  it('is null for anything that is not a hex SHA', () => {
    expect(runningCommit({ RENDER_GIT_COMMIT: 'main' })).toBeNull();
    expect(runningCommit({ RENDER_GIT_COMMIT: 'abc12' })).toBeNull();
    expect(runningCommit({ RENDER_GIT_COMMIT: 'postgres://x:y@h/db' })).toBeNull();
    expect(runningCommit({ RENDER_GIT_COMMIT: 'a'.repeat(41) })).toBeNull();
  });
});
