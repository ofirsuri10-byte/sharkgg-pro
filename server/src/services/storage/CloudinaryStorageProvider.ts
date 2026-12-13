import { v2 as cloudinary, type UploadApiResponse } from 'cloudinary';

import {
  type StorageProvider,
  type UploadInput,
  type UploadResult,
} from './types';

export interface CloudinaryStorageConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  /** Root folder for all uploads. */
  folder?: string;
}

/**
 * CloudinaryStorageProvider — production image storage on Cloudinary.
 *
 * Uploads the in-memory buffer via `upload_stream` (no temp file) and returns
 * the CDN `secure_url`. `resource_type: 'image'` makes Cloudinary reject
 * non-images server-side as a second line of defense.
 */
export class CloudinaryStorageProvider implements StorageProvider {
  readonly name = 'cloudinary' as const;

  private readonly rootFolder: string;

  constructor(cfg: CloudinaryStorageConfig) {
    const missing = (['cloudName', 'apiKey', 'apiSecret'] as const).filter(
      (k) => !cfg[k],
    );
    if (missing.length > 0) {
      throw new Error(
        `Cloudinary storage misconfigured — missing: ${missing.join(', ')}`,
      );
    }
    this.rootFolder = (cfg.folder ?? '').replace(/^\/+|\/+$/g, '');
    cloudinary.config({
      cloud_name: cfg.cloudName,
      api_key: cfg.apiKey,
      api_secret: cfg.apiSecret,
      secure: true,
    });
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const folder = [this.rootFolder, input.keyPrefix].filter(Boolean).join('/');

    const res = await new Promise<UploadApiResponse>((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder, resource_type: 'image', overwrite: false },
        (err, result) => {
          if (err || !result) {
            reject(err ?? new Error('cloudinary upload returned no result'));
            return;
          }
          resolve(result);
        },
      );
      stream.end(input.buffer);
    });

    return {
      url: res.secure_url,
      key: res.public_id,
      provider: this.name,
    };
  }

  async delete(key: string): Promise<void> {
    try {
      await cloudinary.uploader.destroy(key, { resource_type: 'image' });
    } catch (err) {
      console.error('[storage:cloudinary] delete failed', err);
    }
  }
}
