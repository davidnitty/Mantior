import { afterEach, describe, expect, it } from '@jest/globals';

import { logger } from '../logger';
import { initTracing } from '../tracing';

describe('initTracing', () => {
  afterEach(() => {
    delete process.env.ENABLE_TRACING;
  });

  it('does nothing when tracing is disabled', () => {
    delete process.env.ENABLE_TRACING;

    initTracing();

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns when tracing is enabled but not implemented yet', () => {
    process.env.ENABLE_TRACING = 'true';

    initTracing();

    expect(logger.warn).toHaveBeenCalled();
  });
});
