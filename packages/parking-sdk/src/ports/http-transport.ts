import { SdkError } from '../errors';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

export interface HttpRequest {
  readonly method: HttpMethod;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
}

export interface HttpPolicy {
  readonly allowedOrigins: readonly string[];
  readonly allowCleartextHttp?: boolean | undefined;
}

export interface HttpTransport {
  send(request: HttpRequest): Promise<HttpResponse>;
}

function sanitizeUrlForTelemetry(parsed: URL): string {
  return `${parsed.origin}${parsed.pathname}`;
}

function normalizeAllowedOrigins(origins: readonly string[]): Set<string> {
  const normalized = new Set<string>();
  for (const rawOrigin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(rawOrigin);
    } catch {
      throw new SdkError('VALIDATION_ERROR', 'Invalid origin in HTTP policy');
    }
    if (
      parsed.origin === 'null' ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.pathname !== '/' ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      throw new SdkError('VALIDATION_ERROR', `Invalid allowed origin "${parsed.origin}"`);
    }
    normalized.add(parsed.origin.toLowerCase());
  }
  return normalized;
}

/** Valida que una URL cumple el esquema permitido y la allowlist de orígenes completos (protocolo + host + puerto). */
export function assertUrlAllowedByPolicy(url: string, policy: HttpPolicy): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SdkError('VALIDATION_ERROR', 'Invalid HTTP request URL');
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `URLs with embedded credentials are not allowed (${sanitizeUrlForTelemetry(parsed)})`,
    );
  }

  const isHttps = parsed.protocol === 'https:';
  const isAllowedHttp = parsed.protocol === 'http:' && policy.allowCleartextHttp === true;
  if (!isHttps && !isAllowedHttp) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Disallowed protocol "${parsed.protocol}" for ${sanitizeUrlForTelemetry(parsed)}`,
    );
  }

  const allowedSet = normalizeAllowedOrigins(policy.allowedOrigins);
  if (parsed.origin === 'null' || !allowedSet.has(parsed.origin.toLowerCase())) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Origin "${parsed.origin}" is not allowed by adapter HTTP policy`,
    );
  }

  return parsed;
}

export class FetchHttpTransport implements HttpTransport {
  constructor(
    private readonly policy: HttpPolicy,
    private readonly fetchFn: typeof fetch = globalThis.fetch,
  ) {}

  async send(request: HttpRequest): Promise<HttpResponse> {
    const parsedUrl = assertUrlAllowedByPolicy(request.url, this.policy);
    const safeTarget = sanitizeUrlForTelemetry(parsedUrl);

    if (request.timeoutMs !== undefined) {
      if (!Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0) {
        throw new SdkError(
          'VALIDATION_ERROR',
          'HTTP timeoutMs must be a positive finite number',
        );
      }
    }

    if (request.signal?.aborted === true) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `HTTP request aborted before sending (${safeTarget})`,
        { retryable: false },
      );
    }

    const controller = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let didTimeout = false;
    let didExternalAbort = false;
    let rejectTimeoutPromise: ((reason?: unknown) => void) | undefined;

    const timeoutRace =
      request.timeoutMs !== undefined
        ? new Promise<never>((_resolve, reject) => {
            rejectTimeoutPromise = reject;
          })
        : undefined;

    const onExternalAbort = (): void => {
      didExternalAbort = true;
      controller.abort();
    };

    if (request.signal) {
      request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    if (request.timeoutMs !== undefined) {
      timeoutHandle = setTimeout(() => {
        didTimeout = true;
        const err = new Error(`Request timed out after ${request.timeoutMs}ms`);
        controller.abort(err);
        rejectTimeoutPromise?.(err);
      }, request.timeoutMs);
    }

    const isSafeToRetry = request.method === 'GET';

    try {
      const init: RequestInit = {
        method: request.method,
        redirect: 'error',
        signal: controller.signal,
      };
      if (request.headers !== undefined) {
        init.headers = { ...request.headers };
      }
      if (request.body !== undefined) {
        init.body = request.body;
      }

      const executeRequest = async (): Promise<HttpResponse> => {
        const response = await this.fetchFn(request.url, init);
        const bodyText = await response.text();
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });

        return {
          status: response.status,
          headers,
          bodyText,
        };
      };

      if (timeoutRace) {
        return await Promise.race([executeRequest(), timeoutRace]);
      }
      return await executeRequest();
    } catch {
      if (didTimeout || didExternalAbort) {
        throw new SdkError(
          'OUTCOME_UNKNOWN',
          `HTTP request did not complete for ${safeTarget}`,
          { retryable: isSafeToRetry },
        );
      }
      throw new SdkError('OFFLINE', `HTTP transport failed for ${safeTarget}`, {
        retryable: isSafeToRetry,
      });
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}
