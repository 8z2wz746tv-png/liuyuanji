"""
把训练好的 best.pt 导出成 ONNX（服务端与端上跑的就是这个格式）。

用法：
    python export_onnx.py --task cls --weight ../../01-分类模型/训练结果/runs/classify/weights/best.pt
    python export_onnx.py --task det --weight ../../02-识别模型/训练结果/runs/detect/weights/best.pt

⚠️ 输入尺寸必须跟项目一致：分类 320、检测 640（见 contracts/vision.ts）。
   导错尺寸不会报错，只会让识别结果整体偏掉。
"""
import argparse
from pathlib import Path

from ultralytics import YOLO

SIZE = {'cls': 320, 'det': 640}

parser = argparse.ArgumentParser()
parser.add_argument('--task', required=True, choices=['cls', 'det'])
parser.add_argument('--weight', required=True, help='best.pt 的路径')
args = parser.parse_args()

w = Path(args.weight).resolve()
if not w.exists():
    raise SystemExit(f'找不到权重：{w}')

model = YOLO(str(w))
out = model.export(
    format='onnx',
    imgsz=SIZE[args.task],
    # ⚠️ 下面四个必须跟线上导出时一致，否则服务端读到的输入/输出名字或形状会对不上
    simplify=True,
    dynamic=False,
    nms=False,
    half=False,
    batch=1,
    opset=12,
)
print(f'\n导出完成：{out}')
print('复制到项目的 backend/models/ 与 src/static/models/（文件名见 contracts/vision.ts）')
