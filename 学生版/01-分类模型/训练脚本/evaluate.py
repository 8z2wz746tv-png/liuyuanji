"""
病害分类评估 —— 学生版

用法：
    python evaluate.py              # 在 数据/test 上评（训练时没碰过的那批）
    python evaluate.py --split val  # 在验证集上评
"""
import argparse
from pathlib import Path

from ultralytics import YOLO

HERE = Path(__file__).resolve().parent
WEIGHT = HERE.parent / '训练结果' / 'runs' / 'classify' / 'weights' / 'best.pt'

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--split', default='test', choices=['val', 'test'])
    args = parser.parse_args()

    if not WEIGHT.exists():
        raise SystemExit(f'还没训练过：找不到 {WEIGHT}\n先跑 train.py（建议先 --epochs 3 --fraction 0.1 试水）')
    model = YOLO(str(WEIGHT))
    m = model.val(data=str(HERE.parent / '数据'), split=args.split, imgsz=320)
    print(f'\n[{args.split}] top1 准确率：{m.top1:.4f}   top5：{m.top5:.4f}')


# ⚠️ Windows 上必须有这层守卫（validation 同样用 spawn 起子进程），
#    否则报 "An attempt has been made to start a new process before the current
#    process has finished its bootstrapping phase"。Linux/macOS 不触发。
if __name__ == '__main__':
    main()
