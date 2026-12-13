/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/*
 * `client/src/socket/events.ts` is a hand-kept copy of the server contract
 * (`server/src/socket/events.ts` + the engine's `poker/types.ts`). There is no
 * shared package, so this test is the drift alarm: every event and every wire
 * field the server declares must exist in the client copy. The client may
 * carry extra *optional* fields for forward compatibility (listed below).
 */

const read = (rel: string): string | null => {
  try {
    return readFileSync(new URL(rel, import.meta.url), 'utf8');
  } catch {
    return null; // client checked out without the server package
  }
};

const client = read('./events.ts')!;
const serverEvents = read('../../../server/src/socket/events.ts');
const serverTypes = read('../../../server/src/poker/types.ts');

/** Body of `export interface Name { … }` (top-level closing brace). */
function interfaceBody(src: string, name: string): string | null {
  const m = new RegExp(`export interface ${name}(?: extends [^{]+)? \\{\\n`).exec(src);
  if (!m) return null;
  const start = m.index + m[0].length;
  const end = src.indexOf('\n}', start);
  return end < 0 ? null : src.slice(start, end);
}

/** Top-level (2-space indented) property / event names of an interface. */
function fields(src: string, name: string): string[] | null {
  const body = interfaceBody(src, name);
  if (body === null) return null;
  const out: string[] = [];
  for (const line of body.split('\n')) {
    const m = /^  (?:'([^']+)'|(\w+))\??:/.exec(line);
    if (m) out.push((m[1] ?? m[2])!);
  }
  return out;
}

function interfaceNames(src: string): string[] {
  return Array.from(src.matchAll(/export interface (\w+)/g), (m) => m[1]!);
}

const missing = (server: string[], mine: string[]) => server.filter((f) => !mine.includes(f));

test('every socket event the server declares exists in the client copy, and vice versa', { skip: !serverEvents }, () => {
  for (const map of ['ServerToClientEvents', 'ClientToServerEvents']) {
    const s = fields(serverEvents!, map)!;
    const c = fields(client, map)!;
    assert.ok(s.length > 5 && c.length > 5, `${map} parsed`);
    assert.deepEqual(missing(s, c), [], `${map}: server events missing on the client`);
    assert.deepEqual(missing(c, s), [], `${map}: client events the server does not know`);
  }
});

test('engine wire types: every server field of Seat / PokerTableState / pots is mirrored', { skip: !serverTypes }, () => {
  for (const name of ['Seat', 'PokerTableState', 'TablePot', 'TablePotWinner', 'HandResult']) {
    const s = fields(serverTypes!, name);
    const c = fields(client, name);
    assert.ok(s && c, `${name} exists on both sides`);
    assert.deepEqual(missing(s!, c!), [], `${name}: server fields missing on the client`);
  }
});

test('payloads declared under the same name on both sides carry every server field', { skip: !serverEvents }, () => {
  const mine = new Set(interfaceNames(client));
  const shared = interfaceNames(serverEvents!).filter((n) => mine.has(n) && !n.endsWith('Events') && n !== 'SocketData');
  assert.ok(shared.length >= 12, `shared payloads found: ${shared.length}`);
  for (const name of shared) {
    assert.deepEqual(missing(fields(serverEvents!, name)!, fields(client, name)!), [], `${name}: server fields missing on the client`);
  }
});

test('client-only fields are optional forward-compat extras, nothing else', { skip: !serverTypes || !serverEvents }, () => {
  const extras = (server: string, name: string) => missing(fields(client, name)!, fields(server, name)!);
  // `chatHistory` rides on resync snapshots (server: `TableStateUpdatePayload`).
  const stateExtras = extras(serverTypes!, 'PokerTableState');
  assert.deepEqual(stateExtras.filter((f) => f !== 'chatHistory'), []);
  // `totalMs`: requested from the server for the action clock (not sent yet).
  assert.deepEqual(extras(serverEvents!, 'ActionPromptPayload').filter((f) => f !== 'totalMs'), []);
  assert.deepEqual(extras(serverTypes!, 'Seat'), []);
  for (const [name, field] of [
    ['PokerTableState', 'canRaise'],
    ['PokerTableState', 'minRaiseTo'],
    ['ActionPromptPayload', 'totalMs'],
    ['Seat', 'bustGraceUntil'],
  ] as const) {
    assert.ok(new RegExp(`^  ${field}\\?:`, 'm').test(interfaceBody(client, name)!), `${name}.${field} is optional`);
  }
});

test('string-literal unions the UI switches on match the server', { skip: !serverEvents }, () => {
  const union = (src: string, re: RegExp) => Array.from(re.exec(src)![1]!.matchAll(/'([A-Z_]+)'/g), (m) => m[1]!).sort();
  const closed = /export interface TableClosedPayload \{[\s\S]*?reason: ([^;]+);/;
  assert.deepEqual(union(client, closed), union(serverEvents!, closed));
  const seatUpdate = /export type SeatUpdateReason =([\s\S]*?);/;
  assert.deepEqual(union(client, seatUpdate), union(serverEvents!, seatUpdate));
});
