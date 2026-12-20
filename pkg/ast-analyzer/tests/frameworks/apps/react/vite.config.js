import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// One file with a fixed name: the fixture is compared from build to build.
export default defineConfig({
  plugins: [react()],
  build: { rollupOptions: { output: { entryFileNames: "app.js", inlineDynamicImports: true } } },
});
