import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import tailwind from "@tailwindcss/vite";
import { GLASS_CSS } from "./src/components/liquid-glass/glass-layer";
import { GLASS_POPUP_CSS } from "./src/components/liquid-glass/glass-popup";

const glassStyles = "virtual:desklink-glass.css";

export default defineConfig({
  plugins: [{
    name: "desklink-liquid-glass-styles",
    resolveId(id) {
      if (id === glassStyles) return "\0" + id;
    },
    load(id) {
      if (id === "\0" + glassStyles) return GLASS_CSS + GLASS_POPUP_CSS;
    }
  }, tailwind(), {
    name: "desklink-liquid-glass-license",
    generateBundle() {
      this.emitFile({type: "asset", fileName: "assets/liquid-glass-LICENSE.txt",
        source: readFileSync(new URL("./src/components/liquid-glass/LICENSE", import.meta.url), "utf8")});
      this.emitFile({type: "asset", fileName: "assets/Pretendard-OFL.txt",
        source: readFileSync(new URL("./src/fonts/Pretendard-OFL.txt", import.meta.url), "utf8")});
    }
  }],
  optimizeDeps: { include: ["@ui-sdk/react/button"] },
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
});
