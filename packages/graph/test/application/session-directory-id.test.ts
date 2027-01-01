import { describe, expect, it } from 'vitest';

import { sessionIdFromDirectory } from '../../src/application/native-partition-session.js';

describe('native session directory identity', () => {
  const sessionId = '0123456789abcdef0123456789abcdef';

  it.each([
    ['/tmp/workspai/live/', sessionId],
    ['C:\\Users\\runner\\AppData\\Local\\Temp\\live\\', sessionId],
    ['\\\\server\\share\\workspai\\live\\', sessionId],
  ])('reads the trailing session ID from path %s', (prefix, id) => {
    expect(sessionIdFromDirectory(`${prefix}${id}`)).toBe(id);
  });

  it('rejects paths without a valid trailing session ID', () => {
    expect(() => sessionIdFromDirectory('C:\\Temp\\not-a-session')).toThrow('session-manifest');
  });
});
