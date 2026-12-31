import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Give West links a fresh URL for each Pages deployment. GitHub caches HTML
// files separately for 10 minutes even when their fingerprinted scripts change.
declare const process: { env: { GITHUB_SHA?: string } };
const siteVersion = process.env.GITHUB_SHA?.slice(0, 10) ?? "local";

// Relative base so the build works from any subpath (e.g. GitHub Pages at /ohol-agents/).
// Multi-page build: every HTML entry below ships in one static dist/.
export default defineConfig({
  base: "./",
  define: { __WEST_SITE_VERSION__: JSON.stringify(siteVersion) },
  plugins: [react()],
  build: {
    rollupOptions: {
      input: {
        index: "index.html", // site home
        stream: "stream.html", // 1920x1080 stream overlay
        agent: "agent.html", // one life: ?life=<lifeId>
        people: "people.html", // every life, searchable
        families: "families.html", // lineages, family trees, deaths
        tech: "tech.html",
        about: "about.html",
        agents: "agents.html", // how agents work: prompt, observation, actions
        study: "study.html",
        replay: "replay.html", // the original dashboard (?replay= / ?api= / ?mock)
        "ohol-demo": "ohol-demo.html", // real-art renderer demo (needs `npm run assets` for public/ohol/)
      },
    },
  },
});
