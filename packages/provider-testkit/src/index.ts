import { SDK_VERSION } from '@aparcao/parking-sdk';

export const TESTKIT_VERSION = '0.1.0';

export const REQUIRED_CONFORMANCE_FLOWS = [
  'prepaid',
  'prepaid-with-refund',
  'start-stop',
] as const;

export type ConformanceFlow = (typeof REQUIRED_CONFORMANCE_FLOWS)[number];

export type ConformanceSuiteTarget = {
  providerId: string;
  flows: readonly ConformanceFlow[];
  sdkVersion: string;
};

export function describeConformanceTarget(
  providerId: string,
  flows: readonly ConformanceFlow[] = REQUIRED_CONFORMANCE_FLOWS,
): ConformanceSuiteTarget {
  return {
    providerId,
    flows: [...flows],
    sdkVersion: SDK_VERSION,
  };
}
