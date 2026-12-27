"""判对错的部分自己要可信：放过错的、错怪对的，考题就没有意义。"""

import json

import pytest

import run

CASES = json.loads((run.HERE / "cases.json").read_text())


def test_answers_ignore_order_and_markup_but_not_content():
    expected = ["Orders DB", "Cache"]
    assert run.answer_is_right("Looking...\n**ANSWER: cache, `Orders DB`**", expected)
    assert not run.answer_is_right("ANSWER: Cache", expected)
    assert not run.answer_is_right("ANSWER: Cache, Orders DB, API", expected)
    assert not run.answer_is_right("Cache, Orders DB", expected)


@pytest.mark.parametrize("case", [case for case in CASES if "change" in case], ids=lambda case: case["id"])
def test_only_the_requested_change_passes(case):
    before = (run.SAMPLES / case["sample"]).read_text()
    index, wanted = case["change"]["index"], case["change"]["set"]

    def edited(*extra):
        board = json.loads(before)
        board["elements"][index].update(wanted, version=999)
        for at, key, value in extra:
            board["elements"][at][key] = value
        return json.dumps(board)

    assert run.change_is_right(before, edited(), case["change"])
    assert not run.change_is_right(before, before, case["change"])
    assert not run.change_is_right(before, edited((index + 1, "x", -1)), case["change"])
    assert not run.change_is_right(before, edited((index, "fontSize", 99)), case["change"])
    assert not run.change_is_right(before, "{", case["change"])


def test_only_the_requested_cell_may_change(tmp_path):
    openpyxl = pytest.importorskip("openpyxl")
    case = next(case for case in CASES if "cell" in case)
    before, after, cell = run.SAMPLES / case["sample"], tmp_path / "a.xlsx", case["cell"]

    def edited(*extra):
        book = openpyxl.load_workbook(before)
        book[cell["sheet"]][cell["at"]] = cell["value"]
        for change in extra:
            change(book)
        book.save(after)
        return run.cell_is_right(before, after, cell)

    def put(sheet, at, value):
        return lambda book: book[sheet].__setitem__(at, value)

    assert edited()
    assert not run.cell_is_right(before, before, cell)
    assert not edited(put("Sales", "D3", 1990)), "公式被换成了数"
    assert not edited(put("Sales", cell["at"], str(cell["value"]))), "数被写成了文字"
    assert not edited(lambda book: setattr(book["Rates"], "sheet_state", "visible"))
    assert not edited(lambda book: setattr(book["Sales"][cell["at"]], "number_format", "General"))
    assert not edited(lambda book: setattr(book["Sales"]["B3"], "comment", None))
    after.write_text("not a workbook")
    assert not run.cell_is_right(before, after, cell)
