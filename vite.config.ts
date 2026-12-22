import { defineConfig } from 'vite';

// 三入口：/ 是完整播放器应用，/engine.html 为引擎调试页，/prototype.html 是最早的 Canvas 2D 原型
export default defineConfig({
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  build: {
    target: 'es2020',
    rollupOptions: {
      input: {
        main: 'index.html',
        engine: 'engine.html',
        prototype: 'prototype.html',
      },
    },
  },
});
