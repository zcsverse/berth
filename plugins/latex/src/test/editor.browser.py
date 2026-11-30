# 构建后运行：python3 plugins/latex/src/test/editor.browser.py
# 浏览器验证真实构建产物；宿主桥用内存替身（历史记在内存里），不碰用户文件。
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import mimetypes

root = Path(__file__).resolve().parents[2] / 'page'
bridge = r'''(() => {
  const model = window.__latexTest = {
    disk: '\\documentclass{article}\n\\begin{document}\nHello\n\\label{sec:intro}\n\\end{document}\n',
    changes: [], opened: [], attach: [], snapshots: [], versions: [], next: 1, compileResult: null, external: null, loads: 0, request: null, notified: 0, toasts: [], paper: null,
  };
  const hash = (text) => { let v = 5381; for (let i = 0; i < text.length; i++) v = ((v << 5) + v + text.charCodeAt(i)) | 0; return `${(v >>> 0).toString(36)}-${text.length}` };
  const contents = model.contents = {};
  window.berth = {
    ready: Promise.resolve(),
    env: { platform: 'linux', project: async () => ({ root: '/repo' }) },
    ui: {
      locale: 'zh-CN', theme: async () => 'light', onTheme: () => () => {}, notify: async (text) => { model.toasts.push(text) },
      context: {
        kind: 'editor', mode: 'edit', path: 'paper/main.tex', readOnly: false,
        // 宿主替身：握手时还没读完文件，第一次 load 是空的；内容随后推来（桥里的 content 已更新）
        load: async () => (model.loads++ === 0 ? '' : model.disk),
        // 宿主替身：change 立即写盘
        change: (text) => { model.changes.push(text); model.disk = text },
        onExternalChange: (f) => { model.external = f; return () => {} },
        onFlush: () => () => {},
        onRequest: (f) => { model.request = f; return () => {} },
        notify: () => { model.notified++ },
      },
    },
    files: {
      readText: async (path) => { if (path === 'paper/main.tex') return model.disk; throw Error('not found') },
      open: async (path) => { model.opened.push(path) },
    },
    agent: { attach: async (item) => { model.attach.push(item) } },
    editor: { active: async () => ({ path: 'paper/main.tex' }) },
    scripts: { run: async (script, input) => {
      if (script === 'private/compile.js') return model.compileResult;
      if (script === 'private/papers.js' && input.action === 'of') return { paper: model.paper };
      if (script === 'private/notes.js') { model.note = input; return { file: '/repo/paper/AGENTS.md', created: true } }
      const list = () => ({ versions: [...model.versions].reverse() });
      if (input.action === 'snapshot') {
        model.snapshots.push(input.by); model.lastSnapshot = input;
        const last = model.versions[model.versions.length - 1];
        const recorded = last?.hash !== hash(input.content);
        if (!recorded) { if (input.label) last.label = input.label }
        else {
          const v = { id: model.next++, time: Date.now(), hash: hash(input.content), by: input.by, added: 1, removed: 0, label: input.label };
          contents[v.id] = input.content; model.versions.push(v);
        }
        // 外部改写带回一句以前删掉的话
        if (input.by === 'external') return { recorded, reverted: [{ text: 'Agent 改写', file: 'main.tex', n: 2, label: '删自夸词' }] };
        return { recorded };
      }
      if (input.action === 'list') return list();
      if (input.action === 'passage') {
        model.passage = input;
        // 第 2 版删掉的写法，当前又出现了
        const line = input.content.split('\n')[input.start - 1];
        return { versions: [
          { id: 9, n: 3, time: Date.now(), by: 'edit', lines: [{ type: '-', text: 'Hi' }, { type: '+', text: line }] },
          { id: 1, n: 2, time: Date.now(), by: 'manual', label: '改开头', lines: [{ type: '-', text: line }, { type: '+', text: 'Hi' }] },
        ] };
      }
      if (input.action === 'get') return { content: contents[input.id] };
      if (input.action === 'restore') { model.restoredWith = input.content; model.restoredAll = input.all; return { content: contents[input.id], ...list() } }
      throw Error('unexpected ' + JSON.stringify(input));
    } },
  };
})();'''

