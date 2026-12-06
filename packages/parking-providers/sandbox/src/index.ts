import type { IntegrationMode } from '@aparcao/parking-sdk';

export { SDK_VERSION } from '@aparcao/parking-sdk';

export const SANDBOX_PROVIDER_ID = 'sandbox';
export const SANDBOX_MODE: IntegrationMode = 'sandbox';
export const SANDBOX_ADAPTER_VERSION = '0.1.0';

export const SANDBOX_PROFILES = [
  'sandbox-ops',
  'sandbox-start-stop',
  'sandbox-prepaid-strict',
] as const;

export type SandboxProfile = (typeof SANDBOX_PROFILES)[number];
