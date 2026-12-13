import { describe, expect, it } from 'vitest';

import {
  canonicalEmote,
  CHAT_HISTORY_LIMIT,
  CHAT_MAX_LENGTH,
  CHAT_MIN_GAP_MS,
  sanitizeChatText,
  TABLE_EMOTES,
  TableChatError,
  TableChatStore,
} from '../../src/socket/tableChat';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    return err instanceof TableChatError ? err.code : 'OTHER';
  }
  return undefined;
};

describe('sanitizeChatText', () => {
  it('trims and keeps the text', () => {
    expect(sanitizeChatText('  nice hand  ')).toBe('nice hand');
  });

  it('rejects empty / whitespace-only / non-strings', () => {
    expect(codeOf(() => sanitizeChatText(''))).toBe('EMPTY_MESSAGE');
    expect(codeOf(() => sanitizeChatText('   \n\t '))).toBe('EMPTY_MESSAGE');
    expect(codeOf(() => sanitizeChatText(42))).toBe('BAD_REQUEST');
    expect(codeOf(() => sanitizeChatText(undefined))).toBe('BAD_REQUEST');
  });

  it('max 200 characters (code points — emoji count as one)', () => {
    expect(sanitizeChatText('a'.repeat(CHAT_MAX_LENGTH))).toHaveLength(CHAT_MAX_LENGTH);
    expect(codeOf(() => sanitizeChatText('a'.repeat(CHAT_MAX_LENGTH + 1)))).toBe('MESSAGE_TOO_LONG');
    expect(sanitizeChatText('🦈'.repeat(CHAT_MAX_LENGTH))).toBeTruthy();
    // Over-long *before* trimming is fine if the trimmed text fits.
    expect(sanitizeChatText(`  ${'a'.repeat(CHAT_MAX_LENGTH)}  `)).toHaveLength(CHAT_MAX_LENGTH);
  });

  it('control characters (newlines included) become spaces', () => {
    expect(sanitizeChatText('gg\nwp\u0000!')).toBe('gg wp !');
  });
});

describe('TableChatStore', () => {
  const clock = () => {
    let now = 1_000_000;
    return { now: () => now, advance: (ms: number) => (now += ms) };
  };

  it('post returns the broadcast message shape', () => {
    const t = clock();
    const store = new TableChatStore(t.now);
    const m = store.post('t1', 'u1', 'Ofir', ' hi ');
    expect(m).toMatchObject({ tableId: 't1', userId: 'u1', nickname: 'Ofir', text: 'hi', ts: 1_000_000 });
    expect(m.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('rate limit: 1 message per second per user (other users unaffected)', () => {
    const t = clock();
    const store = new TableChatStore(t.now);
    store.post('t1', 'u1', 'a', 'one');
    expect(codeOf(() => store.post('t1', 'u1', 'a', 'two'))).toBe('RATE_LIMITED');
    expect(codeOf(() => store.post('t2', 'u1', 'a', 'other table'))).toBe('RATE_LIMITED');
    store.post('t1', 'u2', 'b', 'someone else');
    t.advance(CHAT_MIN_GAP_MS);
    store.post('t1', 'u1', 'a', 'three');
    expect(store.historyFor('t1').map((m) => m.text)).toEqual(['one', 'someone else', 'three']);
  });

  it('a refused message (empty / too long) does not use up the slot', () => {
    const t = clock();
    const store = new TableChatStore(t.now);
    expect(codeOf(() => store.post('t1', 'u1', 'a', ''))).toBe('EMPTY_MESSAGE');
    store.post('t1', 'u1', 'a', 'ok');
  });

  it('keeps only the last 50 messages per table, oldest first', () => {
    const t = clock();
    const store = new TableChatStore(t.now);
    for (let i = 0; i < 60; i++) {
      store.post('t1', 'u1', 'a', `m${i}`);
      t.advance(CHAT_MIN_GAP_MS);
    }
    const history = store.historyFor('t1');
    expect(history).toHaveLength(CHAT_HISTORY_LIMIT);
    expect(history[0]!.text).toBe('m10');
    expect(history.at(-1)!.text).toBe('m59');
    expect(store.historyFor('t2')).toEqual([]);
    history.pop(); // a copy — the store is unaffected
    expect(store.historyFor('t1')).toHaveLength(CHAT_HISTORY_LIMIT);
    store.clearTable('t1');
    expect(store.historyFor('t1')).toEqual([]);
  });

  it('emotes: whitelist only, own 1/sec limit, never stored in history', () => {
    const t = clock();
    const store = new TableChatStore(t.now);
    expect(TABLE_EMOTES).toHaveLength(8);
    expect(store.emote('u1', 'shark')).toEqual({ emote: 'shark', ts: 1_000_000 });
    expect(codeOf(() => store.emote('u1', 'fire'))).toBe('RATE_LIMITED');
    expect(codeOf(() => store.emote('u2', 'poop'))).toBe('INVALID_EMOTE');
    expect(codeOf(() => store.emote('u2', '<script>'))).toBe('INVALID_EMOTE');
    store.post('t1', 'u1', 'a', 'chat is a separate limit');
    expect(store.historyFor('t1')).toHaveLength(1);
  });

  it('emote whitelist is exactly the client tray; legacy alias maps to canonical', () => {
    expect([...TABLE_EMOTES].sort()).toEqual(
      ['thumbsup', 'laugh', 'angry', 'cry', 'fire', 'shark', 'clap', 'gg'].sort(),
    );
    let ms = 0;
    const store = new TableChatStore(() => (ms += CHAT_MIN_GAP_MS));
    for (const key of TABLE_EMOTES) expect(store.emote('u1', key).emote).toBe(key);
    expect(store.emote('u1', 'thumbs_up').emote).toBe('thumbsup');
    expect(canonicalEmote('thumbs_up')).toBe('thumbsup');
    expect(canonicalEmote('gg')).toBe('gg');
    expect(canonicalEmote('think')).toBeNull();
    expect(canonicalEmote('toString')).toBeNull(); // no prototype keys
    expect(canonicalEmote(42)).toBeNull();
    expect(codeOf(() => store.emote('u1', 'THUMBSUP'))).toBe('INVALID_EMOTE');
  });
});
