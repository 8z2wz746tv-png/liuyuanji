"""
生长期（物候）检测训练 —— （一个文件，能直接跑）

用法（在本目录下）：
    python train.py                 # 完整训练：150 轮，输入 640（跟线上那版同参）
    python train.py --epochs 3 --fraction 0.1    # 先试水：3 轮 + 只用 10% 数据

数据目录结构（YOLO 标准格式）：
    数据/images/train/*.jpg     数据/labels/train/*.txt
    数据/images/val/*.jpg       数据/labels/val/*.txt
    数据/images/test/*.jpg      数据/labels/test/*.txt
    数据/data.yaml              ← 类别名和路径都在这个文件里（已经写好了）

⚠️ 标签是 YOLO 格式：每行 `类别 中心x 中心y 宽 高`，坐标都是 0~1 的比例。
⚠️ 类别顺序必须是 bud / flower / early-fruit / mid-growth / ripe，
   跟后端解码的 `PHENOLOGY_CLASSES` 一致。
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


BASE = HERE.parent / '基座模型' / 'yolo11n.pt'

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--epochs', type=int, default=150, help='训练轮数（线上那版就是 150 轮）')
    parser.add_argument('--imgsz', type=int, default=640, help='输入边长（线上模型就是 640）')
    parser.add_argument('--fraction', type=float, default=1.0, help='用多少比例的数据（试水用 0.1）')
    parser.add_argument('--device', default='', help='留空自动；没有显卡可以写 cpu')
    args = parser.parse_args()

    model = YOLO(str(BASE))
    model.train(
        data=runtime_data_yaml(),
        epochs=args.epochs,
        imgsz=args.imgsz,
        fraction=args.fraction,
        device=args.device or None,
        batch=16,
        # ⚠️ patience：连续 30 轮验证指标不涨就提前停。线上那版就是 30
        patience=30,
        project=str(HERE.parent / '训练结果' / 'runs'),
        name='detect',
        exist_ok=True,
        verbose=True,
    )
    print('\n训练完成。最好的权重在：', HERE.parent / '训练结果' / 'runs' / 'detect' / 'weights' / 'best.pt')


# ⚠️ Windows 上必须有这层守卫：ultralytics 用 spawn 起数据加载子进程，
#    子进程会重新 import 本模块，没有守卫就会把训练再跑一遍并报
#    "An attempt has been made to start a new process before the current process
#     has finished its bootstrapping phase"。Linux/macOS 用 fork，不触发。
if __name__ == '__main__':
    main()
