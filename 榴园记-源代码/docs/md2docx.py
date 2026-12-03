#!/usr/bin/env python3
"""把一份 markdown 排成 Word 文档（本仓库的文档都走这条路）。

⚠️ 只处理这类文档实际用到的语法：标题 1-4 级、表格（含图片单元格）、
   有序/无序列表（含二级）、代码块、引用块、配图、行内加粗与代码。
   ⚠️ 不引 pandoc：这台机器没有，而 python-docx 够用且能精确控制中文字体。

排版口径（中文公文/技术报告习惯）：
  · 正文 宋体/Times New Roman 小四（12pt），1.5 倍行距，首行缩进 2 字符
  · 标题黑体，逐级递减；章标题另起一页；页眉文档名、页脚「第 X 页 共 Y 页」
  · 表格用「三线表」：只有上下框线和表头下框线，无竖线（学术/竞赛报告标准）；列宽按内容长度自适应
  · 图居中 + 图注居中（图注在图下方，这是竞赛报告的要求）
  · 目录用 PAGEREF 域（不写死页码），页码缓存值由 docs/docx_toc_pages.py 回填

用法：
    python3 docs/md2docx.py                       # 默认 → docs/需求报告书.md → .docx
    python3 docs/md2docx.py --src X.md --out X.docx --shift 1 --header "文档名"
    --shift：标题层级下移量。md 里首个 `#` 被封面吃掉后，正文若从 `##` 起算章，
             传 1 就能让 `##` 按「一级标题」排版（另起一页、18pt）。
"""

from __future__ import annotations

import argparse
import re
from pathlib import Path

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_BREAK
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

ROOT = Path(__file__).resolve().parent.parent   # 仓库根（本脚本在 docs/ 下）
DOCS = ROOT / "docs"
SRC = DOCS / "需求报告书.md"
OUT = DOCS / "需求报告书.docx"

# ── 字号与字体（中文必须显式设 eastAsia，否则 Word 会用默认雅黑）──
FONT_BODY_CN = "宋体"
FONT_HEAD_CN = "黑体"
FONT_EN = "Times New Roman"
FONT_CODE = "Consolas"

SZ_TITLE = 22      # 文首大标题（二号）
SZ_H1 = 18         # 一级标题（小二）
SZ_H2 = 15         # 二级标题（小三）
SZ_H3 = 13.5       # 三级标题（四号）
SZ_H4 = 12         # 四级标题（小四加粗）
SZ_BODY = 12       # 正文小四
SZ_TABLE = 10       # 表格五号略小（10.5 会把长表推出一页）
SZ_CAPTION = 10.5  # 图注五号
SZ_CODE = 9.5


def set_run_font(run, *, cn=FONT_BODY_CN, en=FONT_EN, size=SZ_BODY, bold=None, color=None):
    """给一个 run 设中英文字体。⚠️ eastAsia 不设的话中文会掉回默认字体。"""
    run.font.name = en
    run.font.size = Pt(size)
    if bold is not None:
        run.font.bold = bold
    if color is not None:
        run.font.color.rgb = color
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = OxmlElement("w:rFonts")
        rpr.append(rfonts)
    rfonts.set(qn("w:ascii"), en)
    rfonts.set(qn("w:hAnsi"), en)
    rfonts.set(qn("w:eastAsia"), cn)


def set_para_format(p, *, align=None, first_indent_chars=0, space_before=0, space_after=0,
                    line_spacing=1.5, keep_with_next=False):
    pf = p.paragraph_format
    if align is not None:
        pf.alignment = align
    if first_indent_chars:
        # ⚠️ 用「字符」缩进（w:ind firstLineChars），这样换字号也跟着走；
        #    直接写 Cm(0.74) 在中文 Word 里会跟"首行缩进 2 字符"显示不一致
        pPr = p._p.get_or_add_pPr()
        ind = pPr.find(qn("w:ind"))
        if ind is None:
            ind = OxmlElement("w:ind")
            pPr.append(ind)
        ind.set(qn("w:firstLineChars"), str(first_indent_chars * 100))
        ind.set(qn("w:firstLine"), str(int(first_indent_chars * SZ_BODY * 20)))
    pf.space_before = Pt(space_before)
    pf.space_after = Pt(space_after)
    pf.line_spacing = line_spacing
    if keep_with_next:
        pf.keep_with_next = True


INLINE = re.compile(r"(\*\*.+?\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))")


