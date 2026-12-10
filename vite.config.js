import { defineConfig } from 'vite';
import { resolve } from 'path';
import { viteStaticCopy } from 'vite-plugin-static-copy';

export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        admin: resolve(__dirname, 'admin/index.html'),
        login: resolve(__dirname, 'admin/login/index.html'),
      },
      output: {\n        manualChunks(id) {
          if (id.includes('node_modules')) {
            return 'vendor';
          }
        }
      }
    },
  },
  plugins: [
    viteStaticCopy({
      targets: [
        {
          src: 'js/lib',
          dest: 'js'
        },
        {
          src: 'css/lib',
          dest: 'css'
        },
        {
          src: 'articles',
          dest: ''
        },
        {
          src: 'static/images',
          dest: 'static'
        },
        {
          src: 'emoji',
          dest: ''
        },
        {
          src: 'font',
          dest: ''
        },
        {
          src: 'cursors',
          dest: ''
        },
        {
          src: 'sitemap.xml',
          dest: ''
        },
        {
          src: 'robots.txt',
          dest: ''
        }
      ]
    })
  ]
});
