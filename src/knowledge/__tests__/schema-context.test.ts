import { join } from 'node:path';

import { describe, expect, it } from '@jest/globals';

import type { BreakingChange } from '../../diff/engine';
import { SchemaContextProvider, renderSchemaContext } from '../schema-context';

describe('SchemaContextProvider', () => {
  const fixture = (name: string): string => join(process.cwd(), '__fixtures__', 'specs', name);

  const removal: BreakingChange = {
    type: 'endpoint_removed',
    severity: 'breaking',
    path: '/v1/charges',
    oldValue: '/v1/charges',
    message: 'Endpoint "/v1/charges" was removed.',
    confidence: 100,
  };

  const rename: BreakingChange = {
    type: 'endpoint_renamed',
    severity: 'breaking',
    path: '/v1/charges',
    oldValue: '/v1/charges',
    newValue: '/v2/payments',
    message: 'Endpoint "/v1/charges" renamed to "/v2/payments".',
    confidence: 70,
  };

  it('narrows the target spec to the endpoint the change lands on', async () => {
    const provider = await SchemaContextProvider.create(fixture('payment-api-v2.yaml'));
    expect(provider).toBeDefined();

    const context = provider?.contextFor(rename, [removal, rename]);
    expect(context?.apiName).toBe('Payment API');
    expect(context?.apiVersion).toBe('2.0.0');
    expect(context?.endpoints.map(endpoint => endpoint.path)).toEqual(['/v2/payments']);
    expect(context?.endpoints[0]?.method).toBe('POST');
  });

  it('follows a removed endpoint to its replacement', async () => {
    const provider = await SchemaContextProvider.create(fixture('payment-api-v2.yaml'));

    const context = provider?.contextFor(removal, [removal, rename]);
    expect(context?.endpoints.map(endpoint => endpoint.path)).toEqual(['/v2/payments']);
  });

  it('resolves the schemas the endpoint references', async () => {
    const provider = await SchemaContextProvider.create(fixture('payment-api-v2.yaml'));

    const context = provider?.contextFor(rename, [rename]);
    expect(Object.keys(context?.schemas ?? {}).sort()).toEqual([
      'PaymentRequest',
      'PaymentResponse',
    ]);
  });

  it('includes the schema that carries the new property', async () => {
    const provider = await SchemaContextProvider.create(fixture('payment-api-v2.yaml'));
    const change: BreakingChange = {
      type: 'property_renamed',
      severity: 'breaking',
      property: 'user',
      newProperty: 'customer',
      oldValue: 'user',
      newValue: 'customer',
      message: 'Property "user" renamed to "customer".',
      confidence: 70,
    };

    const context = provider?.contextFor(change, [change]);
    expect(context?.schemas.PaymentResponse).toBeDefined();
  });

  it('renders field names, types and the required list', async () => {
    const provider = await SchemaContextProvider.create(fixture('payment-api-v2.yaml'));

    const context = provider?.contextFor(rename, [rename]);
    const rendered = renderSchemaContext(context!);
    expect(rendered).toContain('API: Payment API 2.0.0');
    expect(rendered).toContain('POST /v2/payments');
    expect(rendered).toContain('amount_cents: integer');
    expect(rendered).toContain('required: amount_cents, currency, payment_token');
    expect(rendered).toContain('full_name: string');
  });

  it('returns undefined when the spec cannot be read', async () => {
    const provider = await SchemaContextProvider.create(
      join(process.cwd(), '__fixtures__', 'specs', 'missing.yaml'),
    );
    expect(provider).toBeUndefined();
  });
});
