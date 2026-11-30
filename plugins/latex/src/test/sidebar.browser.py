# 构建后运行：python3 plugins/latex/src/test/sidebar.browser.py
# 侧栏「论文」：用户点主文件添加论文（按钮逐层找 / 从文件树拖入主文件或文件夹），选中一篇看它的历史；
# 按写作时段列出，事后给某段起名作里程碑（顶栏页签切换），任选两版对比、下载、对比 PDF、整篇回退。
# 宿主桥与脚本用内存替身。
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import mimetypes

root = Path(__file__).resolve().parents[2] / 'page'
bridge = r'''(() => {
  const model = window.__sidebarTest = { active: null, requests: [], scripts: [], listeners: [], opened: [], notes: [], drop: null,
    papers: [],
    diffpdf: [
      { ok: false, errors: [{ file: null, line: null, message: "LaTeX Error: File `settobox.sty' not found." }] },
      { ok: true, pdf: '/home/u/Downloads/paper_zh-diff-v2-v3.pdf' },
    ] };
  const versions = [
    { id: 'c3', n: 3, by: 'edit', file: 'sections/intro.tex', time: Date.UTC(2026, 10, 27, 8, 5), label: '投稿版', files: [], added: 0, removed: 0 },
    { id: 'c2', n: 2, by: 'scan', file: 'main.tex', time: Date.UTC(2026, 10, 27, 8, 0), files: [], added: 0, removed: 0 },
    { id: 'c1', n: 1, by: 'open', file: 'main.tex', time: Date.UTC(2026, 10, 26, 8, 0), files: [], added: 0, removed: 0 },
  ];
  const sessions = [
    { from: 'c1', to: 'c3', n: 3, start: versions[1].time, end: versions[0].time, count: 2, labels: [{ n: 3, label: '投稿版' }], notes: [{ n: 3, note: '改写引言，删掉 novel' }],
      files: [{ path: 'sections/intro.tex', added: 2, removed: 1, binary: false }, { path: 'fig.png', added: 0, removed: 0, binary: true }, { path: 'main.tex', added: 1, removed: 0, binary: false }], added: 3, removed: 1 },
    { from: null, to: 'c1', n: 1, start: versions[2].time, end: versions[2].time, count: 1, labels: [],
      files: [{ path: 'main.tex', added: 10, removed: 0, binary: false }], added: 10, removed: 0 },
  ];
  const tree = {
    '/repo': { folders: ['paper_en', 'paper_zh', 'src'], tex: [] },
    '/repo/paper_zh': { folders: ['sections'], tex: ['appendix.tex', 'main.tex'] },
    '/repo/paper_zh/sections': { folders: [], tex: ['intro.tex'] },
  };
  const labels = {};
  window.berth = {
    ready: Promise.resolve(),
    env: { project: async () => ({ id: 'p', name: 'repo', root: '/repo' }) },
    ui: { locale: 'zh-CN', notify: async (text) => { model.notes.push(text) },
      setHeaderTabs: async (tabs, value) => { model.tabs = [tabs.map((t) => t.label), value] },
      onHeaderTab: (f) => { model.tab = f; return () => {} },
      context: { kind: 'view', id: 'history', params: {}, onDrop: (f) => { model.drop = f; return () => {} } } },
    files: { open: async (path) => { model.opened.push(path); if (!path.startsWith('/')) model.active = { path } } },
    editor: {
      active: async () => model.active,
      onChange: (f) => { model.listeners.push(f); return () => {} },
      request: async (path, method, input) => {
        model.requests.push([path, method, input ?? null]);
        if (method === 'state') return { path: '/repo/' + path, readOnly: false };
      },
    },
    scripts: { run: async (script, input) => {
      model.scripts.push([script, input]);
      if (script === 'private/papers.js') {
        if (input.action === 'list') return { papers: model.papers };
        if (input.action === 'browse') return tree[input.dir];
        if (input.action === 'add' || input.action === 'setMain') {
          model.papers = [...model.papers.filter((p) => p.root !== input.root), { root: input.root, main: input.main }];
          return { paper: { root: input.root, main: input.main } };
        }
        if (input.action === 'remove') { model.papers = model.papers.filter((p) => p.root !== input.root); return { ok: true } }
      }
      if (script === 'private/history.js') {
        const named = () => versions.map((v) => ({ ...v, label: v.id in labels ? labels[v.id] || undefined : v.label }));
        if (input.action === 'label') { labels[input.id] = input.label; return { versions: named() } }
        if (input.action === 'list') return input.root === '/repo/paper_zh'
          ? { root: input.root, versions: named(), sessions: sessions.map((s) => ({ ...s, labels: named().filter((v) => v.label && (v.id === s.to || (s.to === 'c3' && v.id === 'c2'))).map((v) => ({ n: v.n, label: v.label })) })) }
          : { root: input.root, versions: [], sessions: [] };
        if (input.action === 'changes') {
          const s = sessions.find((s) => s.from === input.from && s.to === (input.to ?? 'c3'));
          return s ?? { files: [{ path: 'main.tex', added: 4, removed: 0, binary: false }], added: 4, removed: 0 };
        }
        if (input.action === 'export') return { path: '/home/u/Downloads/paper_zh-v' + versions.find((v) => v.id === input.id).n + '.zip' };
        if (input.action === 'diffpdf') return model.diffpdf.shift();
        if (input.action === 'restore' || input.action === 'snapshot') return { root: input.root, versions };
      }
      throw Error('unexpected ' + script + ' ' + JSON.stringify(input));
    } },
  };
  model.change = async (active) => { model.active = active; for (const f of model.listeners) await f() };
  model.last = (script, action) => model.scripts.filter(([s, i]) => s === script && i.action === action).at(-1)?.[1];
})();'''

