import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** In development Vite serves the app and forwards data requests to a real Studio server. */
export default defineConfig(async ({ command }) => {
  if (command === "build") return { plugins: [react()], build: { outDir: "dist", emptyOutDir: true } };
  const { startStudio } = await import("../src/studio/server.ts");
  const studio = await startStudio({ appDir: import.meta.dirname });
  const own = /^http:\/\/(localhost|127\.0\.0\.1):5173$/;
  const target = { target: studio.url, changeOrigin: true, configure: (proxy: { on: (e: "proxyReq", f: (out: { removeHeader: (n: string) => void }, req: { headers: { origin?: string } }) => void) => void }) => {
    // Only this dev page's own origin is translated; any other still reaches the server's check and is refused.
    proxy.on("proxyReq", (out, req) => { if (own.test(req.headers.origin ?? "")) out.removeHeader("origin"); });
  } };
  return { plugins: [react()], server: { host: "127.0.0.1", port: 5173, strictPort: true, proxy: { "/api": target, "/media": target } } };
});
