# 02 · 生长期（物候）检测模型

拍一片林子，找出**果实在哪**、**处于哪个生长期**。会输出框 + 类别。

## 数据

```
数据/images/train/    4685 张      数据/labels/train/    对应标签
数据/images/val/       585 张      数据/labels/val/
数据/images/test/      587 张      数据/labels/test/
数据/data.yaml        ← 类别名与路径（已写好，别乱改）
```

标签是 YOLO 格式，一个图对应一个同名 `.txt`，每行：

```
类别  中心x  中心y  宽  高        ← 后四个都是 0~1 的比例，不是像素
```

⚠️ 类别顺序固定：`bud 花芽 → flower 花 → early-fruit 幼果 → mid-growth 中果 → ripe 成熟`。
   它必须跟项目的 `PHENOLOGY_CLASSES` 一致。

## 跑

```bash
cd 训练脚本
python train.py --epochs 3 --fraction 0.1   # 试水
python train.py                              # 正式：150 轮（跟线上同参，GPU 约 2 小时）
python evaluate.py                           # 在 test 上评 mAP50
```

## 结果怎么看

- `mAP50`：把"找得到"和"分得对"合起来的一个分数，0.9 以上算好；
- 训练完看 `训练结果/runs/detect/`：`results.png`、`val_batch*.jpg`（框画得对不对，一眼能看出）。

## 已知坑

- **同一天的连拍不能跨 train/test**：同一颗果连拍 10 张，8 张训练 2 张测试，
  模型会"记住"这颗果，准确率虚高。划分文件已经按连拍分组做好，别再手动乱分。
- 输入 640（脚本默认），跟服务端一致。
