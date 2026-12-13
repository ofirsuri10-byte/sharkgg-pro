import { API_BASE_URL } from '../config';
import { parseErrorBody } from '../lib/errorCodes';
import { applyCentsFields } from '../lib/money';

/**
 * Tiny JSON fetch wrapper for the Shark Poker REST API.
 *
 * Adds the base URL + `Content-Type`, attaches a bearer token when given,
 * enforces a connection timeout, and turns failures into a clear `Error`.
 */

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Plain object → JSON. A `FormData` is sent as `multipart/form-data`. */
  body?: unknown;
  token?: string | null;
  signal?: AbortSignal;
  /** ms before the request is aborted (default 12s). */
  timeoutMs?: number;
  /**
   * Don't treat a `401` as a dead session. For endpoints whose *authz*
   * failures come back as `401` (e.g. the deposit-request approver check)
   * rather than `403` — a role refusal there must not sign the user out.
   */
  ignoreUnauthorized?: boolean;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Machine-readable server code (e.g. `INSUFFICIENT_BALANCE`), when sent — see `lib/errorCodes`. */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const DEFAULT_TIMEOUT_MS = 12_000;

type UnauthorizedHandler = () => void;
let unauthorizedHandler: UnauthorizedHandler | null = null;

/**
 * Registered once by `AuthContext` (it clears the session there). Any
 * *authenticated* request (one sent with a token) that comes back 401 means
 * the server no longer accepts that JWT — e.g. it restarted and rotated
 * `JWT_SECRET`, or the token expired. Without this, the UI is left showing a
 * signed-in user with stale/empty data (see `/api/clubs/mine` going empty)
 * instead of bouncing to Login. A 401 on an *unauthenticated* call (e.g. bad
 * login credentials) must not trigger this — callers there pass no `token`.
 */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

export async function apiFetch<T>(
  path: string,
  {
    method = 'GET',
    body,
    token,
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    ignoreUnauthorized = false,
  }: ApiRequestOptions = {},
): Promise<T> {
  const url = `${API_BASE_URL}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (signal) {
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  const isForm =
    typeof FormData !== 'undefined' && body instanceof FormData;

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        // Let fetch set the multipart boundary itself for FormData bodies.
        ...(isForm ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body:
        body === undefined
          ? undefined
          : isForm
            ? (body as FormData)
            : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    // Network unreachable / DNS / TLS / timeout — never a server response.
    const reason =
      controller.signal.aborted && !signal?.aborted
        ? 'request timed out'
        : 'could not reach the server';
    throw new ApiError(
      0,
      `${reason} at ${API_BASE_URL} — is the backend running and on the same network?`,
    );
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  const data: unknown = text ? safeJsonParse(text) : null;

  if (!res.ok) {
    // `{ error: 'message', message, code }` (current), plus the older
    // `{ error: { code, message } }` / `{ error: 'Name', message }` shapes.
    const parsed = parseErrorBody(data);
    const message = parsed.message ?? `Request failed (${res.status})`;
    if (res.status === 401 && token && !ignoreUnauthorized) {
      unauthorizedHandler?.();
    }
    throw new ApiError(res.status, message, parsed.code);
  }

  // `*Cents` siblings are authoritative — see `lib/money`.
  return applyCentsFields(data) as T;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
