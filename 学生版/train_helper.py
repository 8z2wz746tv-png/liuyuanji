"""
榴园记 · 学生版训练助手 —— 交互式菜单（一个文件，双击 `训练助手.bat` 就能用）

为什么逻辑写在 .py 而不是 .bat：
    .bat 没法在开发机上被真实执行验证，一旦有坑（%errorlevel% 在 if 块里
    取到旧值、choice 误判、中文乱码）只有到学生手里才暴露。所以 .bat 只留
    5 行"找到 .venv 的 python 然后启动本文件"，其余全在这里，能跑、能测。

用法：
    python 训练助手.py            # 交互菜单
    python 训练助手.py --check    # 非交互自检（环境 + 数据 + 已有结果），可脚本化
    python 训练助手.py --run cls --smoke     # 非交互直接开跑，方便批处理/CI

它做的事只是"拼好命令 + 实时转发日志 + 事后读指标"，训练本身仍由
各目录下的 train.py / evaluate.py 完成 —— 学生看到的参数和手动敲命令行完全一致，
不会出现"助手能跑、命令行不能跑"的两套逻辑。
"""
from __future__ import annotations

import argparse
import csv
import os
import subprocess
import sys
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent          # 学生版/
VENV = ROOT / '.venv'

# 两个任务的全部差异都收在这张表里，加第三个任务只改这里
TASKS = {
    'cls': {
        'label': '分类模型（病害）',
        'dir': ROOT / '01-分类模型',
        'crop': '一颗果的特写 → 健康 / 哪种病',
        'epochs': 100, 'imgsz': 320,
        'smoke': 3,          # 试水轮数
        'run_name': 'classify',
        'metric_col': 'metrics/accuracy_top1',
        'metric_label': 'top1 准确率',
        # ⚠️ 必须跟 03-通用/导出脚本/export_onnx.py 的 SERVER_FILE、
        #    以及项目 packages/contracts/src/vision.ts 的 serverFile 三处一致
        'server_file': 'disease_cls_yolo11n.onnx',
    },
    'det': {
        'label': '检测模型（生长期）',
        'dir': ROOT / '02-识别模型',
        'crop': '一片林子 → 果在哪 / 哪个生长期',
        'epochs': 150, 'imgsz': 640,
        # ⚠️ 检测只给 1 轮：本机实测 1 轮 10% 数据就要 14 分钟，其中训练只占
        #    5 分钟 —— 剩下是扫描 4705 张图 + 在 697 张验证集上跑两遍。
        #    轮数写 3 会让"试水"变成 40 分钟，学生会以为卡住。
        'smoke': 1,
        'run_name': 'detect',
        'metric_col': 'metrics/mAP50(B)',
        'metric_label': 'mAP50',
        # 同上：export_onnx.py 的 SERVER_FILE / vision.ts 的 serverFile
        'server_file': 'phenology_yolo11n.onnx',
    },
}

SMOKE_FRACTION = 0.1


# ---------------------------------------------------------------- 基础工具

def venv_python() -> Path:
    """返回 .venv 里的解释器路径（跨平台）。"""
    win = VENV / 'Scripts' / 'python.exe'
    return win if os.name == 'nt' else VENV / 'bin' / 'python'


def child_env() -> dict:
    """给子进程的环境。

    ⚠️ 两个坑都在这里处理：
    1. 代理 —— 实验室/公司的 http_proxy 会让 ultralytics 连 GitHub 时卡住，
       本机实测代理会把 CONNECT 打成 502，清掉更省事。
    2. 编码 —— 不设 utf-8 的话，子进程里的中文日志在 GBK 控制台会抛
       UnicodeEncodeError，看着像训练崩了，其实只是打印崩了。
    """
    env = os.environ.copy()
    for k in ('http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY'):
        env.pop(k, None)
    env['PYTHONIOENCODING'] = 'utf-8'
    env['PYTHONUTF8'] = '1'
    return env


