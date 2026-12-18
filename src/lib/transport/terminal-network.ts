import { deviceOf } from "./device"
import { isRemoteBrowser } from "./detect"

/** 终端的输入 / 输出要经过网络：远程浏览器里的任意终端，或本机打开的设备终端（`berth-device://<id>#<tid>`）。 */
export function isNetworkTerminal(terminalId: string): boolean {
  return isRemoteBrowser() || deviceOf(terminalId) !== 0
}
