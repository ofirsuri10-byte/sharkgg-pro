import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  extensionForContentType,
  type StorageProvider,
  type UploadInput,
  type UploadResult,
} from './types';

/**
 * LocalStorageProvider — the default "robust stub".
 *
 * Writes uploads to a directory on the server's disk and serves them back over
 * HTTP from `${publicBaseUrl}/uploads/...` (see the static mount in `index.ts`).
 * Behaviourally identical to the cloud providers from the caller's point of
 * view: it returns a real, fetchable URL and a deletion handle.
 *
 * Drop-in replaceable by `S3StorageProvider` / `CloudinaryStorageProvider` via
 * the `STORAGE_DRIVER` env var — no application code changes.
 */
export class LocalStorageProvider implements StorageProvider {
  readonly name = 'local' as const;

  constructor(
    private readonly rootDir: string,
    private readonly publicBaseUrl: string,
    /** URL path the root dir is served under. */
    private readonly urlPath = '/uploads',
  ) {
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const ext = extensionForContentType(input.contentType);
    const safePrefix = sanitizePrefix(input.keyPrefix);
    const key = `${safePrefix}/${randomUUID()}.${ext}`;
    const absPath = path.join(this.rootDir, key);

    // Guard against path traversal via a crafted keyPrefix.
    const resolvedRoot = path.resolve(this.rootDir);
    if (!path.resolve(absPath).startsWith(resolvedRoot + path.sep)) {
      throw new Error('resolved upload path escaped the storage root');
    }

    await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
    await fs.promises.writeFile(absPath, input.buffer);

    const base = (input.publicBaseUrlOverride ?? this.publicBaseUrl).replace(
      /\/+$/,
      '',
    );

    return {
      url: `${base}${this.urlPath}/${key}`,
      key,
      provider: this.name,
    };
  }

  async delete(key: string): Promise<void> {
    const safeKey = sanitizePrefix(key);
    const absPath = path.join(this.rootDir, safeKey);
    const resolvedRoot = path.resolve(this.rootDir);
    if (!path.resolve(absPath).startsWith(resolvedRoot + path.sep)) return;
    try {
      await fs.promises.unlink(absPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('[storage:local] delete failed', err);
      }
    }
  }
}

/** Strip anything but a safe relative path (no `..`, no leading slash). */
function sanitizePrefix(prefix: string): string {
  return prefix
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .join('/');
}