def run_task(cwd: Path, script_rel: str, extra: list[str],
             extra_env: dict | None = None) -> int:
    """在 cwd 下跑 script_rel（相对 cwd 的脚本路径），日志实时转发。返回退出码。

    script_rel 用相对路径而不是文件名：训练脚本在 `<模型目录>/训练脚本/`，
    导出脚本在 `03-通用/导出脚本/`，两者不同层，写死一层就得为导出特判。
    """
    target = cwd / script_rel
    if not target.exists():
        print(f'  [X] 找不到脚本：{target}')
        return 1
    # ⚠️ 下面 cwd 设成 target.parent（脚本所在目录），所以 cmd 里只能给**文件名**。
    #    给 script_rel 会变成 "导出脚本/导出脚本/export_onnx.py"（实测踩过）。
    cmd = [str(venv_python()), target.name] + extra
    print(f'\n  > cd {target.parent}')
    print(f'  > {" ".join(cmd)}\n')
    print('  ' + '-' * 62)

    # 用 Popen 逐行转发而不是 subprocess.run：ultralytics 一跑几十分钟，
    # 缓冲到结束才吐日志的话，学生会以为程序卡死。
    env = child_env()
    if extra_env:
        env.update(extra_env)
    proc = subprocess.Popen(
        cmd, cwd=str(target.parent),
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, encoding='utf-8', errors='replace',
        bufsize=1, env=env,
    )
    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            # ultralytics 的进度条用 \r 刷新，整行转发会在控制台刷成瀑布，
            # 只留最后一段（也就是进度条当前状态）
            if '\r' in line:
                line = line.split('\r')[-1]
            line = line.rstrip('\n')
            if line.strip():
                print('  ' + line, flush=True)
    except KeyboardInterrupt:
        print('\n  已中断，正在结束训练进程…')
        # ⚠️ Windows 上 proc.terminate() 只杀这一个进程，ultralytics 起的 8 个
        #    dataloader worker 会变成孤儿继续占显存（实测：之后再训练直接显存不足）。
        #    taskkill /T 是按进程树杀，把孙进程一起带走。
        if os.name == 'nt':
            subprocess.run(['taskkill', '/F', '/T', '/PID', str(proc.pid)],
                           capture_output=True)
        else:
            proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
        return 130
    return proc.wait()


def read_last_metrics(task_key: str) -> dict | None:
    """从 results.csv 读最后一行的关键指标。没训练过返回 None。"""
    spec = TASKS[task_key]
    csv_path = spec['dir'] / '训练结果' / 'runs' / spec['run_name'] / 'results.csv'
    if not csv_path.exists():
        return None
    try:
        with csv_path.open(newline='', encoding='utf-8') as f:
            rows = list(csv.DictReader(f))
    except OSError:
        return None
    if not rows:
        return None
    last = {k.strip(): v for k, v in rows[-1].items() if k}
    out = {'epochs': last.get('epoch', '?'), 'rows': len(rows)}
    # 不同 ultralytics 版本列名大小写不同（mAP50(B) / mAP50），两种都试
    for key in (spec['metric_col'], spec['metric_col'].replace('(B)', ''), spec['metric_col'].lower()):
        if key in last:
            try:
                out['metric'] = float(last[key])
                break
            except ValueError:
                pass
    return out


def best_weight(task_key: str) -> Path:
    spec = TASKS[task_key]
    return spec['dir'] / '训练结果' / 'runs' / spec['run_name'] / 'weights' / 'best.pt'


def count_files(d: Path, pat: str = '*') -> int:
    return sum(1 for _ in d.glob(pat)) if d.is_dir() else 0


# ---------------------------------------------------------------- 自检

