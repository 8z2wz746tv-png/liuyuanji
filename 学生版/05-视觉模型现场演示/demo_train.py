"""
视觉模型现场演示 —— 8 张训练 + 2 张验证，5 轮跑通。

用法（在本目录下）：
    python demo_train.py                  # 标完之后直接训
    python demo_train.py --restore        # 不想现场标，用原标注备份
    python demo_train.py --epochs 10      # 多看几轮 loss 下降

⚠️ 只有 10 张图，**只验证「标注 → 训练 → 出结果」这条流程通不通**。
   不要指望 mAP 有意义，正式模型要 4700 张（见 02-识别模型）。
"""

import argparse
import re
import shutil
import sys
from pathlib import Path

# 中文输出容错：双击运行时控制台可能是 GBK，不改会抛 UnicodeEncodeError
for s in (sys.stdout, sys.stderr):
    if (s.encoding or "").lower() not in ("utf-8", "utf8"):
        s.reconfigure(encoding="utf-8", errors="replace")

HERE = Path(__file__).resolve().parent
IMAGES, LABELS = HERE / "images", HERE / "labels"
BACKUP = HERE / "原标注备份" / "labels"
BASE_WEIGHT = HERE.parent / "weights" / "yolo11n.pt"
SPLITS = ("train", "val")
IMG_SUFFIX = (".jpg", ".jpeg", ".png")


def sync_labels(src: Path, *, move: bool = False) -> int:
    """把 src/{train,val} 里的 txt 拷（或挪）到 labels/ 下，返回条数。

    ⚠️ labelImg 忘了改保存目录时，txt 会存在图片旁边 —— move=True 把这种挪回来。
       所以「标完存错地方」和「标不完要恢复备份」是同一个动作的两个方向。
    """
    n = 0
    for split in SPLITS:
        if not (src / split).is_dir():
            continue
        (LABELS / split).mkdir(parents=True, exist_ok=True)
        for txt in (src / split).glob("*.txt"):
            if txt.name == "classes.txt":      # 类别表不是标注，别掺进来
                continue
            (shutil.move if move else shutil.copy2)(str(txt), str(LABELS / split / txt.name))
            n += 1
    return n


def count_labels(split: str) -> int:
    """数「有多少张图已经有同名标签」—— 按图数，classes.txt 之类不算。"""
    imgs = [p for p in (IMAGES / split).glob("*") if p.suffix.lower() in IMG_SUFFIX]
    return sum((LABELS / split / f"{p.stem}.txt").exists() for p in imgs)


def runtime_yaml() -> str:
    """把 data.yaml 的 path 换成绝对路径。

    ⚠️ ultralytics 按**当前工作目录**解析相对路径，从别的目录跑会报 images not found。
    ⚠️ 替换用 lambda 而不是直接给字符串：re.sub 会把替换串里的 `\05` 当反向引用，
       把路径中的 `\05-视觉模型现场演示` 整段吃掉。lambda 的返回值不再做转义解析。
    """
    text = (HERE / "data.yaml").read_text(encoding="utf-8")
    out = HERE / "_runtime_data.yaml"
    out.write_text(re.sub(r"^path:.*$", lambda _: f"path: {HERE}", text, flags=re.M), encoding="utf-8")
    return str(out)


def fail(msg: str) -> int:
    """出错时一句话说清怎么办，然后返回非零。"""
    print(msg)
    return 1


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--epochs", type=int, default=5, help="轮次，5 轮够看 loss 降")
    ap.add_argument("--imgsz", type=int, default=640, help="输入边长，跟正式训练一致")
    ap.add_argument("--batch", type=int, default=2, help="8 张图，batch 2 就够")
    ap.add_argument("--device", default="cpu", help="cpu 或 0（显卡号）；默认 cpu，各台机器行为一致")
    ap.add_argument("--restore", action="store_true", help="从原标注备份拷标签")
    a = ap.parse_args()

    # ① 标签就位：先挪错存的，再（可选）补备份
    if moved := sync_labels(IMAGES, move=True):
        print(f"[提示] 把 {moved} 个标签从图片目录挪到了 labels/")
    if a.restore:
        print(f"[提示] 从原标注备份恢复 {sync_labels(BACKUP)} 个标签")

    # ② 三道检查：有标签、装了库、有基座权重
    nt, nv = count_labels("train"), count_labels("val")
    print(f"标签数量：train {nt} 张 / val {nv} 张")
    if nt == 0:
        return fail("训练集一个标签都没有。先标注几张（见 README），或加 --restore。")
    try:
        from ultralytics import YOLO
    except ImportError:
        return fail("没装 ultralytics。先跑：03-通用\\环境\\一键装训练环境.bat")
    if not BASE_WEIGHT.exists():
        return fail(f"找不到基座权重：{BASE_WEIGHT}（应在 学生版\\weights\\yolo11n.pt）")

    # ③ 训练
    print(f"\n开始训练：{a.epochs} 轮 / {a.imgsz} / batch {a.batch} / device {a.device} / workers 0")
    print("⚠️ workers 必须是 0：Windows 开多进程会卡在 'Scanning' 不动。\n")
    YOLO(str(BASE_WEIGHT)).train(
        data=runtime_yaml(), epochs=a.epochs, imgsz=a.imgsz, batch=a.batch, device=a.device,
        workers=0, project=str(HERE / "runs"), name="demo", exist_ok=True, plots=True,
    )

    # ④ 指结果
    out = HERE / "runs" / "demo"
    print("\n训练结束。看这两样：")
    print(f"  {out / 'results.png'}      每轮 loss 曲线 —— 应该往下走")
    print(f"  {out / 'val_batch0_pred.jpg'}  模型在验证图上的预测框")
    print("⚠️ 10 张图训出来的模型不能用于识别，只证明流程通了。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