def add_inline(p, text, *, cn=FONT_BODY_CN, en=FONT_EN, size=SZ_BODY, base_bold=False,
               color=None):
    """写一段带行内标记的文本：**粗体**、`代码`、[链接](url)。"""
    for part in INLINE.split(text):
        if part == "":
            continue
        if part.startswith("**") and part.endswith("**") and len(part) > 4:
            r = p.add_run(part[2:-2])
            set_run_font(r, cn=cn, en=en, size=size, bold=True, color=color)
        elif part.startswith("`") and part.endswith("`") and len(part) > 2:
            r = p.add_run(part[1:-1])
            set_run_font(r, cn=FONT_CODE, en=FONT_CODE, size=size - 1, bold=base_bold,
                         color=RGBColor(0x8B, 0x1A, 0x2E))
        elif part.startswith("[") and "](" in part:
            m = re.match(r"\[([^\]]+)\]\(([^)]+)\)", part)
            label, _url = m.group(1), m.group(2)
            # ⚠️ 外链在 Word 里做成蓝色下划线（可点），但**不插超链接域**：
            #    链接域会让文档在部分 Office 版本里提示"外部内容"。
            r = p.add_run(label)
            set_run_font(r, cn=cn, en=en, size=size, bold=base_bold)
            r.font.color.rgb = RGBColor(0x1F, 0x4E, 0x79)
            r.font.underline = True
        else:
            r = p.add_run(part)
            set_run_font(r, cn=cn, en=en, size=size, bold=base_bold, color=color)


def insert_ordered(parent, el, successors: tuple[str, ...]):
    """把 el 插到 parent 里、第一个 successors 元素之前（保持 OOXML schema 顺序）。

    ⚠️ 不能直接 append：pPr / tblPr / tcPr 的子元素顺序是 schema 规定的，
       顺序错了 Word 会当成无效文档——能打开，但对应设置可能被静默忽略。
    """
    want = {qn(t) for t in successors}
    for child in parent:
        if child.tag in want:
            child.addprevious(el)
            return
    parent.append(el)


def set_cell_borders(cell, *, top=None, bottom=None):
    """三线表用：只控上下框线，左右无线。"""
    tcPr = cell._tc.get_or_add_tcPr()
    borders = tcPr.find(qn("w:tcBorders"))
    if borders is None:
        borders = OxmlElement("w:tcBorders")
        # tcBorders 必须排在 shd / tcMar / vAlign 之前
        insert_ordered(tcPr, borders, ("w:shd", "w:noWrap", "w:tcMar",
                                       "w:textDirection", "w:tcFitText",
                                       "w:vAlign", "w:hideMark"))
    for edge, sz in (("top", top), ("bottom", bottom), ("left", 0), ("right", 0)):
        el = borders.find(qn(f"w:{edge}"))
        if el is None:
            el = OxmlElement(f"w:{edge}")
            borders.append(el)
        # ⚠️ 0 必须写成 **nil**，不能写成 sz="0" 的 single：
        #    实测 LibreOffice/Word 会把 sz=0 的 single 当"0.0pt 实线"仍画出极细线。
        if not sz:
            el.set(qn("w:val"), "nil")
            for attr in ("w:sz", "w:color", "w:space"):
                if el.get(qn(attr)) is not None:
                    del el.attrib[qn(attr)]
        else:
            el.set(qn("w:val"), "single")
            el.set(qn("w:sz"), str(sz))
            el.set(qn("w:color"), "000000")


def cell_shading(cell, hex_fill):
    tcPr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), hex_fill)
    # shd 要排在 noWrap / tcMar / vAlign 之前
    insert_ordered(tcPr, shd, ("w:noWrap", "w:tcMar", "w:textDirection",
                               "w:tcFitText", "w:vAlign", "w:hideMark"))


def add_picture_block(doc, path: Path, caption: str | None):
    """插图 + 图注（图注在图下方、居中、五号）。"""
    p = doc.add_paragraph()
    set_para_format(p, align=WD_ALIGN_PARAGRAPH.CENTER, space_before=6, space_after=2,
                    line_spacing=1.0, keep_with_next=True)
    # ⚠️ 宽度按版心算：A4 左右各 2.8cm → 版心 15.4cm；图占 13cm 留白更稳
    p.add_run().add_picture(str(path), width=Cm(13))
    if caption:
        cp = doc.add_paragraph()
        set_para_format(cp, align=WD_ALIGN_PARAGRAPH.CENTER, space_before=0, space_after=10,
                        line_spacing=1.0)
        r = cp.add_run(caption)
        set_run_font(r, cn=FONT_BODY_CN, en=FONT_EN, size=SZ_CAPTION,
                     color=RGBColor(0x40, 0x40, 0x40))


