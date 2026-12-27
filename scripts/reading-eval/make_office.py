#!/usr/bin/env python3
"""重新生成 samples/ 里的 Office 样本（需要 python-docx、openpyxl、python-pptx）。改了内容要同步改 cases.json。"""

import io
import zipfile
from pathlib import Path

import docx
import openpyxl
import pptx
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls
from openpyxl.comments import Comment
from pptx.enum.shapes import MSO_CONNECTOR, MSO_SHAPE
from pptx.util import Pt

SAMPLES = Path(__file__).resolve().parent / "samples"


def sales():
    """East 的合计是手填的，其余是公式；比率在隐藏表里。"""
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "Sales"
    sheet.append(["Region", "Q1", "Q2", "Total", "Commission"])
    computed = {}
    for row, (region, q1, q2) in enumerate(
        [("North", 1200, 1350), ("South", 980, 1010), ("West", 1430, 1390), ("East", 1100, 1180), ("Central", 760, 845)], 2
    ):
        typed = region == "East"
        sheet.append([region, q1, q2, 2290 if typed else f"=B{row}+C{row}", f"=D{row}*Rates!$B$2"])
        total = 2290 if typed else q1 + q2
        computed |= {f"E{row}": round(total * 0.125, 3)} | ({} if typed else {f"D{row}": total})
        for column in "BCDE":
            sheet[f"{column}{row}"].number_format = "#,##0"
    sheet["B3"].comment = Comment("Figure from the April report", "Mara Lin")
    rates = book.create_sheet("Rates")
    rates.append(["Name", "Value"])
    rates.append(["Commission rate", 0.125])
    rates["B2"].number_format = "0.0%"
    rates.sheet_state = "hidden"
    book.calculation.fullCalcOnLoad = False  # Excel 存的文件不带这个标记
    path = SAMPLES / "sales.xlsx"
    book.save(path)

    # openpyxl 不写公式的结果，真实文件里都有。
    def add_results(xml):
        for cell, value in computed.items():
            head, tail = xml.split(f'<c r="{cell}"', 1)
            xml = head + f'<c r="{cell}"' + tail.replace("<v></v>", f"<v>{value}</v>", 1).replace("<v />", f"<v>{value}</v>", 1).replace("<v/>", f"<v>{value}</v>", 1)
        return xml

    data = io.BytesIO(path.read_bytes())
    with zipfile.ZipFile(data) as old, zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as new:
        for name in old.namelist():
            body = old.read(name)
            new.writestr(name, add_results(body.decode()) if name == "xl/worksheets/sheet1.xml" else body)


def contract():
    """条款号是自动编号，金额有修订，批注挂在第 4 条上。"""
    document = docx.Document()
    document.add_heading("Supply agreement", 1)
    document.add_paragraph("The buyer and the supplier agree on the following clauses.")
    clause = lambda text: document.add_paragraph(text, style="List Number")
    clause("The supplier delivers 40 desks to the buyer's office.")
    price = clause("The total price is ")
    change = lambda tag, by, text, day: parse_xml(
        f'<w:{tag} {nsdecls("w")} w:id="{day}" w:author="{by}" w:date="2026-03-{day}T09:00:00Z"><w:r>'
        f'<w:{text[0]}>{text[1]}</w:{text[0]}></w:r></w:{tag}>')
    price._p.append(change("del", "Omar Diaz", ("delText", "18400"), 11))
    price._p.append(change("ins", "Omar Diaz", ("t", "17250"), 12))
    price.add_run(" euros.")
    clause("Payment is due 30 days after delivery.")
    warranty = clause("The warranty lasts two years.")
    clause("Either party may end this agreement with 60 days' notice.")
    document.add_comment(warranty.runs, "Legal asked for three years here.", author="Mara Lin", initials="ML")
    document.save(SAMPLES / "contract.docx")


def approval():
    """Audit log 那条线从 Archive 画起，箭头却在起点上。"""
    deck = pptx.Presentation()
    slide = deck.slides.add_slide(deck.slide_layouts[5])
    slide.shapes.title.text = "Approval"

    def box(kind, x, y, text):
        shape = slide.shapes.add_shape(kind, Pt(x), Pt(y), Pt(120), Pt(50))
        shape.text_frame.text = text
        return shape

    submit = box(MSO_SHAPE.RECTANGLE, 30, 150, "Submit")
    large = box(MSO_SHAPE.DIAMOND, 200, 150, "Over 10k?")
    director = box(MSO_SHAPE.RECTANGLE, 380, 150, "Director review")
    automatic = box(MSO_SHAPE.RECTANGLE, 200, 290, "Auto approve")
    archive = box(MSO_SHAPE.ROUNDED_RECTANGLE, 380, 290, "Archive")
    audit = box(MSO_SHAPE.RECTANGLE, 560, 290, "Audit log")
    notify = box(MSO_SHAPE.RECTANGLE, 380, 420, "Notify requester")

    def line(start, start_side, end, end_side, head):
        connector = slide.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, 0, 0, 0, 0)
        connector.begin_connect(start, start_side)
        connector.end_connect(end, end_side)
        connector._element.spPr.append(pptx.oxml.parse_xml(
            f'<a:ln xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:{head} type="triangle"/></a:ln>'))

    line(submit, 3, large, 1, "tailEnd")
    line(large, 3, director, 1, "tailEnd")
    line(large, 2, automatic, 0, "tailEnd")
    line(director, 2, archive, 0, "tailEnd")
    line(automatic, 3, archive, 1, "tailEnd")
    line(archive, 3, audit, 1, "headEnd")
    line(archive, 2, notify, 0, "tailEnd")
    deck.save(SAMPLES / "approval.pptx")


if __name__ == "__main__":
    sales()
    contract()
    approval()
