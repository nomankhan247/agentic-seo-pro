import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';

import { Agent, fetch } from 'undici';
import type { Headers as UndiciHeaders, Response as UndiciResponse } from 'undici';

export type RemoteLookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<LookupAddress[]>;

export interface HttpClientOptions {
  allowPrivateHosts: boolean;
  concurrency: number;
  perHostConcurrency: number;
  requestTimeoutMs: number;
  maxRedirects: number;
  maxResponseBytes: number;
  retries: number;
  allowCrossOriginRedirects?: boolean;
  maxTotalResponseBytes?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  userAgent: string;
  lookup?: RemoteLookup;
}

export interface HttpFetchError {
  code:
    | 'aborted'
    | 'dns_resolution_failed'
    | 'network_error'
    | 'policy'
    | 'redirect_limit'
    | 'response_too_large'
    | 'total_response_limit'
    | 'timeout';
  message: string;
  retryable: boolean;
}

export interface HttpFetchResult {
  requestedUrl: string;
  finalUrl: string;
  status: number | null;
  ok: boolean;
  headers: Readonly<Record<string, string>>;
  body: string;
  bytes: number;
  truncated: boolean;
  redirects: readonly string[];
  attempts: number;
  durationMs: number;
  error?: HttpFetchError;
}

export interface HttpClientStats {
  networkRequests: number;
  coalescedRequests: number;
  retries: number;
  bytesRead: number;
}

export interface HttpClient {
  readonly stats: HttpClientStats;
  fetch(url: string | URL, options?: { signal?: AbortSignal }): Promise<HttpFetchResult>;
  close(): Promise<void>;
}

export class NetworkPolicyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'NetworkPolicyError';
    this.code = code;
  }
}

export interface LookupAddress {
  address: string;
  family: number;
}

interface ResolvedRemoteUrl {
  url: URL;
  addresses: LookupAddress[];
}

const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_IN_FLIGHT_RESPONSE_BYTES = 64_000_000;

/**
 * Validate a URL before an outbound request. Every redirect is validated too,
 * preventing a public hostname from redirecting into a private network.
 */
export async function validateRemoteUrl(
  input: string | URL,
  allowPrivateHosts = false,
  lookup?: RemoteLookup,
  signal?: AbortSignal,
): Promise<URL> {
  const resolver = lookup ?? ((hostname, options) => dnsLookup(hostname, options));
  return (await resolveRemoteUrl(input, allowPrivateHosts, resolver, signal)).url;
}

