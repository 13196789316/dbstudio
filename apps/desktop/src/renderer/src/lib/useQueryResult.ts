import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AppError,
  QueryRequest,
  ResultSetMeta,
  RowBatch,
  StreamEvent,
} from '@dbstudio/shared';
import { rpc, rpcStream, RpcError, errorMessage } from './rpc';

export type QueryStatus = 'idle' | 'running' | 'streaming' | 'done' | 'error' | 'canceled';

/** 单个结果集 */
export interface ResultSet {
  meta: ResultSetMeta | null;
  batches: RowBatch[];
  rowCount: number;
}

export interface QueryResult {
  status: QueryStatus;
  /** 全部结果集（多语句脚本会有多个） */
  resultSets: ResultSet[];
  /** 当前展示的结果集下标 */
  activeSet: number;
  durationMs: number | null;
  error: AppError | null;
  /** 分页模式下当前页码（1-based），流式模式为 null */
  page: number | null;
  unstableOrder: boolean;
}

const emptySet = (): ResultSet => ({ meta: null, batches: [], rowCount: 0 });

const INITIAL: QueryResult = {
  status: 'idle',
  resultSets: [],
  activeSet: 0,
  durationMs: null,
  error: null,
  page: null,
  unstableOrder: false,
};

export interface RunOptions {
  pageSize?: number;
  page?: number;
}

export function useQueryResult() {
  const [result, setResult] = useState<QueryResult>(INITIAL);
  const cancelRef = useRef<(() => void) | null>(null);

  /* 流式 chunk 合帧：到达先进缓冲，64ms 窗口内合并为一次 setState。
     否则 1000 行/chunk 会触发上百次全树重渲，流式期间 UI 掉帧。 */
  const pendingRef = useRef<{ idx: number; rows: RowBatch }[]>([]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearFlush = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const flushChunks = useCallback(() => {
    clearFlush();
    const pending = pendingRef.current;
    if (pending.length === 0) return;
    pendingRef.current = [];
    setResult((s) => {
      const sets = [...s.resultSets];
      for (const { idx, rows } of pending) {
        while (sets.length <= idx) sets.push(emptySet());
        const cur = sets[idx];
        sets[idx] = {
          ...cur,
          batches: [...cur.batches, rows],
          rowCount: cur.rowCount + rows.rowCount,
        };
      }
      return { ...s, resultSets: sets };
    });
  }, []);

  const scheduleFlush = useCallback(() => {
    if (timerRef.current !== null) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      flushChunks();
    }, 64);
  }, [flushChunks]);

  // 卸载：丢弃未合帧的缓冲，清定时器
  useEffect(() => () => clearFlush(), []);

  const run = useCallback(
    async (connId: string, req: QueryRequest, opts: RunOptions = {}) => {
      cancelRef.current?.();
      clearFlush();
      pendingRef.current = []; // 新查询：丢弃上一次的残留 chunk
      const page = opts.pageSize ? (opts.page ?? 1) : null;
      setResult({ ...INITIAL, status: 'running', page });

      try {
        const request: QueryRequest = opts.pageSize
          ? {
              ...req,
              paging: { limit: opts.pageSize, offset: (page! - 1) * opts.pageSize },
            }
          : req;

        const { cancel } = await rpcStream(
          'db.query',
          { connId, req: request },
          (evt: StreamEvent) => {
            if (evt.type === 'meta') {
              const idx = evt.resultSetIndex ?? 0;
              setResult((s) => {
                const sets = [...s.resultSets];
                while (sets.length <= idx) sets.push(emptySet());
                sets[idx] = { ...emptySet(), meta: evt.meta };
                return {
                  ...s,
                  status: 'streaming',
                  resultSets: sets,
                  activeSet: idx,
                  unstableOrder: !!evt.meta.unstableOrder,
                };
              });
            } else if (evt.type === 'chunk') {
              const idx = evt.resultSetIndex ?? 0;
              pendingRef.current.push({ idx, rows: evt.rows });
              scheduleFlush();
            } else if (evt.type === 'end') {
              flushChunks(); // 冲刷残留 chunk 再落 done，避免行数闪变
              setResult((s) => ({
                ...s,
                status: 'done',
                durationMs: evt.summary.durationMs,
              }));
              cancelRef.current = null;
            } else if (evt.type === 'error') {
              flushChunks();
              setResult((s) => ({ ...s, status: 'error', error: evt.error }));
              cancelRef.current = null;
            }
          }
        );
        cancelRef.current = () => {
          cancel();
          flushChunks(); // 取消时已到的 chunk 仍要显示
          setResult((s) =>
            s.status === 'done' || s.status === 'error' ? s : { ...s, status: 'canceled' }
          );
        };
      } catch (e) {
        setResult((s) => ({
          ...s,
          status: 'error',
          error:
            e instanceof RpcError
              ? e
              : { code: 'ERR_INTERNAL', message: errorMessage(e), retriable: false },
        }));
      }
    },
    []
  );

  const cancel = useCallback(() => {
    cancelRef.current?.();
    cancelRef.current = null;
  }, []);

  const reset = useCallback(() => {
    cancelRef.current?.();
    cancelRef.current = null;
    setResult(INITIAL);
  }, []);

  /** 切换展示的结果集（多语句脚本） */
  const setActiveSet = useCallback((idx: number) => {
    setResult((s) => ({ ...s, activeSet: idx }));
  }, []);

  /** 当前展示的结果集（向后兼容：网格/导出用它） */
  const active: ResultSet = result.resultSets[result.activeSet] ?? emptySet();

  return {
    result,
    meta: active.meta,
    batches: active.batches,
    rowCount: active.rowCount,
    run,
    cancel,
    reset,
    setActiveSet,
  };
}

/** 执行 SQL（非流式） */
export async function executeSql(
  connId: string,
  sql: string,
  params?: unknown[]
): Promise<void> {
  await rpc('db.execute', { connId, sql, params });
}
