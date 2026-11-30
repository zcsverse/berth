// `pnpm build:plugins latex` 把编辑器页面构建到 ../page/（不进 git）。
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))

const config = {
  root: here,
  base: "./",
  build: {
    target: "esnext",
    rollupOptions: {
      input: {
        editor: join(here, "index.html"),
        sidebar: join(here, "sidebar.html"),
      },
    },
    outDir: "../page",
    emptyOutDir: true,
  },
}

export default config
