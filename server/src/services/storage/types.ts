import type { StorageDriver } from '../../lib/config';

/**
 * Cloud-storage abstraction for user-uploaded media (currently club logos).
 *
 * The rest of the app depends only on this interface — swapping S3 for
 * Cloudinary or the local stub is a one-line change in `createStorageProvider`.
 */

export interface UploadInput {
  /** Raw file bytes (multer memory storage). */
  buffer: Buffer;
  /** Validated MIME type, e.g. `image/png`. */
  contentType: string;
  /**
   * Logical folder for the object, no leading/trailing slash,
   * e.g. `club-logos/<clubId>`. The provider appends a random, opaque filename.
   */
  keyPrefix: string;
  /** Original client filename — used only to recover a file extension. */
  filename: string;
  /**
   * `local` driver only: base URL to build the returned `url` from, overriding
   * the provider's configured default. The upload route passes the incoming
   * request's own origin here when `PUBLIC_BASE_URL` isn't set, so a client on
   * the LAN gets a reachable URL instead of `localhost`. Ignored by S3 /
   * Cloudinary (they serve their own domains).
   */
  publicBaseUrlOverride?: string;
}

export interface UploadResult {
  /** Public, canonical URL persisted to the database. */
  url: string;
  /**
   * Provider-native handle for later deletion:
   *  - local: the relative path under the upload dir
   *  - s3:    the object key
   *  - cloudinary: the `public_id`
   */
  key: string;
  provider: StorageDriver;
}

export interface StorageProvider {
  readonly name: StorageDriver;

  /** Store `input` and return its public URL + deletion handle. */
  upload(input: UploadInput): Promise<UploadResult>;

  /**
   * Best-effort removal of a previously stored object. Implementations must not
   * throw for an already-missing object — callers use this for cleanup only.
   */
  delete(key: string): Promise<void>;
}

/** Map a validated image MIME type to a canonical file extension. */
export function extensionForContentType(contentType: string): string {
  switch (contentType) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    default:
      return 'bin';
  }
}
