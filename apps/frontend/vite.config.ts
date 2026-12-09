import { sentrySvelteKit } from '@sentry/sveltekit';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { enhancedImages } from '@sveltejs/enhanced-img';
import Icons from 'unplugin-icons/vite';
import tailwindcss from '@tailwindcss/vite';
import { svxSourceMapAnchorPlugin } from './src/lib/docs/svx-chunk-map.js';

// Upload settings are intentionally read from the environment. With no
// SENTRY_AUTH_TOKEN (and no .env.sentry-build-plugin) the Sentry plugin only
// warns and skips upload; `npm run build` still completes and the
// post-build clean-publish-maps step keeps source maps out of build/client
// and build/prerendered.
const sentryUrl = process.env.SENTRY_URL || undefined;
const sentryAuthToken = process.env.SENTRY_AUTH_TOKEN || undefined;

export default defineConfig({
  plugins: [
    tailwindcss(),
    sentrySvelteKit({
      sentryUrl,
      sourceMapsUploadOptions: {
        org: 'geometa',
        project: 'geometa-web',
        authToken: sentryAuthToken,
        sourcemaps: {
          // After a successful upload the Sentry plugin removes the maps from
          // the adapter output and the SvelteKit Vite output. The
          // clean-publish-maps post-build step is the fallback for builds
          // without upload credentials.
          filesToDeleteAfterUpload: ['./build/**/*.map', './.svelte-kit/output/**/*.map']
        }
      }
    }),
    enhancedImages(),
    Icons({
      compiler: 'svelte',
      autoInstall: true
    }),
    sveltekit(),
    // Correct .svx mappings in the delivered chunks after bundling/minification
    // so uploaded source maps resolve heading/attribute strings to the exact
    // line and column in the repository documents.
    svxSourceMapAnchorPlugin()
  ],
  // Emit maps as hidden: .map files are produced for Sentry upload and the
  // chunk-anchor correction, but no sourceMappingURL is appended to the
  // published scripts and styles.
  build: {
    sourcemap: 'hidden'
  },
  server: {
    port: parseInt(process.env.PORT || process.env.FRONTEND_PORT || '5173'),
    host: true,
    proxy: {
      '/api/docs/json': {
        target: process.env.API_URL || 'http://localhost:3000',
        changeOrigin: true
      }
    }
  }
});
