import { defineConfig } from 'vite';

export default defineConfig({
  // Relative asset paths so the static build works from any subpath
  // (e.g. GitHub Pages project sites), not only a domain root.
  base: './',
  build: {
    target: 'es2022',
    sourcemap: true,
  },
});
