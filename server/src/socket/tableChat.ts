import { randomUUID } from 'node:crypto';

import type {
  TableChatErrorCode,
  TableChatMessage,
  TableEmoteKey,
} from './events';

/**
 * Table chat + emotes (Sprint 23) — in-memory only, nothing persisted.
 *
 * Pure validation / history / rate-limit logic, kept out of
 * `TableController` so it's testable without sockets. The controller owns
 * *who* may talk (the socket must be in the table's room — seated or
 * spectating) and the broadcast.
 */

/** Longest chat message, in characters (code points — an emoji counts as 1). */
export const CHAT_MAX_LENGTH = 200;
/** Messages kept per table and replayed to joiners as `chatHistory`. */
export const CHAT_HISTORY_LIMIT = 50;
/** Minimum gap between one user's chat messages (and, separately, emotes). */
export const CHAT_MIN_GAP_MS = 1_000;

/**
 * The only emotes the server relays — exactly the client's emote tray keys.
 * Broadcasts always carry one of these canonical keys.
 */
export const TABLE_EMOTES = [
  'thumbsup',
  'laugh',
  'angry',
  'cry',
  'fire',
  'shark',
  'clap',
  'gg',
] as const satisfies readonly TableEmoteKey[];

/**
 * Legacy spellings still accepted on the way in (pre-release builds sent
 * `thumbs_up`), rewritten to the canonical key before broadcast.
 */
export const TABLE_EMOTE_ALIASES: Readonly<Record<string, TableEmoteKey>> = {
  thumbs_up: 'thumbsup',
};

export class TableChatError extends Error {
  constructor(
    readonly code: TableChatErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TableChatError';
  }
}

// C0/C1 control characters (newlines included) — chat is a single line.
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

/**
 * Normalise a chat message: must be a string; control characters become
 * spaces, then it's trimmed. Rejects empty and over-long text — never
 * truncates silently.
 *
 * @throws {TableChatError} EMPTY_MESSAGE / MESSAGE_TOO_LONG / BAD_REQUEST.
 */
export function sanitizeChatText(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new TableChatError('BAD_REQUEST', 'text must be a string');
  }
  const text = raw.replace(CONTROL_CHARS, ' ').trim();
  if (text.length === 0) {
    throw new TableChatError('EMPTY_MESSAGE', 'message is empty');
  }
  if ([...text].length > CHAT_MAX_LENGTH) {
    throw new TableChatError(
      'MESSAGE_TOO_LONG',
      `message is longer than ${CHAT_MAX_LENGTH} characters`,
    );
  }
  return text;
}

export function isTableEmote(value: unknown): value is TableEmoteKey {
  return typeof value === 'string' && (TABLE_EMOTES as readonly string[]).includes(value);
}

/** The canonical emote key for a whitelisted key or alias, else `null`. */
export function canonicalEmote(value: unknown): TableEmoteKey | null {
  if (isTableEmote(value)) return value;
  if (typeof value === 'string' && Object.hasOwn(TABLE_EMOTE_ALIASES, value)) {
    return TABLE_EMOTE_ALIASES[value]!;
  }
  return null;
}

/**
 * Per-process chat state: a bounded history per table, and per-user rate
 * limits (keyed by user, not socket, so a second tab doesn't double the rate).
 */
export class TableChatStore {
  private readonly history = new Map<string, TableChatMessage[]>();
  private readonly lastChatAt = new Map<string, number>();
  private readonly lastEmoteAt = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Validate, rate-limit and record one message. Returns the message to
   * broadcast.
   *
   * @throws {TableChatError} EMPTY_MESSAGE / MESSAGE_TOO_LONG / BAD_REQUEST / RATE_LIMITED.
   */
  post(tableId: string, userId: string, nickname: string, rawText: unknown): TableChatMessage {
    const text = sanitizeChatText(rawText);
    const ts = this.takeSlot(this.lastChatAt, userId);
    const message: TableChatMessage = { id: randomUUID(), tableId, userId, nickname, text, ts };
    const list = this.history.get(tableId) ?? [];
    list.push(message);
    if (list.length > CHAT_HISTORY_LIMIT) list.splice(0, list.length - CHAT_HISTORY_LIMIT);
    this.history.set(tableId, list);
    return message;
  }

  /**
   * Validate + rate-limit an emote (aliases → canonical key). Returns the
   * canonical key and its timestamp.
   *
   * @throws {TableChatError} INVALID_EMOTE / RATE_LIMITED.
   */
  emote(userId: string, emote: unknown): { emote: TableEmoteKey; ts: number } {
    const key = canonicalEmote(emote);
    if (key === null) {
      throw new TableChatError('INVALID_EMOTE', `emote must be one of ${TABLE_EMOTES.join(', ')}`);
    }
    return { emote: key, ts: this.takeSlot(this.lastEmoteAt, userId) };
  }

  /** Oldest → newest, at most `CHAT_HISTORY_LIMIT`. A copy. */
  historyFor(tableId: string): TableChatMessage[] {
    return [...(this.history.get(tableId) ?? [])];
  }

  /** Forget a table's history (table closed / deleted). */
  clearTable(tableId: string): void {
    this.history.delete(tableId);
  }

  clearAll(): void {
    this.history.clear();
    this.lastChatAt.clear();
    this.lastEmoteAt.clear();
  }

  private takeSlot(lastAt: Map<string, number>, userId: string): number {
    const now = this.now();
    const prev = lastAt.get(userId);
    if (prev !== undefined && now - prev < CHAT_MIN_GAP_MS) {
      throw new TableChatError('RATE_LIMITED', 'slow down — one message per second');
    }
    lastAt.set(userId, now);
    return now;
  }
}
