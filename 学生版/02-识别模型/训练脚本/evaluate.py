"""
生长期检测评估-看 mAP50）

用法：
    python evaluate.py              # 在 test 上评
    python evaluate.py --split val
"""
import argparse
from pathlib import Path

from ultralytics import YOLO

HERE = Path(__file__).resolve().parent

def runtime_data_yaml() -> str:
    """生成一份 `path` 为绝对路径的 data.yaml，返回它的路径。

    ⚠️ ultralytics 对 data.yaml 里**相对的** `path` 是按当前工作目录解析的（实测）：
       学生如果在别的目录下跑 `python 训练脚本/train.py`，就会报
       "images not found: .../训练脚本/images/val"。这里把绝对路径写死，
       从哪个目录跑都正确，学生不用记"必须先 cd 到哪"。
    """
    root = HERE.parent / '数据'
    src = (root / 'data.yaml').read_text(encoding='utf-8')
    lines = []
    for line in src.splitlines():
        if line.strip().startswith('path:'):
            lines.append(f'path: {root}')
        else:
            lines.append(line)
    out = root / '_runtime_data.yaml'
    out.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    return str(out)


WEIGHT = HERE.parent / '训练结果' / 'runs' / 'detect' / 'weights' / 'best.pt'

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--split', default='test', choices=['val', 'test'])
    args = parser.parse_args()

    if not WEIGHT.exists():
        raise SystemExit(f'还没训练过：找不到 {WEIGHT}\n先跑 train.py（建议先 --epochs 3 --fraction 0.1 试水）')
    model = YOLO(str(WEIGHT))
    m = model.val(data=runtime_data_yaml(), split=args.split, imgsz=640)
    print(f'\n[{args.split}] mAP50：{m.box.map50:.4f}   mAP50-95：{m.box.map:.4f}')


# ⚠️ Windows 上必须有这层守卫（validation 同样用 spawn 起子进程），
#    否则报 "An attempt has been made to start a new process before the current
#    process has finished its bootstrapping phase"。Linux/macOS 不触发。
if __name__ == '__main__':
    main()
