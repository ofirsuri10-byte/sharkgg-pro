import type { Request, Response } from 'express';
import multer from 'multer';

import { ValidationError } from '../services/errors';
import { config } from './config';

/**
 * Multipart image-upload handling.
 *
 * Files are held in memory (never written to disk here) so the storage provider
 * can stream the buffer straight to S3 / Cloudinary / the local stub. Only
 * common raster image types are accepted, and a hard size cap is enforced by
 * multer before the whole body is buffered.
 */

export const ALLOWED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.storage.maxUploadBytes,
    files: 1,
    fields: 4,
  },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
      cb(null, true);
    } else {
      cb(
        new ValidationError(
          `unsupported image type "${file.mimetype}" — use PNG, JPEG, WebP or GIF`,
        ),
      );
    }
  },
});

/**
 * Run multer for a single `<field>` file and resolve once parsing is done.
 * Rejects with a `ValidationError` for any client-side problem (bad type, too
 * large, wrong field name, malformed body) so route handlers can treat upload
 * failures like any other 400.
 */
export function acceptSingleImage(
  field: string,
  req: Request,
  res: Response,
): Promise<void> {
  const run = upload.single(field);
  return new Promise((resolve, reject) => {
    run(req, res, (err: unknown) => {
      if (!err) {
        resolve();
        return;
      }
      if (err instanceof multer.MulterError) {
        reject(new ValidationError(mapMulterError(err, field)));
        return;
      }
      if (err instanceof ValidationError) {
        reject(err);
        return;
      }
      reject(err);
    });
  });
}

function mapMulterError(err: multer.MulterError, field: string): string {
  switch (err.code) {
    case 'LIMIT_FILE_SIZE': {
      const mib = (config.storage.maxUploadBytes / (1024 * 1024)).toFixed(1);
      return `image is too large — the limit is ${mib} MiB`;
    }
    case 'LIMIT_FILE_COUNT':
    case 'LIMIT_UNEXPECTED_FILE':
      return `send exactly one file in the "${field}" field`;
    default:
      return `upload rejected (${err.code})`;
  }
}
