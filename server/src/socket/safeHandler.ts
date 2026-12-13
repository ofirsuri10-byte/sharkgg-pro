/**
 * One guard for every client → server socket event.
 *
 * Socket.io hands a listener exactly what the client sent, so a hostile or
 * buggy client can send no payload at all, `null`, a string, an array… A
 * listener that destructures its payload then throws *synchronously inside
 * the socket.io dispatcher*, which is an `uncaughtException` — and the process
 * handler for that shuts the server down (cancelling every open hand). So no
 * listener is ever registered bare:
 *
 *   • the arguments are normalised to `(payload, ack)` — `payload` is always a
 *     plain object (`{}` when the client sent anything else), `ack` is the
 *     trailing callback or `undefined`. Field-level validation stays in the
 *     handler, which must treat every field as untrusted.
 *   • anything the handler throws, or rejects with, is caught and reported
 *     through `onError` — it never reaches the process.
 */

export type SocketHandlerErrorReporter = (
  event: string,
  err: unknown,
  ack: ((res: unknown) => void) | undefined,
) => void;

/** A non-null, non-array object — the only payload shape handlers accept. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `[payload, ack]` from whatever the client sent. */
export function normalizeSocketArgs(
  args: unknown[],
): [Record<string, unknown>, ((res: unknown) => void) | undefined] {
  const last = args.length > 0 ? args[args.length - 1] : undefined;
  const ack = typeof last === 'function' ? (last as (res: unknown) => void) : undefined;
  const payload = isPlainObject(args[0]) ? args[0] : {};
  return [payload, ack];
}

/** Wrap one listener: normalised arguments in, no error out. */
export function safeSocketHandler(
  event: string,
  handler: (...args: any[]) => unknown,
  onError: SocketHandlerErrorReporter,
): (...args: unknown[]) => void {
  return (...args: unknown[]) => {
    const [payload, ack] = normalizeSocketArgs(args);
    const report = (err: unknown): void => {
      try {
        onError(event, err, ack);
      } catch (reportErr) {
        console.error(`[socket] error reporter for ${event} failed`, reportErr);
      }
    };
    try {
      const result = handler(payload, ack);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        (result as PromiseLike<unknown>).then(undefined, report);
      }
    } catch (err) {
      report(err);
    }
  };
}

/**
 * A drop-in for `socket.on` that registers every listener through
 * `safeSocketHandler`. Keeps the socket's own (typed) signature.
 */
export function makeSafeOn<S extends { on: (event: any, listener: any) => unknown }>(
  socket: S,
  onError: SocketHandlerErrorReporter,
): S['on'] {
  return ((event: string, listener: (...args: unknown[]) => unknown) =>
    socket.on(event, safeSocketHandler(event, listener, onError))) as S['on'];
}
