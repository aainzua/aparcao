import { z } from 'zod';
import { SDK_PACKAGE_NAME, SDK_VERSION } from './version';

export { SDK_PACKAGE_NAME, SDK_VERSION };

export const sdkMetadataSchema = z.object({
  packageName: z.string().min(1),
  version: z.string().min(1),
  environment: z.enum(['demo', 'dev-real', 'prod-real']),
});

export type SdkMetadata = z.infer<typeof sdkMetadataSchema>;

export * from './errors';
export * from './contracts/primitives';
export * from './contracts/geography';
export * from './contracts/session';
export * from './contracts/operations';
export * from './contracts/providers';
export * from './ports/clock';
export * from './ports/id-generator';
export * from './ports/http-transport';
export * from './ports/storage';
export * from './ports/navigator-and-logger';
export * from './registry/provider-registry';
export * from './registry/provider-resolver';
export * from './orchestrator/state-machine';
export * from './orchestrator/hash';
export * from './orchestrator/parking-orchestrator';
export * from './orchestrator/parking-client';