with sync_playwright() as p:
    try:
        browser = p.chromium.launch(headless=True)
    except Exception:
        # 没装 Playwright 自带的浏览器时用系统 Chrome
        browser = p.chromium.launch(headless=True, channel='chrome')
    page = browser.new_page(viewport={'width': 1100, 'height': 760})
    errors = []
    page.set_default_timeout(7000)
    page.on('pageerror', lambda e: errors.append(str(e)))
    def serve(route):
        path = root / route.request.url.split('http://plugin.test/', 1)[1].split('?')[0]
        route.fulfill(body=path.read_bytes(), content_type=mimetypes.guess_type(path)[0] or 'application/octet-stream')
    page.route('http://plugin.test/**', serve)
    page.add_init_script(bridge)
    # 假时钟：外部改写要等改动停下来（60 秒）才记，测试里快进
    page.clock.install()
    page.goto('http://plugin.test/index.html')
    editor = page.locator('#editor .cm-content')
    expect(editor).to_contain_text('Hello')
    page.wait_for_function('__latexTest.snapshots.includes("open")')
    # 高亮：命令、环境名有各自的样式
    assert page.locator('#editor .cm-line span').count() > 3

    # 输入后防抖交给宿主
    page.locator('#editor .cm-line', has_text='Hello').click()
    page.keyboard.press('End')
    page.keyboard.type(' world')
    page.wait_for_function('__latexTest.changes.at(-1)?.includes("Hello world")')

    # 命令补全与环境补全（\begin{ 自动补全的 } 不重复）
    page.keyboard.press('Enter')
    page.keyboard.type('\\sec')
    expect(page.locator('.cm-tooltip-autocomplete')).to_contain_text('\\section')
    page.keyboard.press('Escape')
    page.keyboard.type('tion{A}')
    page.keyboard.press('Enter')
    page.keyboard.type('\\begin{fig')
    expect(page.locator('.cm-tooltip-autocomplete')).to_contain_text('figure')
    # 补全框刚弹出的 75ms 内回车不选（CodeMirror interactionDelay）
    page.wait_for_timeout(150)
    page.keyboard.press('Enter')
    page.wait_for_function('__latexTest.changes.at(-1)?.includes("\\\\begin{figure}\\n")')
    text = page.evaluate('__latexTest.changes.at(-1)')
    assert '\\begin{figure}\n' in text and '\\end{figure}' in text and 'figure}}' not in text, text
    # \ref{ 补全文中的 label
    page.keyboard.press('Control+End')
    page.keyboard.type('\\ref{sec')
    expect(page.locator('.cm-tooltip-autocomplete')).to_contain_text('sec:intro')
    page.keyboard.press('Escape')

    # 编译失败：列出错误，点击跳到行，可交给 Agent
    page.evaluate('''__latexTest.compileResult = { ok: false, main: '/repo/paper/main.tex', pdf: null, engine: 'xelatex',
      errors: [{ file: 'main.tex', line: 3, message: 'Undefined control sequence.', source: '\\\\foo' }], tail: 'log' }''')
    page.get_by_role('button', name='编译').click()
    expect(page.locator('#problems')).to_contain_text('1 个错误')
    expect(page.locator('#status')).to_have_text('编译失败')
    assert 'compile' in page.evaluate('__latexTest.snapshots')
    page.get_by_role('button', name='paper/main.tex:3').click()
    assert page.evaluate('document.querySelector("#editor .cm-activeLine").textContent').startswith('Hello world')
    page.get_by_role('button', name='交给 Agent 修复').click()
    page.wait_for_function('__latexTest.attach.length === 1')
    assert 'Undefined control sequence' in page.evaluate('__latexTest.attach[0].text')

    # 找不到主文件：给出原因，不出「交给 Agent」
    page.evaluate("__latexTest.compileResult = { ok: false, reason: 'no-main' }")
    page.get_by_role('button', name='编译').click()
    expect(page.locator('#problems')).to_contain_text('找不到主文件')
    expect(page.get_by_role('button', name='交给 Agent 修复')).to_be_hidden()

    # 编译成功：收起错误，第一次打开 PDF，之后不再抢焦点
    page.evaluate("__latexTest.compileResult = { ok: true, main: '/repo/paper/main.tex', pdf: '/repo/paper/main.pdf', errors: [] }")
    page.get_by_role('button', name='编译').click()
    expect(page.locator('#status')).to_contain_text('已编译')
    expect(page.locator('#problems')).to_be_hidden()
    page.get_by_role('button', name='编译').click()
    expect(page.locator('#status')).to_contain_text('已编译')
    assert page.evaluate('__latexTest.opened') == ['/repo/paper/main.pdf']
    page.get_by_role('button', name='打开 PDF').click()
    page.wait_for_function('__latexTest.opened.length === 2')

    # 外部（Agent）改写：编辑器马上跟上；改后的一版等改动停下 60 秒再记，期间接着改不会多记
    page.evaluate("__latexTest.external('\\\\documentclass{article}\\nAgent 改\\n')")
    page.clock.run_for(30_000)
    page.evaluate("__latexTest.external('\\\\documentclass{article}\\nAgent 改写\\n')")
    expect(editor).to_contain_text('Agent 改写')
    assert 'external' not in page.evaluate('__latexTest.snapshots')
    page.clock.run_for(61_000)
    page.wait_for_function('__latexTest.snapshots.at(-1) === "external"')
    assert page.evaluate('__latexTest.snapshots').count('external') == 1
    assert page.evaluate('__latexTest.lastSnapshot.settleMs') == 60000
    # 改回了以前删掉的句子：提醒一次
    page.wait_for_function("__latexTest.toasts.some(t => t.includes('#2「删自夸词」被改掉过'))")

    # 历史（列表在侧栏）：对比、回到这一版经 onRequest
    page.wait_for_function('__latexTest.request !== null')
    state = page.evaluate('__latexTest.request("state")')
    assert state['path'] == '/repo/paper/main.tex' and not state['readOnly'], state
    first = page.evaluate('__latexTest.versions[0]')
    # 回归：握手时内容为空也不能把空串记成「打开时」那一版
    assert first['by'] == 'open', first
    assert 'Hello' in page.evaluate(f'__latexTest.contents[{first["id"]}]')
    page.evaluate(f'__latexTest.request("diff", {{ id: {first["id"]}, time: {first["time"]} }})')
    expect(page.locator('#diff .cm-mergeView')).to_be_visible()
    expect(page.locator('#editor')).to_be_hidden()
    page.get_by_role('button', name='这个文件回到这一版').click()
    expect(page.locator('#diff')).to_be_hidden()
    expect(editor).to_contain_text('Hello')
    expect(editor).not_to_contain_text('Agent 改写')
    assert 'Agent 改写' in page.evaluate('__latexTest.restoredWith')
    assert page.evaluate('__latexTest.disk').startswith('\\documentclass{article}\n\\begin{document}\nHello\n')
    # 两个旧版之间对比：只看不改，不给回退
    last = page.evaluate('__latexTest.versions.at(-1)')
    page.evaluate(f'__latexTest.request("diff", {{ id: {first["id"]}, n: 1, to: {last["id"]}, toN: 9 }})')
    expect(page.locator('#diff-title')).to_have_text('#1 → #9')
    expect(page.get_by_role('button', name='这个文件回到这一版')).to_be_hidden()
    page.get_by_role('button', name='关闭对比').click()
    expect(page.locator('#diff')).to_be_hidden()
    # 整篇回退：脚本已写盘，编辑器只换显示内容，不再经 change 写一遍
    changes = page.evaluate('__latexTest.changes.length')
    page.evaluate(f'__latexTest.request("restore", {{ id: {first["id"]}, n: 1, all: true }})')
    assert page.evaluate('__latexTest.restoredAll') is True
    assert page.evaluate('__latexTest.changes.length') == changes

    # 记注意点：选中的文字作反例，写进 AGENTS.md，并放进当前 Agent 的输入框
    page.locator('#editor .cm-line', has_text='Hello').click()
    page.keyboard.press('Home')
    page.keyboard.press('Shift+End')
    page.get_by_role('button', name='记注意点').click()
    expect(page.locator('#note-excerpt')).to_contain_text('paper/main.tex:')
    page.locator('#note-text').fill('不用 Hello 开头')
    attached = page.evaluate('__latexTest.attach.length')
    page.keyboard.press('Control+Enter')
    expect(page.locator('#note-panel')).to_be_hidden()
    note = page.evaluate('__latexTest.note')
    assert note['path'] == '/repo/paper/main.tex' and note['note'] == '不用 Hello 开头', note
    assert note['excerpt'].startswith('Hello') and note['line'] == 3, note
    page.wait_for_function(f'__latexTest.attach.length === {attached + 1}')
    item = page.evaluate('__latexTest.attach.at(-1)')
    assert item['path'] == 'paper/AGENTS.md' and '不用 Hello 开头' in item['text'], item

    # 这段的历史：文件不在已添加的论文里时提示去添加
    page.locator('#editor .cm-line', has_text='Hello').click()
    page.get_by_role('button', name='这段的历史').click()
    page.wait_for_function("__latexTest.toasts.some(t => t.includes('不在已添加的论文里'))")
    expect(page.locator('#passage-panel')).to_be_hidden()
    # 加进论文后：光标所在行，列出改过它的版本；当前写法在某版被改掉过就提醒
    page.evaluate("__latexTest.paper = { root: '/repo/paper', main: 'main.tex' }")
    page.get_by_role('button', name='这段的历史').click()
    expect(page.locator('#passage-title')).to_have_text('第 3 行的历史')
    expect(page.locator('#passage-list > li')).to_have_count(2)
    passage = page.evaluate('__latexTest.passage')
    assert passage['start'] == 3 and passage['end'] == 3 and passage['content'].startswith('\\documentclass'), passage
    expect(page.locator('#passage-warning')).to_have_text('注意：现在的写法在 #2「改开头」被改掉过，又改回来了。')
    expect(page.locator('#passage-list > li').nth(1)).to_contain_text('★ 改开头')
    # 从这里点对比，进入那一版与当前的差异
    page.locator('#passage-list > li').nth(1).get_by_role('button', name='看这个文件的差异').click()
    expect(page.locator('#passage-panel')).to_be_hidden()
    expect(page.locator('#diff .cm-mergeView')).to_be_visible()
    page.get_by_role('button', name='关闭对比').click()

    assert not errors, errors
    browser.close()
    print('latex editor browser test: ok')
