import { describe, expect, it } from 'vitest';
import {
  SDK_REACT_NATIVE_VERSION,
  SDK_VERSION,
  STORAGE_BACKENDS,
} from '../src/index';

describe('@aparcao/sdk-react-native smoke', () => {
  it('exposes storage backend identifiers and links SDK_VERSION', () => {
    expect(SDK_REACT_NATIVE_VERSION).toBe('0.1.0');
    expect(SDK_VERSION).toBe('0.1.0');
    expect(STORAGE_BACKENDS).toEqual({
      database: 'expo-sqlite',
      secureStore: 'expo-secure-store',
    });
  });
});
