import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
export default defineConfig({
  plugins: [vue()],
  build: { rollupOptions: { output: { entryFileNames: "app.js", inlineDynamicImports: true } } },
});