def kill_table_borders(table):
    """把表格级框线全清掉（否则单元格的三线表设置会被表格级竖线盖住）。

    ⚠️ **还要把表格样式设成 None**：python-docx 的 `add_table` 默认套 `Table Grid`，
       那个样式自带满格框线，会盖住 tblBorders 的 nil（实测：tblBorders 全 nil 了
       渲染仍有细线，查出来是样式带的）。
    """
    try:
        table.style = None
    except Exception:
        pass
    tbl = table._tbl
    tblPr = tbl.tblPr
    borders = tblPr.find(qn("w:tblBorders"))
    if borders is None:
        borders = OxmlElement("w:tblBorders")
        # tblBorders 必须排在 tblLayout / tblCellMar / tblLook 之前
        insert_ordered(tblPr, borders, ("w:shd", "w:tblLayout", "w:tblCellMar",
                                        "w:tblLook", "w:tblCaption", "w:tblDescription"))
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        el = borders.find(qn(f"w:{edge}"))
        if el is None:
            el = OxmlElement(f"w:{edge}")
            borders.append(el)
        el.set(qn("w:val"), "nil")


def set_col_widths(table, widths_cm):
    """固定列宽。⚠️ python-docx 要同时设 tblGrid 与每格 tcW 才生效。"""
    tbl = table._tbl
    grid = tbl.find(qn("w:tblGrid"))
    if grid is not None:
        for gc, w in zip(grid.findall(qn("w:gridCol")), widths_cm):
            gc.set(qn("w:w"), str(int(w * 567)))
    for row in table.rows:
        for cell, w in zip(row.cells, widths_cm):
            cell.width = Cm(w)


def auto_col_widths(rows: list[list[str]], total_cm: float = 15.4) -> list[float]:
    """按每列最长内容算列宽（开方压一下长文本，避免一列吃掉整页）。

    ⚠️ 三列表一律 3.4/6.0/6.0 会让「验收口径」这种长文本列被挤成窄条，
       而「类别」这种两字列白占 3.4cm；实测原稿就是这样。
    """
    ncol = len(rows[0])
    longest = []
    for ci in range(ncol):
        lens = [len(re.sub(r"[*`\[\]]", "", r[ci])) for r in rows if ci < len(r)]
        longest.append(max(lens) if lens else 4)
    weights = [max(l, 3) ** 0.55 for l in longest]
    raw = [max(1.9, min(12.5, total_cm * w / sum(weights))) for w in weights]
    scale = total_cm / sum(raw)
    return [w * scale for w in raw]


def build_figure_row(doc, rows: list[list[str]]):
    """把 markdown 的「图片表格」渲染成**并排图**（不是表格）。

    ⚠️ 原文档用表格排版两张并排图（`| 图 3-3 xxx | 图 3-4 yyy |` + 下一行两张图）。
       直接做成 Word 表格会有两个毛病：①图注留在上一页、图被挤到下一页（实测大片空白）；
       ②三线表框线套在流程图上很难看。所以改成：图注一行、图并排一行，都是普通段落。
    """
    ncol = len(rows[0])
    # 第一行是图注（文字），第二行是图片
    captions = [c.strip() for c in rows[0]]
    imgs = [c.strip() for c in rows[1]] if len(rows) > 1 else []

    # 并排图 + 每张图**自己的**图注（图在上、注在下，各自居中）
    # ⚠️ 图注不能单独横排一行放在图上方：那样两张图的注会挤在一起、跟图对不上
    #    （实测「图 3-3 … 图 3-4 …」一行，而下面两张图的宽度不等）。
    t = doc.add_table(rows=2, cols=ncol)
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    t.autofit = False
    kill_table_borders(t)
    set_col_widths(t, [15.4 / ncol] * ncol)
    # ⚠️ 表格级 nil 在某些渲染器（LibreOffice）里仍会画出细线，
    #    必须**逐格**再压一遍 tcBorders=nil 才干净（实测两种都设才没线）。
    for rr in range(2):
        for cc in range(ncol):
            set_cell_borders(t.cell(rr, cc), top=0, bottom=0)
    for ci in range(ncol):
        # 第 0 行：图
        cell = t.cell(0, ci)
        cell.text = ""
        cp = cell.paragraphs[0]
        set_para_format(cp, align=WD_ALIGN_PARAGRAPH.CENTER, space_before=0,
                        space_after=2, line_spacing=1.0, keep_with_next=True)
        m_img = re.match(r"!\[([^\]]*)\]\(([^)]+)\)", imgs[ci] if ci < len(imgs) else "")
        if m_img:
            img_path = DOCS / m_img.group(2)
            if img_path.exists():
                cp.add_run().add_picture(str(img_path), width=Cm((15.4 / ncol) - 0.6))
        # 第 1 行：该图的注
        ccell = t.cell(1, ci)
        ccell.text = ""
        ccp = ccell.paragraphs[0]
        set_para_format(ccp, align=WD_ALIGN_PARAGRAPH.CENTER, space_before=2,
                        space_after=0, line_spacing=1.2)
        cap_text = captions[ci] if ci < len(captions) else ""
        if cap_text:
            add_inline(ccp, cap_text, cn=FONT_HEAD_CN, en=FONT_EN, size=SZ_CAPTION + 0.5,
                       base_bold=True)
    gap = doc.add_paragraph()
    set_para_format(gap, space_before=0, space_after=8, line_spacing=1.0)


