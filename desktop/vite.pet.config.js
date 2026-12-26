import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'ui',
  build: {
    outDir: '../dist-pet',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        pet: resolve(import.meta.dirname, 'ui/pet.html'),
        petMini: resolve(import.meta.dirname, 'ui/pet-mini.html'),
      },
    },
  },
});
