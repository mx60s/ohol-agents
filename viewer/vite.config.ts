import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Relative base so the build works from any subpath (e.g. GitHub Pages at /ohol-agents/).
export default defineConfig({
  base: "./",
  plugins: [react()],
  build: {
    rollupOptions: {
      // ohol-demo.html: real-art renderer demo (needs `npm run assets` for public/ohol/)
      input: { main: "index.html", "ohol-demo": "ohol-demo.html" },
    },
  },
});
