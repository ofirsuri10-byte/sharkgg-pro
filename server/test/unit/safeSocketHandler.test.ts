/**
 * Audit S1 — the guard every socket listener is registered through
 * (`socket/safeHandler.ts`): arguments are normalised to `(payload, ack)` and
 * nothing a handler throws (or rejects with) escapes.
 */
import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isPlainObject,
  makeSafeOn,
  normalizeSocketArgs,
  safeSocketHandler,
} from '../../src/socket/safeHandler';

afterEach(() => vi.restoreAllMocks());

const ack = (): void => {};

describe('normalizeSocketArgs', () => {
  it('no arguments at all ⇒ an empty payload and no ack', () => {
    expect(normalizeSocketArgs([])).toEqual([{}, undefined]);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'tableId'],
    ['a number', 42],
    ['a boolean', true],
    ['an array', [{ tableId: 't' }]],
    ['a function', () => {}],
  ])('%s as the payload ⇒ replaced by {}', (_name, bad) => {
    const [payload] = normalizeSocketArgs([bad]);
    expect(payload).toEqual({});
  });

  it('a plain object is passed through untouched (same reference)', () => {
    const sent = { tableId: 't', extra: [1, 2] };
    expect(normalizeSocketArgs([sent])[0]).toBe(sent);
  });

  it('the ack is the trailing function, wherever it lands', () => {
    expect(normalizeSocketArgs([ack])).toEqual([{}, ack]);
    expect(normalizeSocketArgs([null, ack])).toEqual([{}, ack]);
    expect(normalizeSocketArgs([{ a: 1 }, ack])).toEqual([{ a: 1 }, ack]);
    expect(normalizeSocketArgs(['x', 2, [], ack])).toEqual([{}, ack]);
    // A non-function second argument is not an ack.
    expect(normalizeSocketArgs([{ a: 1 }, 'not-a-callback'])).toEqual([{ a: 1 }, undefined]);
  });

  it('isPlainObject', () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);
    for (const v of [null, undefined, [], 'x', 1, true, () => {}]) expect(isPlainObject(v)).toBe(false);
  });
});

describe('safeSocketHandler', () => {
  it('a handler that destructures a missing payload no longer throws', () => {
    const onError = vi.fn();
    const seen: unknown[] = [];
    const h = safeSocketHandler('e', ({ tableId }: { tableId?: string }) => seen.push(tableId), onError);
    expect(() => h()).not.toThrow();
    expect(() => h(null)).not.toThrow();
    expect(() => h('garbage', 7)).not.toThrow();
    expect(seen).toEqual([undefined, undefined, undefined]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a synchronous throw is caught and reported with the event name and the ack', () => {
    const onError = vi.fn();
    const boom = new Error('boom');
    const h = safeSocketHandler('client:x', () => { throw boom; }, onError);
    expect(() => h({ tableId: 't' }, ack)).not.toThrow();
    expect(onError).toHaveBeenCalledExactlyOnceWith('client:x', boom, ack);
  });

  it('a rejected async handler is caught and reported (no unhandled rejection)', async () => {
    const onError = vi.fn();
    const boom = new Error('async boom');
    const h = safeSocketHandler('client:y', async () => { throw boom; }, onError);
    expect(() => h({})).not.toThrow();
    await new Promise((r) => setImmediate(r));
    expect(onError).toHaveBeenCalledExactlyOnceWith('client:y', boom, undefined);
  });

  it('non-Error throws are reported too', () => {
    const onError = vi.fn();
    safeSocketHandler('e', () => { throw 'a string'; }, onError)();
    expect(onError).toHaveBeenCalledWith('e', 'a string', undefined);
  });

  it('a reporter that itself throws still cannot crash the caller', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = safeSocketHandler('e', () => { throw new Error('first'); }, () => { throw new Error('second'); });
    expect(() => h()).not.toThrow();
    expect(log).toHaveBeenCalled();
  });

  it('the handler\'s return value / successful promise is not reported', async () => {
    const onError = vi.fn();
    safeSocketHandler('e', () => 5, onError)();
    safeSocketHandler('e', async () => 5, onError)();
    await new Promise((r) => setImmediate(r));
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('makeSafeOn', () => {
  it('registers a guarded listener on the socket: emitting garbage never throws out of emit()', () => {
    const socket = new EventEmitter();
    const onError = vi.fn();
    const on = makeSafeOn(socket, onError);
    const got: unknown[] = [];
    on('client:sitOut', ({ tableId }: { tableId?: string }) => {
      got.push(tableId);
      if (tableId === 'explode') throw new Error('handler bug');
    });

    // What a bare `socket.on` listener turned into an uncaughtException:
    expect(() => socket.emit('client:sitOut')).not.toThrow();
    expect(() => socket.emit('client:sitOut', null)).not.toThrow();
    expect(() => socket.emit('client:sitOut', { tableId: 'explode' })).not.toThrow();
    expect(got).toEqual([undefined, undefined, 'explode']);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBe('client:sitOut');
  });
});
