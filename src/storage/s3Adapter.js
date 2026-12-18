'use strict';

const fs = require('fs');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectsCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

/**
 * S3-compatible cloud object storage adapter.
 * Works with Cloudflare R2, Backblaze B2, AWS S3, Wasabi, and MinIO.
 * Enforces room-scoped keys, server-side deletion, and HTTP range streaming.
 */
class S3StorageAdapter {
  constructor(options) {
    this.mode = 's3';
    this.bucket = options.bucket;
    this.presignedTtlSeconds = options.presignedTtlSeconds || 60;
    this.client = new S3Client({
      region: options.region || 'auto',
      endpoint: options.endpoint || undefined,
      forcePathStyle: Boolean(options.forcePathStyle),
      credentials: {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
      },
    });
  }

  async putFile(objectKey, localTempPath, contentType) {
    const stat = await fs.promises.stat(localTempPath);
    const body = fs.createReadStream(localTempPath);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
        Body: body,
        ContentLength: stat.size,
        ContentType: contentType || 'application/octet-stream',
        CacheControl: 'private, no-store',
      })
    );
  }

  async putBuffer(objectKey, buffer, contentType) {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
        Body: buffer,
        ContentLength: buffer.length,
        ContentType: contentType || 'application/octet-stream',
        CacheControl: 'private, no-store',
      })
    );
  }

  async getSignedPlayUrl(objectKey, contentType) {
    const cmd = new GetObjectCommand({
      Bucket: this.bucket,
      Key: objectKey,
      ResponseContentType: contentType || 'video/mp4',
      ResponseCacheControl: 'private, no-store',
    });
    return getSignedUrl(this.client, cmd, { expiresIn: this.presignedTtlSeconds });
  }

  async streamObject(objectKey, req, res, contentType) {
    const rangeHeader = req.headers.range;
    const params = {
      Bucket: this.bucket,
      Key: objectKey,
    };
    if (rangeHeader) {
      params.Range = rangeHeader;
    }

    let s3Res;
    try {
      s3Res = await this.client.send(new GetObjectCommand(params));
    } catch (err) {
      if (err.$metadata && err.$metadata.httpStatusCode === 404) {
        res.status(404).json({ error: 'Video file not found in storage.' });
        return;
      }
      if (err.$metadata && err.$metadata.httpStatusCode === 416) {
        res.status(416).end();
        return;
      }
      throw err;
    }

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', contentType || s3Res.ContentType || 'video/mp4');
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');

    if (s3Res.ContentRange) {
      res.status(206);
      res.setHeader('Content-Range', s3Res.ContentRange);
    } else {
      res.status(200);
    }

    if (s3Res.ContentLength != null) {
      res.setHeader('Content-Length', s3Res.ContentLength);
    }

    if (s3Res.Body && typeof s3Res.Body.pipe === 'function') {
      s3Res.Body.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      s3Res.Body.pipe(res);
    } else {
      res.status(500).end();
    }
  }

  /**
   * Bulk-deletes objects in batches of 1000 (S3 API limit).
   * Falls back to individual DeleteObject if a provider does not support DeleteObjects well.
   */
  async deleteObjects(objectKeys) {
    const uniqueKeys = [...new Set((objectKeys || []).filter(Boolean))];
    if (uniqueKeys.length === 0) return { deleted: [], errors: [] };

    const deleted = [];
    const errors = [];
    const chunkSize = 1000;

    for (let i = 0; i < uniqueKeys.length; i += chunkSize) {
      const batch = uniqueKeys.slice(i, i + chunkSize);
      try {
        const result = await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: {
              Objects: batch.map((Key) => ({ Key })),
              Quiet: false,
            },
          })
        );
        for (const item of result.Deleted || []) {
          deleted.push(item.Key);
        }
        for (const errItem of result.Errors || []) {
          errors.push({ key: errItem.Key, message: errItem.Message || errItem.Code || 'Delete error' });
        }
      } catch (batchErr) {
        // Fallback to single-object deletion for S3-compatible providers with quirks
        for (const key of batch) {
          try {
            await this.client.send(
              new DeleteObjectCommand({
                Bucket: this.bucket,
                Key: key,
              })
            );
            deleted.push(key);
          } catch (singleErr) {
            if (singleErr.$metadata && singleErr.$metadata.httpStatusCode === 404) {
              deleted.push(key);
            } else {
              errors.push({ key, message: singleErr.message || batchErr.message });
            }
          }
        }
      }
    }

    return { deleted, errors };
  }

  /**
   * Lists all object keys under a given prefix with pagination (for reconciliation).
   */
  async listPrefix(prefix) {
    const keys = [];
    let continuationToken;
    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        })
      );
      for (const obj of res.Contents || []) {
        if (obj.Key) keys.push(obj.Key);
      }
      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken);
    return keys;
  }
}

module.exports = S3StorageAdapter;
