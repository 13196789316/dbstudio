/**
 * 本地存储（M0：JSON 文件实现，接口对齐 SQLite 表结构）
 * 后续可替换为 better-sqlite3 实现（spec §14.1），调用方无感。
 */
import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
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
      }
    } catch (e) {
      console.error('[localdb] load failed, starting empty:', e);
      this.data = structuredClone(EMPTY);
    }
  }

  /** 原子写：先写临时文件再 rename，避免中途崩溃损坏 */
  private persist(): void {
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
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
    // 默认保留最近 10000 条
    if (this.data.queryHistory.length > 10_000) {
      this.data.queryHistory = this.data.queryHistory.slice(-10_000);
    }
    this.persist();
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
