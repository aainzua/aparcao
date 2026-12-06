import { z } from 'zod';

export const SDK_VERSION = '0.1.0';
export const SDK_PACKAGE_NAME = '@aparcao/parking-sdk';

export const sdkMetadataSchema = z.object({
  packageName: z.string().min(1),
  version: z.string().min(1),
  environment: z.enum(['demo', 'dev-real', 'prod-real']),
});

export type SdkMetadata = z.infer<typeof sdkMetadataSchema>;

export * from './contracts/primitives';
export * from './contracts/geography';
export * from './contracts/session';
export * from './contracts/operations';
export * from './contracts/providers';
