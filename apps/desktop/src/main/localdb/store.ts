/**
 * 本地存储（M0：JSON 文件实现，接口对齐 SQLite 表结构）
 * 后续可替换为 better-sqlite3 实现（spec §14.1），调用方无感。
 */
import { app } from 'electron';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import type { ConnConfig } from '@dbstudio/shared';

export interface StoredConnection {
  config: ConnConfig;
  /** safeStorage 密文；渲染进程永远拿不到明文 */
  secretEnc?: Buffer;
  updatedAt: number;
}

export interface QueryHistoryRow {
  id: number;
  connectionId: string;
  sql: string;
  executedAt: number;
  durationMs?: number;
  rowCount?: number;
  success: boolean;
  errorMessage?: string;
}

interface StoreShape {
  connections: StoredConnection[];
  queryHistory: QueryHistoryRow[];
  favorites: { id: string; name: string; connectionId?: string; sql: string; tags: string[] }[];
  uiState: Record<string, unknown>;
}

const EMPTY: StoreShape = {
  connections: [],
  queryHistory: [],
  favorites: [],
  uiState: {},
};

export class LocalStore {
  private data: StoreShape = structuredClone(EMPTY);
  private path: string;

  constructor(filePath?: string) {
    this.path = filePath ?? join(app.getPath('userData'), 'dbstudio-store.json');
    this.load();
  }

  private load(): void {
    try {
      if (existsSync(this.path)) {
        const raw = readFileSync(this.path, 'utf8');
        const parsed = JSON.parse(raw) as Partial<StoreShape>;
        this.data = {
          connections: parsed.connections ?? [],
          queryHistory: parsed.queryHistory ?? [],
          favorites: parsed.favorites ?? [],
          uiState: parsed.uiState ?? {},
        };
        // secretEnc 是 Buffer，JSON 反序列化后是 { type:'Buffer', data:[...] }
        for (const c of this.data.connections) {
          if (c.secretEnc && typeof c.secretEnc === 'object' && 'data' in (c.secretEnc as object)) {
            const raw2 = c.secretEnc as unknown as { data: number[] };
            c.secretEnc = Buffer.from(raw2.data);
          }
        }
        // 防误清空：主文件连接为空但备份有 → 自动恢复
        if (this.data.connections.length === 0) {
          const bak = this.readBackup();
          if (bak.length > 0) {
            console.warn(`[localdb] 主存储连接为空，从备份恢复 ${bak.length} 个`);
            this.data.connections = bak;
            this.persist();
          }
        }
      }
    } catch (e) {
      console.error('[localdb] load failed, starting empty:', e);
      this.data = structuredClone(EMPTY);
    }
  }

  /** 读取 .bak 中的连接（防误清空恢复） */
  private readBackup(): StoredConnection[] {
    try {
      const bakPath = `${this.path}.bak`;
      if (!existsSync(bakPath)) return [];
      const parsed = JSON.parse(readFileSync(bakPath, 'utf8')) as Partial<StoreShape>;
      const conns = parsed.connections ?? [];
      for (const c of conns) {
        if (c.secretEnc && typeof c.secretEnc === 'object' && 'data' in (c.secretEnc as object)) {
          const raw2 = c.secretEnc as unknown as { data: number[] };
          c.secretEnc = Buffer.from(raw2.data);
        }
      }
      return conns;
    } catch {
      return [];
    }
  }

  /** 主文件当前连接数（备份决策用） */
  private readDiskCount(): number {
    try {
      if (!existsSync(this.path)) return 0;
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<StoreShape>;
      return parsed.connections?.length ?? 0;
    } catch {
      return 0;
    }
  }