def env_info() -> dict:
    """跑一个子进程读环境版本。不 import torch —— 本脚本要在没装 torch 时也能开。"""
    code = (
        'import json,sys;'
        'i={"py":sys.version.split()[0],"torch":None,"cuda":False,"gpu":None,"ultra":None};'
        '\ntry:\n import torch;i["torch"]=torch.__version__;i["cuda"]=torch.cuda.is_available();'
        'i["gpu"]=torch.cuda.get_device_name(0) if i["cuda"] else None\nexcept Exception:pass\n'
        'try:\n import ultralytics;i["ultra"]=ultralytics.__version__\nexcept Exception:pass\n'
        'print(json.dumps(i))'
    )
    try:
        r = subprocess.run([str(venv_python()), '-c', code], capture_output=True,
                           text=True, encoding='utf-8', errors='replace', timeout=120,
                           env=child_env())
        import json
        return json.loads(r.stdout.strip().splitlines()[-1])
    except Exception as e:                                    # noqa: BLE001
        return {'error': str(e)}


def data_stats(task_key: str) -> str:
    d = TASKS[task_key]['dir'] / '数据'
    if task_key == 'cls':
        parts = []
        for split in ('train', 'val', 'test'):
            n = sum(count_files(p, '*.jpg') for p in (d / split).glob('*') if p.is_dir())
            parts.append(f'{split} {n}')
        classes = len([p for p in (d / 'train').glob('*') if p.is_dir()])
        return f'{classes} 类 · ' + ' / '.join(parts) if classes else '数据目录为空'
    parts = []
    for split in ('train', 'val', 'test'):
        parts.append(f'{split} {count_files(d / "images" / split, "*.jpg")}')
    return ' / '.join(parts)


def check(verbose: bool = True) -> bool:
    """环境 + 数据 + 已有结果。返回是否全部就绪。"""
    ok = True
    info = env_info()
    if verbose:
        print('\n  ── 环境 ' + '─' * 52)
    if not venv_python().exists():
        if verbose:
            print('  [X] 没有 .venv —— 先跑 03-通用/环境/一键装训练环境.bat')
        return False
    if info.get('error'):
        if verbose:
            print(f'  [X] 读不出环境信息：{info["error"]}')
        return False
    gpu = f'{info["gpu"]}（CUDA 可用）' if info['cuda'] else '无（会用 CPU，很慢）'
    if verbose:
        print(f'  python {info["py"]}  |  torch {info["torch"]}  |  ultralytics {info["ultra"]}')
        print(f'  显卡：{gpu}')
    if not info.get('torch') or not info.get('ultra'):
        ok = False
        if verbose:
            print('  [X] torch 或 ultralytics 没装上，重跑一键装训练环境.bat')

    if verbose:
        print('\n  ── 数据 ' + '─' * 52)
    for key, spec in TASKS.items():
        stats = data_stats(key)
        base = spec['dir'] / '基座模型'
        base_file = next(base.glob('*.pt'), None) if base.is_dir() else None
        flag = '[OK]'
        if not base_file:
            flag, ok = '[X] 缺基座模型', False
        elif stats == '数据目录为空':
            flag, ok = '[X] 缺数据', False
        if verbose:
            print(f'  {flag} {spec["label"]}：{stats}')
            if base_file:
                print(f'        基座 {base_file.name}')

    # 离线权重：缺了 ultralytics 的 AMP 自检会去 GitHub 下 yolo11n.pt，
    # 在断网/被墙的机器上表现成"卡住 5 分钟"，学生以为死机
    wdir = ROOT / 'weights'
    if verbose:
        print('\n  ── 离线权重 ' + '─' * 48)
    if (wdir / 'yolo11n.pt').exists():
        if verbose:
            print(f'  [OK] {wdir / "yolo11n.pt"}')
    else:
        if verbose:
            print('  [!] 没有 学生版/weights/yolo11n.pt，首次训练前会卡在联网下载')
            print('      修法：重跑 03-通用/环境/一键装训练环境.bat 的第 5 步')

    if verbose:
        print('\n  ── 已有训练结果 ' + '─' * 46)
        for key, spec in TASKS.items():
            m = read_last_metrics(key)
            w = best_weight(key)
            if m is None:
                print(f'  [--] {spec["label"]}：还没训练过')
            else:
                metric = f'{m.get("metric", float("nan")):.4f}' if 'metric' in m else '?'
                print(f'  [OK] {spec["label"]}：{m["rows"]} 轮记录 · '
                      f'{spec["metric_label"]} {metric} · 权重 {"有" if w.exists() else "缺"}')
        print()
    return ok


