/** 数据传输对话框的全局开关（树右键 / 命令面板均可唤起） */
import { create } from 'zustand';

interface TransferState {
  open: boolean;
  sourceConnId?: string;
  sourceDb?: string;
  openWith: (sourceConnId?: string, sourceDb?: string) => void;
  close: () => void;
}

export const useTransfer = create<TransferState>((set) => ({
  open: false,
  sourceConnId: undefined,
  sourceDb: undefined,
  openWith: (sourceConnId, sourceDb) =>
    set({ open: true, sourceConnId, sourceDb }),
  close: () => set({ open: false }),
}));
