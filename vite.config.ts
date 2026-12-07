import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

// The site's version at the bottom of the page (D39): package.json "version", raised with every change of the site.
const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

export default defineConfig({
  base: process.env.PAGES_BASE ?? "/",
  define: { __SITE_VERSION__: JSON.stringify(version) },
});
