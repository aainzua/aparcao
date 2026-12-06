import { describe, expect, it } from 'vitest';
import {
  REQUIRED_CONFORMANCE_FLOWS,
  TESTKIT_VERSION,
  describeConformanceTarget,
} from '../src/index';

describe('@aparcao/provider-testkit smoke', () => {
  it('describes conformance targets for the three parking flows', () => {
    expect(TESTKIT_VERSION).toBe('0.1.0');
    expect(REQUIRED_CONFORMANCE_FLOWS).toEqual([
      'prepaid',
      'prepaid-with-refund',
      'start-stop',
    ]);

    const target = describeConformanceTarget('sandbox');
    expect(target).toEqual({
      providerId: 'sandbox',
      flows: ['prepaid', 'prepaid-with-refund', 'start-stop'],
      sdkVersion: '0.1.0',
    });
  });
});
