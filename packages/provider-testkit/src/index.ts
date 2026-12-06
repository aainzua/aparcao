import {
  SDK_VERSION,
  type ParkingFlow,
  type ParkingProvider,
} from '@aparcao/parking-sdk';

export const TESTKIT_VERSION = '0.1.0';

export const REQUIRED_CONFORMANCE_FLOWS: readonly ParkingFlow[] = [
  'prepaid',
  'prepaid-with-refund',
  'start-stop',
] as const;

export type ConformanceSuiteTarget = {
  providerId: string;
  flows: readonly ParkingFlow[];
  sdkVersion: string;
  provider?: ParkingProvider | undefined;
};

export function describeConformanceTarget(
  providerId: string,
  flows: readonly ParkingFlow[] = REQUIRED_CONFORMANCE_FLOWS,
  provider?: ParkingProvider | undefined,
): ConformanceSuiteTarget {
  const target: ConformanceSuiteTarget = {
    providerId,
    flows: [...flows],
    sdkVersion: SDK_VERSION,
  };
  if (provider !== undefined) {
    target.provider = provider;
  }
  return target;
}

export * from './types';
export * from './spy-provider';
export * from './conformance-suite';
