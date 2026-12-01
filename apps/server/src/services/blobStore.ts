import { createReadStream } from 'node:fs';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig
} from '@aws-sdk/client-s3';
import { AppError } from '../utils';

/**
 * 附件文件内容的存储抽象。库里只存元数据与 stored_name（相对键），文件本体由 BlobStore 负责。
 * 实现：LocalBlobStore（本机目录，开发 / 测试 / 单机）、S3BlobStore（阿里云 OSS 等 S3 兼容对象存储）。
 */
export interface BlobStore {
  put(key: string, data: Buffer, mimeType: string): Promise<void>;
  /** 读取对象；不存在抛 404 FILE_MISSING */
  get(key: string): Promise<{ stream: Readable; size: number }>;
  /** 删除对象；幂等，不存在不报错 */
  delete(key: string): Promise<void>;
}

const fileMissing = (): AppError => new AppError('文件已丢失（存储里找不到该文件）', 404, 'FILE_MISSING');

/** key 只允许 uuid + 扩展名这类安全字符，拒绝路径成分，防止越出存储根目录 */
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function assertSafeKey(key: string): void {
  if (!SAFE_KEY.test(key) || key.includes('..')) throw new Error(`非法的存储键: ${JSON.stringify(key)}`);
}

export class LocalBlobStore implements BlobStore {
  private readonly root: string;

  constructor(dir: string) {
    this.root = resolve(dir);
  }

  private pathOf(key: string): string {
    assertSafeKey(key);
    const p = join(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new Error(`非法的存储键: ${JSON.stringify(key)}`);
    return p;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const p = this.pathOf(key);
    await mkdir(this.root, { recursive: true });
    await writeFile(p, data);
  }

  async get(key: string): Promise<{ stream: Readable; size: number }> {
    const p = this.pathOf(key);
    try {
      const st = await stat(p);
      if (!st.isFile()) throw fileMissing();
      return { stream: createReadStream(p), size: st.size };
    } catch (e) {
      if (e instanceof AppError) throw e;
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw fileMissing();
      throw e;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.pathOf(key));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
}

export interface S3BlobStoreOptions {
  bucket: string;
  region: string;
  /** 缺省由 SDK 按 region 推导；阿里云 OSS 需要填 https://oss-cn-xxx.aliyuncs.com（ECS 同地域可填内网端点） */
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** 对象键前缀（如 fm-prod/），方便一个桶多环境；自动补齐结尾的 / */
  prefix?: string;
  /** 路径风格寻址。阿里云 OSS 要求虚拟主机风格（false，默认）；MinIO 等需要 true */
  forcePathStyle?: boolean;
  /** 测试用：注入已构造的客户端 */
  client?: S3Client;
}

const isNotFound = (e: unknown): boolean => {
  const err = e as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return err.name === 'NoSuchKey' || err.name === 'NotFound' || err.Code === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404;
};

export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;

  constructor(opts: S3BlobStoreOptions) {
    this.bucket = opts.bucket;
    this.prefix = opts.prefix ? opts.prefix.replace(/^\/+/, '').replace(/\/*$/, '/') : '';
    const config: S3ClientConfig = {
      region: opts.region,
      credentials: { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey },
      forcePathStyle: opts.forcePathStyle ?? false,
      // 只在服务端要求时才计算校验和，避免 OSS 等兼容实现不识别新版默认校验头
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      ...(opts.endpoint ? { endpoint: opts.endpoint } : {})
    };
    this.client = opts.client ?? new S3Client(config);
  }

  private keyOf(key: string): string {
    assertSafeKey(key);
    return `${this.prefix}${key}`;
  }

  async put(key: string, data: Buffer, mimeType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: this.keyOf(key), Body: data, ContentType: mimeType, ContentLength: data.length })
    );
  }

  async get(key: string): Promise<{ stream: Readable; size: number }> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.keyOf(key) }));
      if (!res.Body) throw fileMissing();
      return { stream: res.Body as Readable, size: res.ContentLength ?? 0 };
    } catch (e) {
      if (e instanceof AppError) throw e;
      if (isNotFound(e)) throw fileMissing();
      throw e;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.keyOf(key) }));
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }
}