# ---------------------------------------------------------------- 动作

def do_train(task_key: str, epochs: int, fraction: float, imgsz: int | None,
             device: str = '') -> None:
    spec = TASKS[task_key]
    args = ['--epochs', str(epochs)]
    if fraction < 1.0:
        args += ['--fraction', str(fraction)]
    if imgsz and imgsz != spec['imgsz']:
        args += ['--imgsz', str(imgsz)]
    if device:
        args += ['--device', device]
    if not best_weight(task_key).exists():
        print(f'\n  {spec["label"]}：这是第一次训练，会先花几十秒扫描数据，属正常。')
    code = run_task(spec['dir'], '训练脚本/train.py', args)
    print('  ' + '-' * 62)
    if code != 0:
        print(f'  [X] 训练退出码 {code}，日志见上面。')
        return
    m = read_last_metrics(task_key)
    print(f'\n  [OK] 训练完成。最好权重：{best_weight(task_key)}')
    if m and 'metric' in m:
        print(f'       共 {m["rows"]} 轮 · {spec["metric_label"]} {m["metric"]:.4f}')
    if fraction < 1.0:
        print('  [!] 这次只用了部分数据、轮数也少，指标仅供"流程跑通"参考，不是交付结果。')


def do_eval(task_key: str, split: str = 'test') -> None:
    spec = TASKS[task_key]
    if not best_weight(task_key).exists():
        print(f'\n  [X] {spec["label"]} 还没训练过，找不到 {best_weight(task_key)}')
        print('      先做一次训练（试水也行）。')
        return
    code = run_task(spec['dir'], '训练脚本/evaluate.py', ['--split', split])
    print('  ' + '-' * 62)
    print('  [OK] 评估结束。' if code == 0 else f'  [X] 评估退出码 {code}')


def do_export() -> None:
    """两个模型都导出 ONNX。缺权重的跳过，不中断另一个。"""
    done = []
    for key in ('cls', 'det'):
        spec = TASKS[key]
        w = best_weight(key)
        if not w.exists():
            print(f'\n  [--] {spec["label"]}：没有 best.pt，跳过')
            continue
        print(f'\n  ── 导出 {spec["label"]} ' + '─' * 40)
        # YOLO_AUTOINSTALL=false：ultralytics 在导出前会检查 onnxslim /
        # onnxruntime(-gpu)，缺了就直接联网 pip install。国内网络下那一步能卡
        # 好几分钟，看着像导出死掉（实测）。关掉自动装，让它立刻抛
        # ModuleNotFoundError，我们至少能给一句人话。
        code = run_task(ROOT / '03-通用', '导出脚本/export_onnx.py',
                        ['--task', key, '--weight', str(w)],
                        extra_env={'YOLO_AUTOINSTALL': 'false'})
        if code != 0:
            print(f'  [X] {spec["label"]} 导出失败')
            print('      报错若是 ModuleNotFoundError: onnxslim / onnxruntime，')
            print('      说明导出依赖没装齐 —— 跑一次 03-通用/环境/一键装训练环境.bat。')
            continue
        # export_onnx.py 会把 ultralytics 产出的 best.onnx 复制成
        # 训练结果/<server_file>，文件名跟后端代码引用的一致，复制过去就能用。
        onnx = spec['dir'] / '训练结果' / spec['server_file']
        if onnx.exists():
            done.append(onnx)
        else:
            # 兜底：万一脚本被改过/路径对不上，也别报"成功但其实没找到"
            done.extend(list((spec['dir'] / '训练结果').rglob('*.onnx')))
    if done:
        print('\n  [OK] 导出完成。名字已经是代码引用的名字，复制这两个就行：')
        for p in dict.fromkeys(done):
            print(f'       {p}')
        print('       → backend/models/（服务端）· src/static/models/（端上兜底）')
        print('  ⚠️ 换完要重启后端：模型懒加载并有缓存，只换文件不生效。')
        print('       文件名与输入尺寸见 packages/contracts/src/vision.ts')
    print()


