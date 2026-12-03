# 01 · 病害分类模型

拍一颗果的特写，判断它**健康**还是**得了哪种病**。整图一个标签，不找位置。

## 数据

```
数据/train/              训练（学）
  Alternaria/      640 张   黑斑病
  Anthracnose/     936 张   炭疽病
  Bacterial_Blight/667 张   细菌性枯萎病
  Cercospora/      419 张   褐斑病
  Healthy/         970 张   健康果
数据/val/                验证（训练中观察，不参与学习）
数据/test/               测试（最后只评一次）
```

⚠️ **文件夹名就是类别名**。ultralytics 按字母序列出类别 → 这个顺序决定模型输出的第 0~4 位。
   它必须跟项目 `contracts/vision.ts` 里的 `DISEASE_CLASSES` 完全一致。

## 跑

```bash
cd 训练脚本
python train.py --epochs 3 --fraction 0.1   # 试水
python train.py                              # 正式：100 轮（跟线上同参，GPU 约 7 分钟）
python evaluate.py                           # 在 test 上评 top1
```

## 结果怎么看

- `top1`：猜中比例。5 类瞎猜是 20%，所以要**明显高于 20%** 才算学到了东西。
- 训练完看 `训练结果/runs/classify/`：`results.png` 是曲线，`confusion_matrix.png` 能看出
  哪两类最容易混（黑斑病 vs 褐斑病是常见的一对）。

## 已知坑

- 不开左右翻转（脚本里 `fliplr=0`）：病斑在果面上的位置有语义，翻了会让模型学错。
- 输入 320（脚本默认）：线上模型就是 320，改成 640 会跟服务端预处理对不上。
