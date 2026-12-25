import type { AppError, RpcMethod, RpcParamsOf, RpcResultOf, StreamEvent } from '@dbstudio/shared';

/** 把 AppError 变成可 instanceof 的 Error */
export class RpcError extends Error implements AppError {
  code: AppError['code'];
  detail?: string;
  position?: AppError['position'];
  sqlState?: string;
  driverCode?: number | string;
  retriable: boolean;
  hint?: string;

  constructor(e: AppError) {
    super(e.message);
    this.name = 'RpcError';
    this.code = e.code;
    this.detail = e.detail;
    this.position = e.position;
    this.sqlState = e.sqlState;
    this.driverCode = e.driverCode;
    this.retriable = e.retriable;
    this.hint = e.hint;
  }
}

export async function rpc<M extends RpcMethod>(
  method: M,
  params: RpcParamsOf<M>
): Promise<RpcResultOf<M>> {
  return window.dbapi.invoke(method, params);
}

export async function rpcStream(
  method: RpcMethod,
  params: unknown,
  onEvent: (e: StreamEvent) => void
): Promise<{ streamId: string; cancel: () => void }> {
  const res = await window.dbapi.stream(method, params);
  if ('error' in res) throw new RpcError(res.error);
  const streamId = res.streamId;
  // 终态事件后自动退订：否则 preload 的 streamCbs 条目会随每次查询累积泄漏
  let off: (() => void) | undefined;
  off = window.dbapi.onStream(streamId, (e) => {
    try {
      onEvent(e);
    } finally {
      if (e.type === 'end' || e.type === 'error') off?.();
    }
  });
  return {
    streamId,
    cancel: () => {
      window.dbapi.cancel(streamId);
      off?.();
    },
  };
}

export function errorMessage(e: unknown): string {
  if (e instanceof RpcError) return e.hint ? `${e.message}（${e.hint}）` : e.message;
  if (e instanceof Error) return e.message;
  // 跨 IPC 的 AppError 是结构化克隆后的普通对象（不是 Error 实例），
  // 必须按字段取，否则 String(e) 变成 "[object Object]"
  if (e && typeof e === 'object' && 'message' in e) {
    const err = e as { message: string; hint?: string; detail?: string };
    if (err.hint) return `${err.message}（${err.hint}）`;
    return err.message;
  }
  return String(e);
}
