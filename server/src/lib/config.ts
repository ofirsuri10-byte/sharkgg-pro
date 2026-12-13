import crypto from 'node:crypto';
import path from 'node:path';

import dotenv from 'dotenv';

dotenv.config();

/**
 * Typed, validated view of the process environment. Import `config` instead of
 * reading `process.env` directly so a missing / bad value fails loudly at boot.
 */

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() === '') {
    throw new Error(`missing required env var: ${name}`);
  }
  return value;
}

function intWithDefault(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`env var ${name} must be a positive number, got "${raw}"`);
  }
  return Math.floor(n);
}

const isProd = process.env.NODE_ENV === 'production';

/**
 * Whether dev-only test tooling (God Mode "Inject Mock User") may run. Hard
 * off on anything that looks like a real deployment: `NODE_ENV=production`
 * (set by `render.yaml`) OR `RENDER` (set automatically by Render on every
 * service, so a deploy that forgot NODE_ENV is still blocked). A local
 * `npm run server` (tsx, no NODE_ENV) leaves both unset → enabled.
 */
const devToolsEnabled = !isProd && !process.env.RENDER;

/**
 * Treat every user as holding every paid entitlement (e.g. `PLAYER_STATS`) —
 * local dev convenience until real store purchases exist. Same hard
 * production gate as `devToolsEnabled` (can never turn on in a deployment);
 * locally it's on by default, `ENTITLEMENT_BYPASS=0` turns it off so the
 * paywall (402) path can be exercised against `UserEntitlement` rows.
 */
const entitlementBypass =
  devToolsEnabled && process.env.ENTITLEMENT_BYPASS?.trim() !== '0';

/**
 * Whether paid actions (e.g. a club-level upgrade) may proceed on a **mock**
 * payment — there is no real payment provider yet. Dev-only: requires
 * `ALLOW_MOCK_PAYMENTS=true` AND `NODE_ENV !== 'production'` AND not on
 * Render (`RENDER` unset), so it can never turn on in a deployment. Read at
 * call time (not frozen at boot) so tests can toggle it.
 */
export function mockPaymentsAllowed(): boolean {
  return (
    process.env.ALLOW_MOCK_PAYMENTS?.trim().toLowerCase() === 'true' &&
    process.env.NODE_ENV !== 'production' &&
    !process.env.RENDER
  );
}

/**
 * Runtime twin of `config.devToolsEnabled`, re-read on every call: God Mode /
 * dev tooling (mock-user injection) is refused whenever `NODE_ENV` is
 * `production` or `RENDER` is set *right now* — regardless of who asks, and
 * even if the environment changed after boot.
 */
export function devToolsAllowed(): boolean {
  return devToolsEnabled && process.env.NODE_ENV !== 'production' && !process.env.RENDER;
}

const port = intWithDefault('PORT', 4000);

/** Which cloud-storage backend the image-upload service uses. */
export type StorageDriver = 'local' | 's3' | 'cloudinary';

/**
 * On a real deployment (`NODE_ENV=production` or Render's `RENDER`) the driver
 * must be chosen explicitly — an unset `STORAGE_DRIVER` never silently means
 * `local`, whose files live on ephemeral disk and 404 after the next
 * restart/redeploy. An explicit `local` on a deployment still boots (e.g. a
 * throwaway preview) but logs a loud warning.
 */
function storageDriver(): StorageDriver {
  const deployed = isProd || !!process.env.RENDER;
  const rawEnv = process.env.STORAGE_DRIVER?.trim().toLowerCase();
  if (!rawEnv && deployed) {
    throw new Error(
      'env var STORAGE_DRIVER is required in production (local | s3 | cloudinary)',
    );
  }
  const raw = rawEnv || 'local';
  if (raw === 'local' || raw === 's3' || raw === 'cloudinary') {
    if (raw === 'local' && deployed) {
      console.warn(
        '[storage] WARNING: STORAGE_DRIVER=local in production — uploads go to ' +
          'ephemeral disk and will 404 after a restart/redeploy. Use cloudinary.',
      );
    }
    return raw;
  }
  throw new Error(
    `env var STORAGE_DRIVER must be local | s3 | cloudinary, got "${raw}"`,
  );
}

/**
 * CORS allow-list for **browser** clients (e.g. the Expo web build). Native
 * apps (Expo Go on a phone) send no `Origin` header and are unaffected by CORS
 * either way. Set `CLIENT_ORIGIN` to a comma-separated list of exact origins
 * (`https://app.example.com,https://admin.example.com`) in production.
 *
 * A literal `*` or an unset value is treated as "no explicit list": in dev it
 * falls back to a safe allow-list — localhost / 127.0.0.1 / private-LAN on any
 * port, so the Expo web client and phones on the Wi-Fi keep working — instead
 * of reflecting every origin. On a real deployment an unset / `*` value still
 * allows all origins (so an existing deploy isn't broken) but logs a loud
 * warning; set a real `CLIENT_ORIGIN` there.
 */
