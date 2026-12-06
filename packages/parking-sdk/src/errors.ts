import type { SdkErrorCode } from './contracts/primitives';

export interface SdkErrorOptions {
  readonly retryable?: boolean | undefined;
  readonly providerCode?: string | undefined;
  readonly cause?: unknown;
}

export class SdkError extends Error {
  readonly code: SdkErrorCode;
  readonly retryable: boolean;
  readonly providerCode?: string | undefined;

  constructor(
    code: SdkErrorCode,
    message: string,
    options?: SdkErrorOptions | undefined,
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SdkError';
    this.code = code;
    this.retryable = options?.retryable ?? false;
    if (options?.providerCode !== undefined) {
      this.providerCode = options.providerCode;
    }
  }
}
