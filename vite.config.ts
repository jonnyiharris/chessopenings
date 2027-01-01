import { defineConfig, loadEnv } from 'vite';

/**
 * The upload token is injected at build time, never committed.
 *
 * Put it in `.env.local` (gitignored) as VITE_UPLOAD_TOKEN=..., and give the
 * server the same value as UPLOAD_TOKEN. Without it the site still builds and
 * serves; only the Send button is disabled, because posting would be rejected.
 *
 * `loadEnv` is called explicitly because vite exposes .env values on
 * import.meta.env only; it does not populate process.env, so a bare `define`
 * reading process.env would silently ship an empty token.
 */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const token = env.VITE_UPLOAD_TOKEN ?? process.env.VITE_UPLOAD_TOKEN ?? '';

  return {
    // Relative asset URLs let the static build live at a domain root or any subpath.
    base: './',
    define: {
      __UPLOAD_TOKEN__: JSON.stringify(token),
    },
    build: {
      target: 'es2022',
      // The generated opening catalogue is bundled as one static JSON chunk.
      chunkSizeWarningLimit: 900,
    },
  };
});
