import { defineConfig } from 'vite';
import { resolve } from 'path';
import { viteStaticCopy } from 'vite-plugin-static-copy';

const ASYNC_FA_RE = /<link\s+rel="preload"\s+href="\/css\/lib\/fontawesome\/css\/all\.min\.css"[^>]*>\s*(?:<noscript><link\s+rel="stylesheet"\s+href="\/css\/lib\/fontawesome\/css\/all\.min\.css"><\/noscript>)?/;
const ASYNC_FA_PLACEHOLDER = '<!-- __ASYNC_FONTAWESOME_PLACEHOLDER__ -->';

function preserveAsyncFontAwesome() {
  let savedSnippet = '';
  return [
    {
      name: 'preserve-async-fontawesome-pre',
      apply: 'build',
      transformIndexHtml: {
        order: 'pre',
        handler(html) {
          const match = html.match(ASYNC_FA_RE);
          if (!match) return html;
          savedSnippet = match[0];
          return html.replace(ASYNC_FA_RE, ASYNC_FA_PLACEHOLDER);
        }
      }
    },
    {
      name: 'preserve-async-fontawesome-post',
      apply: 'build',
      transformIndexHtml: {
        order: 'post',
        handler(html) {
          if (!savedSnippet || !html.includes(ASYNC_FA_PLACEHOLDER)) return html;
          return html.replace(ASYNC_FA_PLACEHOLDER, savedSnippet);
        }
      },
      closeBundle() {
        savedSnippet = '';
      }
    }
  ];
}

export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        admin: resolve(__dirname, 'admin/index.html'),
        login: resolve(__dirname, 'admin/login/index.html'),
      },
      output: {
        manualChunks(id) {
          const normalizedId = id.replace(/\\/g, '/');
          if (normalizedId.includes('node_modules/@waline/client')) {
            return 'waline';
          }
          if (normalizedId.includes('node_modules/highlight.js')) {
            return 'highlight';
          }
          if (normalizedId.includes('node_modules/lunar-javascript')) {
            return 'lunar';
          }
        }
      }
    },
  },
  plugins: [
    preserveAsyncFontAwesome(),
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
