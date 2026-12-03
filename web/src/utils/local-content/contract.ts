/** 可持久化的本地文件元信息。 */
export interface LocalFileRecord {
  /** 与现有素材输入兼容的安全整数串。 */
  id: string;
  /** 用户可见的原始文件名。 */
  fileName: string;
  /** 浏览器可识别的 MIME 类型。 */
  mimeType: string;
  /** 文件字节数。 */
  byteSize: number;
  /** 文件首次写入本机时的 ISO 时间。 */
  createdAt: string;
}

/** 写入本地文件时可覆盖的元信息。 */
export interface LocalFileMetadata {
  /** 用户选择的文件名。 */
  fileName?: string;
  /** 文件实际 MIME 类型。 */
  mimeType?: string;
}

/** 当前登录用户固定作用域的浏览器本地内容存储。 */
export interface LocalContentStore {
  /**
   * 读取一条文档。
   * @param collection 业务集合名
   * @param id 集合内记录标识
   * @returns 记录值，不存在时为 undefined
   */
  get<T>(collection: string, id: string): Promise<T | undefined>;
  /**
   * 写入一条文档。
   * @param collection 业务集合名
   * @param id 集合内记录标识
   * @param value 可结构化保存的文档值
   */
  put<T>(collection: string, id: string, value: T): Promise<void>;
  /**
   * 删除一条文档。
   * @param collection 业务集合名
   * @param id 集合内记录标识
   */
  remove(collection: string, id: string): Promise<void>;
  /**
   * 列出当前用户的一个业务集合。
   * @param collection 业务集合名
   * @returns 按记录标识排序的集合内容
   */
  list<T>(collection: string): Promise<Array<{ id: string; value: T }>>;
  /**
   * 列出当前用户实际存在内容的业务集合，不含内部文件元信息集合。
   * @returns 按名称排序的业务集合
   */
  listCollections(): Promise<string[]>;
  /**
   * 在一个底层事务内读取、修改并写回记录。
   * @param collection 业务集合名
   * @param id 集合内记录标识
   * @param change 同步修改函数，返回 undefined 表示删除
   * @returns 写入后的值，删除时为 undefined
   */
  update<T>(
    collection: string,
    id: string,
    change: (current: T | undefined) => T | undefined,
  ): Promise<T | undefined>;
  /**
   * 将一个 Blob 写入本机文件存储。
   * @param id 本地文件标识
   * @param blob 文件内容
   * @param metadata 可覆盖的文件元信息
   * @returns 已持久化的文件记录
   */
  putFile(id: string, blob: Blob, metadata?: LocalFileMetadata): Promise<LocalFileRecord>;
  /**
   * 首次领取文件；并发请求共享已保存的版本，避免覆写后撤销正在使用的地址。
   * 浏览器存储提供此方法，已有外部存储适配器可以继续使用 putFile。
   * @param id 本地文件标识
   * @param load 文件缺失时执行的下载，不会重新提交生成
   * @param metadata 可覆盖的文件元信息
   * @returns 已存在或本次首次写入的文件记录
   */
  ensureFile?(
    id: string,
    load: () => Promise<Blob>,
    metadata?: LocalFileMetadata,
  ): Promise<LocalFileRecord>;
  /**
   * 读取本地文件内容。
   * @param id 本地文件标识
   * @returns 文件内容，元信息或实体缺失时为 undefined
   */
  readFile(id: string): Promise<Blob | undefined>;
  /**
   * 删除本地文件及其元信息。
   * @param id 本地文件标识
   */
  deleteFile(id: string): Promise<void>;
  /**
   * 列出当前用户保存的全部文件元信息，包含未被文档引用的孤立文件。
   * @returns 按本地文件标识排序的元信息
   */
  listFileRecords(): Promise<LocalFileRecord[]>;
  /**
   * 取得仅用于当前页面展示的对象 URL。
   * @param id 本地文件标识
   * @returns 可在 img、video 等元素中使用的 blob URL
   */
  fileUrl(id: string): Promise<string>;
}
