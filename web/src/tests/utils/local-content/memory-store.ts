import type { LocalContentStoreLike } from "@/utils/local-content/transfer";

/** 测试内存里的一项本地文件。 */
export type MemoryLocalFile = {
  /** 文件内容。 */
  blob: Blob;
  /** 文件元信息。 */
  fileName: string;
  /** MIME 类型。 */
  mimeType: string;
  /** 创建时间。 */
  createdAt: string;
};

/** 与共享存储契约一致、可观察写入的内存实现。 */
export class MemoryLocalContentStore implements LocalContentStoreLike {
  /** 文档集合。 */
  readonly collections = new Map<string, Map<string, unknown>>();
  /** 本地文件集合。 */
  readonly files = new Map<string, MemoryLocalFile>();
  /** 已经执行的写入描述，供失败恢复测试断言。 */
  readonly writes: string[] = [];
  /** 指定在第几次 put / putFile 时抛错；1 表示第一次写。 */
  failAtWrite: number | null = null;
  /** 已经发生的写次数。 */
  writeCount = 0;

  async get<T>(collection: string, id: string): Promise<T | undefined> {
    return this.collections.get(collection)?.get(id) as T | undefined;
  }

  async put<T>(collection: string, id: string, value: T): Promise<void> {
    this.beforeWrite(`record:${collection}:${id}`);
    const records = this.collections.get(collection) ?? new Map<string, unknown>();
    records.set(id, structuredClone(value));
    this.collections.set(collection, records);
  }

  async remove(collection: string, id: string): Promise<void> {
    this.collections.get(collection)?.delete(id);
  }

  async list<T>(collection: string): Promise<Array<{ id: string; value: T }>> {
    return Array.from(this.collections.get(collection)?.entries() ?? [], ([id, value]) => ({
      id,
      value: value as T,
    }));
  }

  async update<T>(
    collection: string,
    id: string,
    change: (current: T | undefined) => T | undefined,
  ): Promise<T | undefined> {
    const next = change((await this.get<T>(collection, id)) ?? undefined);
    if (next === undefined) {
      await this.remove(collection, id);
      return undefined;
    }
    await this.put(collection, id, next);
    return next;
  }

  async putFile(id: string, blob: Blob, metadata?: { fileName?: string; mimeType?: string }) {
    this.beforeWrite(`file:${id}`);
    const createdAt = new Date(0).toISOString();
    const value = {
      id,
      fileName: metadata?.fileName ?? `${id}.bin`,
      mimeType: metadata?.mimeType ?? (blob.type || "application/octet-stream"),
      byteSize: blob.size,
      createdAt,
    };
    this.files.set(id, {
      blob,
      fileName: value.fileName,
      mimeType: value.mimeType,
      createdAt,
    });
    return value;
  }

  async readFile(id: string): Promise<Blob | undefined> {
    return this.files.get(id)?.blob;
  }

  async deleteFile(id: string): Promise<void> {
    this.files.delete(id);
  }

  async fileUrl(): Promise<string> {
    return "blob:test";
  }

  async listFileRecords() {
    return Array.from(this.files, ([id, file]) => ({
      id,
      fileName: file.fileName,
      mimeType: file.mimeType,
      byteSize: file.blob.size,
      createdAt: file.createdAt,
    }));
  }

  private beforeWrite(description: string) {
    this.writeCount += 1;
    if (this.failAtWrite === this.writeCount) {
      throw new Error(`write ${this.writeCount} failed`);
    }
    this.writes.push(description);
  }
}
