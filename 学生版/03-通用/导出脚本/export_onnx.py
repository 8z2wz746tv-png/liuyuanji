"""
把训练好的 best.pt 导出成 ONNX（服务端与端上跑的就是这个格式）。

用法：
    python export_onnx.py --task cls --weight ../../01-分类模型/训练结果/runs/classify/weights/best.pt
    python export_onnx.py --task det --weight ../../02-识别模型/训练结果/runs/detect/weights/best.pt

    # 顺手直接放进项目里（要放两个目录就写两次 --copy-to）
    python export_onnx.py --task cls --weight <best.pt> \
        --copy-to ../../../榴园记-源代码/backend/models \
        --copy-to ../../../榴园记-源代码/src/static/models

⚠️ 输入尺寸必须跟项目一致：分类 320、检测 640（见 contracts/vision.ts）。
   导错尺寸不会报错，只会让识别结果整体偏掉。
"""
import argparse
import shutil
from pathlib import Path

from ultralytics import YOLO

SIZE = {'cls': 320, 'det': 640}

# ⚠️ 这两个名字必须跟 packages/contracts/src/vision.ts 里 VISION_MODELS 的
#    serverFile / assetFile 一模一样。后端是按名字去 backend/models/ 里找模型的
#    （backend/src/modules/vision/model/runtime.ts 的 fileOf），名字不对就是
#    "找不到模型：..."。改这里之前先看那份 contract。
#      cls = 近景病害分类（vision.ts 的 close 模式）
#      det = 整树生长期检测（vision.ts 的 tree 模式）
SERVER_FILE = {
    'cls': 'disease_cls_yolo11n.onnx',
    'det': 'phenology_yolo11n.onnx',
}


def delivery_dir(weight: Path) -> Path:
    """权重形如 <模型目录>/训练结果/runs/<run>/weights/best.pt 时，返回 <模型目录>/训练结果。

    ultralytics 只会把 onnx 放在 pt 旁边（weights/ 里），但交付物一直放在
    「训练结果/」这一层（跟那份历史 best.onnx 同层，学生一眼能看见）。
    层级对不上（有人把 pt 另存到别处）就退回 pt 所在目录，至少不会写丢。
    """
    parents = weight.parents          # [weights, <run>, runs, 训练结果, ...]
    return parents[3] if len(parents) > 3 else weight.parent


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--task', required=True, choices=['cls', 'det'])
    parser.add_argument('--weight', required=True, help='best.pt 的路径')
    parser.add_argument('--copy-to', action='append', default=[], metavar='DIR',
                        help='导出后再复制一份到这个目录，可写多次（如项目的 backend/models）')
    args = parser.parse_args()

    w = Path(args.weight).resolve()
    if not w.exists():
        raise SystemExit(f'找不到权重：{w}')

    model = YOLO(str(w))
    out = Path(model.export(
        format='onnx',
        imgsz=SIZE[args.task],
        # ⚠️ 下面四个必须跟线上导出时一致，否则服务端读到的输入/输出名字或形状会对不上
        simplify=True,
        dynamic=False,
        nms=False,
        half=False,
        batch=1,
        opset=12,
    )).resolve()

    # ultralytics 只会产出一个 best.onnx。复制成代码认得的名字 —— 这样学生
    # 不用手动改名，也就不会出现 "disease_cls_yolo11n(1).onnx" 这种事故。
    name = SERVER_FILE[args.task]
    dest = delivery_dir(w) / name
    if dest != out:
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(out, dest)

    print('\n导出完成')
    print(f'  ultralytics 原始产物：{out}')
    print(f'  交付用规范名        ：{dest}')
    print(f'  输入尺寸            ：{SIZE[args.task]}（跟 vision.ts 一致）')

    for d in args.copy_to:
        target_dir = Path(d).expanduser().resolve()
        if not target_dir.is_dir():
            print(f'  [跳过] 目录不存在：{target_dir}')
            continue
        shutil.copy2(dest, target_dir / name)
        print(f'  已复制到            ：{target_dir / name}')

    print('\n  文件名已经是代码引用的名字（vision.ts 的 serverFile），直接放进：')
    print('    backend/models/        服务端')
    print('    src/static/models/     端上兜底')
    print('  ⚠️ 替换后端模型后要重启后端：模型是懒加载并缓存的，只换文件不生效。')


if __name__ == '__main__':
    main()
