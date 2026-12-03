# 真实照片测试素材

⚠️ **来源**：从项目前端素材 `src/static/seed/` 复制的 4 张，尺寸/来源各异
（480×640 与更大的、`004…` 与 `dis-IMG_…` 两种命名）。

**为什么放这里**：`exif.test.ts` 里的 JPEG 是**手工拼的段结构**，
SOS 之后只跟了 4 个随便写的字节。真相机的 JPEG 在那之后是
**真实的霍夫曼编码扫描数据** —— 里面会有 restart marker、
填充字节、以及**恰好在字节层面长得像段标记的熵编码数据**。

**朴素的分段解析器正是会在这上面翻车**（实测：注入"不认 SOS"的版本后，
在偏移 623 处报「不是段标记」，3/4 张失败）。

⚠️ **这 4 张本身没有 EXIF**（做素材时压过了）。所以它们验的是
**"剥离过程不弄坏真照片"**，不是"能剥掉 GPS"。
GPS 剥离由 `exif.test.ts` 的拼接样本覆盖，两者互补。

**谁在读这 4 张**：`backend/test/integration/exif-real-photos.test.ts`（逐张走一遍 `stripMetadata`）。
同级 `backend/test/fixtures/vision/` 那 3 张是病害分类的样本，由 `backend/test/integration/vision.test.ts` 读。