function clientOrigin(): string | RegExp | (string | RegExp)[] {
  // CLIENT_ORIGIN is the historical name. CORS_ORIGIN is the deploy alias
  // (Render / a separate Vercel frontend). Either is a comma-separated list.
  const raw = (process.env.CLIENT_ORIGIN ?? process.env.CORS_ORIGIN)?.trim();
  const explicit =
    raw && raw !== '*'
      ? raw.split(',').map((o) => o.trim()).filter((o) => o.length > 0)
      : [];
  if (explicit.length > 0) return explicit;

  if (isProd || process.env.RENDER) {
    console.warn(
      '[cors] WARNING: CLIENT_ORIGIN is unset or `*` — the API accepts requests ' +
        'from any website. Set CLIENT_ORIGIN to your web client origin(s).',
    );
    return '*';
  }
  // Dev: only local origins (any port), never a blanket `*`.
  return [
    /^https?:\/\/localhost(:\d+)?$/,
    /^https?:\/\/127\.0\.0\.1(:\d+)?$/,
    /^https?:\/\/(10|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+(:\d+)?$/,
  ];
}

/**
 * The JWT signing key. Production must supply `JWT_SECRET` (the boot path
 * creates a random one and stores it in `app_secrets` before this module
 * loads). A dev process with no env var generates a random key for itself.
 * That key is not a shared constant, and it dies with the process.
 */
function resolveJwtSecret(): string {
  const fromEnv = process.env.JWT_SECRET?.trim();
  if (fromEnv) return fromEnv;
  if (isProd) return required('JWT_SECRET');
  console.warn(
    '[auth] WARNING: JWT_SECRET is not set — this process generated its own ' +
      'signing key. Sessions end when it restarts. Set JWT_SECRET to keep them.',
  );
  return crypto.randomBytes(48).toString('base64url');
}

const publicBaseUrlExplicit = process.env.PUBLIC_BASE_URL
  ? process.env.PUBLIC_BASE_URL.replace(/\/+$/, '')
  : null;

export const config = {
  isProd,
  devToolsEnabled,
  entitlementBypass,
  port,

  /**
   * Network interface the HTTP/Socket.io server binds to. Defaults to
   * `0.0.0.0` (all interfaces) so physical devices on the same Wi-Fi / LAN can
   * reach the dev server — not just `localhost`. Override with `HOST` only to
   * deliberately restrict it (e.g. `127.0.0.1`).
   */
  host: process.env.HOST?.trim() || '0.0.0.0',

  clientOrigin: clientOrigin(),

  /**
   * Absolute base URL this server is reachable at, used to build public URLs
   * for locally-stored uploads. `null` unless `PUBLIC_BASE_URL` is explicitly
   * set — when null, the upload route derives the base from the incoming
   * request's own host, so a phone hitting `http://<LAN-IP>:4000` gets image
   * URLs on that same address instead of `localhost`.
   */
  publicBaseUrlExplicit,

  /** Explicit base URL, or a localhost fallback for contexts with no request. */
  publicBaseUrl: publicBaseUrlExplicit ?? `http://localhost:${port}`,

  /**
   * Image-upload / cloud-storage configuration. Driver-specific fields are only
   * required when that driver is selected — validated in `createStorageProvider`,
   * not here, so local dev needs no S3/Cloudinary vars.
   */
  storage: {
    driver: storageDriver(),
    /** Directory the `local` driver writes to (served at `/uploads`). */
    localDir:
      process.env.UPLOAD_DIR ?? path.join(process.cwd(), 'uploads'),
    /** Hard ceiling on an uploaded file, in bytes (default 5 MiB). */
    maxUploadBytes: intWithDefault('MAX_UPLOAD_BYTES', 5 * 1024 * 1024),
    s3: {
      bucket: process.env.S3_BUCKET ?? '',
      region: process.env.S3_REGION ?? process.env.AWS_REGION ?? '',
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '',
      /** Optional CDN / custom domain in front of the bucket. */
      publicBaseUrl: (process.env.S3_PUBLIC_BASE_URL ?? '').replace(/\/+$/, ''),
      /** Key prefix inside the bucket. */
      keyPrefix: (process.env.S3_KEY_PREFIX ?? 'uploads').replace(
        /^\/+|\/+$/g,
        '',
      ),
    },
    cloudinary: {
      cloudName: process.env.CLOUDINARY_CLOUD_NAME ?? '',
      apiKey: process.env.CLOUDINARY_API_KEY ?? '',
      apiSecret: process.env.CLOUDINARY_API_SECRET ?? '',
      folder: process.env.CLOUDINARY_FOLDER ?? 'shark-poker',
    },
  },

  /** JWT signing/verifying secret — see `resolveJwtSecret` for the dev fallback. */
  jwtSecret: resolveJwtSecret(),

  /**
   * Hand history retention (Sprint 24): hands older than this many days are
   * deleted by the daily sweep (`startHandRetentionJob`). Default 90.
   */
  handRetentionDays: intWithDefault('HAND_RETENTION_DAYS', 90),

  /** Token lifetime, in seconds (default 7 days). */
  jwtExpiresInSeconds: intWithDefault('JWT_EXPIRES_IN_SECONDS', 60 * 60 * 24 * 7),
} as const;
