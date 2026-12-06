import { describe, expect, it } from 'vitest';
import {
  SDK_PACKAGE_NAME,
  SDK_VERSION,
  sdkMetadataSchema,
} from '../src/index';

describe('@aparcao/parking-sdk smoke', () => {
  it('exposes package version and validates metadata schema', () => {
    expect(SDK_VERSION).toBe('0.1.0');
    expect(SDK_PACKAGE_NAME).toBe('@aparcao/parking-sdk');

    const parsed = sdkMetadataSchema.parse({
      packageName: SDK_PACKAGE_NAME,
      version: SDK_VERSION,
      environment: 'demo',
    });

    expect(parsed.environment).toBe('demo');
  });
});
