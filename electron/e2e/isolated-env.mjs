import { join } from "node:path"

/** 整套 Berth 的环境变量：HOME、数据目录、socket 全在 `tmp` 里，不碰本机的正式版与开发实例。 */
export function isolatedEnv(tmp) {
  const env = {
    PATH: process.env.PATH,
    DISPLAY: process.env.DISPLAY,
    XAUTHORITY: process.env.XAUTHORITY,
    HOME: tmp,
    BERTH_HOME: join(tmp, "home"),
    BERTH_DATA_DIR: join(tmp, "data"),
    BERTH_TMPDIR: join(tmp, "run"),
    BERTH_GUI_ENDPOINT: join(tmp, "run", "gui.sock"),
    XDG_CONFIG_HOME: join(tmp, "config"),
    XDG_CACHE_HOME: join(tmp, "cache"),
    XDG_DATA_HOME: join(tmp, "share"),
    XDG_RUNTIME_DIR: join(tmp, "run"),
  }
  // 开发态宿主按 CARGO_TARGET_DIR 找；换前端产物 / 宿主二进制用 BERTH_STATIC_DIR / BERTH_HOST_BIN
  for (const name of [
    "CARGO_TARGET_DIR",
    "BERTH_STATIC_DIR",
    "BERTH_HOST_BIN",
    "BERTH_RENDERER_URL",
  ]) {
    if (process.env[name]) env[name] = process.env[name]
  }
  return env
}
