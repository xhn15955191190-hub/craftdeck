import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default defineConfig({
  configFile: false,
  publicDir: false,
  build: {
    outDir: path.resolve(__dirname, '../../dist-desktop/apps/desktop/preload'),
    emptyOutDir: false,
    minify: false,
    sourcemap: false,
    target: 'node22',
    lib: {
      entry: path.join(__dirname, 'preload/preload.ts'),
      formats: ['cjs'],
      fileName: () => 'preload.cjs'
    },
    rollupOptions: {
      external: ['electron']
    }
  }
});
