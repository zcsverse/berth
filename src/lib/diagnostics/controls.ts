/** 控件的名字、种类和样式类：给时间线用。只取界面给控件起的名字，不取用户的内容。 */

/** 能点、能输入、能聚焦的元素。 */
export const CONTROLS =
  "button,a[href],input,select,textarea,summary,[role=button],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=switch],[role=checkbox],[role=radio],[role=link],[role=combobox],[role=slider],[role=treeitem]"

/** 名字就是会话标题的控件：标题多半是用户写给 Agent 的话，只记种类。 */
const SESSION_TITLED = "[data-agent-session],[data-tab-id] [role=tab]"
/** 可编辑区和终端里的文字是用户的内容。 */
const CONTENT = "[contenteditable]:not([contenteditable=false]),.xterm"

const MAX_NAME = 40

export function controlRole(el: Element): string {
  return el.getAttribute("role") ?? el.tagName.toLowerCase()
}

/** 可访问名，没有就用按钮上的字；截断。输入框只认标签和占位文字，从不读值。 */
export function controlName(el: Element): string {
  if (el.matches(SESSION_TITLED) || el.closest(CONTENT)) return ""
  const by = el
    .getAttribute("aria-labelledby")
    ?.split(/\s+/)
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
  const field = el.matches("input,textarea,select,[role=combobox]")
  // 普通链接的字可能是正文。
  const text = field || el.tagName === "A" ? "" : el.textContent
  const label = (el as HTMLInputElement).labels?.[0]?.textContent
  const name = [
    el.getAttribute("aria-label"),
    by,
    label,
    el.getAttribute("title"),
    text,
    field ? el.getAttribute("placeholder") : "",
  ].find((value) => value?.trim())
  const line = (name ?? "").replace(/\s+/g, " ").trim()
  return line.length > MAX_NAME ? `${line.slice(0, MAX_NAME)}…` : line
}

/** 标签名加样式类，给 Agent 在源码里搜。 */
export function elementHint(el: Element): string {
  const classes = (el.getAttribute("class") ?? "").trim().split(/\s+/)
  const id = el.getAttribute("data-testid") ?? el.getAttribute("data-slot")
  return `<${el.tagName.toLowerCase()}${id ? ` ${id}` : ""}${
    classes[0] ? ` class="${classes.slice(0, 8).join(" ").slice(0, 100)}"` : ""
  }>`
}