async function resolveRemoteUrl(
  input: string | URL,
  allowPrivateHosts: boolean,
  lookup: RemoteLookup,
  signal?: AbortSignal,
): Promise<ResolvedRemoteUrl> {
  const url = parseRemoteUrl(input);
  const hostname = stripIpv6Brackets(url.hostname).toLowerCase();
  if (!allowPrivateHosts && (hostname === 'localhost' || hostname.endsWith('.localhost'))) {
    throw new NetworkPolicyError('private_host', `Loopback or private host is blocked: ${hostname}`);
  }

  const literalVersion = isIP(hostname);
  if (literalVersion !== 0) {
    if (!allowPrivateHosts && isNonPublicAddress(hostname)) {
      throw new NetworkPolicyError('private_host', `Loopback or private address is blocked: ${hostname}`);
    }
    return { url, addresses: [{ address: hostname, family: literalVersion }] };
  }

  let addresses: LookupAddress[];
  try {
    signal?.throwIfAborted();
    addresses = await withSignal(lookup(hostname, { all: true, verbatim: true }), signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new NetworkPolicyError(
      'dns_resolution_failed',
      `DNS resolution failed for ${hostname}: ${errorMessage(error)}`,
    );
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new NetworkPolicyError('dns_resolution_failed', `DNS returned no addresses for ${hostname}`);
  }
  const normalized = addresses.filter(({ address, family }) => (
    (family === 4 || family === 6) && isIP(address) === family
  ));
  if (normalized.length === 0) {
    throw new NetworkPolicyError('dns_resolution_failed', `DNS returned no valid addresses for ${hostname}`);
  }
  const blocked = normalized.find(({ address }) => isNonPublicAddress(address));
  if (!allowPrivateHosts && blocked) {
    throw new NetworkPolicyError(
      'private_host',
      `Hostname ${hostname} resolves to a loopback or private address: ${blocked.address}`,
    );
  }
  return { url, addresses: normalized };
}

function parseRemoteUrl(input: string | URL): URL {
  let url: URL;
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch {
    throw new NetworkPolicyError('invalid_url', `Invalid URL: ${String(input)}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new NetworkPolicyError('invalid_protocol', `Only HTTP and HTTPS URLs are allowed: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new NetworkPolicyError('credentials', 'URLs containing credentials are not allowed');
  }
  if (!url.hostname) {
    throw new NetworkPolicyError('hostname', 'URL must include a hostname');
  }

  url.hash = '';
  return url;
}

export function isNonPublicAddress(input: string): boolean {
  const address = stripIpv6Brackets(input).toLowerCase();
  const version = isIP(address);
  if (version === 4) return isNonPublicIpv4(address);
  if (version !== 6) return true;

  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (mapped?.[1]) return isNonPublicIpv4(mapped[1]);

  const normalized = expandIpv6(address);
  if (!normalized) return true;
  const first = normalized[0] ?? 0;
  const second = normalized[1] ?? 0;
  const third = normalized[2] ?? 0;
  const fourth = normalized[3] ?? 0;

  if (normalized.every((part) => part === 0)) return true; // unspecified ::
  if (normalized.slice(0, 7).every((part) => part === 0) && normalized[7] === 1) return true; // ::1
  if ((first & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (first === 0x0100 && second === 0 && third === 0 && (fourth === 0 || fourth === 1)) return true; // discard/dummy 100::/64 blocks
  if (first === 0x0064 && second === 0xff9b && third === 1) return true; // local-use NAT64 64:ff9b:1::/48
  if (first === 0x2001 && (second & 0xfe00) === 0) return true; // IETF special-purpose 2001::/23
  if (first === 0x2001 && second === 0x0db8) return true; // documentation 2001:db8::/32
  if (first === 0x3fff && (second & 0xf000) === 0) return true; // documentation 3fff::/20
  if (first === 0x5f00) return true; // non-global SRv6 SIDs 5f00::/16

  const mappedPrefix = normalized.slice(0, 5).every((part) => part === 0) && normalized[5] === 0xffff;
  if (mappedPrefix) return true;

  const translatedPrefix = normalized.slice(0, 4).every((part) => part === 0)
    && normalized[4] === 0xffff
    && normalized[5] === 0;
  if (translatedPrefix) return true;

  const compatiblePrefix = normalized.slice(0, 6).every((part) => part === 0);
  if (compatiblePrefix) return true;

  const nat64Prefix = first === 0x0064 && second === 0xff9b && normalized.slice(2, 6).every((part) => part === 0);
  if (nat64Prefix) return isNonPublicIpv4(ipv4FromWords(normalized[6] ?? 0, normalized[7] ?? 0));

  if (first === 0x2002) return true; // 6to4 transition range
  return false;
}

function ipv4FromWords(high: number, low: number): string {
  return [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join('.');
}

export function createHttpClient(input: HttpClientOptions): HttpClient {
  const options = normalizeOptions(input);
  const globalSemaphore = new Semaphore(options.concurrency);
  const hostSemaphores = new Map<string, Semaphore>();
  const dispatchers = new Map<string, Agent>();
  const requests = new Map<string, Promise<HttpFetchResult>>();
  const byteBudget = new ByteBudget(options.maxTotalResponseBytes);
  const stats: HttpClientStats = {
    networkRequests: 0,
    coalescedRequests: 0,
    retries: 0,
    bytesRead: 0,
  };

  return {
    stats,
    fetch(inputUrl, requestOptions = {}) {
      const key = canonicalRequestKey(inputUrl);
      const existing = requests.get(key);
      if (existing) {
        stats.coalescedRequests += 1;
        return existing;
      }

      const promise = executeRequest(
        key,
        options,
        stats,
        globalSemaphore,
        hostSemaphores,
        dispatchers,
        byteBudget,
        byteBudget.issue(),
        requestOptions.signal,
      );
      requests.set(key, promise);
      const clear = (): void => {
        if (requests.get(key) === promise) requests.delete(key);
      };
      void promise.then(clear, clear);
      return promise;
    },
    async close() {
      await Promise.all([...dispatchers.values()].map(async (dispatcher) => {
        try {
          await dispatcher.close();
        } catch {
          // Requests already capture transport failures; cleanup is best effort.
        }
      }));
      dispatchers.clear();
    },
  };
}

async function executeRequest(
  requestedUrl: string,
  options: Required<HttpClientOptions>,
  stats: HttpClientStats,
  globalSemaphore: Semaphore,
  hostSemaphores: Map<string, Semaphore>,
  dispatchers: Map<string, Agent>,
  byteBudget: ByteBudget,
  budgetTicket: number,
  externalSignal?: AbortSignal,
): Promise<HttpFetchResult> {
  try {
    return await executeRequestWithBudget(
      requestedUrl,
      options,
      stats,
      globalSemaphore,
      hostSemaphores,
      dispatchers,
      byteBudget,
      budgetTicket,
      externalSignal,
    );
  } finally {
    byteBudget.finish(budgetTicket);
  }
}

async function executeRequestWithBudget(
  requestedUrl: string,
  options: Required<HttpClientOptions>,
  stats: HttpClientStats,
  globalSemaphore: Semaphore,
  hostSemaphores: Map<string, Semaphore>,
  dispatchers: Map<string, Agent>,
  byteBudget: ByteBudget,
  budgetTicket: number,
  externalSignal?: AbortSignal,
): Promise<HttpFetchResult> {
  const started = performance.now();
  let lastFailure: HttpFetchResult | undefined;
  if (externalSignal?.aborted) {
    return failureResult(requestedUrl, 1, started, 'aborted', abortReason(externalSignal), false);
  }
  let releaseGlobal: () => void;
  try {
    releaseGlobal = await globalSemaphore.acquire(externalSignal);
  } catch {
    return failureResult(
      requestedUrl,
      1,
      started,
      'aborted',
      externalSignal ? abortReason(externalSignal) : 'Request aborted',
      false,
    );
  }

  try {
    for (let attempt = 1; attempt <= options.retries + 1; attempt += 1) {
      if (externalSignal?.aborted) {
        return failureResult(
          requestedUrl,
          attempt,
          started,
          'aborted',
          abortReason(externalSignal),
          false,
        );
      }

      const result = await requestAttempt(
        requestedUrl,
        attempt,
        options,
        stats,
        hostSemaphores,
        dispatchers,
        byteBudget,
        budgetTicket,
        externalSignal,
        started,
      );
      lastFailure = result;

      const retryableStatus = result.status !== null && TRANSIENT_STATUSES.has(result.status);
      const retryableError = result.error?.retryable === true;
      if ((!retryableStatus && !retryableError) || attempt > options.retries || externalSignal?.aborted) {
        return result;
      }

      stats.retries += 1;
      const retryAfter = parseRetryAfter(result.headers['retry-after']);
      const exponential = options.retryBaseDelayMs * (2 ** (attempt - 1));
      const jitter = Math.floor(exponential * 0.2 * Math.random());
      const delay = Math.min(options.maxRetryDelayMs, retryAfter ?? exponential + jitter);
      try {
        await abortableDelay(delay, externalSignal);
      } catch {
        return failureResult(
          requestedUrl,
          attempt,
          started,
          'aborted',
          externalSignal ? abortReason(externalSignal) : 'Request aborted',
          false,
        );
      }
    }

    return lastFailure ?? failureResult(
      requestedUrl,
      1,
      started,
      'network_error',
      'Request failed without a result',
      false,
    );
  } finally {
    releaseGlobal();
  }
}

async function requestAttempt(
  requestedUrl: string,
  attempt: number,
  options: Required<HttpClientOptions>,
  stats: HttpClientStats,
  hostSemaphores: Map<string, Semaphore>,
  dispatchers: Map<string, Agent>,
  byteBudget: ByteBudget,
  budgetTicket: number,
  externalSignal: AbortSignal | undefined,
  started: number,
): Promise<HttpFetchResult> {
  let resolved: ResolvedRemoteUrl | undefined;
  let allowedOrigin: string | undefined;
  const redirects: string[] = [];

  while (true) {
    let response: Awaited<ReturnType<typeof fetch>>;
    let releaseHost: (() => void) | undefined;
    const timeoutController = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(new Error(`Request timed out after ${options.requestTimeoutMs}ms`));
    }, options.requestTimeoutMs);
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, timeoutController.signal])
      : timeoutController.signal;

    try {
      resolved ??= await resolveRemoteUrl(
        requestedUrl,
        options.allowPrivateHosts,
        options.lookup,
        signal,
      );
      allowedOrigin ??= resolved.url.origin;
      if (redirects.length === 0) redirects.push(resolved.url.href);
      const pinnedAddress = selectPinnedAddress(resolved.addresses, attempt);
      const activeDispatcher = getPinnedDispatcher(
        dispatchers,
        resolved.url.origin,
        pinnedAddress,
        options.requestTimeoutMs,
        options.perHostConcurrency,
      );
      const current = resolved.url;
      const hostSemaphore = getHostSemaphore(hostSemaphores, current.host, options.perHostConcurrency);
      releaseHost = await hostSemaphore.acquire(signal);
      stats.networkRequests += 1;
      response = await fetch(current, {
        dispatcher: activeDispatcher,
        redirect: 'manual',
        signal,
        headers: {
          accept: 'text/html, text/markdown, text/plain, application/xml, application/json;q=0.9, */*;q=0.1',
          'user-agent': options.userAgent,
        },
      });
    } catch (error) {
      clearTimeout(timeout);
      releaseHost?.();
      if (error instanceof NetworkPolicyError) {
        if (error.code === 'dns_resolution_failed') {
          return failureResult(
            requestedUrl,
            attempt,
            started,
            'dns_resolution_failed',
            error.message,
            true,
            resolved?.url.href ?? requestedUrl,
            redirects.length > 0 ? redirects : [requestedUrl],
          );
        }
        return policyFailure(
          requestedUrl,
          attempt,
          started,
          error,
          resolved?.url.href ?? requestedUrl,
          redirects.length > 0 ? redirects : [requestedUrl],
        );
      }
      const aborted = externalSignal?.aborted === true;
      return failureResult(
        requestedUrl,
        attempt,
        started,
        aborted ? 'aborted' : timedOut ? 'timeout' : 'network_error',
        aborted && externalSignal ? abortReason(externalSignal) : errorMessage(error),
        !aborted,
        resolved?.url.href ?? requestedUrl,
        redirects.length > 0 ? redirects : [requestedUrl],
      );
    }

    try {
      const current = resolved.url;
      const headers = headersToRecord(response.headers);
      if (REDIRECT_STATUSES.has(response.status) && headers.location) {
        await response.body?.cancel().catch(() => undefined);
        if (redirects.length - 1 >= options.maxRedirects) {
          return {
            requestedUrl,
            finalUrl: current.href,
            status: response.status,
            ok: false,
            headers,
            body: '',
            bytes: 0,
            truncated: false,
            redirects,
            attempts: attempt,
            durationMs: elapsed(started),
            error: {
              code: 'redirect_limit',
              message: `Redirect limit of ${options.maxRedirects} exceeded`,
              retryable: false,
            },
          };
        }

        try {
          const nextUrl = parseRemoteUrl(new URL(headers.location, current));
          if (!options.allowCrossOriginRedirects && !redirectDestinationAllowed(allowedOrigin, nextUrl)) {
            throw new NetworkPolicyError(
              'cross_origin_redirect',
              `Cross-origin redirect is blocked: ${current.origin} -> ${nextUrl.origin}`,
            );
          }
          const next = await resolveRemoteUrl(
            nextUrl,
            options.allowPrivateHosts,
            options.lookup,
            signal,
          );
          resolved = next;
          redirects.push(next.url.href);
        } catch (error) {
          if (!(error instanceof NetworkPolicyError)) {
            const aborted = externalSignal?.aborted === true;
            return failureResult(
              requestedUrl,
              attempt,
              started,
              aborted ? 'aborted' : timedOut ? 'timeout' : 'network_error',
              aborted && externalSignal ? abortReason(externalSignal) : errorMessage(error),
              !aborted,
              current.href,
              redirects,
            );
          }
          if (error.code === 'dns_resolution_failed') {
            return failureResult(
              requestedUrl,
              attempt,
              started,
              'dns_resolution_failed',
              error.message,
              true,
              current.href,
              redirects,
            );
          }
          return policyFailure(
            requestedUrl,
            attempt,
            started,
            error,
            current.href,
            redirects,
            response.status,
            headers,
          );
        }
        continue;
      }

      if (TRANSIENT_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        return {
          requestedUrl,
          finalUrl: current.href,
          status: response.status,
          ok: false,
          headers,
          body: '',
          bytes: 0,
          truncated: false,
          redirects,
          attempts: attempt,
          durationMs: elapsed(started),
        };
      }

      let bufferedBody: Awaited<ReturnType<typeof readBoundedBody>>;
      let body: Awaited<ReturnType<ByteBudget['commit']>>;
      try {
        bufferedBody = await readBoundedBody(response, options.maxResponseBytes);
        clearTimeout(timeout);
        releaseHost?.();
        releaseHost = undefined;
        body = await byteBudget.commit(budgetTicket, bufferedBody, externalSignal);
      } catch (error) {
        const aborted = externalSignal?.aborted === true;
        return failureResult(
          requestedUrl,
          attempt,
          started,
          aborted ? 'aborted' : timedOut ? 'timeout' : 'network_error',
          aborted && externalSignal ? abortReason(externalSignal) : errorMessage(error),
          !aborted,
          current.href,
          redirects,
        );
      }
      stats.bytesRead += body.bytes;
      const base = {
        requestedUrl,
        finalUrl: current.href,
        status: response.status,
        ok: response.ok && !body.truncated,
        headers,
        body: new TextDecoder(contentCharset(response.headers.get('content-type'))).decode(body.data),
        bytes: body.bytes,
        truncated: body.truncated,
        redirects,
        attempts: attempt,
        durationMs: elapsed(started),
      } satisfies Omit<HttpFetchResult, 'error'>;

      return body.truncated
        ? {
            ...base,
            error: {
              code: body.limit === 'total' ? 'total_response_limit' : 'response_too_large',
              message: body.limit === 'total'
                ? `Audit response data exceeded the ${options.maxTotalResponseBytes}-byte aggregate limit`
                : `Response exceeded the ${options.maxResponseBytes}-byte limit`,
              retryable: false,
            },
          }
        : base;
    } finally {
      clearTimeout(timeout);
      releaseHost?.();
    }
  }
}

function redirectDestinationAllowed(allowedOrigin: string, destination: URL): boolean {
  const source = new URL(allowedOrigin);
  if (source.origin === destination.origin) return true;
  return source.protocol === 'http:'
    && destination.protocol === 'https:'
    && source.hostname === destination.hostname
    && source.port === destination.port;
}

async function readBoundedBody(
  response: UndiciResponse,
  maximumBytes: number,
): Promise<{ data: Uint8Array; bytes: number; truncated: boolean; limit: 'response' | null }> {
  if (!response.body) return { data: new Uint8Array(), bytes: 0, truncated: false, limit: null };
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;
  let limit: 'response' | null = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const responseRemaining = maximumBytes - bytes;
      const allowed = Math.min(value.byteLength, responseRemaining);
      if (allowed > 0) {
        chunks.push(value.subarray(0, allowed));
        bytes += allowed;
      }
      if (allowed < value.byteLength) {
        truncated = true;
        limit = 'response';
        await reader.cancel('response byte limit reached').catch(() => undefined);
        break;
      }
      if (bytes === maximumBytes) {
        const next = await reader.read();
        if (!next.done) {
          truncated = true;
          limit = 'response';
          await reader.cancel('response byte limit reached').catch(() => undefined);
        }
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }

  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    data: joined,
    bytes,
    truncated,
    limit,
  };
}

