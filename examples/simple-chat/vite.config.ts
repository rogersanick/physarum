import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const exampleRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: exampleRoot,
  server: {
    port: 5173,
  },
  resolve: {
    alias: {
      physarum: path.resolve(exampleRoot, '../../src/index.ts'),
    },
  },
});
