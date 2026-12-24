import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "../worker/public",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (
            id.includes("node_modules/react/") ||
            id.includes("node_modules/react-dom/") ||
            id.includes("node_modules/scheduler/")
          ) {
            return "react-vendor";
          }
          if (
            id.includes("GovernancePanels") ||
            id.includes("DiffViewer") ||
            id.includes("FilePreview")
          ) {
            return "governance";
          }
          if (
            id.includes("ArtifactsPanel") ||
            id.includes("AgentPRsPanel") ||
            id.includes("MultiplayerDrawer")
          ) {
            return "artifacts";
          }
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/v1": "http://127.0.0.1:8787",
      "/mcp": "http://127.0.0.1:8787",
      "/s": "http://127.0.0.1:8787",
      "/health": "http://127.0.0.1:8787",
    },
  },
});
