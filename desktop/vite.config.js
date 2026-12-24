import { resolve } from 'node:path';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'ui',
  plugins: [{
    name: 'pet-3d-window',
    async generateBundle() {
      const path = name => resolve(import.meta.dirname, 'prototype3d', name);
      const template = await readFile(path('index.html'), 'utf8');
      const bundled = await build({ entryPoints: [path('main.js')], bundle: true, minify: true, write: false });
      const html = template.replace(/<style>([\s\S]*?)<\/style>/, (_, source) => {
        this.emitFile({ type: 'asset', fileName: 'stage.css', source });
        return '<link rel="stylesheet" href="stage.css">';
      }).replace('<script>/*BUNDLE*/</script>', '<script src="stage.js"></script>');
      this.emitFile({ type: 'asset', fileName: 'stage.html', source: html });
      this.emitFile({ type: 'asset', fileName: 'stage.js', source: bundled.outputFiles[0].text });
      this.emitFile({ type: 'asset', fileName: 'three-LICENSE.txt', source: await readFile(
        resolve(import.meta.dirname, 'prototype3d/node_modules/three/LICENSE'), 'utf8'
      ).catch(() => readFile(resolve(import.meta.dirname, 'node_modules/three/LICENSE'), 'utf8')) });
    },
  }],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, 'ui/main.html'),
        pet: resolve(import.meta.dirname, 'ui/pet.html'),
        settings: resolve(import.meta.dirname, 'ui/settings.html'),
      },
    },
  },
});
