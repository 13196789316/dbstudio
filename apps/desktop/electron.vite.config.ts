import { resolve } from 'path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';

const sharedAlias = {
  '@dbstudio/shared': resolve(__dirname, '../../packages/shared/src'),
  '@dbstudio/driver-core': resolve(__dirname, '../../packages/driver-core/src'),
  '@dbstudio/driver-mssql': resolve(__dirname, '../../packages/drivers/mssql/src'),
  '@dbstudio/driver-mysql': resolve(__dirname, '../../packages/drivers/mysql/src'),
  '@dbstudio/driver-pg': resolve(__dirname, '../../packages/drivers/pg/src'),
  '@dbstudio/sql-intel': resolve(__dirname, '../../packages/sql-intel/src'),
  '@dbstudio/ui-kit': resolve(__dirname, '../../packages/ui-kit/src'),
};

/** 工作区 TS 源码需要打进包，不走 node_modules externalize */
const bundled = Object.keys(sharedAlias);

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: bundled })],
    resolve: { alias: sharedAlias },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          dbhost: resolve(__dirname, 'src/dbhost/index.ts'),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: bundled })],
    resolve: { alias: sharedAlias },
    build: {
      rollupOptions: {
        input: resolve(__dirname, 'src/preload/index.ts'),
      },
    },
  },
  renderer: {
    plugins: [react()],
    resolve: {
      alias: { ...sharedAlias, '@': resolve(__dirname, 'src/renderer/src') },
    },
  },
});
