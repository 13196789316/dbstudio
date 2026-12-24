/**
 * preload —— contextBridge 白名单暴露
 * 渲染进程只能调用这里列出的方法，无 Node 权限。
 */
import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppError,
  RpcMethod,
  RpcParamsOf,
  RpcResultOf,
  StreamEvent,
} from '@dbstudio/shared';

type StreamCallback = (e: StreamEvent) => void;

/** streamId → 回调集合 */
const streamCbs = new Map<string, Set<StreamCallback>>();

ipcRenderer.on('stream:event', (_e, evt: StreamEvent) => {
  const set = streamCbs.get(evt.streamId);
  if (set) for (const cb of set) cb(evt);
});

export interface DbApi {
  invoke<M extends RpcMethod>(method: M, params: RpcParamsOf<M>): Promise<RpcResultOf<M>>;
  stream(
    method: RpcMethod,
    params: unknown
  ): Promise<{ streamId: string } | { error: AppError }>;
  onStream(streamId: string, cb: StreamCallback): () => void;
  cancel(streamId: string): void;
  historyAdd(row: {
    connectionId: string;
    sql: string;
    durationMs?: number;
    rowCount?: number;
    success: boolean;
    errorMessage?: string;
  }): Promise<void>;
  historyList(limit?: number): Promise<unknown[]>;
  favoritesList(): Promise<
    { id: string; name: string; connectionId?: string; sql: string; tags: string[] }[]
  >;
  favoritesSave(fav: {
    id: string;
    name: string;
    connectionId?: string;
    sql: string;
    tags?: string[];
  }): Promise<void>;
  favoritesRemove(id: string): Promise<void>;
  uiStateGet<T>(key: string): Promise<T | null>;
  uiStateSet(key: string, value: unknown): Promise<void>;
  /** macOS 应用菜单「设置…」(Cmd+,) */
  onOpenSettings(cb: () => void): () => void;
  /** macOS 应用菜单「新建查询」(Cmd+N) */
  onNewQuery(cb: () => void): () => void;
}

/** 订阅主进程菜单事件，返回取消订阅函数 */
function onMenuEvent(channel: 'open-settings' | 'new-query', cb: () => void): () => void {
  const handler = () => cb();
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

const dbapi: DbApi = {
  async invoke(method, params) {
    const resp = (await ipcRenderer.invoke('rpc', {
      id: crypto.randomUUID(),
      method,
      params,
    })) as { ok: true; result: unknown } | { ok: false; error: AppError };
    if (resp.ok) return resp.result as never;
    // 包成 Error 抛出：message 一定能跨 IPC 存活，
    // 其余字段（code/retriable/hint）尽量保留
    const e = resp.error;
    const err = new Error(e.message) as unknown as AppError;
    Object.assign(err, e);
    throw err;
  },

  async stream(method, params) {
    return (await ipcRenderer.invoke('rpc:stream', {
      id: crypto.randomUUID(),
      method,
      params,
    })) as { streamId: string } | { error: AppError };
  },

  onStream(streamId, cb) {
    let set = streamCbs.get(streamId);
    if (!set) {
      set = new Set();
      streamCbs.set(streamId, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) streamCbs.delete(streamId);
    };
  },

  cancel(streamId) {
    ipcRenderer.send('rpc:cancel', streamId);
  },

  historyAdd(row) {
    return ipcRenderer.invoke('history:add', row);
  },

  historyList(limit) {
    return ipcRenderer.invoke('history:list', limit);
  },

  favoritesList() {
    return ipcRenderer.invoke('favorites:list');
  },

  favoritesSave(fav) {
    return ipcRenderer.invoke('favorites:save', fav);
  },

  favoritesRemove(id) {
    return ipcRenderer.invoke('favorites:remove', id);
  },

  uiStateGet(key) {
    return ipcRenderer.invoke('ui-state:get', key);
  },

  uiStateSet(key, value) {
    return ipcRenderer.invoke('ui-state:set', key, value);
  },

  onOpenSettings(cb) {
    return onMenuEvent('open-settings', cb);
  },

  onNewQuery(cb) {
    return onMenuEvent('new-query', cb);
  },
};

contextBridge.exposeInMainWorld('dbapi', dbapi);