def list_results() -> None:
    print()
    for key, spec in TASKS.items():
        m = read_last_metrics(key)
        print(f'  {spec["label"]}')
        if m is None:
            print('    还没训练过\n')
            continue
        metric = f'{m["metric"]:.4f}' if 'metric' in m else '—'
        print(f'    轮数 {m["rows"]} · {spec["metric_label"]} {metric}')
        print(f'    权重 {best_weight(key)}')
        onnx = spec['dir'] / '训练结果' / spec['server_file']
        state = '已导出' if onnx.exists() else '还没导出（菜单 8）'
        print(f'    交付 {spec["server_file"]}：{state}')
        print(f'    曲线 训练结果/runs/{spec["run_name"]}/（results.png、confusion_matrix.png）\n')


# ---------------------------------------------------------------- 菜单

def ask(prompt: str, default: str = '') -> str:
    hint = f'（默认 {default}）' if default else ''
    try:
        v = input(f'  {prompt}{hint}：').strip()
    except (EOFError, KeyboardInterrupt):
        print()
        return default
    return v or default


def disp_width(s: str) -> int:
    """字符串在终端里占几列。中文/全角占 2 列。

    ⚠️ 不能用 len() 对齐：'分类模型' 有 4 个字符但显示 8 列，用 f'{s:<16}'
       补出来的菜单在中文里是全歪的（实测），看着像没做完的半成品。
    """
    return sum(2 if unicodedata.east_asian_width(c) in 'WF' else 1 for c in s)


def pad(s: str, width: int) -> str:
    return s + ' ' * max(0, width - disp_width(s))


def ask_train_params(task_key: str) -> None:
    spec = TASKS[task_key]
    print(f'\n  自定义「{spec["label"]}」训练参数（回车用括号里的默认值）')
    e = ask(f'轮数 (1~1000)', str(TASKS[task_key]['smoke']))
    f = ask('用多少比例的数据 0~1 (1 = 全量)', str(SMOKE_FRACTION))
    z = ask(f'输入边长 (线上同参是 {spec["imgsz"]})', str(spec['imgsz']))
    d = ask('设备 (留空自动；cpu = 强制 CPU)', '')
    try:
        epochs, fraction, imgsz = int(e), float(f), int(z)
    except ValueError:
        print('  [X] 参数得是数字')
        return
    if not 0 < fraction <= 1:
        print('  [X] 比例要在 0~1 之间')
        return
    do_train(task_key, epochs, fraction, imgsz, d)


def banner() -> None:
    info = env_info()
    gpu = info.get('gpu') if info.get('cuda') else 'CPU'
    print('\n' + '=' * 66)
    print('  榴园记 · 学生版训练助手')
    print('=' * 66)
    if info.get('error') or not info.get('torch'):
        print('  [!] 环境没装好，先跑 03-通用/环境/一键装训练环境.bat')
    else:
        print(f'  python {info["py"]} · torch {info["torch"]} · {gpu}')
    for key, spec in TASKS.items():
        print(f'  {spec["label"]}：{spec["crop"]}')
        print(f'      数据 {data_stats(key)} · 已有结果 {"有" if read_last_metrics(key) else "无"}')
    print('=' * 66)


