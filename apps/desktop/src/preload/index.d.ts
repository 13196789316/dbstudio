import type { DbApi } from './index';

declare global {
  interface Window {
    dbapi: DbApi;
  }
}

export {};
