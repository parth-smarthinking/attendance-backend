import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CopyObjectCommand, CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Env } from '../../config/env.validation';

export const SIGNED_URL_TTL_S = 300;

/** The storage stays on-premises in MinIO. Both clients use explicit endpoints. */
@Injectable()
export class StorageService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StorageService.name);
  private readonly internal: S3Client;
  private readonly signer: S3Client;
  readonly bucket: string;

  constructor(config: ConfigService<Env, true>) {
    const get = <K extends keyof Env>(k: K) => config.get(k, { infer: true }) as Env[K];
    this.bucket = get('MINIO_BUCKET');
    const options = {
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: get('MINIO_ACCESS_KEY'), secretAccessKey: get('MINIO_SECRET_KEY') },
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
    };
    const internalEndpoint = `${get('MINIO_USE_SSL') ? 'https' : 'http'}://${get('MINIO_ENDPOINT')}:${get('MINIO_PORT')}`;
    this.internal = new S3Client({ ...options, endpoint: internalEndpoint });
    const publicHost = get('MINIO_PUBLIC_ENDPOINT');
    this.signer = publicHost
      ? new S3Client({ ...options, endpoint: `${get('MINIO_PUBLIC_USE_SSL') === false ? 'http' : 'https'}://${publicHost}` })
      : this.internal;
  }

  async onModuleInit(): Promise<void> {
    try {
      try {
        await this.internal.send(new HeadBucketCommand({ Bucket: this.bucket }));
      } catch (err) {
        if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw err;
        await this.internal.send(new CreateBucketCommand({ Bucket: this.bucket }));
        this.logger.log(`Created private bucket "${this.bucket}"`);
      }
    } catch (err) {
      this.logger.warn(`MinIO not reachable at startup: ${(err as Error).message}`);
    }
  }

  onModuleDestroy(): void {
    this.internal.destroy();
    if (this.signer !== this.internal) this.signer.destroy();
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.internal.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }

  async get(key: string): Promise<Buffer> {
    const { Body } = await this.internal.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!Body) throw new Error('MinIO returned an empty response body');
    return Buffer.from(await Body.transformToByteArray());
  }

  /** Best-effort cleanup for an upload whose database transaction was rolled back. */
  async remove(key: string): Promise<void> {
    try {
      await this.delete(key);
    } catch (err) {
      this.logger.warn(`Could not remove ${key}: ${(err as Error).message}`);
    }
  }

  async delete(key: string): Promise<void> {
    await this.internal.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** [P3] Keys under a prefix, oldest name first (at most `max`). */
  async list(prefix: string, max = 100): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.internal.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }));
      for (const o of page.Contents ?? []) if (o.Key && !o.Key.endsWith('/')) keys.push(o.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token && keys.length < max);
    return keys.sort().slice(0, max);
  }

  /** [P3] Copy then delete (S3 has no rename). */
  async move(from: string, to: string): Promise<void> {
    await this.internal.send(new CopyObjectCommand({ Bucket: this.bucket, CopySource: `${this.bucket}/${encodeURIComponent(from).replace(/%2F/g, '/')}`, Key: to }));
    await this.delete(from);
  }

  signedGetUrl(key: string, filename?: string, ttl = SIGNED_URL_TTL_S): Promise<string> {
    return getSignedUrl(this.signer, new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ResponseContentDisposition: filename ? `attachment; filename="${filename}"` : undefined,
    }), { expiresIn: ttl });
  }

  async healthy(): Promise<boolean> {
    try {
      await this.internal.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return true;
    } catch {
      return false;
    }
  }
}