def build_menu() -> list[tuple[str, str, str]]:
    c, d = TASKS['cls'], TASKS['det']
    return [
        ('1', '分类模型 · 试水训练', f'{c["smoke"]} 轮 + 10% 数据，约 5 分钟'),
        ('2', '分类模型 · 完整训练', f'{c["epochs"]} 轮 + 全量（训练机上约 7 分钟）'),
        # 检测试水慢在数据侧：首次要扫 4705 张图建 cache，之后走 cache 就快很多
        # （实测同一命令：首次 14 分 22 秒 → 建完 cache 后 5 分 49 秒）。
        # 这部分跟 --fraction 无关，所以文案得写清楚，别让学生以为卡死。
        ('3', '检测模型 · 试水训练', f'{d["smoke"]} 轮 + 10% 数据，约 6~15 分钟（首次慢）'),
        ('4', '检测模型 · 完整训练', f'{d["epochs"]} 轮 + 全量（很慢，先看用时表）'),
        ('5', '自定义训练参数', '轮数 / 数据比例 / 输入尺寸 / 设备'),
        ('6', '评估分类模型', '在 test 集上算 top1（训练没碰过的数据）'),
        ('7', '评估检测模型', '在 test 集上算 mAP50'),
        ('8', '导出 ONNX', '两个模型都导，产出可直接上线'),
        ('9', '查看已有训练结果', '轮数与指标'),
        ('c', '环境与数据自检', ''),
        ('0', '退出', ''),
    ]


def menu() -> None:
    while True:
        banner()
        for k, title, note in build_menu():
            print(f'   {k}) {pad(title, 26)}{note}')
        print()
        c = ask('请选择', '0').lower()
        if c == '0':
            print('  再见。\n')
            return
        elif c == '1':
            do_train('cls', TASKS['cls']['smoke'], SMOKE_FRACTION, None)
        elif c == '2':
            if ask(f'完整训练要跑 {TASKS["cls"]["epochs"]} 轮，确定？(y/N)', 'n').lower() == 'y':
                do_train('cls', TASKS['cls']['epochs'], 1.0, None)
        elif c == '3':
            do_train('det', TASKS['det']['smoke'], SMOKE_FRACTION, None)
        elif c == '4':
            print('  [!] 检测全量训练很慢：本机试水时单轮训练段就要 5 分钟（30 步），')
            print('      全量是它的 10 倍步数。建议先跑一次确认速度再决定轮数。')
            if ask(f'确定跑 {TASKS["det"]["epochs"]} 轮？(y/N)', 'n').lower() == 'y':
                do_train('det', TASKS['det']['epochs'], 1.0, None)
        elif c == '5':
            t = ask('哪个模型？cls = 分类 / det = 检测', 'cls').lower()
            if t in TASKS:
                ask_train_params(t)
            else:
                print('  [X] 只能是 cls 或 det')
        elif c == '6':
            do_eval('cls')
        elif c == '7':
            do_eval('det')
        elif c == '8':
            do_export()
        elif c == '9':
            list_results()
        elif c == 'c':
            check(True)
        else:
            print('  [X] 没这个选项')
        ask('回车继续', '')


# ---------------------------------------------------------------- 入口

def main() -> None:
    ap = argparse.ArgumentParser(description='榴园记学生版训练助手')
    ap.add_argument('--check', action='store_true', help='非交互自检后退出（0=全就绪）')
    ap.add_argument('--run', choices=['cls', 'det'], help='非交互训练指定模型')
    ap.add_argument('--smoke', action='store_true', help='配合 --run：用试水参数')
    ap.add_argument('--epochs', type=int, help='配合 --run：轮数')
    ap.add_argument('--fraction', type=float, help='配合 --run：数据比例')
    ap.add_argument('--device', default='', help='配合 --run：设备，如 cpu')
    args = ap.parse_args()

    if args.check:
        sys.exit(0 if check(True) else 1)
    if args.run:
        epochs = args.epochs or (TASKS[args.run]['smoke'] if args.smoke else TASKS[args.run]['epochs'])
        frac = args.fraction if args.fraction is not None else (SMOKE_FRACTION if args.smoke else 1.0)
        do_train(args.run, epochs, frac, None, args.device)
        return
    if not check(False):
        print('  环境没就绪，先看看自检结果：')
        check(True)
        ask('回车退出', '')
        return
    try:
        menu()
    except KeyboardInterrupt:
        print('\n  已退出。\n')


if __name__ == '__main__':
    main()
