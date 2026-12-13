import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import express, { type Request, type Response } from 'express';
import cors from 'cors';
import { Server } from 'socket.io';

import { runningCommit } from './lib/buildInfo';
import { config } from './lib/config';
import { bearerToken } from './lib/authMiddleware';
import {
  isShuttingDown,
  registerTableHandlers,
  setIo,
  shutdownAllLiveTables,
} from './controllers/TableController';
import { prisma } from './lib/prisma';
import { agentRouter } from './routes/agent';
import { authRouter } from './routes/auth';
import { cashierRouter } from './routes/cashier';
import { clubRouter } from './routes/club';
import { clubLogoRouter } from './routes/clubLogo';
import { devToolsRouter } from './routes/devTools';
import { handsRouter } from './routes/hands';
import { tablesRouter } from './routes/tables';
import { userRouter } from './routes/user';
import { verifyToken } from './services/AuthService';
import { startHandRetentionJob } from './services/HandHistoryService';
import { recoverStrandedStakes } from './services/SeatStakeService';
import { safeSocketHandler } from './socket/safeHandler';
import type {
  ClientToServerEvents,
  InterServerEvents,
  ServerToClientEvents,
  SocketData,
} from './socket/events';

/* -------------------------------------------------------------------------- */
/*  HTTP layer (Express)                                                       */
/* -------------------------------------------------------------------------- */

const app = express();
// Behind Render's proxy the real client address is in X-Forwarded-For; without
// this every request looks like it comes from the proxy and the auth rate
// limiter would lump all users together. `TRUST_PROXY` overrides (hop count).
const trustProxy = process.env.TRUST_PROXY?.trim();
if (trustProxy) {
  app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy === 'true');
} else if (config.isProd || process.env.RENDER) {
  app.set('trust proxy', 1);
}
app.use(cors({ origin: config.clientOrigin }));
app.use(express.json());

// Serve locally-stored uploads (club logos, …). Only mounted for the `local`
// storage driver; S3 / Cloudinary serve their own URLs.
if (config.storage.driver === 'local') {
  app.use(
    '/uploads',
    express.static(config.storage.localDir, {
      immutable: true,
      maxAge: '1y',
      index: false,
      dotfiles: 'ignore',
    }),
  );
}

app.get('/health', (_req: Request, res: Response) => {
  res.json({
    status: isShuttingDown() ? 'shutting_down' : 'ok',
    service: 'shark-poker-server',
    commit: runningCommit(),
    connections: io.engine.clientsCount,
    time: new Date().toISOString(),
  });
});

// REST API.
app.use('/api/auth', authRouter);
app.use('/api/users', userRouter);
// Public logo images first: clubRouter requires auth for everything it serves.
app.use('/api/clubs', clubLogoRouter);
app.use('/api/clubs', clubRouter);
app.use('/api/clubs', cashierRouter);
app.use('/api', agentRouter);
app.use('/api/hands', handsRouter);
app.use('/api', tablesRouter);
app.use('/api', devToolsRouter);

// Single-service deploy: serve the ClubGG web build when it exists.
// Unmatched /api routes still fall through (next) so they stay JSON 404s.
const webDist = path.resolve(__dirname, '../../web/dist');
const webIndex = path.join(webDist, 'index.html');
if (fs.existsSync(webIndex)) {
  app.use(express.static(webDist, { index: false, maxAge: '1h' }));
  app.use((req: Request, res: Response, next: express.NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (
      req.path.startsWith('/api') ||
      req.path.startsWith('/socket.io') ||
      req.path.startsWith('/uploads') ||
      req.path === '/health'
    ) {
      return next();
    }
    res.sendFile(webIndex);
  });
}

/**
 * Global error handler (must be last, and take all four args so Express treats
 * it as an error handler). Catches anything the per-route `try/catch` blocks
 * never see — above all the `express.json()` body parser rejecting a malformed
 * JSON body — and returns a clean JSON envelope instead of Express's default
 * HTML page, which would leak a stack trace and absolute file paths. A body
 * parser / client error carries a 4xx `status`; everything else is a 500 whose
 * detail is logged server-side only, never sent to the client.
 */
app.use((err: unknown, _req: Request, res: Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  const raw = (err as { status?: unknown; statusCode?: unknown }) ?? {};
  const status =
    typeof raw.status === 'number'
      ? raw.status
      : typeof raw.statusCode === 'number'
        ? raw.statusCode
        : 500;
  const clientError = status >= 400 && status < 500;
  if (!clientError) {
    console.error('[http] unhandled error', err);
  }
  res.status(clientError ? status : 500).json({
    error: clientError ? 'BadRequest' : 'InternalError',
    message: clientError ? 'the request could not be processed' : 'internal server error',
  });
});

const server = http.createServer(app);

/* -------------------------------------------------------------------------- */
/*  Realtime layer (Socket.io)                                                 */
/* -------------------------------------------------------------------------- */

const io = new Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>(server, {
  cors: { origin: config.clientOrigin, methods: ['GET', 'POST'] },
});
setIo(io);

/**
 * Handshake auth: every socket must present a valid JWT, either as
 * `io(url, { auth: { token } })` or an `Authorization: Bearer` header. The
 * verified identity is stashed on `socket.data` for the rest of the connection.
 */
io.use((socket, next) => {
  const fromAuth = socket.handshake.auth?.token;
  const token =
    typeof fromAuth === 'string' && fromAuth.length > 0
      ? fromAuth
      : bearerToken(socket.handshake.headers.authorization);

  if (!token) {
    next(new Error('unauthorized: no token'));
    return;
  }

  try {
    const payload = verifyToken(token);
    socket.data.userId = payload.sub;
    socket.data.nickname = payload.nickname;
    socket.data.tokenExpMs = payload.exp ? payload.exp * 1000 : undefined;
    next();
  } catch {
    next(new Error('unauthorized: invalid token'));
  }
});

