/** 统一错误模型：所有驱动错误规范化后才进入 UI */
export type ErrorCode =
  | 'ERR_UNKNOWN_METHOD'
  | 'ERR_INVALID_PARAMS'
  | 'ERR_AUTH'
  | 'ERR_TIMEOUT'
  | 'ERR_CONN_LOST'
  | 'ERR_SYNTAX'
  | 'ERR_NOT_FOUND'
  | 'ERR_UNSUPPORTED_DIALECT'
  | 'ERR_CANCELED'
  | 'ERR_READ_ONLY'
  | 'ERR_INTERNAL';

export interface ErrorPosition {
  line: number;
  column: number;
  offset?: number;
}

export interface AppError {
  code: ErrorCode;
  message: string;
  detail?: string;
  position?: ErrorPosition;
  sqlState?: string;
  driverCode?: number | string;
  retriable: boolean;
  hint?: string;
}

export function appError(
  code: ErrorCode,
  message: string,
  extra: Partial<Omit<AppError, 'code' | 'message'>> = {}
): AppError {
  return { code, message, retriable: false, ...extra };
}

export function toAppError(e: unknown): AppError {
  if (e && typeof e === 'object' && 'code' in e && 'message' in e && 'retriable' in e) {
    return e as AppError;
  }
  const message = e instanceof Error ? e.message : String(e);
  return appError('ERR_INTERNAL', message);
}
