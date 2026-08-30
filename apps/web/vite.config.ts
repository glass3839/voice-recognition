/// <reference types="vitest/config" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig({
  // Tailwind v4 は PostCSS ではなく Vite プラグインとして組み込む
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      // shadcn/ui が生成するコンポーネントは "@/components/..." を前提にする。
      // __dirname は Vite の新しい設定ローダーで使えないため import.meta.dirname を使う。
      '@': new URL('./src', import.meta.url).pathname,
    },
  },
  server: {
    host: '0.0.0.0',
    strictPort: false,
    hmr: {
      overlay: true
    },
    watch: {
      usePolling: true,
      interval: 5000,
    },
    proxy: {},
  },
  test: {
    // ブラウザ API（DOM）を使うコンポーネントを描画して検証する
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    // ビルド成果物や依存を対象にしない
    exclude: ['node_modules/**', 'dist/**'],
  },
})
