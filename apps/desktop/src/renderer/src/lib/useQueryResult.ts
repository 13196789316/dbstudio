import { useCallback, useRef, useState } from 'react';
import type {
  AppError,
  QueryRequest,
  ResultSetMeta,
  RowBatch,
  StreamEvent,
} from '@dbstudio/shared';
import { rpc, rpcStream, RpcError, errorMessage } from './rpc';

export type QueryStatus = 'idle' | 'running' | 'streaming' | 'done' | 'error' | 'canceled';

export interface QueryResult {
  status: QueryStatus;
  meta: ResultSetMeta | null;
  batches: RowBatch[];
  rowCount: number;
  durationMs: number | null;
  error: AppError | null;
  /** 分页模式下当前页码（1-based），流式模式为 null */
  page: number | null;
  unstableOrder: boolean;
}

const INITIAL: QueryResult = {
  status: 'idle',
  meta: null,
  batches: [],
  rowCount: 0,
  durationMs: null,
  error: null,
  page: null,
  unstableOrder: false,
};

export interface RunOptions {
  /** 分页执行：每页行数；不传则整段流式 */
  pageSize?: number;
  page?: number;
}

export function useQueryResult() {
  const [result, setResult] = useState<QueryResult>(INITIAL);
  const cancelRef = useRef<(() => void) | null>(null);

  const run = useCallback(
    async (connId: string, req: QueryRequest, opts: RunOptions = {}) => {
      cancelRef.current?.();
      const page = opts.pageSize ? (opts.page ?? 1) : null;
      setResult({
        ...INITIAL,
        status: 'running',
        page,
      });

      try {
        const request: QueryRequest = opts.pageSize
          ? {
              ...req,
              paging: {
                limit: opts.pageSize,
                offset: (page! - 1) * opts.pageSize,
              },
            }
          : req;

        const { cancel } = await rpcStream(
          'db.query',
          { connId, req: request },
          (evt: StreamEvent) => {
            if (evt.type === 'meta') {
              setResult((s) => ({
                ...s,
                status: 'streaming',
                meta: evt.meta,
                unstableOrder: !!evt.meta.unstableOrder,
              }));
            } else if (evt.type === 'chunk') {
              setResult((s) => {
                const batches = [...s.batches, evt.rows];
                return {
                  ...s,
                  batches,
                  rowCount: s.rowCount + evt.rows.rowCount,
                };
              });
            } else if (evt.type === 'progress') {
              // 已由 chunk 更新，保留事件以便将来做进度条
            } else if (evt.type === 'end') {
              setResult((s) => ({
                ...s,
                status: 'done',
                durationMs: evt.summary.durationMs,
              }));
              cancelRef.current = null;
            } else if (evt.type === 'error') {
              setResult((s) => ({
                ...s,
                status: 'error',
                error: evt.error,
              }));
              cancelRef.current = null;
            }
          }
        );
        cancelRef.current = () => {
          cancel();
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
              : {
                  code: 'ERR_INTERNAL',
                  message: errorMessage(e),
                  retriable: false,
                },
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

  return { result, run, cancel, reset };
}

/** 执行 SQL（流式） */
export async function executeSql(
  connId: string,
  sql: string,
  params?: unknown[]
): Promise<void> {
  await rpc('db.execute', { connId, sql, params });
}

/** 从 result.batches 展平成行数组（网格用） */
export function flattenRows(batches: RowBatch[]): { columns: string[]; rows: Record<string, unknown>[] } {
  const columns = batches[0]?.columns ?? [];
  const rows: Record<string, unknown>[] = [];
  for (const b of batches) {
    for (let i = 0; i < b.rowCount; i++) {
      const row: Record<string, unknown> = {};
      for (const c of b.columns) row[c] = b.data[c]?.[i] ?? null;
      rows.push(row);
    }
  }
  return { columns, rows };
}
