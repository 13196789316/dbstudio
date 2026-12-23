/**
 * DbHost 进程池（spec §4.2）
 * 数据库驱动运行在独立 utilityProcess 中，崩溃不拖垮 UI。
 * 本期 M0：单进程回声/健康检查；M1 起承载真实驱动。
 */
import { utilityProcess, type UtilityProcess } from 'electron';
import { join } from 'path';
import { randomUUID } from 'crypto';
import type {
  AppError,
  ConnConfigWithSecret,
  DbHostInbound,
  DbHostOutbound,
  RpcRequest,
  RpcResponse,
  StreamEvent,
} from '@dbstudio/shared';

type Pending = {
  resolve: (r: RpcResponse) => void;
  timer?: NodeJS.Timeout;
};

export class DbHostManager {
  private proc: UtilityProcess | null = null;
  private pending = new Map<string, Pending>();
  private streamListeners = new Map<string, Set<(e: StreamEvent) => void>>();
  private _ready = false;
  private _pid: number | null = null;
  private restarts = 0;

  get alive(): boolean {
    return this._ready && this.proc !== null;
  }

  get pid(): number | null {
    return this._pid;
  }

  start(): void {
    if (this.proc) return;
    const entry = join(__dirname, 'dbhost.js');
    this.proc = utilityProcess.fork(entry, [], {
      serviceName: 'dbstudio-dbhost',
      stdio: 'pipe',
    });

    this.proc.stdout?.on('data', (buf: Buffer) => {
      const line = buf.toString().trim();
      if (line) console.log(`[dbhost:${this._pid ?? '?'}] ${line}`);
    });
    this.proc.stderr?.on('data', (buf: Buffer) => {
      const line = buf.toString().trim();
      if (line) console.error(`[dbhost:${this._pid ?? '?'}] ${line}`);
    });

    this.proc.on('message', (raw: unknown) => this.onMessage(raw as DbHostOutbound));
    this.proc.on('exit', (code) => {
      console.warn(`[dbhost] exited with code ${code}`);
      this._ready = false;
      this._pid = null;
      this.failAll({
        code: 'ERR_CONN_LOST',
        message: '数据库执行进程已退出',
        retriable: true,
        hint: '将自动重启，请重试操作',
      });
      this.proc = null;
      // 自动重启，最多 3 次
      if (this.restarts < 3) {
        this.restarts++;
        setTimeout(() => this.start(), 500);
      }
    });
  }

  private onMessage(msg: DbHostOutbound): void {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.kind) {
      case 'ready':
        this._ready = true;
        this._pid = msg.pid;
        console.log(`[dbhost] ready, pid=${msg.pid}`);
        return;
      case 'rpc': {
        const p = this.pending.get(msg.id);
        if (!p) return;
        if (p.timer) clearTimeout(p.timer);
        this.pending.delete(msg.id);
        p.resolve(msg.ok ? { id: msg.id, ok: true, result: msg.result } : { id: msg.id, ok: false, error: msg.error });
        return;
      }
      case 'stream': {
        const set = this.streamListeners.get(msg.event.streamId);
        if (set) for (const fn of set) fn(msg.event);
        return;
      }
    }
  }

  private post(msg: DbHostInbound): void {
    if (!this.proc) throw new Error('DbHost not started');
    this.proc.postMessage(msg);
  }

  /** 同步 RPC（结果直接返回） */
  async invoke(req: RpcRequest, conn?: ConnConfigWithSecret): Promise<RpcResponse> {
    if (!this.proc) this.start();
    return new Promise<RpcResponse>((resolve) => {
      const timer =
        req.timeoutMs && req.timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(req.id);
              resolve({
                id: req.id,
                ok: false,
                error: {
                  code: 'ERR_TIMEOUT',
                  message: `调用 ${req.method} 超时`,
                  retriable: true,
                },
              });
            }, req.timeoutMs)
          : undefined;
      this.pending.set(req.id, { resolve, timer });
      this.post({ kind: 'rpc', id: req.id, method: req.method, params: req.params, conn });
    });
  }

  /** 流式调用：注册监听后发起，返回 streamId */
  stream(
    req: RpcRequest,
    onEvent: (e: StreamEvent) => void,
    conn?: ConnConfigWithSecret
  ): { streamId: string; dispose: () => void } {
    if (!this.proc) this.start();
    const streamId = randomUUID();
    const set = new Set<(e: StreamEvent) => void>([onEvent]);
    this.streamListeners.set(streamId, set);

    // streamId 由 main 生成并通过 params 注入，DbHost 用它发流事件
    this.post({
      kind: 'rpc',
      id: req.id,
      method: req.method,
      params: { ...(req.params as object), __streamId: streamId },
      conn,
    });

    return {
      streamId,
      dispose: () => {
        this.streamListeners.delete(streamId);
      },
    };
  }

  cancel(streamId: string): void {
    try {
      this.post({ kind: 'cancel', streamId });
    } catch {
      /* 进程可能已退出 */
    }
  }

  private failAll(error: AppError): void {
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.resolve({ id: 'orphan', ok: false, error });
    }
    this.pending.clear();
  }

  stop(): void {
    if (!this.proc) return;
    try {
      this.post({ kind: 'shutdown' });
    } catch {
      /* ignore */
    }
    this.proc.kill();
    this.proc = null;
    this._ready = false;
    this._pid = null;
  }
}