def build_table(doc, rows: list[list[str]]):
    """三线表。"""
    ncol = len(rows[0])
    t = doc.add_table(rows=len(rows), cols=ncol)
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    t.autofit = False
    # ⚠️ 必须先关掉表格级框线：Word 的 tblBorders 会盖住单元格级的"无左右线"设置，
    #    表现就是三线表渲染出满格竖线（实测截图）。
    kill_table_borders(t)
    set_col_widths(t, auto_col_widths(rows))
    # 小表整张不许被拆页：段落的 keepNext 会把相邻两行拴在一起（Word 据此不拆表）。
    # 8 行以内这么做；更长的表照旧允许跨页（否则一屏会被顶掉半页空白）。
    hold_together = len(rows) <= 8
    for ri, row in enumerate(rows):
        # 一行不许被分页切开（切开的表格可读性最差）；表头在续页重复
        trPr = t.rows[ri]._tr.get_or_add_trPr()
        cant = OxmlElement("w:cantSplit")
        insert_ordered(trPr, cant, ("w:trHeight", "w:tblHeader", "w:tblCellSpacing",
                                    "w:jc", "w:hidden"))
        if ri == 0:
            hdr = OxmlElement("w:tblHeader")
            insert_ordered(trPr, hdr, ("w:tblCellSpacing", "w:jc", "w:hidden"))
        for ci in range(ncol):
            cell = t.cell(ri, ci)
            text = row[ci] if ci < len(row) else ""
            cell.text = ""
            p = cell.paragraphs[0]
            set_para_format(p, align=WD_ALIGN_PARAGRAPH.CENTER if ri == 0 else WD_ALIGN_PARAGRAPH.LEFT,
                            space_before=1.5, space_after=1.5, line_spacing=1.0,
                            keep_with_next=(hold_together and ri < len(rows) - 1))
            add_inline(p, text, cn=FONT_HEAD_CN if ri == 0 else FONT_BODY_CN,
                       size=SZ_TABLE, base_bold=(ri == 0))
            if ri == 0:
                cell_shading(cell, "F2F2F2")
    # 三线表框线：表头上粗线、表头下细线、表尾粗线
    for ci in range(ncol):
        set_cell_borders(t.cell(0, ci), top=12, bottom=8)
        for ri in range(1, len(rows)):
            set_cell_borders(t.cell(ri, ci), top=0, bottom=(12 if ri == len(rows) - 1 else 0))
    return t


def parse_args():
    ap = argparse.ArgumentParser(description="markdown → 排版好的 Word")
    ap.add_argument("--src", default=str(SRC))
    ap.add_argument("--out", default=str(OUT))
    ap.add_argument("--shift", type=int, default=0,
                    help="标题层级下移量（正文从 ## 起算章时传 1）")
    ap.add_argument("--header", default="", help="页眉文字；空 = 用封面标题")
    return ap.parse_args()


def add_field(p, instr: str, placeholder: str = "1"):
    """往段落里塞一个域（PAGE / NUMPAGES 这类），缓存值先写占位数字。"""
    begin = OxmlElement("w:fldChar")
    begin.set(qn("w:fldCharType"), "begin")
    it = OxmlElement("w:instrText")
    it.set(qn("xml:space"), "preserve")
    it.text = f" {instr} "
    sep = OxmlElement("w:fldChar")
    sep.set(qn("w:fldCharType"), "separate")
    txt = OxmlElement("w:t")
    txt.text = placeholder
    end = OxmlElement("w:fldChar")
    end.set(qn("w:fldCharType"), "end")
    r = p.add_run()
    for el in (begin, it, sep, txt, end):
        r._r.append(el)
    return r


