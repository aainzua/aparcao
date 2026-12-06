import { describe, expect, it } from 'vitest';
import {
  SANDBOX_ADAPTER_VERSION,
  SANDBOX_PROFILES,
  SANDBOX_PROVIDER_ID,
  SDK_VERSION,
} from '../src/index';

describe('@aparcao/provider-sandbox smoke', () => {
  it('exposes the three sandbox profiles and SDK version', () => {
    expect(SANDBOX_PROVIDER_ID).toBe('sandbox');
    expect(SANDBOX_ADAPTER_VERSION).toBe('0.1.0');
    expect(SDK_VERSION).toBe('0.1.0');
    expect(SANDBOX_PROFILES).toEqual([
      'sandbox-ops',
      'sandbox-start-stop',
      'sandbox-prepaid-strict',
    ]);
  });
});
