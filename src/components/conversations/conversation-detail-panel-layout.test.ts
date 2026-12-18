import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const source = readFileSync(
  resolve(
    process.cwd(),
    "src/components/conversations/conversation-detail-panel.tsx"
  ),
  "utf8"
)
describe("ConversationDetailPanel terminal keep-alive", () => {
  it("keeps other projects' warmed terminals mounted when this project has no tabs", () => {
    expect(source).not.toContain("hasNoTabs")
    expect(source).toContain("if (tabs.length === 0) return null")
  })
})

describe("ConversationDetailPanel conversation tabs", () => {
  it("reads legacy conversation tabs with the transcript reader", () => {
    expect(source).toContain(
      "<TranscriptReader conversationId={tab.conversationId} />"
    )
    expect(source).not.toContain("SessionTabView")
    expect(source).not.toContain("<AgentLaunchPanel")
    expect(source).not.toContain("WelcomeHero")
  })
})

describe("ConversationDetailPanel cross-pane primary tabs", () => {
  it("keeps one primary tree while painting a visible tab in each pane", () => {
    expect(source).toContain("data-workspace-primary-pane={pane}")
    expect(source).toContain("paneVisibleTabIds")
    expect(source).toContain("isVisible={paneVisible && !hidden}")
    expect(source).toContain("workspaceTabRefEqual(activeWorkspaceTab, tabRef)")
    expect(source).toContain("selectWorkspaceTab(tabRef)")
    // 点击与键盘 Tab 切入走同一个选中入口
    expect(source).toContain("onPointerDownCapture={select}")
    expect(source).toContain("onFocusCapture={select}")
    expect(source).not.toContain("activePrimaryPane === pane")
    expect(source).not.toContain(
      "const active = inScope && tab.id === activeTabId"
    )
  })
})

describe("ConversationDetailPanel containment", () => {
  it("fills its host without the removed pane geometry variables", () => {
    expect(source).toContain("absolute inset-0 overflow-hidden")
    expect(source).not.toContain("--ws-")
  })
})