def setup_furniture(doc, title: str, header_text: str):
    """页眉（文档名 + 下边框）与页脚（第 X 页 共 Y 页）；封面页不显示。"""
    for sec in doc.sections:
        sec.different_first_page_header_footer = True

        hp = sec.header.paragraphs[0]
        set_para_format(hp, align=WD_ALIGN_PARAGRAPH.RIGHT, space_before=0, space_after=4,
                        line_spacing=1.0)
        hr = hp.add_run(header_text)
        set_run_font(hr, cn=FONT_BODY_CN, en=FONT_EN, size=9,
                     color=RGBColor(0x66, 0x66, 0x66))
        # 页眉下框线：有它才不像"悬空的字"
        pPr = hp._p.get_or_add_pPr()
        pBdr = OxmlElement("w:pBdr")
        bottom = OxmlElement("w:bottom")
        bottom.set(qn("w:val"), "single")
        bottom.set(qn("w:sz"), "6")
        bottom.set(qn("w:space"), "1")
        bottom.set(qn("w:color"), "999999")
        pBdr.append(bottom)
        insert_ordered(pPr, pBdr, ("w:shd", "w:tabs", "w:suppressAutoHyphens",
                                  "w:spacing", "w:ind", "w:jc", "w:rPr", "w:sectPr"))

        fp = sec.footer.paragraphs[0]
        set_para_format(fp, align=WD_ALIGN_PARAGRAPH.CENTER, space_before=4, space_after=0,
                        line_spacing=1.0)
        for text, instr in (("第 ", None), ("", "PAGE"), (" 页　共 ", None),
                            ("", "NUMPAGES"), (" 页", None)):
            if instr:
                add_field(fp, instr)
            else:
                r = fp.add_run(text)
                set_run_font(r, cn=FONT_BODY_CN, en=FONT_EN, size=9,
                             color=RGBColor(0x66, 0x66, 0x66))
    return title