class ByteBudget {
  remaining: number;
  private nextTicket = 0;
  private activeTicket = 0;
  private readonly completed = new Set<number>();
  private readonly waiters = new Map<number, () => void>();

  constructor(maximum: number) {
    this.remaining = maximum;
  }

  issue(): number {
    const ticket = this.nextTicket;
    this.nextTicket += 1;
    return ticket;
  }

  async commit(
    ticket: number,
    body: { data: Uint8Array; bytes: number; truncated: boolean; limit: 'response' | null },
    signal?: AbortSignal,
  ): Promise<{ data: Uint8Array; bytes: number; truncated: boolean; limit: 'response' | 'total' | null }> {
    await this.waitTurn(ticket, signal);
    const allowed = Math.min(body.bytes, this.remaining);
    this.remaining -= allowed;
    const totalTruncated = allowed < body.bytes;
    return {
      data: allowed === body.data.byteLength ? body.data : body.data.subarray(0, allowed),
      bytes: allowed,
      truncated: body.truncated || totalTruncated,
      limit: totalTruncated ? 'total' : body.limit,
    };
  }

  private async waitTurn(ticket: number, signal?: AbortSignal): Promise<void> {
    if (ticket === this.activeTicket) return;
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        this.waiters.delete(ticket);
        reject(asError(signal?.reason, 'Request aborted'));
      };
      const resume = (): void => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      this.waiters.set(ticket, resume);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  finish(ticket: number): void {
    this.completed.add(ticket);
    while (this.completed.delete(this.activeTicket)) {
      this.activeTicket += 1;
      this.waiters.get(this.activeTicket)?.();
      this.waiters.delete(this.activeTicket);
    }
  }
}