with sync_playwright() as p:
    try:
        browser = p.chromium.launch(headless=True)
    except Exception:
        # 没装 Playwright 自带的浏览器时用系统 Chrome
        browser = p.chromium.launch(headless=True, channel='chrome')
    page = browser.new_page(viewport={'width': 320, 'height': 800})
    errors = []
    page.set_default_timeout(7000)
    page.on('pageerror', lambda e: errors.append(str(e)))
    def serve(route):
        path = root / route.request.url.split('http://plugin.test/', 1)[1].split('?')[0]
        route.fulfill(body=path.read_bytes(), content_type=mimetypes.guess_type(path)[0] or 'application/octet-stream')
    page.route('http://plugin.test/**', serve)
    page.add_init_script(bridge)
    page.goto('http://plugin.test/sidebar.html')
    last = lambda script, action: page.evaluate(f'__sidebarTest.last("private/{script}.js", "{action}")')

    # 视图选项在宿主顶栏
    assert page.evaluate('__sidebarTest.tabs') == [['历史', '里程碑'], 'history']

    # 还没有论文：提示怎么添加，不出历史
    expect(page.locator('#paper-list')).to_contain_text('这个项目里还没有论文')
    expect(page.locator('#history')).to_be_hidden()

    # 「添加论文」：逐层找到主文件点一下，它所在的文件夹就是论文
    page.get_by_role('button', name='添加论文').click()
    panel = page.locator('#add-panel')
    expect(panel).to_contain_text('找到论文的主文件')
    panel.get_by_role('button', name='paper_zh').click()
    expect(panel.locator('.crumb')).to_have_text('paper_zh')
    panel.get_by_role('button', name='sections').click()
    panel.get_by_role('button', name='上一级').click()
    expect(panel.locator('.crumb')).to_have_text('paper_zh')
    panel.get_by_role('button', name='main.tex').click()
    assert last('papers', 'add') == {'action': 'add', 'root': '/repo/paper_zh', 'main': 'main.tex'}
    expect(panel).to_have_count(0)
    papers = page.locator('#paper-list .paper')
    expect(papers).to_have_count(1)
    expect(papers.first).to_contain_text('paper_zh')
    expect(papers.first).to_contain_text('主文件 main.tex')
    expect(papers.first).to_contain_text('3 版')

    # 从文件树拖主文件进来：直接添加；拖文件夹就从那里找主文件；拖别的文件只提示
    page.evaluate("__sidebarTest.drop({ name: 'fig.png', kind: 'file', path: 'paper_en/fig.png', x: 0, y: 0 })")
    page.wait_for_function("__sidebarTest.notes.at(-1) === '请拖论文的主文件（.tex）或文件夹进来'")
    page.evaluate("__sidebarTest.drop({ name: 'paper', kind: 'dir', path: 'paper_zh/sections', x: 0, y: 0 })")
    expect(panel.locator('.crumb')).to_have_text('paper_zh/sections')
    panel.get_by_role('button', name='取消').click()
    page.evaluate("__sidebarTest.drop({ name: 'main.tex', kind: 'file', path: 'paper_en/main.tex', x: 0, y: 0 })")
    page.wait_for_function("__sidebarTest.last('private/papers.js', 'add')?.root === '/repo/paper_en'")
    assert last('papers', 'add') == {'action': 'add', 'root': '/repo/paper_en', 'main': 'main.tex'}
    expect(papers).to_have_count(2)
    expect(page.locator('#history-list')).to_contain_text('还没有记录')

    # 选中哪篇看哪篇；打开别的论文里的文件，选中不跟着跳
    papers.filter(has_text='paper_zh').click()
    rows = page.locator('#history-list .version')
    expect(rows).to_have_count(2)
    page.evaluate("__sidebarTest.change({ path: 'paper_en/sections/intro.tex' })")
    page.wait_for_function("__sidebarTest.scripts.filter(([s, i]) => i.action === 'list').length > 6")
    expect(papers.filter(has_text='paper_zh')).to_have_attribute('aria-pressed', 'true')
    expect(rows.first).to_contain_text('2 次记录 · 3 个文件')
    expect(rows.first).to_contain_text('★ 投稿版')
    # Agent 写的说明显示在那一段上
    expect(rows.first.locator('.version-note')).to_have_text('改写引言，删掉 novel')

    # 点一段：对比面板列出这段整篇的改动；点文件交给编辑器
    rows.first.click()
    files = page.locator('#compare .rows .row')
    expect(files).to_have_count(3)
    expect(files.nth(1)).to_contain_text('二进制')
    assert last('history', 'changes') == {'action': 'changes', 'root': '/repo/paper_zh', 'from': 'c1', 'to': 'c3'}
    files.first.click()
    page.wait_for_function("__sidebarTest.requests.some(r => r[1] === 'diff' && r[0] === 'paper_zh/sections/intro.tex')")
    diff = page.evaluate("__sidebarTest.requests.find(r => r[1] === 'diff')")
    assert diff[2]['id'] == 'c1' and diff[2]['to'] == 'c3' and diff[2]['toN'] == 3, diff

    # 事后给一段起名：☆ → 输入 → 回车；里程碑页签里点它看从它到最新
    page.locator('#history-list .row-item').nth(1).hover()
    page.locator('#history-list .row-item').nth(1).get_by_role('button', name='给这一段起名，作为里程碑（如投稿版、导师改前）').click()
    page.locator('.name-input').fill('导师改前')
    page.keyboard.press('Enter')
    page.wait_for_function("__sidebarTest.last('private/history.js', 'label')?.label === '导师改前'")
    assert last('history', 'label') == {'action': 'label', 'root': '/repo/paper_zh', 'id': 'c1', 'label': '导师改前'}
    expect(rows.nth(1)).to_contain_text('★ 导师改前')
    page.evaluate("__sidebarTest.tab('milestones')")
    expect(rows).to_have_count(2)
    expect(rows.first).to_contain_text('★ 投稿版')
    rows.first.click()
    page.wait_for_function("__sidebarTest.last('private/history.js', 'changes').from === 'c3'")
    page.locator('#compare select').first.select_option('c2')
    page.wait_for_function("__sidebarTest.last('private/history.js', 'changes').from === 'c2'")

    # 下载、对比 PDF（缺宏包提示 / 成功打开）、整篇回退都针对「从」那一版，按论文文件夹调脚本
    page.get_by_role('button', name='下载 #2 论文包').click()
    page.wait_for_function("__sidebarTest.notes.at(-1) === '论文包已导出到 /home/u/Downloads/paper_zh-v2.zip'")
    page.get_by_role('button', name='生成对比 PDF').click()
    page.wait_for_function("__sidebarTest.notes.at(-1).includes('tlmgr search --global --file settobox.sty')")
    page.get_by_role('button', name='生成对比 PDF').click()
    page.wait_for_function("__sidebarTest.opened.includes('/home/u/Downloads/paper_zh-diff-v2-v3.pdf')")
    page.get_by_role('button', name='整篇回到 #2').click()
    page.wait_for_function("__sidebarTest.last('private/history.js', 'restore')?.all === true")
    assert last('history', 'restore') == {'action': 'restore', 'root': '/repo/paper_zh', 'id': 'c2', 'all': True}
    expect(page.locator('#compare')).to_have_count(0)

    # 改主文件、移除
    papers.filter(has_text='paper_zh').click()
    page.get_by_role('button', name='改主文件').click()
    expect(panel).to_contain_text('选新的主文件')
    expect(panel.get_by_role('button', name='上一级')).to_have_count(0)
    panel.get_by_role('button', name='sections').click()
    panel.get_by_role('button', name='intro.tex').click()
    assert last('papers', 'setMain') == {'action': 'setMain', 'root': '/repo/paper_zh', 'main': 'sections/intro.tex'}
    expect(papers.filter(has_text='paper_zh')).to_contain_text('主文件 sections/intro.tex')
    page.get_by_role('button', name='移除').click()
    assert last('papers', 'remove') == {'action': 'remove', 'root': '/repo/paper_zh'}
    expect(papers).to_have_count(1)
    expect(papers.first).to_contain_text('paper_en')

    assert not errors, errors
    browser.close()
    print('latex sidebar browser test: ok')
