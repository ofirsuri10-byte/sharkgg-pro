import { config } from '../../lib/config';
import { CloudinaryStorageProvider } from './CloudinaryStorageProvider';
import { LocalStorageProvider } from './LocalStorageProvider';
import { S3StorageProvider } from './S3StorageProvider';
import type { StorageProvider } from './types';

export * from './types';
export { LocalStorageProvider } from './LocalStorageProvider';
export { S3StorageProvider } from './S3StorageProvider';
export { CloudinaryStorageProvider } from './CloudinaryStorageProvider';

/**
 * Build the storage provider selected by `STORAGE_DRIVER`. Throws at boot if the
 * chosen driver is missing required configuration — fail loud, never silently
 * fall back to the local stub in production.
 */
export function createStorageProvider(): StorageProvider {
  switch (config.storage.driver) {
    case 's3':
      return new S3StorageProvider({
        bucket: config.storage.s3.bucket,
        region: config.storage.s3.region,
        accessKeyId: config.storage.s3.accessKeyId,
        secretAccessKey: config.storage.s3.secretAccessKey,
        publicBaseUrl: config.storage.s3.publicBaseUrl || undefined,
        keyPrefix: config.storage.s3.keyPrefix,
      });
    case 'cloudinary':
      return new CloudinaryStorageProvider({
        cloudName: config.storage.cloudinary.cloudName,
        apiKey: config.storage.cloudinary.apiKey,
        apiSecret: config.storage.cloudinary.apiSecret,
        folder: config.storage.cloudinary.folder,
      });
    case 'local':
    default:
      return new LocalStorageProvider(
        config.storage.localDir,
        config.publicBaseUrl,
      );
  }
}

/** Process-wide singleton — constructed once on first import. */
export const storageProvider: StorageProvider = createStorageProvider();
