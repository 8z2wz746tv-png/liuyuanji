#!/usr/bin/env python3
"""把 md2docx 生成的目录里 PAGEREF 域的**缓存页码**填成真实页码。

为什么要有这一步：目录的页码是域（`PAGEREF _TocNNNN`），域结果在生成时还没有——
不填的话，Word 未更新域之前目录上显示的是占位数字（我写的是 `0`）。
在别人的机器上打开时，多数人不会去右键"更新域"，所以这里预填一遍：
先渲染一次 PDF 拿到每个标题真正落在第几页，再把数字写回域结果。

口径：
  · 页码与页脚一致：PDF 第 1 页 = 第 1 页（封面），不另起编号
  · 目录页本身不参与定位（它自己也含全部标题文字），用点线引导符识别并跳过
  · 定位用「整行等于标题」：目录行是「标题……页码」，不会与整行相等

用法：
    python3 docs/docx_toc_pages.py docs/xxx.docx
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import tempfile
from pathlib import Path

from docx import Document
from docx.oxml.ns import qn
from pypdf import PdfReader

NODE = Path("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/"
            "primary-runtime/dependencies/node/bin/node")
CLI = Path("/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/"
           "dsh/node_modules/@deepseek-ai/libreoffice-kit/lib/cli.js")

DOT_LEADER = re.compile(r"\.{3,}\s*\d+\s*$")


def to_pdf(docx_path: Path, workdir: Path) -> Path:
    out = workdir / (docx_path.stem + ".pdf")
    proc = subprocess.run([str(NODE), str(CLI), "convert",
                           "--input", str(docx_path), "--output", str(out)],
                          capture_output=True, text=True, timeout=300)
    if not out.exists():
        raise SystemExit(f"PDF 转换失败：{proc.stdout}\n{proc.stderr}")
    return out


def page_texts(pdf: Path) -> list[str]:
    return [(p.extract_text() or "") for p in PdfReader(str(pdf)).pages]


def toc_field_paragraphs(doc):
    """[(段落, 书签名, 标题文字, 域缓存 w:t 元素)]，按文档顺序。"""
    found = []
    for p in doc.paragraphs:
        field_run = None
        for r in p.runs:
            if r._r.find(qn("w:fldChar")) is not None:
                field_run = r
                break
        if field_run is None:
            continue
        instr = field_run._r.find(qn("w:instrText"))
        if instr is None or "PAGEREF" not in (instr.text or ""):
            continue
        m = re.search(r"_Toc\d+", instr.text)
        if not m:
            continue
        # 标题文字：制表符之前的所有 run
        parts = []
        for r in p.runs:
            if r._r.find(qn("w:tab")) is not None:
                break
            parts.append(r.text)
        label = "".join(parts).strip()
        cached = field_run._r.find(qn("w:t"))
        found.append((p, m.group(0), label, cached))
    return found


def locate(labels: list[str], pages: list[str]) -> dict[str, int]:
    # 目录页：含「目　　录」标题，或整页有 4 行以上点线引导符
    toc_pages = set()
    for idx, text in enumerate(pages):
        lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
        if any("目　　录" in ln or "目录" == ln for ln in lines[:3]):
            toc_pages.add(idx)
        elif sum(1 for ln in lines if DOT_LEADER.search(ln)) >= 4:
            toc_pages.add(idx)
    # ⚠️ 标题文字与 PDF 抽出来的文字**长得不一样**，必须先归一才能比：
    #    · 全角空格「　」（章号与章名之间）抽文后变成半角；
    #    · ⚠️ 这类符号在标题里、抽文时空格位置还会变（行内实测 `3.9  ⚠️这台…`）；
    #    · **行内代码被渲染成等宽字体后，抽文会插空格甚至改字符**：
    #      `src/pages.json` → 「 / .src pages json 」、`FAILURE_COPY` → 「 _FAILURE COPY 」；
    #    · 长标题会折行，整行比对必然失败。
    #    所以口径是：**只保留文字本身**（字母/数字/汉字），标点空格代码符号全丢，
    #    再拿整页文本一起比 —— 折行就不再有影响。
    #    实测：整行比对漏 9/65，保留文字后漏 0/65。
    def norm(s: str) -> str:
        return "".join(ch for ch in s if ch.isalnum())

    hits: dict[str, int] = {}
    for label in labels:
        key = norm(label)
        if not key:
            continue
        for idx, text in enumerate(pages):
            if idx in toc_pages:
                continue
            # 整页拼成一串再比：标题折行、行序都不会影响命中
            if key in norm(text):
                hits[label] = idx + 1
                break
    return hits, sorted(p + 1 for p in toc_pages)


def fill_total_pages(doc, total: int) -> int:
    """页脚的 NUMPAGES 域缓存值也填成真实页数。

    域在 Word/WPS 排版时会自己算；但万一某个阅读器不刷新域，缓存里的
    「共 1 页」会让整份文档看着像坏的。PAGE 缓存保留 1（第 1 页 = 封面）。
    """
    fixed = 0
    for sec in doc.sections:
        for part in (sec.footer, sec.first_page_footer):
            for p in part.paragraphs:
                for r in p.runs:
                    instr = r._r.find(qn("w:instrText"))
                    if instr is None or "NUMPAGES" not in (instr.text or ""):
                        continue
                    cached = r._r.find(qn("w:t"))
                    if cached is not None:
                        cached.text = str(total)
                        fixed += 1
    return fixed


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("docx")
    ap.add_argument("--keep-pdf", action="store_true", help="保留用于比对的 PDF")
    args = ap.parse_args()

    path = Path(args.docx).resolve()
    doc = Document(str(path))
    fields = toc_field_paragraphs(doc)
    if not fields:
        raise SystemExit("没找到 PAGEREF 目录域，先跑 md2docx.py")

    with tempfile.TemporaryDirectory() as td:
        pdf = to_pdf(path, Path(td))
        pages = page_texts(pdf)
        labels = [label for _, _, label, _ in fields]
        hits, toc_pages = locate(labels, pages)
        print(f"渲染 {len(pages)} 页，目录页 {toc_pages}")
        miss = [l for l in labels if l not in hits]
        for _, bm, label, cached in fields:
            if label in hits and cached is not None:
                cached.text = str(hits[label])
        n_total = fill_total_pages(doc, len(pages))
        doc.save(str(path))
        print(f"已回填 {len(hits)}/{len(labels)} 条页码，{n_total} 处总页数缓存")
        if miss:
            print("⚠️ 没定位到（保持占位值）：")
            for l in miss:
                print("   ", l)
        if args.keep_pdf:
            keep = path.with_suffix(".pdf")
            keep.write_bytes(pdf.read_bytes())
            print(f"PDF 留存：{keep}")


if __name__ == "__main__":
    main()
