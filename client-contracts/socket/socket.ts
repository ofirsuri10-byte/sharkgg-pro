import { io, type Socket } from 'socket.io-client';

import { SOCKET_URL } from '../config';
import type { ClientToServerEvents, ServerToClientEvents } from './events';

export type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export interface CreateSocketOptions {
  /** JWT for the Socket.io handshake (required by the server auth middleware). */
  token?: string;
}

/**
 * Create a (not-yet-connected) typed socket. Call `.connect()` when a screen
 * mounts and `.disconnect()` on unmount — see `useServerConnection` /
 * `useLivePokerTable`.
 */
export function createSocket(options: CreateSocketOptions = {}): AppSocket {
  return io(SOCKET_URL, {
    // React Native has no XHR long-polling that Metro likes; go straight to WS.
    transports: ['websocket'],
    autoConnect: false,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    timeout: 8000,
    auth: options.token ? { token: options.token } : undefined,
  });
}
