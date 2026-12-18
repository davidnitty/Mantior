import { describe, expect, it } from '@jest/globals';

import { sanitizeRepoUrl } from '../repo-cloner';

describe('sanitizeRepoUrl', () => {
  it('strips embedded credentials from an authenticated clone URL', () => {
    expect(sanitizeRepoUrl('https://x-access-token:ghs_secret@github.com/acme/web.git')).toBe(
      'https://github.com/acme/web.git',
    );
    expect(sanitizeRepoUrl('https://user:pass@gitlab.acme.com/group/app.git')).toBe(
      'https://gitlab.acme.com/group/app.git',
    );
  });

  it('leaves a plain URL unchanged', () => {
    expect(sanitizeRepoUrl('https://github.com/acme/web')).toBe('https://github.com/acme/web');
  });
});
