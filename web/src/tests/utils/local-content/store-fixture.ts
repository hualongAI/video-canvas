/** 测试内存项。 */
interface MemoryEntry {
  /** 集合名。 */
  collection: string;
  /** 记录 ID。 */
  id: string;
  /** 记录值。 */
  value: unknown;
}

/** 模拟按用户隔离的本地内容存储。 */
class MemoryLocalContentStore {
  /** 当前用户的全部记录。 */
  private readonly entries = new Map<string, MemoryEntry>();

  /**
   * 读取一条记录。
   * @param collection 集合名
   * @param id 记录 ID
   * @returns 记录副本
   */
  async get<T>(collection: string, id: string): Promise<T | undefined> {
    const entry = this.entries.get(this.key(collection, id));
    return entry === undefined ? undefined : structuredClone(entry.value as T);
  }

  /**
   * 写入一条记录。
   * @param collection 集合名
   * @param id 记录 ID
   * @param value 记录值
   */
  async put<T>(collection: string, id: string, value: T): Promise<void> {
    this.entries.set(this.key(collection, id), {
      collection,
      id,
      value: structuredClone(value),
    });
  }

  /**
   * 删除一条记录。
   * @param collection 集合名
   * @param id 记录 ID
   */
  async remove(collection: string, id: string): Promise<void> {
    this.entries.delete(this.key(collection, id));
  }

  /**
   * 列出集合内容。
   * @param collection 集合名
   * @returns 集合内全部记录副本
   */
  async list<T>(collection: string): Promise<Array<{ id: string; value: T }>> {
    return [...this.entries.values()]
      .filter((entry) => entry.collection === collection)
      .map((entry) => ({ id: entry.id, value: structuredClone(entry.value as T) }));
  }

  /**
   * 原子更新一条记录。
   * @param collection 集合名
   * @param id 记录 ID
   * @param change 更新函数
   * @returns 更新后的记录
   */
  async update<T>(
    collection: string,
    id: string,
    change: (current: T | undefined) => T | undefined,
  ): Promise<T | undefined> {
    const entry = this.entries.get(this.key(collection, id));
    const current = entry === undefined ? undefined : structuredClone(entry.value as T);
    const next = change(current);
    if (next !== undefined) await this.put(collection, id, next);
    return next === undefined ? undefined : structuredClone(next);
  }

  /**
   * 生成集合内唯一键。
   * @param collection 集合名
   * @param id 记录 ID
   * @returns 内存键
   */
  private key(collection: string, id: string): string {
    return `${collection}\u0000${id}`;
  }
}

/** 测试中的当前账号与存储实例。 */
export const testAuth = {
  /** 当前登录账号；处理请求时由 getLocalContentStore 捕获。 */
  currentUserId: "user-a",
  /** 各账号的独立存储。 */
  stores: new Map<string, MemoryLocalContentStore>(),
  /** 下一个生成的本地 ID。 */
  nextId: 100,
};

/**
 * 清空账号状态，保证测试互不影响。
 */
export const resetTestStore = (): void => {
  testAuth.currentUserId = "user-a";
  testAuth.stores.clear();
  testAuth.nextId = 100;
};

/**
 * 读取当前账号的测试存储。
 * @returns 测试存储实例
 */
export const currentTestStore = (): MemoryLocalContentStore => {
  let store = testAuth.stores.get(testAuth.currentUserId);
  if (!store) {
    store = new MemoryLocalContentStore();
    testAuth.stores.set(testAuth.currentUserId, store);
  }
  return store;
};

/**
 * 模拟 store.ts 的运行时导出。
 * @returns 路由需要的存储函数
 */
export const storeModuleMock = () => ({
  getLocalContentStore: async (userId = testAuth.currentUserId) => {
    let store = testAuth.stores.get(userId);
    if (!store) {
      store = new MemoryLocalContentStore();
      testAuth.stores.set(userId, store);
    }
    return store;
  },
  newLocalId: () => String(testAuth.nextId++),
  normalizeLocalReferences: <T>(value: T): T => structuredClone(value),
});