def main():
    args = parse_args()
    src = Path(args.src)
    out = Path(args.out)
    shift = args.shift
    lines = src.read_text(encoding="utf-8").split("\n")
    doc = Document()

    # ── 页面：A4，页边距 2.8/2.5 ──
    sec = doc.sections[0]
    sec.page_width, sec.page_height = Cm(21), Cm(29.7)
    sec.top_margin, sec.bottom_margin = Cm(2.5), Cm(2.5)
    sec.left_margin, sec.right_margin = Cm(2.8), Cm(2.8)

    # ── 正文默认样式 ──
    normal = doc.styles["Normal"]
    normal.font.name = FONT_EN
    normal.font.size = Pt(SZ_BODY)
    normal.element.rPr.rFonts.set(qn("w:eastAsia"), FONT_BODY_CN)
    normal.paragraph_format.line_spacing = 1.45

    cover_title = ""

    i = 0
    n = len(lines)
    in_code = False
    code_buf: list[str] = []
    first_h1_done = False
    skip_toc = False
    seen_title = False
    skip_cover = True     # 文首标题 + 项目信息表 → 单独做成封面页
    bookmark_seq = 0      # 一二三级标题的书签序号（目录 PAGEREF 用）

    # 目录条目：从 markdown 的「## 目录」块提取，供主循环在该位置直接生成目录页
    toc_entries = []
    for ln in lines:
        m_toc = re.match(r"^(\s*)-\s+\[([^\]]+)\]\(#[^)]+\)\s*$", ln)
        if m_toc:
            indent = 1 if len(m_toc.group(1)) >= 2 else 0
            toc_entries.append((indent, m_toc.group(2)))

    def emit_toc():
        """在当前位置生成目录页（标题 + 条目 + 页码域 + 分页）。

        ⚠️ 页码用 **PAGEREF 域**指向正文标题的书签，而不是写死数字：
           生成时不排版，写死必然对不上；域由 Word/WPS 打开时更新即可。
        """
        tp = doc.add_paragraph()
        set_para_format(tp, align=WD_ALIGN_PARAGRAPH.CENTER, space_before=0, space_after=16,
                        line_spacing=1.4, keep_with_next=True)
        # 目录页自己带「段前分页」：封面之后另起一页，不用再插分页空段落
        tp.paragraph_format.page_break_before = True
        r = tp.add_run("目　　录")
        set_run_font(r, cn=FONT_HEAD_CN, en=FONT_EN, size=SZ_H1, bold=True)
        if not toc_entries:
            note = doc.add_paragraph()
            set_para_format(note, space_before=6, space_after=6, line_spacing=1.5)
            add_inline(note, "（原文档没有目录块）")
        for idx_toc, (indent, label) in enumerate(toc_entries):
            ep = doc.add_paragraph()
            set_para_format(ep, space_before=2, space_after=2, line_spacing=1.5)
            if indent:
                ep.paragraph_format.left_indent = Cm(0.74)
            # 右对齐制表位 + 点线引导符
            pPr = ep._p.get_or_add_pPr()
            tabs = OxmlElement("w:tabs")
            tab = OxmlElement("w:tab")
            tab.set(qn("w:val"), "right")
            tab.set(qn("w:leader"), "dot")
            tab.set(qn("w:pos"), str(int(15.0 * 567)))
            tabs.append(tab)
            insert_ordered(pPr, tabs, ("w:suppressAutoHyphens", "w:spacing", "w:ind",
                                       "w:jc", "w:rPr", "w:sectPr"))
            add_inline(ep, label, cn=FONT_HEAD_CN if indent == 0 else FONT_BODY_CN,
                       en=FONT_EN, size=SZ_BODY, base_bold=(indent == 0))
            # TAB
            tr = ep.add_run()
            tr.add_tab()
            # PAGEREF 域 → 书签 _Toc_idx
            fld_begin = OxmlElement("w:fldChar")
            fld_begin.set(qn("w:fldCharType"), "begin")
            instr = OxmlElement("w:instrText")
            instr.set(qn("xml:space"), "preserve")
            instr.text = f" PAGEREF _Toc{idx_toc:04d} \\h "
            fld_sep = OxmlElement("w:fldChar")
            fld_sep.set(qn("w:fldCharType"), "separate")
            ph = OxmlElement("w:t")
            ph.text = "0"
            fld_end = OxmlElement("w:fldChar")
            fld_end.set(qn("w:fldCharType"), "end")
            fr = ep.add_run()
            for el in (fld_begin, instr, fld_sep, ph, fld_end):
                fr._r.append(el)
        # ⚠️ 分页不在这里插空段落 + 分页符：上一屏正好排满时，那个空段落会自己
        #    掉到新一页，于是正文前面多出一整张空白页（实测第 11 页全白）。
        #    改成让下一个标题带「段前分页」（heading 分支里设 page_break_before）。

    def flush_code():
        nonlocal code_buf
        if not code_buf:
            return
        p = doc.add_paragraph()
        set_para_format(p, align=WD_ALIGN_PARAGRAPH.LEFT, space_before=6, space_after=8,
                        line_spacing=1.15)
        pPr = p._p.get_or_add_pPr()
        shd = OxmlElement("w:shd")
        shd.set(qn("w:val"), "clear")
        shd.set(qn("w:color"), "auto")
        shd.set(qn("w:fill"), "F5F5F5")
        insert_ordered(pPr, shd, ("w:tabs", "w:suppressAutoHyphens", "w:spacing",
                                  "w:ind", "w:jc", "w:rPr", "w:sectPr"))
        r = p.add_run("\n".join(code_buf))
        set_run_font(r, cn=FONT_CODE, en=FONT_CODE, size=SZ_CODE)
        code_buf = []

    while i < n:
        raw = lines[i]
        line = raw.rstrip()

        # 代码块
        if line.startswith("```"):
            if in_code:
                flush_code()
                in_code = False
            else:
                in_code = True
            i += 1
            continue
        if in_code:
            code_buf.append(raw)
            i += 1
            continue

        # ── 封面：文首 `# 标题`（+ 可选 `>` 副标题）与紧随的「项目信息」表单独占一页 ──
        if skip_cover:
            m_cover = re.match(r"^#\s+(.*)$", line)
            if m_cover:
                title = m_cover.group(1).strip()
                cover_title = title
                # 标题：大号、居中，上方留白（封面要"空"一点才像封面）
                for _ in range(5):
                    pad = doc.add_paragraph()
                    set_para_format(pad, space_before=0, space_after=0, line_spacing=1.0)
                p = doc.add_paragraph()
                set_para_format(p, align=WD_ALIGN_PARAGRAPH.CENTER, space_before=0,
                                space_after=10, line_spacing=1.3)
                add_inline(p, title, cn=FONT_HEAD_CN, en=FONT_EN, size=26, base_bold=True)
                j = i + 1
                while j < n and lines[j].strip() == "":
                    j += 1
                # 副标题（原文标题后那一行正文）
                if j < n and lines[j].lstrip().startswith(">"):
                    sub = lines[j].lstrip()[1:].strip()
                    sp = doc.add_paragraph()
                    set_para_format(sp, align=WD_ALIGN_PARAGRAPH.CENTER, space_before=0,
                                    space_after=40, line_spacing=1.4)
                    add_inline(sp, sub, cn=FONT_HEAD_CN, en=FONT_EN, size=SZ_H2,
                               color=RGBColor(0x40, 0x40, 0x40))
                    j += 1
                    while j < n and lines[j].strip() == "":
                        j += 1
                # 紧随的项目信息表
                if j < n and lines[j].lstrip().startswith("|"):
                    block2 = []
                    while j < n and lines[j].lstrip().startswith("|"):
                        block2.append(lines[j].strip())
                        j += 1
                    rows2 = []
                    for row in block2:
                        if re.match(r"^\|[\s:|-]+\|$", row):
                            continue
                        rows2.append([c.strip() for c in row.strip("|").split("|")])
                    if rows2:
                        # 封面表宽一点、字号略大
                        t2 = doc.add_table(rows=len(rows2), cols=len(rows2[0]))
                        t2.alignment = WD_TABLE_ALIGNMENT.CENTER
                        for ri, row in enumerate(rows2):
                            for ci in range(len(rows2[0])):
                                cell = t2.cell(ri, ci)
                                cell.text = ""
                                cp = cell.paragraphs[0]
                                set_para_format(cp, space_before=3, space_after=3,
                                                line_spacing=1.3)
                                txt = row[ci] if ci < len(row) else ""
                                add_inline(cp, txt, cn=FONT_HEAD_CN if ci == 0 else FONT_BODY_CN,
                                           size=SZ_TABLE + 1.5, base_bold=(ci == 0))
                                if ri == 0:
                                    cell_shading(cell, "F2F2F2")
                        for ci in range(len(rows2[0])):
                            set_cell_borders(t2.cell(0, ci), top=12, bottom=8)
                            for ri in range(1, len(rows2)):
                                set_cell_borders(
                                    t2.cell(ri, ci), top=0,
                                    bottom=(12 if ri == len(rows2) - 1 else 0))
                skip_cover = False
                # 封面后分页交给「目录标题」或「第一章标题」的段前分页，
                # 这里不再插分页空段落（会多出空白页）
                i = j
                continue

        # ── 「## 目录」位置直接生成目录页（标题 + 条目 + 分页）──
        #    ⚠️ 不用 Word 的 TOC 域：python-docx 生成不了域结果，未更新域时会显示一句提示语。
        #    ⚠️ 必须**就地**生成，不能事后插到"标题段落之后"——那样会把封面信息表挤到目录后面。
        if line.strip() == "## 目录":
            emit_toc()
            skip_toc = True
            i += 1
            continue
        if skip_toc:
            if line.strip() == "---":
                skip_toc = False
            i += 1
            continue

        # 表格
        if line.startswith("|"):
            block = []
            while i < n and lines[i].lstrip().startswith("|"):
                block.append(lines[i].strip())
                i += 1
            rows = []
            for bi, row in enumerate(block):
                if re.match(r"^\|[\s:|-]+\|$", row):   # 分隔行
                    continue
                # ⚠️ 单元格里的 `\|` 是转义过的竖线，不能当分隔符切开
                cells = [c.strip().replace("\\|", "|")
                         for c in re.split(r"(?<!\\)\|", row.strip("|"))]
                rows.append(cells)
            if rows:
                has_img = any("![" in c for row in rows for c in row)
                if has_img:
                    build_figure_row(doc, rows)
                else:
                    build_table(doc, rows)
                    gap = doc.add_paragraph()
                    set_para_format(gap, space_before=0, space_after=6, line_spacing=1.0)
            continue

        # 图片（独占一行）
        m = re.match(r"^!\[([^\]]*)\]\(([^)]+)\)$", line.strip())
        if m:
            img_path = DOCS / m.group(2)
            # ⚠️ 图注取下一行的 `**图 x-y ...**`（本文件的体例：图下一行是图注）
            caption = None
            if i + 1 < n:
                nxt = lines[i + 1].strip()
                if nxt.startswith("**图"):
                    caption = nxt.strip("*")
                    i += 1
            if img_path.exists():
                add_picture_block(doc, img_path, caption)
            i += 1
            continue

        # 单个加粗的图注行（图已单独处理，这里兜底）
        if re.match(r"^\*\*图\s*[\d-]+\s.*\*\*$", line.strip()):
            p = doc.add_paragraph()
            set_para_format(p, align=WD_ALIGN_PARAGRAPH.CENTER, space_before=0, space_after=10,
                            line_spacing=1.0)
            add_inline(p, line.strip(), size=SZ_CAPTION, color=RGBColor(0x40, 0x40, 0x40))
            i += 1
            continue

        # 标题
        m = re.match(r"^(#{1,4})\s+(.*)$", line)
        if m:
            level = len(m.group(1))
            text = m.group(2).strip()
            if level == 1 and not seen_title:
                seen_title = True
                p = doc.add_paragraph()
                set_para_format(p, align=WD_ALIGN_PARAGRAPH.CENTER, space_before=0,
                                space_after=18, line_spacing=1.3)
                add_inline(p, text, cn=FONT_HEAD_CN, en=FONT_EN, size=SZ_TITLE, base_bold=True)
                i += 1
                continue
            sizes = {1: SZ_H1, 2: SZ_H2, 3: SZ_H3, 4: SZ_H4}
            # ⚠️ eff = 实际排版层级：md 的首个 `#` 被封面吃掉，正文章可能是 `##`，
            #    用 --shift 把「正文最浅一级」抬回一级标题（决定字号、分页、书签）。
            eff = max(1, min(4, level - shift))
            p = doc.add_paragraph()
            set_para_format(
                p,
                align=WD_ALIGN_PARAGRAPH.CENTER if eff == 1 else WD_ALIGN_PARAGRAPH.LEFT,
                space_before=(18 if eff == 1 else 12 if eff == 2 else 8),
                space_after=(12 if eff == 1 else 6 if eff == 2 else 4),
                line_spacing=1.35 if eff == 1 else 1.4,
                keep_with_next=True,
            )
            if eff == 1:
                # 章标题另起一页。⚠️ 用「段前分页」而不是插分页空段落：
                #    上一屏排满时，空段落会自己掉到新页，正文前就多一张全白页（实测过）。
                p.paragraph_format.page_break_before = True
                first_h1_done = True
            add_inline(p, text, cn=FONT_HEAD_CN, en=FONT_EN, size=sizes[eff], base_bold=True)
            # 书签：目录的 PAGEREF 靠它定位。顺序必须与 toc_entries 一致
            # ⚠️ 只给**进目录的那两级**加书签；多给/少给都会让 PAGEREF 指空
            #    （实测渲染成 "Error: Reference source not found"）。
            if eff in (1, 2):
                bm_name = f"_Toc{bookmark_seq:04d}"
                bookmark_seq += 1
                start_el = OxmlElement("w:bookmarkStart")
                start_el.set(qn("w:id"), str(9000 + bookmark_seq))
                start_el.set(qn("w:name"), bm_name)
                p._p.insert(0, start_el)
                end_el = OxmlElement("w:bookmarkEnd")
                end_el.set(qn("w:id"), str(9000 + bookmark_seq))
                p._p.append(end_el)
            i += 1
            continue

        # 水平线
        if line.strip() == "---":
            i += 1
            continue

        # 引用块
        if line.startswith(">"):
            buf = []
            while i < n and lines[i].lstrip().startswith(">"):
                buf.append(lines[i].lstrip()[1:].strip())
                i += 1
            p = doc.add_paragraph()
            set_para_format(p, align=WD_ALIGN_PARAGRAPH.CENTER, space_before=10, space_after=10,
                            line_spacing=1.4)
            add_inline(p, " ".join(buf), cn=FONT_HEAD_CN, en=FONT_EN, size=SZ_BODY + 1,
                       base_bold=True)
            i += 1
            continue

        # 空行
        if line.strip() == "":
            i += 1
            continue

        # 无序列表（两级：`- ` 与 `  - `）
        m = re.match(r"^(\s*)-\s+(.*)$", line)
        if m:
            depth = 1 if len(m.group(1)) >= 2 else 0
            p = doc.add_paragraph(style="List Bullet")
            set_para_format(p, space_before=1, space_after=1, line_spacing=1.45)
            if depth:
                # 二级项目符号：靠左缩进表示从属，不换符号（换符号还得改 numbering.xml）
                p.paragraph_format.left_indent = Cm(1.5)
                p.paragraph_format.first_line_indent = Cm(-0.4)
            add_inline(p, m.group(2))
            i += 1
            continue

        # 有序列表
        m = re.match(r"^(\d+)\.\s+(.*)$", line)
        if m:
            p = doc.add_paragraph(style="List Number")
            set_para_format(p, space_before=1, space_after=1, line_spacing=1.45)
            add_inline(p, m.group(2))
            i += 1
            continue

        # 普通段落
        # ⚠️ 行首 `1\.` 是转义过的手写编号（docx2md 干的），这里还原成真正的「1. 」
        text = re.sub(r"^(\d+)\\\.", r"\1.", line.strip())
        p = doc.add_paragraph()
        set_para_format(p, first_indent_chars=2, space_before=2, space_after=2, line_spacing=1.45)
        add_inline(p, text)
        i += 1

    setup_furniture(doc, cover_title, args.header or cover_title)
    out.parent.mkdir(parents=True, exist_ok=True)
    doc.save(out)
    print(f"已生成：{out}")
    print(f"  段落数 {len(doc.paragraphs)}，表格数 {len(doc.tables)}，目录条目 {len(toc_entries)}")


if __name__ == "__main__":
    main()
