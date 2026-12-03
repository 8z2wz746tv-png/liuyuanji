# labelImg 标注工具（学生版）

给石榴数据集画 YOLO 检测框用的桌面工具。**整个目录可以直接拷给别人，双击一个 bat 就能装好。**

---

## 一、给别人装（三步）

1. 把 `04-标注工具` 拷过去。**只需要这 5 样**：`wheels/`、`install.py`、`安装标注工具.bat`、`classes.txt`、`README.md`（约 60MB）
   —— `.venv/` 和 `bin/` 是安装时才生成的，跟本机路径绑定，不用带，脚本会自己重装
2. 双击 **`安装标注工具.bat`**
3. 看到「装好了」即可

装完在**新开的** cmd / PowerShell 里：

```
labelImg                    打开空窗口，进去点「打开目录」
labelImg "D:\某文件夹"        直接打开那个文件夹
```

### 前提

需要 Python 3.8 以上，**推荐 3.10**（`wheels/` 里的二进制包是 cp310 的）。

- 如果对方已经跑过 `03-通用/环境/一键装训练环境.bat`，直接用那套 3.10，什么都不用管
- 如果没有 Python，脚本会提示，先装训练环境再来
- Python 版本不是 3.10 时，脚本会自动改走清华镜像在线安装（需要网络）

---

## 二、类别表

`classes.txt` 就是类别定义，**顺序即编号**，不能调：

```
0  bud            现蕾
1  flower         开花
2  early-fruit    幼果
3  mid-growth     膨大
4  ripe           成熟
```

这个顺序必须和 `packages/contracts/src/vision.ts` 里的 `PHENOLOGY_CLASS_EN` 完全一致。
调换了不会报错，只会把「膨大」标成「成熟」，白训一轮。

安装时这份表会被复制到 labelImg 默认的类别表位置，所以**裸敲 `labelImg` 就自带这 5 个类别**，不用每次手输。

---

## 三、默认导出 YOLO 格式

labelImg 原版默认导出 PascalVOC XML，训练管线读不了。安装脚本预置了设置，打开就是 **YOLO txt**。

如果哪天被改回去了，点左边工具栏那个 `PascalVOC` 按钮切换到 `YOLO` 即可，设置会自动记住。

---

## 四、为什么装得这么麻烦（三个坑）

这个安装脚本不是多余的一步，它绕开了三个必然踩的坑：

| 坑 | 表现 | 脚本怎么处理 |
|---|---|---|
| **中文路径** | 双击 `labelImg.exe` 报 `failed to create process.` | 不用官方 exe，改用 `bin\labelImg.cmd` 引相对路径 |
| **Qt 插件找不到** | 一启动就闪退，报 `Could not find the Qt platform plugin` | 写 `sitecustomize.py` 自动设插件路径 |
| **格式是 XML** | 标完了训练读不到 | 预写设置文件，默认 YOLO |
| **拉框就闪退** | 按下 `W` 拉框，**松手那一瞬间窗口消失**，没有任何报错 | 打 `canvas.py` 补丁，把 float 坐标转 int（见下） |

最后一条值得单说。labelImg 1.8.6 画十字准线时把 `QPointF` 的 float 坐标直接交给
`QPainter.drawLine(int, ...)`。新版 PyQt5（5.15.6 起）不再做隐式类型转换，
于是 `paintEvent` 里抛 `TypeError`；PyQt 看到槽函数抛异常就 `qFatal` 终止进程
——退出码 `0xC0000409`，崩溃模块 `Qt5Core.dll`，**一句提示都不给**。

`install.py` 的第 4 步会自动把 `libs/canvas.py` 里三处坐标包上 `int()`，幂等，重复跑没事。

第一条值得解释一下：`labelImg.exe` 启动时要读脚本第一行的解释器路径，它按 GBK 解码，
而 Python 要求那个文件是 UTF-8。路径里只要有中文，这两个要求就互斥，永远起不来。
所以这里彻底不用那个 exe。

---

## 五、目录说明

```
04-标注工具/
├─ 安装标注工具.bat     ← 双击这个（纯 ASCII，中文提示在 install.py 里）
├─ install.py           ← 安装逻辑：建环境、装包、修三个坑、自检
├─ classes.txt          ← 类别表（顺序即编号）
├─ wheels/              ← 离线安装包，约 59MB，没网也能装
├─ bin/
│  └─ labelImg.cmd      ← 启动器（安装后生成，已在 PATH 里）
└─ .venv/               ← 独立 Python 环境（安装后生成，约 174MB）
```

`.venv` 是**路径绑定**的：拷到别的电脑不能用，必须重新跑一遍 `安装标注工具.bat`。
脚本会自己识别失效的旧环境并重建，不用手动删。

---

## 六、常见问题

**敲 `labelImg` 提示不是内部或外部命令**
PATH 改动只对新开的终端生效，把当前窗口关掉重开。
还不行就直接跑 `bin\labelImg.cmd`。

**在 Git Bash 里敲 labelImg 没反应**
Git Bash 不认 Windows 的 `.cmd`，用 `cmd //c labelImg` 或干脆开 cmd。
PowerShell 和 cmd 都正常。

**窗口一闪就没了**
说明启动失败。在 cmd 里手动运行 `bin\labelImg.cmd`，能看到具体报错。

**按下 W 画框，一松手窗口就消失**
是 PyQt5 与 labelImg 1.8.6 的兼容 bug，安装脚本本应自动修掉。还出现说明补丁没打上：
重跑一次 `安装标注工具.bat`，第 4 步会打印「修了 3 处坐标类型」。
手动检查：`\.venv\Lib\site-packages\libs\canvas.py` 第 526/530/531 行附近，坐标外面应该有 `int(...)`。

**画了框、按了 Ctrl+S，但没生成 txt**
先看弹出标签窗口时**有没有真的选中类别**。那个窗口上面的输入框默认是空的，
直接点 `OK` 等于没给标签，框会画出来但不会写文件。
点列表里的类别（或双击）再确定。

**标完的 txt 在哪**
默认和图片同目录（YOLO 惯例）。数据集如果是 `images/` + `labels/` 分开的，
要在菜单里改保存目录，或标完把 txt 挪进 `labels/`。

**快捷键**
`W` 画框 · `D` 下一张 · `A` 上一张 · `Ctrl+S` 保存 · `Ctrl+滚轮` 缩放