function selectPinnedAddress(addresses: LookupAddress[], attempt: number): LookupAddress {
  const address = addresses[(attempt - 1) % addresses.length];
  if (!address) throw new NetworkPolicyError('dns_resolution_failed', 'No validated address is available');
  return address;
}

function getPinnedDispatcher(
  dispatchers: Map<string, Agent>,
  origin: string,
  address: LookupAddress,
  timeoutMs: number,
  connections: number,
): Agent {
  const key = `${origin}\u0000${address.family}\u0000${address.address}`;
  const existing = dispatchers.get(key);
  if (existing) return existing;
  const family = address.family === 6 ? 6 : 4;
  const lookup: LookupFunction = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, [{ address: address.address, family }]);
    else callback(null, address.address, family);
  };
  const dispatcher = new Agent({
    connections,
    pipelining: 1,
    autoSelectFamily: false,
    connectTimeout: timeoutMs,
    connect: { lookup },
  });
  dispatchers.set(key, dispatcher);
  return dispatcher;
}

async function withSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(asError(signal.reason, 'Request aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

class Semaphore {
  private active = 0;
  private readonly queue: (() => void)[] = [];

  constructor(private readonly maximum: number) {}

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.active >= this.maximum) {
      await new Promise<void>((resolve, reject) => {
        let grant = (): void => undefined;
        const onAbort = (): void => {
          const index = this.queue.indexOf(grant);
          if (index >= 0) this.queue.splice(index, 1);
          reject(asError(signal?.reason, 'Request aborted while waiting for concurrency'));
        };
        grant = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        this.queue.push(grant);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    }
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.queue.shift()?.();
    };
  }
}

function normalizeOptions(input: HttpClientOptions): Required<HttpClientOptions> {
  const normalized = {
    ...input,
    concurrency: positiveInteger(input.concurrency, 'concurrency', 32),
    perHostConcurrency: positiveInteger(input.perHostConcurrency, 'perHostConcurrency', 16),
    requestTimeoutMs: positiveInteger(input.requestTimeoutMs, 'requestTimeoutMs', 300_000),
    maxRedirects: nonNegativeInteger(input.maxRedirects, 'maxRedirects', 10),
    maxResponseBytes: positiveInteger(input.maxResponseBytes, 'maxResponseBytes', 5_000_000),
    maxTotalResponseBytes: positiveInteger(
      input.maxTotalResponseBytes ?? input.maxResponseBytes * 32,
      'maxTotalResponseBytes',
      256_000_000,
    ),
    retries: nonNegativeInteger(input.retries, 'retries', 5),
    retryBaseDelayMs: nonNegativeInteger(input.retryBaseDelayMs ?? 100, 'retryBaseDelayMs', 60_000),
    maxRetryDelayMs: nonNegativeInteger(input.maxRetryDelayMs ?? 2_000, 'maxRetryDelayMs', 300_000),
    allowCrossOriginRedirects: input.allowCrossOriginRedirects ?? false,
    lookup: input.lookup ?? ((hostname, lookupOptions) => dnsLookup(hostname, lookupOptions)),
  };
  if (normalized.concurrency * normalized.maxResponseBytes > MAX_IN_FLIGHT_RESPONSE_BYTES) {
    throw new TypeError(
      `concurrency × maxResponseBytes must not exceed ${MAX_IN_FLIGHT_RESPONSE_BYTES} in-flight bytes`,
    );
  }
  return normalized;
}

function getHostSemaphore(
  semaphores: Map<string, Semaphore>,
  host: string,
  concurrency: number,
): Semaphore {
  const existing = semaphores.get(host);
  if (existing) return existing;
  const created = new Semaphore(concurrency);
  semaphores.set(host, created);
  return created;
}

function canonicalRequestKey(input: string | URL): string {
  try {
    const url = input instanceof URL ? new URL(input.href) : new URL(input);
    url.hash = '';
    return url.href;
  } catch {
    return String(input);
  }
}

function failureResult(
  requestedUrl: string,
  attempts: number,
  started: number,
  code: HttpFetchError['code'],
  message: string,
  retryable: boolean,
  finalUrl = requestedUrl,
  redirects: readonly string[] = [requestedUrl],
): HttpFetchResult {
  return {
    requestedUrl,
    finalUrl,
    status: null,
    ok: false,
    headers: {},
    body: '',
    bytes: 0,
    truncated: false,
    redirects,
    attempts,
    durationMs: elapsed(started),
    error: { code, message, retryable },
  };
}

function policyFailure(
  requestedUrl: string,
  attempts: number,
  started: number,
  error: unknown,
  finalUrl = requestedUrl,
  redirects: readonly string[] = [requestedUrl],
  status: number | null = null,
  headers: Readonly<Record<string, string>> = {},
): HttpFetchResult {
  return {
    requestedUrl,
    finalUrl,
    status,
    ok: false,
    headers,
    body: '',
    bytes: 0,
    truncated: false,
    redirects,
    attempts,
    durationMs: elapsed(started),
    error: {
      code: error instanceof NetworkPolicyError && error.code === 'dns_resolution_failed'
        ? 'dns_resolution_failed'
        : 'policy',
      message: errorMessage(error),
      retryable: false,
    },
  };
}

function headersToRecord(headers: UndiciHeaders): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => { result[key.toLowerCase()] = value; });
  return result;
}

