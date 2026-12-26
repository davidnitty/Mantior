import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { setupGitHubWebhook } from '../setup';

const mockListWebhooks = jest.fn<() => Promise<{ data: Array<Record<string, unknown>> }>>();
const mockUpdateWebhook = jest.fn<() => Promise<unknown>>();
const mockCreateWebhook = jest.fn<() => Promise<unknown>>();

jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn(() => ({
    repos: {
      listWebhooks: mockListWebhooks,
      updateWebhook: mockUpdateWebhook,
      createWebhook: mockCreateWebhook,
    },
  })),
}));

const config = {
  owner: 'acme',
  repo: 'web',
  webhookUrl: 'https://ripplefix.example.com/webhook',
  secret: 'shared-secret',
};

describe('setupGitHubWebhook', () => {
  beforeEach(() => {
    mockListWebhooks.mockResolvedValue({ data: [] });
    mockUpdateWebhook.mockResolvedValue({});
    mockCreateWebhook.mockResolvedValue({});
  });

  it('creates the webhook when it does not exist', async () => {
    await setupGitHubWebhook(config, 'token');

    expect(mockCreateWebhook).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'web',
      config: {
        url: 'https://ripplefix.example.com/webhook',
        content_type: 'json',
        secret: 'shared-secret',
      },
      events: ['push', 'pull_request', 'check_suite'],
      active: true,
    });
    expect(mockUpdateWebhook).not.toHaveBeenCalled();
  });

  it('updates the webhook when the same URL already exists', async () => {
    mockListWebhooks.mockResolvedValue({
      data: [{ id: 99, config: { url: 'https://ripplefix.example.com/webhook' } }],
    });

    await setupGitHubWebhook(config, 'token');

    expect(mockUpdateWebhook).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'web',
      hook_id: 99,
      config: {
        url: 'https://ripplefix.example.com/webhook',
        content_type: 'json',
        secret: 'shared-secret',
      },
      events: ['push', 'pull_request', 'check_suite'],
      active: true,
    });
    expect(mockCreateWebhook).not.toHaveBeenCalled();
  });

  it('uses the events the caller asked for', async () => {
    await setupGitHubWebhook({ ...config, events: ['push'] }, 'token');

    expect(mockCreateWebhook).toHaveBeenCalledWith(expect.objectContaining({ events: ['push'] }));
  });

  it('reports a failing setup', async () => {
    mockListWebhooks.mockRejectedValue(new Error('API Error'));

    await expect(setupGitHubWebhook(config, 'token')).rejects.toThrow('API Error');
  });
});
