/**
 * DbHost 会话池：connId → 连接池
 *
 * tedious/mysql2 的单条连接同一时刻只能跑一个请求，多 Tab 并发查询
 * 会撞出 "Requests can only be made in the LoggedIn state"。
 * 因此按连接配置维护一个小池：请求借出连接、结束归还。
 */
import { DriverRegistry, type Connection, type DriverContext } from '@dbstudio/driver-core';
import { mssqlDriver } from '@dbstudio/driver-mssql';
import { mysqlDriver, mariadbDriver } from '@dbstudio/driver-mysql';
import { pgDriver } from '@dbstudio/driver-pg';
import type { AppError, ConnConfigWithSecret, ServerInfo } from '@dbstudio/shared';
import { toAppError } from '@dbstudio/shared';

export const registry = new DriverRegistry();
registry.register(mssqlDriver);
registry.register(mysqlDriver);
registry.register(mariadbDriver);
registry.register(pgDriver);

export function makeCtx(onInfo?: (info: ServerInfo) => void): DriverContext {
  return {
    log: (level, msg, extra) => {
      const line = `[driver:${level}] ${msg}`;
      if (level === 'error') console.error(line, extra ?? '');
      else console.log(line, extra ?? '');
    },
    onServerInfo: onInfo,
  };
}

const POOL_MAX = 4;

class Pool {
  private idle: Connection[] = [];
  private busy = new Set<Connection>();
  private waiters: ((c: Connection) => void)[] = [];
  private total = 0;
  private creating = 0;
  /** 最新配置——用户可能刚改过密码，新连接必须用最新的 */
  private config: ConnConfigWithSecret;

  constructor(config: ConnConfigWithSecret) {
    this.config = config;
  }

  /** 用最新配置建新连接（已建立的空闲连接继续复用，它们已认证） */
  updateConfig(config: ConnConfigWithSecret): void {
    this.config = config;
  }

  async acquire(): Promise<Connection> {
    const c = this.idle.pop();
    if (c) {
      this.busy.add(c);
      return c;
    }
    if (this.total + this.creating < POOL_MAX) {
      this.creating++;
      try {
        const conn = await registry
          .get(this.config.type)
          .connect(this.config, makeCtx());
        this.creating--;
        this.total++;
        this.busy.add(conn);
        return conn;
      } catch (e) {
        this.creating--;
        throw e;
      }
    }
    // 池满：排队等归还
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  release(conn: Connection): void {
    this.busy.delete(conn);
    const w = this.waiters.shift();
    if (w) {
      this.busy.add(conn);
      w(conn);
    } else {
      this.idle.push(conn);
    }
  }

  /** 连接失效时丢弃并补位 */
  discard(conn: Connection): void {
    this.busy.delete(conn);
    const i = this.idle.indexOf(conn);
    if (i >= 0) this.idle.splice(i, 1);
    this.total = Math.max(0, this.total - 1);
    void conn.close().catch(() => undefined);
    // 唤醒等待者，让其重新建连
    const w = this.waiters.shift();
    if (w) void this.acquire().then(w);
  }

  async closeAll(): Promise<void> {
    const all = [...this.idle, ...this.busy];
    this.idle = [];
    this.busy.clear();
    this.total = 0;
    await Promise.all(all.map((c) => c.close().catch(() => undefined)));
  }
}

class SessionRegistry {
  private pools = new Map<string, Pool>();

  private pool(config: ConnConfigWithSecret): Pool {
    let p = this.pools.get(config.id);
    if (!p) {
      p = new Pool(config);
      this.pools.set(config.id, p);
    } else {
      // 关键：用户可能刚改过密码/配置，新连接必须用最新配置
      p.updateConfig(config);
    }
    return p;
  }

  acquire(config: ConnConfigWithSecret): Promise<Connection> {
    return this.pool(config).acquire();
  }

  release(connId: string, conn: Connection): void {
    this.pools.get(connId)?.release(conn);
  }

  discard(connId: string, conn: Connection): void {
    this.pools.get(connId)?.discard(conn);
  }

  /** 关闭单个连接的池（释放服务端连接；下次操作自动按最新配置重建） */
  async close(connId: string): Promise<void> {
    const p = this.pools.get(connId);
    if (!p) return;
    this.pools.delete(connId);
    await p.closeAll();
  }

  async closeAll(): Promise<void> {
    for (const p of this.pools.values()) await p.closeAll();
    this.pools.clear();
  }
}

export const sessions = new SessionRegistry();

/**
 * 借出连接执行 fn，结束后归还。
 * fn 抛出连接级错误时丢弃连接（可能已处于坏状态）。
 */
export async function withSession<T>(
  config: ConnConfigWithSecret,
  fn: (conn: Connection) => Promise<T>
): Promise<T> {
  const conn = await sessions.acquire(config);
  let settled = false;
  try {
    return await fn(conn);
  } catch (e) {
    const err = toAppError(e) as AppError;
    // 连接层错误（掉线/状态错乱）→ 丢弃，下次重新建连
    if (err.code === 'ERR_CONN_LOST' || err.code === 'ERR_AUTH' || /LoggedIn state/i.test(err.message)) {
      sessions.discard(config.id, conn);
    } else {
      sessions.release(config.id, conn);
    }
    settled = true;
    throw e;
  } finally {
    if (!settled) sessions.release(config.id, conn);
  }
}

/** 流式场景：调用方在流结束时手动 release */
export async function acquireForStream(
  config: ConnConfigWithSecret
): Promise<{ conn: Connection; release: () => void; discard: () => void }> {
  const conn = await sessions.acquire(config);
  return {
    conn,
    release: () => sessions.release(config.id, conn),
    discard: () => sessions.discard(config.id, conn),
  };
}

/** 一次性测试连接（不入池） */
export async function testConnection(config: ConnConfigWithSecret): Promise<ServerInfo> {
  const driver = registry.get(config.type);
  const conn = await driver.connect(config, makeCtx());
  try {
    return conn.serverInfo;
  } finally {
    await conn.close().catch(() => undefined);
  }
}

export function asAppError(e: unknown): AppError {
  return toAppError(e);
}
