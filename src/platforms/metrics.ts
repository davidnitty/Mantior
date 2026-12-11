import { metrics } from '../monitoring/metrics';

import type { PlatformClient, PlatformKind } from './platform';

/**
 * Instrument a platform client so every call it makes is counted.
 *
 * The count is taken at the seam, not inside each client, so GitHub, GitLab,
 * Bitbucket and Azure DevOps are all measured the same way - one label for
 * the platform, one for the operation.
 */
export function instrumentPlatformClient(
  client: PlatformClient,
  platform: PlatformKind,
): PlatformClient {
  return new Proxy(client, {
    get(target: PlatformClient, property: string | symbol, receiver: unknown): unknown {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') {
        return value;
      }

      const method = String(property);
      const call = value as (...args: unknown[]) => unknown;

      return (...args: unknown[]): unknown => {
        metrics.apiCalls.inc({ connector: platform, method });
        const started = Date.now();
        const result = call.apply(target, args);

        const observe = (): void => {
          metrics.apiCallDuration.observe(
            { connector: platform, method },
            (Date.now() - started) / 1000,
          );
        };

        if (result instanceof Promise) {
          return result.finally(observe);
        }
        observe();
        return result;
      };
    },
  });
}
