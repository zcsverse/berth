"use strict"

const { INSTALL_SCRIPT, pageCall } = require("./browser-page.cjs")

/**
 * 在网页的每个 frame（含跨源的）里执行脚本，都在隔离环境里：网页看不到，也改不了它。
 *
 * Electron 只给顶层文档提供隔离环境（`webContents.executeJavaScriptInIsolatedWorld`），
 * `WebFrameMain` 没有，所以统一走 CDP。不发 `Runtime.enable`（网页能察觉），也不主动 detach：
 * 弹窗监听用的是同一条连接。用户开着 devtools 时两边各连各的，互不影响。
 */

// 同名的隔离环境在一个文档里只有一个，编号等状态因此留得住
const WORLD = "berth"

/** 网页里的脚本自己报的错（元素没找到、编号失效等），原话给 Agent。 */
class PageError extends Error {}

/** 连上网页。用完必须 `close()`，否则跨源 iframe 的会话会一直留着。 */
async function connectPage(wc) {
  const cdp = wc.debugger
  if (!cdp.isAttached()) cdp.attach("1.3")
  const sessions = []
  const send = (method, params, session) =>
    cdp.sendCommand(method, params ?? {}, session ?? undefined)

  const flatten = ({ frame, childFrames = [] }, parent, session) => {
    const own = { id: frame.id, url: frame.url, parent, session }
    return [
      own,
      ...childFrames.flatMap((child) => flatten(child, own, session)),
    ]
  }
  const { frameTree } = await send("Page.getFrameTree")
  const main = {
    id: frameTree.frame.id,
    url: frameTree.frame.url,
    parent: null,
    session: null,
  }

  /** 全部子 frame，上级排在前面。跨进程的 iframe 各有一条会话，会话里只看得到自己进程的。 */
  const childFrames = async () => {
    const [root, ...frames] = flatten(frameTree, null, null)
    Object.assign(main, root)
    for (const frame of frames) if (frame.parent === root) frame.parent = main
    const { targetInfos } = await send("Target.getTargets")
    const all = [main, ...frames]
    for (let i = 0; i < all.length; i++)
      for (const info of targetInfos) {
        if (info.type !== "iframe" || info.parentFrameId !== all[i].id) continue
        try {
          const { sessionId } = await send("Target.attachToTarget", {
            targetId: info.targetId,
            flatten: true,
          })
          sessions.push(sessionId)
          const tree = await send("Page.getFrameTree", {}, sessionId)
          all.push(...flatten(tree.frameTree, all[i], sessionId))
        } catch {
          // 列出之后就被移除的 iframe
        }
      }
    return all.slice(1)
  }

  // 不带自己的 `contentSecurityPolicy` 时，网页的 Trusted Types 也管着这里，正文提取会失败
  const world = async (frame) => {
    const { executionContextId } = await send(
      "Page.createIsolatedWorld",
      { frameId: frame.id, worldName: WORLD, contentSecurityPolicy: "" },
      frame.session
    )
    return executionContextId
  }

  const unwrap = ({ result, exceptionDetails }) => {
    if (!exceptionDetails) return result
    const text =
      exceptionDetails.exception?.description ?? exceptionDetails.text
    throw new PageError(
      String(text)
        .split("\n")[0]
        .replace(/^Error: /, "")
    )
  }

  /** `act`：算作用户的操作，网页才肯弹窗口、放声音；只读取时不给。 */
  const evaluate = async (
    frame,
    expression,
    { act = false, timeoutMs, byValue = true } = {}
  ) =>
    unwrap(
      await send(
        "Runtime.evaluate",
        {
          expression,
          contextId: await world(frame),
          awaitPromise: true,
          returnByValue: byValue,
          userGesture: act,
          // 只读的脚本到时就停，不拖住用户正在用的网页
          ...(timeoutMs && !act ? { timeout: timeoutMs } : {}),
        },
        frame.session
      )
    )

  /** 调用 browser-page.cjs 里的方法；这个文档还没装就先装。 */
  const call = async (frame, method, args = [], options = {}) => {
    const script = pageCall(method, ...args)
    let result = await evaluate(frame, script, options)
    if (result.type === "undefined") {
      await evaluate(frame, INSTALL_SCRIPT)
      result = await evaluate(frame, script, options)
    }
    return options.byValue === false ? result : result.value
  }

  /** 对 `frame` 在上级文档里的 `<iframe>` 元素调用一个方法。 */
  const callOwner = async (frame, method) => {
    const { session } = frame.parent
    const { backendNodeId } = await send(
      "DOM.getFrameOwner",
      { frameId: frame.id },
      session
    )
    const { object } = await send(
      "DOM.resolveNode",
      { backendNodeId, executionContextId: await world(frame.parent) },
      session
    )
    const result = await send(
      "Runtime.callFunctionOn",
      {
        objectId: object.objectId,
        functionDeclaration: `function () { return __berthPage.${method}(this) }`,
        returnByValue: true,
      },
      session
    )
    return unwrap(result).value
  }

  const close = () => {
    for (const sessionId of sessions)
      cdp.sendCommand("Target.detachFromTarget", { sessionId }).catch(() => {})
  }

  return { main, childFrames, evaluate, call, callOwner, send, close }
}

module.exports = { PageError, connectPage }
