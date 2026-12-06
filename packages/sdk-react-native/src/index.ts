export { SDK_VERSION } from '@aparcao/parking-sdk';

export const SDK_REACT_NATIVE_VERSION = '0.1.0';

export const STORAGE_BACKENDS = {
  database: 'expo-sqlite',
  secureStore: 'expo-secure-store',
} as const;

export {
  ExpoSqliteOperationStore,
  SCHEMA_MIGRATIONS,
  type AssertExpoSqliteDriverCompatible,
  type SqliteDriver,
  type SqliteMigration,
  type SqliteParam,
} from './sqlite-operation-store';

export {
  ExpoSecureTokenStore,
  buildSecureStoreKey,
  type AssertExpoSecureStoreDriverCompatible,
  type SecureStoreDriver,
} from './secure-token-store';
