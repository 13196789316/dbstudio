/**
 * schema 失效信号：DDL 执行成功后递增，连接树据此局部刷新（spec §10.2）
 */
import { create } from 'zustand';

interface SchemaState {
  version: number;
  invalidate: () => void;
}

export const useSchemaVersion = create<SchemaState>((set) => ({
  version: 0,
  invalidate: () => set((s) => ({ version: s.version + 1 })),
}));
