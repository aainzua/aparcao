import type { IntegrationMode } from '@aparcao/parking-sdk';
import { SANDBOX_ADAPTER_VERSION } from './internal';

export { SDK_VERSION } from '@aparcao/parking-sdk';

export const SANDBOX_PROVIDER_ID = 'sandbox';
export const SANDBOX_MODE: IntegrationMode = 'sandbox';
export { SANDBOX_ADAPTER_VERSION };

export const SANDBOX_PROFILES = [
  'sandbox-ops',
  'sandbox-start-stop',
  'sandbox-prepaid-strict',
] as const;

export type SandboxProfile = (typeof SANDBOX_PROFILES)[number];

export * from './zaragoza-data';
export * from './map-provider';
export * from './ops-provider';
