#!/usr/bin/env python3
"""把一份「结构规整」的 .docx 抽回 markdown，交给 md2docx.py 重排。

为什么要有这一步：外部给的 docx（微信里收到的、别的工具生成的）排版是死的——
目录页码写死、字体全靠 Times New Roman 顶中文、列表项之间夹空行。
要去掉这些只能重建文档，而重建的输入就是这份 markdown。

忠实性口径：
  · 只搬文字，不改一个字；段落顺序、表格行列顺序与原文一致
  · 空段落（原文用来撑行距的）丢掉；列表项之间不再插空行
  · 已有的静态目录 → 换成 `## 目录` + 条目块，让 md2docx 重新生成带页码域的目录
  · 标题后紧跟的那行正文 → 当封面副标题（`>` 行），交给 md2docx 排在封面
  · 正文里形如「1. 《…》」的**手写编号段落**转义成 `1\\. 《…》`，避免被当成有序列表
    （有序列表会被 Word 自动编号，第二组会接着第一组数下去）

用法：
    python3 docs/docx2md.py <输入.docx> <输出.md>
"""
from __future__ import annotations

import argparse
import re
from pathlib import Path

from docx import Document


def clean(text: str) -> str:
    """去掉换行与多余空白，避免一张表被拆成多行。"""
    return re.sub(r"\s*\n\s*", " ", text).strip()


def md_cell(text: str) -> str:
    """表格单元格：竖线必须转义，否则 markdown 表格列数就崩了。"""
    return clean(text).replace("|", r"\|")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("out")
    args = ap.parse_args()

    doc = Document(args.src)
    body = doc.element.body
    paras = list(doc.paragraphs)
    tables = list(doc.tables)

    out: list[str] = []
    pi = ti = 0
    after_title = False     # 标题之后、副标题还没取到
    subtitle_taken = False
    toc_entries: list[tuple[int, str]] = []   # (缩进层级 0/1, 标题)
    toc_block_at: int | None = None           # 目录块插在 out 的哪个位置

    for child in body.iterchildren():
        tag = child.tag.split("}")[-1]
        if tag == "p":
            p = paras[pi]
            pi += 1
            style = p.style.name
            text = p.text.strip()

            if style == "Title" and text:
                out.append(f"# {text}")
                after_title = True
                continue
            if style in ("toc 1", "toc 2") and text:
                if toc_block_at is None:
                    toc_block_at = len(out)
                    # 原文目录上方常常还有一行手写的「目录」标题，条目前置空行；
                    # 生成的新目录自带标题，这行留着就是重复的一行字
                    while out and out[-1] == "":
                        out.pop()
                        toc_block_at -= 1
                    if out and out[-1].strip() == "目录":
                        out.pop()
                        toc_block_at -= 1
                level = 0 if style == "toc 1" else 1
                label = re.sub(r"\s*\t\s*\d+\s*$", "", text).strip()
                toc_entries.append((level, label))
                continue
            if not text:
                continue
            if style in ("Heading 1", "Heading 2", "Heading 3", "Heading 4"):
                out.append("#" * (int(style[-1]) + 1) + f" {text}")
                after_title = False
            elif style in ("List Bullet", "List Paragraph"):
                out.append(f"- {text}")
                after_title = False
            elif style == "List Number":
                # 原文若真用了自动编号，这里还原不出序号，退回成普通段落供人工核
                out.append(text)
                after_title = False
            else:
                if after_title and not subtitle_taken:
                    # 封面副标题：原文紧跟标题的那一行
                    out.append(f"> {text}")
                    subtitle_taken = True
                    after_title = False
                    continue
                if re.match(r"^\d+\.\s", text):
                    text = re.sub(r"^(\d+)\.\s", r"\1\\. ", text)
                out.append(text)
        elif tag == "tbl":
            t = tables[ti]
            ti += 1
            rows = [[md_cell(c.text) for c in r.cells] for r in t.rows]
            rows = [r for r in rows if any(c for c in r)]
            if not rows:
                continue
            ncol = max(len(r) for r in rows)
            rows = [r + [""] * (ncol - len(r)) for r in rows]
            out.append("")
            out.append("| " + " | ".join(rows[0]) + " |")
            out.append("| " + " | ".join(["---"] * ncol) + " |")
            for r in rows[1:]:
                out.append("| " + " | ".join(r) + " |")
            out.append("")

    # 目录块就地插进去：原文的目录在标题之后、正文之前
    lines = out
    if toc_entries:
        at = toc_block_at if toc_block_at is not None else 2
        block = ["", "## 目录", ""]
        for level, label in toc_entries:
            if level == 0:
                block.append(f"- [{label}](#ch)")
            else:
                block.append(f"  - [{label}](#sec)")
        block += ["", "---", ""]
        lines = lines[:at] + block + lines[at:]

    # 连续空行压成一行
    cleaned: list[str] = []
    for ln in lines:
        if ln == "" and cleaned and cleaned[-1] == "":
            continue
        cleaned.append(ln)

    Path(args.out).write_text("\n".join(cleaned).rstrip() + "\n", encoding="utf-8")
    print(f"已抽出：{args.out}")
    print(f"  行数 {len(cleaned)}，表格 {ti} 张，目录条目 {len(toc_entries)} 条")


if __name__ == "__main__":
    main()
