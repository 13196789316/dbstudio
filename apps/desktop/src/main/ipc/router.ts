/**
 * IPC 路由：白名单方法 + Zod 校验 + 分流
 *   本地方法（conn.* / sys.ping / sys.info）→ 主进程处理器
 *   DbHost 方法（db.* / meta.* / sys.echo）→ utilityProcess 转发
 */
import { app, ipcMain, type BrowserWindow } from 'electron';
import {
  RpcParamSchemas,
  ConnConfigSchema,
  isDbHostMethod,
  isStreamMethod,
  toAppError,
  appError,
  type AppError,
  type ConnConfigWithSecret,
  type DbHostOutbound,
  type RpcRequest,
  type RpcResponse,
  type StreamEvent,
} from '@dbstudio/shared';
import type { DbHostManager } from '../dbhost-manager.ts';
import type { LocalStore } from '../localdb/store.ts';
import { credentials } from '../credentials.ts';
import { randomUUID } from 'crypto';

export interface RouterDeps {
  store: LocalStore;
  dbhost: DbHostManager;
  getWindow: () => BrowserWindow | null;
}

function validate(method: string, params: unknown): { ok: true; data: unknown } | { ok: false; error: AppError } {
  const schema = RpcParamSchemas[method as keyof typeof RpcParamSchemas];
  if (!schema) {
    // 无参数方法（undefined params）
    return { ok: true, data: params };
  }
  const parsed = schema.safeParse(params ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      error: appError('ERR_INVALID_PARAMS', `参数校验失败: ${method}`, {
        detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      }),
    };
  }
  return { ok: true, data: parsed.data };
}

export interface IpcApi {
  /** 直接调用 RPC 处理器（不经 ipcMain，供启动自检 / 测试用） */
  callRpc(method: string, params: unknown): Promise<RpcResponse>;
  /** 直接调用流式方法，事件回调收（不走 webContents） */
  callStream(
    method: string,
    params: unknown,
    onEvent: (e: StreamEvent) => void
  ): Promise<{ streamId: string; dispose: () => void } | { error: AppError }>;
}

