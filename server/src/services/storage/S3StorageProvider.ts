import { randomUUID } from 'node:crypto';

import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

import {
  extensionForContentType,
  type StorageProvider,
  type UploadInput,
  type UploadResult,
} from './types';

export interface S3StorageConfig {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Optional CDN / custom domain in front of the bucket (no trailing slash). */
  publicBaseUrl?: string;
  /** Key prefix inside the bucket, no leading/trailing slash. */
  keyPrefix?: string;
}

/**
 * S3StorageProvider — production image storage on AWS S3.
 *
 * Objects are written with `PutObjectCommand` and a long-lived cache header.
 * The bucket is expected to be readable (either public-read, or fronted by a
 * CloudFront distribution passed as `publicBaseUrl`). No ACL is set on the
 * object so the provider also works with "Bucket owner enforced" buckets.
 */
export class S3StorageProvider implements StorageProvider {
  readonly name = 's3' as const;

  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly region: string;
  private readonly keyPrefix: string;
  private readonly publicBaseUrl: string;

  constructor(cfg: S3StorageConfig) {
    const missing = (['bucket', 'region', 'accessKeyId', 'secretAccessKey'] as const)
      .filter((k) => !cfg[k]);
    if (missing.length > 0) {
      throw new Error(
        `S3 storage misconfigured — missing: ${missing.join(', ')}`,
      );
    }

    this.bucket = cfg.bucket;
    this.region = cfg.region;
    this.keyPrefix = (cfg.keyPrefix ?? '').replace(/^\/+|\/+$/g, '');
    this.publicBaseUrl = (cfg.publicBaseUrl ?? '').replace(/\/+$/, '');
    this.client = new S3Client({
      region: cfg.region,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
    });
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const ext = extensionForContentType(input.contentType);
    const key = [this.keyPrefix, input.keyPrefix, `${randomUUID()}.${ext}`]
      .filter(Boolean)
      .join('/');

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: input.buffer,
        ContentType: input.contentType,
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );

    return { url: this.publicUrl(key), key, provider: this.name };
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      );
    } catch (err) {
      console.error('[storage:s3] delete failed', err);
    }
  }

  private publicUrl(key: string): string {
    if (this.publicBaseUrl) return `${this.publicBaseUrl}/${key}`;
    return `https://${this.bucket}.s3.${this.region}.amazonaws.com/${key}`;
  }
}
