import { describe, expect, it } from '@jest/globals';

import { extractClosedPullRequest } from '../handler';

describe('extractClosedPullRequest', () => {
  it('extracts a merged pull request with its merge commit', () => {
    const event = extractClosedPullRequest({
      action: 'closed',
      number: 7,
      repository: { full_name: 'acme/web' },
      pull_request: { number: 7, merged: true, merge_commit_sha: 'abc123' },
    });

    expect(event).toEqual({
      repo: 'acme/web',
      prNumber: 7,
      merged: true,
      mergeSha: 'abc123',
    });
  });

  it('extracts a pull request closed without merging', () => {
    const event = extractClosedPullRequest({
      action: 'closed',
      repository: { full_name: 'acme/web' },
      pull_request: { number: 8, merged: false, merge_commit_sha: null },
    });

    expect(event).toEqual({ repo: 'acme/web', prNumber: 8, merged: false, mergeSha: undefined });
  });

  it('drops an empty merge commit SHA', () => {
    const event = extractClosedPullRequest({
      action: 'closed',
      repository: { full_name: 'acme/web' },
      pull_request: { number: 9, merged: true, merge_commit_sha: '' },
    });

    expect(event?.merged).toBe(true);
    expect(event?.mergeSha).toBeUndefined();
  });

  it('ignores other actions and malformed payloads', () => {
    const opened = extractClosedPullRequest({
      action: 'opened',
      repository: { full_name: 'acme/web' },
      pull_request: { number: 7, merged: false },
    });
    expect(opened).toBeUndefined();

    expect(extractClosedPullRequest({ action: 'closed' })).toBeUndefined();
    expect(
      extractClosedPullRequest({
        action: 'closed',
        repository: { full_name: 'acme/web' },
        pull_request: {},
      }),
    ).toBeUndefined();
  });
});
