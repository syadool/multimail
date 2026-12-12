import { defineConfig } from "vite";

// Builds the passkey sign-in page into ../public/auth, served by the Worker's static assets.
export default defineConfig({
  root: __dirname,
  base: "/auth/",
  build: { outDir: "../public/auth", emptyOutDir: true },
});
