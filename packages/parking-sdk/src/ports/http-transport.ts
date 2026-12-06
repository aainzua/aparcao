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
  readonly allowedHosts: readonly string[];
  readonly allowCleartextHttp?: boolean | undefined;
}

export interface HttpTransport {
  send(request: HttpRequest): Promise<HttpResponse>;
}

/** Valida que una URL cumple el esquema permitido y la allowlist de hosts del adaptador. */
export function assertUrlAllowedByPolicy(url: string, policy: HttpPolicy): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    throw new SdkError('VALIDATION_ERROR', `Invalid HTTP request URL: ${url}`, {
      cause: error,
    });
  }

  const isHttps = parsed.protocol === 'https:';
  const isAllowedHttp = parsed.protocol === 'http:' && policy.allowCleartextHttp === true;
  if (!isHttps && !isAllowedHttp) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Disallowed protocol "${parsed.protocol}" for URL ${url}`,
    );
  }

  const normalizedHost = parsed.hostname.toLowerCase();
  const hostAllowed = policy.allowedHosts.some(
    (allowed) => allowed.toLowerCase() === normalizedHost,
  );
  if (!hostAllowed) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Host "${parsed.hostname}" is not allowed by adapter HTTP policy`,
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
    assertUrlAllowedByPolicy(request.url, this.policy);

    const controller = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let didTimeout = false;

    const onExternalAbort = (): void => {
      controller.abort(request.signal?.reason);
    };

    if (request.signal) {
      if (request.signal.aborted) {
        controller.abort(request.signal.reason);
      } else {
        request.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    if (request.timeoutMs !== undefined && request.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        didTimeout = true;
        controller.abort(new Error(`Request timed out after ${request.timeoutMs}ms`));
      }, request.timeoutMs);
    }

    try {
      const init: RequestInit = {
        method: request.method,
        signal: controller.signal,
      };
      if (request.headers !== undefined) {
        init.headers = { ...request.headers };
      }
      if (request.body !== undefined) {
        init.body = request.body;
      }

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
    } catch (error) {
      if (didTimeout) {
        throw new SdkError('OUTCOME_UNKNOWN', `HTTP request timed out: ${request.url}`, {
          retryable: true,
          cause: error,
        });
      }
      throw new SdkError('OFFLINE', `HTTP transport failed for ${request.url}`, {
        retryable: true,
        cause: error,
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
