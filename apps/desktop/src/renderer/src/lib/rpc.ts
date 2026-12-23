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
  const off = window.dbapi.onStream(streamId, onEvent);
  return {
    streamId,
    cancel: () => {
      window.dbapi.cancel(streamId);
      off();
    },
  };
}

export function errorMessage(e: unknown): string {
  if (e instanceof RpcError) return e.hint ? `${e.message}（${e.hint}）` : e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}
