import { defineConfig } from 'vite';

export default defineConfig({
  // Relative asset URLs let the static build live at a domain root or any subpath.
  base: './',
  build: {
    target: 'es2022',
    // The generated opening catalogue is bundled as one static JSON chunk.
    chunkSizeWarningLimit: 900,
  },
});
