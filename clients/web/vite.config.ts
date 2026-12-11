import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import tailwind from "@tailwindcss/vite";

export default defineConfig({
  plugins: [tailwind(), {
    name: "desklink-liquid-glass-license",
    generateBundle() {
      this.emitFile({type: "asset", fileName: "assets/liquid-glass-LICENSE.txt",
        source: readFileSync(new URL("./src/components/liquid-glass/LICENSE", import.meta.url), "utf8")});
      this.emitFile({type: "asset", fileName: "assets/Pretendard-OFL.txt",
        source: readFileSync(new URL("./src/fonts/Pretendard-OFL.txt", import.meta.url), "utf8")});
    }
  }],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
});
