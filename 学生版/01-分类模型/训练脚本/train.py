"""
病害分类训练 —— 学生版（一个文件，能直接跑）

用法（在本目录下）：
    python train.py                 # 完整训练：100 轮，输入 320（跟线上那版同参）
    python train.py --epochs 3 --fraction 0.1    # 先试水：3 轮 + 只用 10% 数据（几分钟）

数据目录结构（ultralytics 的要求，不能改）：
    数据/train/Healthy/*.jpg
    数据/train/Alternaria/*.jpg  ...      每个类别一个文件夹
    数据/val/  同上（训练中用来观察，不参与学习）
    数据/test/ 同上（最后只评估一次，训练时不碰）

⚠️ 文件夹名就是类别名，**顺序即模型输出顺序**（字母序），
   跟后端解码的 `DISEASE_CLASSES` 必须一致，否则"黑斑病"会被说成"炭疽病"。
"""
import argparse
from pathlib import Path

from ultralytics import YOLO

HERE = Path(__file__).resolve().parent
DATA = HERE.parent / '数据'
BASE = HERE.parent / '基座模型' / 'yolo11n-cls.pt'

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--epochs', type=int, default=100, help='训练轮数（线上那版就是 100 轮）')
    parser.add_argument('--imgsz', type=int, default=320, help='输入边长（线上模型就是 320）')
    parser.add_argument('--fraction', type=float, default=1.0, help='用多少比例的数据（试水用 0.1）')
    parser.add_argument('--device', default='', help='留空自动；没有显卡可以写 cpu')
    args = parser.parse_args()

    model = YOLO(str(BASE))
    model.train(
        data=str(DATA),
        epochs=args.epochs,
        imgsz=args.imgsz,
        fraction=args.fraction,
        device=args.device or None,
        batch=64,
        # ⚠️ patience：验证指标连续这么多轮不涨就提前停，省时间。线上那版是 25
        patience=25,
        project=str(HERE.parent / '训练结果' / 'runs'),
        name='classify',
        exist_ok=True,
        # ⚠️ 不开增强翻转：病害斑点在果面上的位置有语义，左右翻会让模型学错
        fliplr=0.0,
        verbose=True,
    )
    print('\n训练完成。最好的权重在：', HERE.parent / '训练结果' / 'runs' / 'classify' / 'weights' / 'best.pt')


# ⚠️ 这层守卫在 Windows 上是**必须**的，不是风格问题：
#    ultralytics 会用 spawn 起数据加载子进程，子进程要重新 import 本模块。
#    没有守卫的话，子进程会把整个训练再跑一遍，报
#    "An attempt has been made to start a new process before the current process
#     has finished its bootstrapping phase"，而且先卡几分钟才吐这句。
#    Linux/macOS 用 fork，不重新 import，所以这个坑只在 Windows 冒出来。
if __name__ == '__main__':
    main()
