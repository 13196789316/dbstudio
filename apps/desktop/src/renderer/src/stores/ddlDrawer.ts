/** DDL 查看抽屉的全局开关（树右键唤起） */
import { create } from 'zustand';

export interface DdlTarget {
  connId: string;
  database: string;
  schema?: string;
  table: string;
}

interface DdlState {
  open: boolean;
  target: DdlTarget | null;
  show: (t: DdlTarget) => void;
  close: () => void;
}

export const useDdlDrawer = create<DdlState>((set) => ({
  open: false,
  target: null,
  show: (target) => set({ open: true, target }),
  close: () => set({ open: false, target: null }),
}));