io.on('connection', (socket) => {
  const { userId, nickname } = socket.data;
  console.log(
    `[socket] connected    ${socket.id}  ${nickname} (${userId})  (total: ${io.engine.clientsCount})`,
  );

  socket.emit('server:welcome', {
    message: `Welcome back, ${nickname}`,
    socketId: socket.id,
    userId,
    nickname,
    at: Date.now(),
  });

  // Guarded like every other listener (see `socket/safeHandler.ts`): nothing
  // a client sends may throw out of the socket.io dispatcher.
  socket.on(
    'client:ping',
    safeSocketHandler(
      'client:ping',
      () => {
        console.log(`[socket] ping from   ${nickname} (${socket.id})`);
        socket.emit('server:pong', { at: Date.now() });
      },
      (event, err) => console.error(`[socket] ${event} from ${userId} failed`, err),
    ),
  );

  // Live poker table events (join / action / auto next-hand).
  registerTableHandlers(io, socket);

  socket.on('disconnect', (reason) => {
    console.log(
      `[socket] disconnected ${socket.id}  ${nickname}  (${reason})  (total: ${io.engine.clientsCount})`,
    );
  });
});

/* -------------------------------------------------------------------------- */
/*  Bootstrap                                                                  */
/* -------------------------------------------------------------------------- */

/** How long a failed boot recovery waits before trying again. */
const RECOVERY_RETRY_MS = 30_000;

/**
 * Crash safety: chips that were sitting at tables when the previous process
 * died (crash, kill, Render restart) are still journaled in `TableSeatStake`.
 * Return them to their wallets before anyone can sit down. Idempotent, and
 * only ever touches rows of *other* (dead) processes, so retrying is safe.
 */
async function recoverStacks(): Promise<void> {
  try {
    await recoverStrandedStakes();
  } catch (err) {
    console.error(
      `[recovery] could not check for stranded table stacks — retrying in ${RECOVERY_RETRY_MS / 1000}s`,
      err,
    );
    const retry = setTimeout(() => void recoverStacks(), RECOVERY_RETRY_MS);
    retry.unref?.();
  }
}

export interface StartedServer {
  port: number;
  /** Graceful stop: cash out every live seat, then close sockets + HTTP. */
  stop: () => Promise<void>;
}

/**
 * Recover stranded stacks, then listen. Bind on `config.host` (default
 * 0.0.0.0 — all interfaces) so physical devices on the same Wi-Fi / LAN can
 * reach the dev server, not just localhost. `port: 0` picks a free port
 * (in-process use: the soak script).
 */
export async function startServer(
  opts: { port?: number; host?: string } = {},
): Promise<StartedServer> {
  await recoverStacks();
  const port = opts.port ?? config.port;
  const host = opts.host ?? config.host;
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  console.log(
    `[http]   listening on ${host}:${boundPort}` +
      (host === '0.0.0.0' ? ` (reachable at http://<your-LAN-IP>:${boundPort})` : ''),
  );
  console.log(`[socket] Socket.io ready — JWT required on handshake`);
  return { port: boundPort, stop: stopServer };
}

let stopping: Promise<void> | null = null;

/**
 * Graceful stop. Order matters: first every chip at every live table goes
 * back to its wallet (`shutdownAllLiveTables` — see there for what happens to
 * a hand in progress), only then are sockets and the HTTP server closed.
 */
function stopServer(): Promise<void> {
  if (!stopping) {
    stopping = (async () => {
      try {
        await shutdownAllLiveTables();
      } catch (err) {
        console.error('[server] cash-out on shutdown failed — boot recovery will refund from the journal', err);
      }
      // Let the last frames (`server:tableClosed`, final states) reach the clients.
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await prisma.$disconnect().catch(() => undefined);
    })();
  }
  return stopping;
}

/** Hard stop if the graceful path hangs (Render kills ~30s after SIGTERM). */
const SHUTDOWN_DEADLINE_MS = 25_000;

function shutdown(reason: string, exitCode: number): void {
  if (stopping) return;
  console.log(`\n[server] ${reason} — shutting down`);
  const deadline = setTimeout(() => {
    console.error('[server] graceful shutdown timed out — exiting (boot recovery refunds what is left)');
    process.exit(exitCode || 1);
  }, SHUTDOWN_DEADLINE_MS);
  deadline.unref?.();
  void stopServer().finally(() => {
    console.log('[server] closed. bye');
    process.exit(exitCode);
  });
}

/**
 * Process entry used by `node dist/index.js` and by `boot.ts` (which prepares
 * env before this module loads). Importing the module — the soak script, the
 * tests — does not start the listener or seed the demo club.
 */
export async function runAsEntry(): Promise<void> {
  if (process.env.SEED_ON_BOOT !== '0') {
    const { seedSharkGGClub } = await import('./scripts/seedSharkGG');
    await seedSharkGGClub();
  }

  startHandRetentionJob(config.handRetentionDays);
  // Nightly money check (01:00 UTC + a few minutes after each boot). Read-only.
  if (process.env.RECONCILE_JOB !== '0') {
    const { startReconciliationJob } = await import('./services/ReconciliationService');
    startReconciliationJob();
  }

  process.on('SIGINT', () => shutdown('SIGINT received', 0));
  process.on('SIGTERM', () => shutdown('SIGTERM received', 0));
  process.on('unhandledRejection', (reason) => {
    console.error('[server] unhandled promise rejection', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[server] uncaught exception', err);
    shutdown('uncaught exception', 1);
  });

  await startServer();
}

if (require.main === module) {
  void runAsEntry().catch((err) => {
    console.error('[server] failed to start', err);
    process.exit(1);
  });
}
