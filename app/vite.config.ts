import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Vite's default "localhost" can bind to IPv6 only, which refuses browsers that use 127.0.0.1.
export default defineConfig({ plugins: [react()], server: { host: "127.0.0.1" } });
