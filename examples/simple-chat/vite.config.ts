import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const exampleRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(exampleRoot, '../..');

export default defineConfig({
  root: exampleRoot,
  plugins: [react()],
  server: {
    port: 5173,
  },
  resolve: {
    alias: {
      // Must be before `physarum` so `physarum/react` is not treated as a subpath of the file alias.
      'physarum/react': path.resolve(repoRoot, 'packages/react/src/index.ts'),
      physarum: path.resolve(repoRoot, 'src/index.ts'),
    },
  },
});