export function setupIpc(deps: RouterDeps): IpcApi {
  const { store, dbhost, getWindow } = deps;

  /* ---------------- 本地处理器 ---------------- */

  /** 取出连接配置 + 解密后的密码（只在主进程内存中短暂存在） */
  const resolveConn = (connId: string) => {
    const stored = store.getConnection(connId);
    if (!stored) {
      throw appError('ERR_NOT_FOUND', `连接不存在: ${connId}`, { hint: '请先在连接管理里创建连接' });
    }
    const password = stored.secretEnc ? credentials.decrypt(stored.secretEnc) : undefined;
    return { ...stored.config, password };
  };

  const localHandlers: Record<string, (params: unknown) => Promise<unknown> | unknown> = {
    'sys.ping': () => ({
      pong: Date.now(),
      mainPid: process.pid,
      dbhostPid: dbhost.pid,
      dbhostAlive: dbhost.alive,
    }),

    'sys.info': () => ({
      appVersion: app.getVersion(),
      electron: process.versions.electron,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
    }),

    'conn.list': () => store.listConnections(),

    'conn.save': (params) => {
      const { password, ...config } = params as { password?: string } & Parameters<
        typeof store.saveConnection
      >[0];
      let secretEnc: Buffer | undefined;
      if (password !== undefined && password !== '') {
        if (!credentials.isEncryptionAvailable()) {
          throw appError('ERR_INTERNAL', '系统凭据加密不可用，无法保存密码', {
            hint: 'macOS 需在系统偏好设置中授予本应用钥匙串权限',
          });
        }
        secretEnc = credentials.encrypt(password);
      }
      return store.saveConnection(config, secretEnc);
    },

    'conn.remove': (params) => {
      const { id } = params as { id: string };
      store.removeConnection(id);
      return undefined;
    },

    'app.pickSavePath': async (params) => {
      const { dialog } = await import('electron');
      const p = params as {
        title: string;
        defaultName: string;
        filters: { name: string; extensions: string[] }[];
      };
      const win = getWindow();
      const options = {
        title: p.title,
        defaultPath: p.defaultName,
        filters: p.filters,
      };
      const res = win
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options);
      return { path: res.canceled ? null : res.filePath ?? null };
    },

    'app.pickOpenPath': async (params) => {
      const { dialog } = await import('electron');
      const p = params as {
        title: string;
        filters: { name: string; extensions: string[] }[];
      };
      const win = getWindow();
      const options = { title: p.title, filters: p.filters, properties: ['openFile' as const] };
      const res = win
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options);
      return { path: res.canceled || !res.filePaths[0] ? null : res.filePaths[0] };
    },

    /* 连接配置导入/导出（不含密码——safeStorage 密文绑机器，导出无意义且有风险） */
    'conn.export': async (params) => {
      const { writeFile } = await import('fs/promises');
      const { path } = params as { path: string };
      const conns = store.listConnections();
      const payload = {
        app: 'dbstudio',
        version: 1,
        exportedAt: new Date().toISOString(),
        note: '不含密码；导入后需重新填写各连接的密码',
        connections: conns.map(({ hasSecret: _hs, ...cfg }) => cfg),
      };
      await writeFile(path, JSON.stringify(payload, null, 2), 'utf8');
      return { count: conns.length };
    },

    'conn.import': async (params) => {
      const { readFile } = await import('fs/promises');
      const { path } = params as { path: string };
      const raw = JSON.parse(await readFile(path, 'utf8')) as {
        connections?: Record<string, unknown>[];
      };
      const list = raw.connections ?? [];
      const existing = new Set(store.listConnections().map((c) => c.id));
      let added = 0;
      let skipped = 0;
      for (const item of list) {
        const parsed = ConnConfigSchema.safeParse(item);
        if (!parsed.success) {
          skipped++;
          continue;
        }
        const cfg = parsed.data;
        if (existing.has(cfg.id)) {
          // 同名 ID 冲突 → 换新 ID 导入（保留原连接）
          cfg.id = `conn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        }
        store.saveConnection(cfg);
        existing.add(cfg.id);
        added++;
      }
      return { added, skipped };
    },
  };

  /* ---------------- RPC 入口 ---------------- */

  const handleRpc = async (raw: RpcRequest): Promise<RpcResponse> => {
    const { id, method, params } = raw ?? {};
    if (!id || !method) {
      return {
        id: String(id),
        ok: false,
        error: appError('ERR_INVALID_PARAMS', '缺少 id / method'),
      };
    }

    const v = validate(method, params);
    if (!v.ok) return { id, ok: false, error: v.error };

    try {
      if (localHandlers[method]) {
        const result = await localHandlers[method](v.data);
        return { id, ok: true, result };
      }
      if (isDbHostMethod(method)) {
        // conn.test 自带配置；其余方法按 connId 解出配置（含解密密码）随消息下发
        if (method === 'transfer.start') {
          // 数据传输要源/目标两条连接
          const d = v.data as { sourceConnId: string; targetConnId: string };
          try {
            const params = {
              ...(d as Record<string, unknown>),
              _source: resolveConn(d.sourceConnId),
              _target: resolveConn(d.targetConnId),
            };
            return await dbhost.invoke({ id, method, params });
          } catch (e) {
            return { id, ok: false, error: toAppError(e) };
          }
        }
        let conn: ConnConfigWithSecret | undefined;
        // 取消类方法只带 streamId，不需要连接配置
        const noConnMethods = new Set(['sys.echo', 'db.cancel', 'export.cancel', 'transfer.cancel']);
        if (!noConnMethods.has(method)) {
          const connId = (v.data as { connId?: string })?.connId;
          if (!connId) {
            return {
              id,
              ok: false,
              error: appError('ERR_INVALID_PARAMS', `${method} 缺少 connId`),
            };
          }
          try {
            conn = resolveConn(connId);
          } catch (e) {
            return { id, ok: false, error: toAppError(e) };
          }
        }
        return await dbhost.invoke({ id, method, params: v.data }, conn);
      }
      return {
        id,
        ok: false,
        error: appError('ERR_UNKNOWN_METHOD', `未知方法: ${method}`),
      };
    } catch (e) {
      return { id, ok: false, error: toAppError(e) };
    }
  };

  ipcMain.handle('rpc', (_e, raw: RpcRequest) => handleRpc(raw));

  /* ---------------- 流式入口 ---------------- */

  const handleStream = async (
    raw: RpcRequest,
    onEvent: (e: StreamEvent) => void
  ): Promise<{ streamId: string; dispose: () => void } | { error: AppError }> => {
    const { id, method, params } = raw ?? {};
    const v = validate(method, params);
    if (!v.ok) return { error: v.error };
    if (!isStreamMethod(method)) {
      return { error: appError('ERR_UNKNOWN_METHOD', `非流式方法: ${method}`) };
    }

    let conn: ConnConfigWithSecret | undefined;
    let forwardParams: unknown = v.data;
    if (method === 'transfer.start') {
      // 数据传输：注入源/目标双连接配置
      const d = v.data as { sourceConnId: string; targetConnId: string };
      try {
        forwardParams = {
          ...(d as Record<string, unknown>),
          _source: resolveConn(d.sourceConnId),
          _target: resolveConn(d.targetConnId),
        };
      } catch (e) {
        return { error: toAppError(e) };
      }
    } else {
      const connId = (v.data as { connId?: string })?.connId;
      if (connId) {
        try {
          conn = resolveConn(connId);
        } catch (e) {
          return { error: toAppError(e) };
        }
      }
    }

    return dbhost.stream({ id, method, params: forwardParams }, onEvent, conn);
  };

  /** IPC 边界返回值必须可结构化克隆 —— 显式标注，函数混入时编译期即报错 */
  type IpcStreamResult = { streamId: string } | { error: AppError };

  ipcMain.handle(
    'rpc:stream',
    async (_e, raw: RpcRequest): Promise<IpcStreamResult> => {
      const win = getWindow();
      let dispose: (() => void) | null = null;
      const res = await handleStream(raw, (evt: StreamEvent) => {
        win?.webContents.send('stream:event', evt);
        if (evt.type === 'end' || evt.type === 'error') dispose?.();
      });
      // dispose 是函数，绝不跨 IPC（会报 "An object could not be cloned"）
      if ('error' in res) return { error: res.error };
      dispose = res.dispose;
      return { streamId: res.streamId };
    }
  );

  ipcMain.on('rpc:cancel', (_e, streamId: string) => {
    if (typeof streamId === 'string' && streamId) dbhost.cancel(streamId);
  });

  /* ---------------- 写历史（查询结束后由渲染进程上报） ---------------- */

  ipcMain.handle(
    'history:add',
    (_e, row: { connectionId: string; sql: string; durationMs?: number; rowCount?: number; success: boolean; errorMessage?: string }) => {
      store.addHistory({
        connectionId: row.connectionId,
        sql: credentials.redact(row.sql),
        executedAt: Date.now(),
        durationMs: row.durationMs,
        rowCount: row.rowCount,
        success: row.success,
        errorMessage: row.errorMessage,
      });
      return undefined;
    }
  );

  ipcMain.handle('history:list', (_e, limit?: number) => store.listHistory(limit));

  ipcMain.handle('favorites:list', () => store.listFavorites());
  ipcMain.handle(
    'favorites:save',
    (_e, fav: { id: string; name: string; connectionId?: string; sql: string; tags?: string[] }) => {
      store.saveFavorite(fav);
      return undefined;
    }
  );
  ipcMain.handle('favorites:remove', (_e, id: string) => {
    store.removeFavorite(id);
    return undefined;
  });

  /* ---------------- UI 状态持久化 ---------------- */

  ipcMain.handle('ui-state:get', (_e, key: string) => store.getUiState(key, null));
  ipcMain.handle('ui-state:set', (_e, key: string, value: unknown) => {
    store.setUiState(key, value);
    return undefined;
  });

  console.log('[ipc] router ready');
  return {
    callRpc: (method: string, params: unknown) =>
      handleRpc({ id: `call-${Date.now().toString(36)}`, method, params }),
    callStream: (method: string, params: unknown, onEvent: (e: StreamEvent) => void) =>
      handleStream({ id: `stream-${Date.now().toString(36)}`, method, params }, onEvent),
  };
}

export function newStreamId(): string {
  return randomUUID();
}

export type { DbHostOutbound };
