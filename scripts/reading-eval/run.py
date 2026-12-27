#!/usr/bin/env python3
"""用真实 Agent 答考题，比较「直接读原文件」与「读 Berth 的文字版」。

    scripts/reading-eval/run.py                      # 全部考题，两种读法
    scripts/reading-eval/run.py --case flow-rename   # 只跑一道
    xvfb-run -a scripts/reading-eval/run.py --mode browser   # 只跑网页的题

题目在 cases.json：`ask` 是回答问题，`do` 是改原文件或操作网页。样本都是自造的，Office 的由 make_office.py 生成。
文字版由当前源码现做（会先编译 berth-core 的测试），不需要 Berth 在运行。改 Office 文件的题另给 `berth_office`。

有 `page` 的是网页题：另起一整套只在临时目录里的 Berth（browser.mjs，先 `pnpm build`），Agent 用真实的
`berth_list` / `berth_browser`；操作对不对看网页自己记下了什么。换别的版本来比较：环境变量 `BERTH_BIN`、
`BERTH_HOST_BIN`、`BERTH_E2E_SHELL`。
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
SAMPLES = HERE / "samples"
TAURI = HERE.parent.parent / "src-tauri"
TIMEOUT_SECS = 180
BROWSER_TOOLS = "mcp__berth__berth_list,mcp__berth__berth_browser"
MAX_PARALLEL = 5
# 改文字时编辑器会跟着更新的字段：改不改都算对。
MAY_FOLLOW = {"width", "height", "x", "y", "version", "versionNonce", "updated"}


def clean_env():
    """不让外层 Agent 与 Berth 的设置影响作答。"""
    return {key: value for key, value in os.environ.items() if not key.startswith(("CLAUDE", "BERTH"))}


def make_texts(out):
    """全部样本 → 文字版，走 Berth 自己的读取代码。"""
    command = ["../scripts/cargo-scoped", "test", "-p", "berth-core", "--features", "test-utils", "--lib", "--",
               "--ignored", "--exact", "workspace_state::extract::tests::write_reading_eval_texts"]
    env = {**os.environ, "READING_EVAL_SAMPLES": str(SAMPLES), "READING_EVAL_OUT": str(out)}
    done = subprocess.run(command, cwd=TAURI, env=env, capture_output=True, text=True)
    if done.returncode or not any(out.iterdir()):
        sys.exit(f"cannot make the text versions:\n{done.stdout[-3000:]}{done.stderr[-3000:]}")


def answer_is_right(reply, expected):
    """只看最后一行 `ANSWER:`；多项不分先后。"""
    lines = [line.strip().strip("*` ") for line in reply.splitlines()]
    given = [line[len("ANSWER:"):] for line in lines if line.upper().startswith("ANSWER:")]
    if not given:
        return False
    clean = lambda items: sorted(item.strip(" *`\"'().").lower() for item in items)
    return clean(given[-1].split(",")) == clean(expected)


def change_is_right(before, after, change):
    """该变的变了，其余（除了跟着变的字段）一个都没动。"""
    try:
        old, new = json.loads(before), json.loads(after)
        target = new["elements"][change["index"]]
        if any(target.get(key) != value for key, value in change["set"].items()):
            return False
        original = old["elements"][change["index"]]
        for key in MAY_FOLLOW | change["set"].keys():
            original.pop(key, None)
            target.pop(key, None)
        return old == new
    except (ValueError, KeyError, IndexError, TypeError, AttributeError):
        return False


def workbook(path):
    """工作簿里人看得到的一切，按 (表, 格) 列出；公式的结果不算，改了数它本来就会变。"""
    import openpyxl

    book = openpyxl.load_workbook(path)
    found = {"sheets": [(sheet.title, sheet.sheet_state) for sheet in book]}
    for sheet in book:
        found[sheet.title] = (sorted(map(str, sheet.merged_cells.ranges)),
                              sorted(key for key, column in sheet.column_dimensions.items() if column.hidden),
                              sorted(key for key, row in sheet.row_dimensions.items() if row.hidden))
        for row in sheet.iter_rows():
            for cell in row:
                note = cell.comment and (cell.comment.author, cell.comment.text)
                if cell.value is not None or note:
                    found[sheet.title, cell.coordinate] = [type(cell.value), cell.value, cell.number_format, note]
    return found


def cell_is_right(before, after, cell):
    """那一格是要的数，显示格式没变，其余一格都没动。"""
    try:
        old, new = workbook(before), workbook(after)
        old[cell["sheet"], cell["at"]][:2] = [type(cell["value"]), cell["value"]]
        return old == new
    except Exception:  # 打不开的文件有很多种坏法
        return False


def prompt(case, sample, text):
    if text is None:
        where = f"File: {sample}"
    else:
        # 与 `berth_list` 的写法一致。
        lines = len(text.read_text().splitlines())
        label = {".excalidraw": "original to edit", ".pdf": "original (not text)"}.get(
            sample.suffix, "original (berth_office can change it)")
        where = f"File: {sample.name}\n  text file: {text} ({lines} lines)\n  {label}: {sample}"
    if "do" in case:
        return f"{where}\n\n{case['do']} Edit the original file in place."
    return (f"{where}\n\n{case['ask']}\n\nDo not change any file. "
            "End with one line `ANSWER: ` followed by only the items, separated by commas.")


def ask_agent(text, work, model, tools, *extra):
    """让真实 Agent 答一题；返回它说的话（没答成是 `None`）与用量。"""
    command = ["claude", "-p", "--model", model, "--output-format", "json", "--strict-mcp-config",
               "--no-session-persistence", "--allowedTools", tools, *extra]
    started = time.monotonic()
    result = {"right": False, "input": 0, "output": 0, "turns": 0, "note": ""}
    said = None
    try:
        done = subprocess.run(command, input=text, cwd=work, env=clean_env(),
                              capture_output=True, text=True, timeout=TIMEOUT_SECS)
        reply = json.loads(done.stdout)
    except subprocess.TimeoutExpired:
        result["note"] = "timed out"
    except ValueError:
        result["note"] = (done.stderr or done.stdout).strip()[-300:] or "no reply"
    else:
        usage = reply.get("usage", {})
        # 缓存读写也是读进去的内容。
        result["input"] = sum(usage.get(key, 0) for key in
                              ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
        result["output"] = usage.get("output_tokens", 0)
        result["turns"] = reply.get("num_turns", 0)
        said = str(reply.get("result", ""))
        if reply.get("is_error"):
            result["note"], said = said[-300:], None
    result["seconds"] = time.monotonic() - started
    return said, result


def office_tool(home):
    """只要 `berth_office`，不需要宿主；目录都是临时的。"""
    env = {"PATH": os.environ["PATH"], "HOME": home, "BERTH_HOME": home, "BERTH_DATA_DIR": home}
    server = {"command": os.environ["BERTH_BIN"], "args": ["mcp", "serve"], "env": env}
    return json.dumps({"mcpServers": {"berth": server}})


def run(case, mode, texts, model):
    with tempfile.TemporaryDirectory(prefix="reading-eval-") as work:
        source = SAMPLES / case["sample"]
        sample = Path(shutil.copy(source, work))
        text = Path(shutil.copy((texts / case["sample"]).with_suffix(".txt"), work)) if mode == "berth" else None
        tools = "Read,Edit,Write,Grep,Bash"
        extra, allowed = ["--safe-mode", "--tools", tools], tools
        if mode == "berth" and "cell" in case:
            # `--safe-mode` 连 MCP 一起关，改用不读任何设置来隔离。
            home = Path(work, "home")
            home.mkdir()
            extra = ["--setting-sources", "", "--disable-slash-commands", "--tools", tools, "--mcp-config", office_tool(str(home))]
            allowed = f"{tools},mcp__berth__berth_office"
        said, result = ask_agent(prompt(case, sample, text), work, model, allowed, *extra)
        before, after = source.read_bytes(), sample.read_bytes() if sample.exists() else b""
        if said is not None:
            if "cell" in case:
                result["right"] = cell_is_right(source, sample, case["cell"])
            elif "do" in case:
                result["right"] = change_is_right(before, after, case["change"])
            else:
                result["right"] = before == after and answer_is_right(said, case["answer"])
            if not result["right"]:
                result["note"] = "file changed wrongly" if "do" in case or before != after else said.strip()[-120:]
        return {"case": case["id"], "mode": mode, **result}


def build(package, binary):
    done = subprocess.run(["../scripts/cargo-scoped", "build", "-p", package, "--message-format=json"], cwd=TAURI,
                          capture_output=True, text=True)
    made = [json.loads(line).get("executable") for line in done.stdout.splitlines() if line.startswith("{")]
    paths = [path for path in made if path and Path(path).stem == binary]
    if done.returncode or not paths:
        sys.exit(f"cannot build {package}:\n{done.stderr[-3000:]}")
    return paths[-1]


def run_pages(cases, model):
    """网页题共用一套 Berth、一个标签，所以一道一道来。"""
    berth = os.environ.get("BERTH_BIN") or build("berth-cli", "berth")
    host = os.environ.get("BERTH_HOST_BIN") or build("berth-desktop-host", "berth-desktop-host")
    env = {**os.environ, "BERTH_HOST_BIN": host}
    app = subprocess.Popen(["node", str(HERE / "browser.mjs"), berth], env=env, text=True,
                           stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def tell(line):
        app.stdin.write(line + "\n")
        app.stdin.flush()
        reply = app.stdout.readline()
        return json.loads(reply) if reply else sys.exit("the isolated Berth is gone")

    try:
        ready = app.stdout.readline()
        if not ready:
            sys.exit("cannot start an isolated Berth; run `pnpm build` first, and use xvfb-run")
        server = {"command": berth, "args": ["mcp", "serve"], "env": json.loads(ready)["env"]}
        config = json.dumps({"mcpServers": {"berth": server}})
        results = []
        for case in cases:
            tell(case["page"])
            task = case.get("do") or (f"{case['ask']} Only look, do not change anything on the page. "
                                      "End with one line `ANSWER: ` followed by only the items, separated by commas.")
            with tempfile.TemporaryDirectory(prefix="reading-eval-") as work:
                # `--safe-mode` 连 MCP 一起关，改用不读任何设置来隔离。
                said, result = ask_agent(f"About the web page I have open in Berth's browser: {task}", work, model,
                                         f"Read,Grep,{BROWSER_TOOLS}", "--setting-sources", "", "--disable-slash-commands",
                                         "--tools", "Read,Grep", "--mcp-config", config)
            did = tell("")
            if said is not None:
                result["right"] = sorted(did) == sorted(case.get("did", [])) and (
                    "do" in case or answer_is_right(said, case["answer"]))
                if not result["right"]:
                    result["note"] = f"did {did}; said {said.strip()[-400:]}"
            results.append({"case": case["id"], "mode": "browser", **result})
        return results
    finally:
        app.stdin.close()
        try:
            app.wait(30)
        except subprocess.TimeoutExpired:
            app.terminate()


def show(results):
    print(f"{'case':<18}{'read':<10}{'right':<7}{'input':>9}{'output':>8}{'turns':>7}{'secs':>7}  note")
    for item in results:
        print(f"{item['case']:<18}{item['mode']:<10}{'yes' if item['right'] else 'NO':<7}{item['input']:>9}"
              f"{item['output']:>8}{item['turns']:>7}{item['seconds']:>7.1f}  {' '.join(item['note'].split())}")
    print()
    for mode in dict.fromkeys(item["mode"] for item in results):
        mine = [item for item in results if item["mode"] == mode]
        total = lambda key: sum(item[key] for item in mine)
        print(f"{mode:<10}{total('right')}/{len(mine)} right, {total('input')} input + {total('output')} output tokens, "
              f"{total('seconds') / len(mine):.1f}s per case")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--case", action="append", help="只跑这道题，可重复")
    parser.add_argument("--mode", choices=["original", "berth", "browser"], help="只用一种读法")
    parser.add_argument("--model", default="haiku")
    args = parser.parse_args()
    cases = json.loads((HERE / "cases.json").read_text())
    if args.case:
        unknown = set(args.case) - {case["id"] for case in cases}
        if unknown:
            parser.error(f"no such case: {', '.join(sorted(unknown))}")
        cases = [case for case in cases if case["id"] in args.case]
    pages = [case for case in cases if "page" in case and args.mode in (None, "browser")]
    files = [case for case in cases if "sample" in case]
    modes = [mode for mode in ("original", "berth") if args.mode in (None, mode)]
    results = []
    if files and modes:
        with tempfile.TemporaryDirectory(prefix="reading-eval-texts-") as texts:
            texts = Path(texts)
            if "berth" in modes:
                make_texts(texts)
                if any("cell" in case for case in files) and "BERTH_BIN" not in os.environ:
                    os.environ["BERTH_BIN"] = build("berth-cli", "berth")
            jobs = [(case, mode) for case in files for mode in modes]
            with ThreadPoolExecutor(MAX_PARALLEL) as pool:
                results = list(pool.map(lambda job: run(*job, texts, args.model), jobs))
    if pages:
        results += run_pages(pages, args.model)
    show(results)
    # 读文字版也答错，才说明读取有问题。
    sys.exit(any(item["mode"] != "original" and not item["right"] for item in results))


if __name__ == "__main__":
    main()
