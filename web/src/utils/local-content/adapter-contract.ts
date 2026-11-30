/** 文档型本地内容底层适配器。 */
export interface LocalContentAdapter {
  /**
   * 读取一条原始记录。
   * @param scope 固定用户作用域
   * @param collection 业务集合名
   * @param id 集合内记录标识
   * @returns 原始记录，不存在时为 undefined
   */
  get<T>(scope: string, collection: string, id: string): Promise<T | undefined>;
  /**
   * 写入一条原始记录。
   * @param scope 固定用户作用域
   * @param collection 业务集合名
   * @param id 集合内记录标识
   * @param value 原始记录
   */
  put<T>(scope: string, collection: string, id: string, value: T): Promise<void>;
  /**
   * 删除一条原始记录。
   * @param scope 固定用户作用域
   * @param collection 业务集合名
   * @param id 集合内记录标识
   */
  remove(scope: string, collection: string, id: string): Promise<void>;
  /**
   * 列出一个用户集合中的原始记录。
   * @param scope 固定用户作用域
   * @param collection 业务集合名
   * @returns 按记录标识排序的原始记录
   */
  list<T>(scope: string, collection: string): Promise<Array<{ id: string; value: T }>>;
  /**
   * 列出一个用户实际存在记录的全部集合。
   * @param scope 固定用户作用域
   * @returns 按名称排序的集合名
   */
  listCollections(scope: string): Promise<string[]>;
  /**
   * 在一个不可被其他事务插入的原子事务中修改记录。
   * @param scope 固定用户作用域
   * @param collection 业务集合名
   * @param id 集合内记录标识
   * @param change 同步修改函数
   * @returns 写入后的值，删除时为 undefined
   */
  update<T>(
    scope: string,
    collection: string,
    id: string,
    change: (current: T | undefined) => T | undefined,
  ): Promise<T | undefined>;
}

/** OPFS 文件实体适配器。 */
export interface OpfsFileAdapter {
  /**
   * 写入一个文件实体。
   * @param scope 固定用户作用域
   * @param id 本地文件标识
   * @param blob 文件内容
   */
  put(scope: string, id: string, blob: Blob): Promise<void>;
  /**
   * 读取一个文件实体。
   * @param scope 固定用户作用域
   * @param id 本地文件标识
   * @returns 文件内容，实体不存在时为 undefined
   */
  read(scope: string, id: string): Promise<Blob | undefined>;
  /**
   * 删除一个文件实体。
   * @param scope 固定用户作用域
   * @param id 本地文件标识
   */
  delete(scope: string, id: string): Promise<void>;
}