function parseRetryAfter(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return undefined;
  return Math.max(0, time - Date.now());
}

async function abortableDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (milliseconds <= 0) return;
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(asError(signal.reason, 'Request aborted'));
      return;
    }
    let settled = false;
    const finish = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = (): void => finish(asError(signal?.reason, 'Request aborted'));
    const timer = setTimeout(() => finish(null), milliseconds);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function contentCharset(contentType: string | null): string {
  const charset = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType ?? '')?.[1];
  if (!charset) return 'utf-8';
  try {
    new TextDecoder(charset);
    return charset;
  } catch {
    return 'utf-8';
  }
}

function isNonPublicIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a = 0, b = 0, c = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 0 || b === 168)) return true;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function expandIpv6(address: string): number[] | null {
  const [head = '', tail = ''] = address.split('::');
  if (address.split('::').length > 2) return null;
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  if (!address.includes('::') && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const parts = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  if (parts.length !== 8) return null;
  const parsed = parts.map((part) => Number.parseInt(part || '0', 16));
  return parsed.some((part) => !Number.isInteger(part) || part < 0 || part > 0xffff) ? null : parsed;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function positiveInteger(value: number, name: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new TypeError(`${name} must be a positive integer no greater than ${maximum}`);
  }
  return value;
}

function nonNegativeInteger(value: number, name: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new TypeError(`${name} must be a non-negative integer no greater than ${maximum}`);
  }
  return value;
}

function elapsed(started: number): number {
  return Math.max(0, Math.round((performance.now() - started) * 100) / 100);
}

function abortReason(signal: AbortSignal): string {
  return errorMessage(signal.reason ?? new Error('Request aborted'));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asError(value: unknown, fallback: string): Error {
  if (value instanceof Error) return value;
  return new Error(typeof value === 'string' ? value : fallback);
}