  /** 原子写：连接数不减时滚动 .bak，防止误清空后无法恢复 */
  private persist(): void {
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const prevCount = this.readDiskCount();
    // 连接变多/不变 → 滚动备份；变少（可能误删/清空）→ 保留旧备份
    if (this.data.connections.length >= prevCount && existsSync(this.path)) {
      try {
        copyFileSync(this.path, `${this.path}.bak`);
      } catch {
        /* 备份失败不阻断写入 */
      }
    }
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(tmp, this.path);
  }

  /* ---- connections ---- */

  listConnections(): ConnConfig[] {
    return this.data.connections.map((c) => ({ ...c.config, hasSecret: !!c.secretEnc }));
  }

  getConnection(id: string): StoredConnection | undefined {
    return this.data.connections.find((c) => c.config.id === id);
  }

  saveConnection(config: ConnConfig, secretEnc?: Buffer): ConnConfig {
    const existing = this.data.connections.find((c) => c.config.id === config.id);
    const record: StoredConnection = {
      config,
      secretEnc: secretEnc ?? existing?.secretEnc,
      updatedAt: Date.now(),
    };
    if (existing) {
      Object.assign(existing, record);
    } else {
      this.data.connections.push(record);
    }
    this.persist();
    return { ...config, hasSecret: !!record.secretEnc };
  }

  removeConnection(id: string): void {
    this.data.connections = this.data.connections.filter((c) => c.config.id !== id);
    this.persist();
  }

  /* ---- query history ---- */

  addHistory(row: Omit<QueryHistoryRow, 'id'>): void {
    const id =
      this.data.queryHistory.reduce((max, r) => Math.max(max, r.id), 0) + 1;
    this.data.queryHistory.push({ id, ...row });
    this.pruneHistory();
    this.persist();
  }

  /**
   * 按设置清理历史：保留天数 + 每连接最大条数
   * （设置存在 uiState.settings 里，这里读取）
   */
  private pruneHistory(): void {
    const ui = this.data.uiState as {
      settings?: { historyDays?: number; historyMaxPerConn?: number };
    };
    const days = ui.settings?.historyDays ?? 90;
    const maxPerConn = ui.settings?.historyMaxPerConn ?? 1000;
    const cutoff = Date.now() - days * 86_400_000;

    // 1) 过期清理
    let list = this.data.queryHistory.filter((r) => r.executedAt >= cutoff);
    // 2) 每连接条数上限（按时间倒序保留最新）
    if (list.length > 0) {
      const byConn = new Map<string, typeof list>();
      for (const r of list) {
        const key = r.connectionId ?? '';
        const arr = byConn.get(key) ?? [];
        arr.push(r);
        byConn.set(key, arr);
      }
      const kept: typeof list = [];
      for (const arr of byConn.values()) {
        arr.sort((a, b) => b.executedAt - a.executedAt);
        kept.push(...arr.slice(0, maxPerConn));
      }
      kept.sort((a, b) => a.id - b.id);
      list = kept;
    }
    this.data.queryHistory = list;
  }

  listHistory(limit = 100): QueryHistoryRow[] {
    return this.data.queryHistory.slice(-limit).reverse();
  }

  /* ---- favorites ---- */

  listFavorites(): { id: string; name: string; connectionId?: string; sql: string; tags: string[] }[] {
    return [...this.data.favorites].reverse();
  }

  saveFavorite(fav: { id: string; name: string; connectionId?: string; sql: string; tags?: string[] }): void {
    const record = { ...fav, tags: fav.tags ?? [] };
    const i = this.data.favorites.findIndex((f) => f.id === fav.id);
    if (i >= 0) this.data.favorites[i] = record;
    else this.data.favorites.push(record);
    this.persist();
  }

  removeFavorite(id: string): void {
    this.data.favorites = this.data.favorites.filter((f) => f.id !== id);
    this.persist();
  }

  /* ---- ui state ---- */

  getUiState<T>(key: string, fallback: T): T {
    return (this.data.uiState[key] as T) ?? fallback;
  }

  setUiState(key: string, value: unknown): void {
    this.data.uiState[key] = value;
    this.persist();
  }
}
