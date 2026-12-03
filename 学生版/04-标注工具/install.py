# -*- coding: utf-8 -*-
"""离线安装 labelImg 标注工具（Windows）。

为什么不能只跑一句 pip install —— 三个坑，这个脚本逐个兜住：

1) 中文路径会让 labelImg.exe 永久失效。
   pip 生成的 labelImg.exe 是个 launcher，它用 ANSI(GBK) 去读脚本第一行
   shebang 里的 python 路径；而 CPython 读同一个 .py 又要求 UTF-8。
   路径含中文时这两个要求互斥，必然报 failed to create process。
   → 所以这里不依赖官方 exe：改用 bin\\labelImg.cmd 包装，
     它只引用 %~dp0 相对路径，放哪都能跑。

2) PyQt5 不会自动把 Qt5\\plugins 加进搜索路径。
   首次启动会 abort（Windows 退出码 -1073740791），报
   "Could not find the Qt platform plugin windows"。
   → 写一个 sitecustomize.py，Python 启动时自动把路径设进环境变量。

3) labelImg 默认导出 PascalVOC XML，训练管线读的是 YOLO txt。
   → 预写 ~/.labelImgSettings.pkl，把默认格式设成 YOLO。

另外把 classes.txt 塞到 labelImg 默认的类别表位置，
这样裸敲 labelImg 就自带 5 个类别，不用每次手输。
"""

import os
import shutil
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
WHEELS = os.path.join(HERE, 'wheels')
VENV = os.path.join(HERE, '.venv')
VENV_PY = os.path.join(VENV, 'Scripts', 'python.exe')
BIN = os.path.join(HERE, 'bin')
CLASSES = os.path.join(HERE, 'classes.txt')
MIRROR = 'https://pypi.tuna.tsinghua.edu.cn/simple'

# 本卷镜像由安装脚本自己控制，不受外部代理影响
for _k in ('http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'):
    os.environ.pop(_k, None)


def say(msg=''):
    print(msg, flush=True)


def step(n, text):
    say()
    say('[%d] %s' % (n, text))


def run(cmd, **kw):
    """跑一条命令，实时输出。返回 True/False 而不是抛异常。"""
    try:
        return subprocess.call(cmd, **kw) == 0
    except Exception as exc:  # noqa: BLE001
        say('    执行失败：%s' % exc)
        return False


def check_python():
    v = sys.version_info
    say('  Python %d.%d.%d  (%s)' % (v.major, v.minor, v.micro, sys.executable))
    if v < (3, 8):
        say('  版本过低，labelImg + PyQt5 需要 3.8 以上。请先装 Python 3.10。')
        return False
    return True


def venv_ok():
    """venv 是否已经能 import 到 labelImg。

    拷到别的电脑上时 .venv 里的绝对路径会失效，python.exe 直接报错，
    这里就返回 False 让它重建。
    """
    if not os.path.exists(VENV_PY):
        return False
    try:
        r = subprocess.run(
            [VENV_PY, '-c', 'import labelImg, PyQt5'],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60,
        )
        return r.returncode == 0
    except Exception:  # noqa: BLE001
        return False


def make_venv():
    if venv_ok():
        say('  已存在可用环境，跳过创建')
        return True
    if os.path.isdir(VENV):
        say('  发现失效的旧环境（多半是拷过来的），删除重建')
        shutil.rmtree(VENV, ignore_errors=True)
    say('  创建 .venv ...')
    if not run([sys.executable, '-m', 'venv', VENV]):
        say('  创建失败。检查 Python 安装是否完整（需要 venv 模块）。')
        return False
    return os.path.exists(VENV_PY)


def pip_install():
    base = [VENV_PY, '-m', 'pip', 'install', '--disable-pip-version-check', 'labelImg==1.8.6']
    say('  先试离线包 ...')
    ok = run(base + ['--no-index', '--find-links', WHEELS], stdout=subprocess.DEVNULL)
    if ok:
        say('  离线安装成功')
        return True

    say('  离线包不匹配（多半是 Python 版本不同，wheels 里是 cp310 的二进制），')
    say('  改从清华镜像在线安装 ...')
    if run(base + ['-i', MIRROR]):
        say('  在线安装成功')
        return True
    say('  安装失败。检查网络，或改用 Python 3.10 后重跑本脚本。')
    return False


def write_sitecustomize():
    """兜住 Qt 插件路径。site 模块启动时自动导入，不依赖外部环境变量。"""
    sp = os.path.join(VENV, 'Lib', 'site-packages')
    if not os.path.isdir(sp):
        return
    code = (
        '"""labelImg 专用：给 PyQt5 指路 Qt 平台插件目录。\n\n'
        'PyQt5 的 wheel 不会自动把 Qt5/plugins 加进搜索路径，不设这个变量时\n'
        '创建 QApplication 会 abort，报 Could not find the Qt platform plugin。\n'
        'sitecustomize 由 site 模块在解释器启动时自动导入，任何启动方式都生效。\n'
        '"""\n'
        'import os\n\n'
        '_here = os.path.dirname(os.path.abspath(__file__))\n'
        "_plugins = os.path.join(_here, 'PyQt5', 'Qt5', 'plugins')\n\n"
        'if os.path.isdir(_plugins):\n'
        "    os.environ.setdefault('QT_PLUGIN_PATH', _plugins)\n"
        "    os.environ.setdefault('QT_QPA_PLATFORM_PLUGIN_PATH',\n"
        "                          os.path.join(_plugins, 'platforms'))\n"
    )
    with open(os.path.join(sp, 'sitecustomize.py'), 'w', encoding='utf-8') as f:
        f.write(code)
    say('  sitecustomize.py 已写入')


def patch_canvas_drawline():
    """修 labelImg 1.8.6 在新版 PyQt5 上的绘制崩溃。

    现象：按下 W 拉框，**松手那一瞬间软件直接消失**，没有任何报错。
    原因：改版后的 PyQt5（5.15.6 起）不再把 float 隐式转 int，
          labelImg 画十字准线时把 QPointF 的 float 坐标直接交给
          QPainter.drawLine(int,...)，paintEvent 里抛 TypeError，
          PyQt 见槽函数抛异常就 qFatal 终止进程（0xC0000409，崩在 Qt5Core.dll）。
    修法：把三处坐标显式 int() 掉。幂等，重复跑没关系。
    """
    path = os.path.join(VENV, 'Lib', 'site-packages', 'libs', 'canvas.py')
    if not os.path.exists(path):
        say('  没找到 canvas.py，跳过')
        return
    with open(path, encoding='utf-8') as f:
        src = f.read()
    if 'int(left_top.x())' in src:
        say('  已打过补丁')
        return
    pairs = [
        ('p.drawRect(left_top.x(), left_top.y(), rect_width, rect_height)',
         'p.drawRect(int(left_top.x()), int(left_top.y()), int(rect_width), int(rect_height))'),
        ('p.drawLine(self.prev_point.x(), 0, self.prev_point.x(), self.pixmap.height())',
         'p.drawLine(int(self.prev_point.x()), 0, int(self.prev_point.x()), self.pixmap.height())'),
        ('p.drawLine(0, self.prev_point.y(), self.pixmap.width(), self.prev_point.y())',
         'p.drawLine(0, int(self.prev_point.y()), self.pixmap.width(), int(self.prev_point.y()))'),
    ]
    hit = 0
    for old, new in pairs:
        if old in src:
            src = src.replace(old, new)
            hit += 1
    if hit == 0:
        say('  没有匹配到要修的代码，可能 labelImg 版本变了')
        return
    with open(path, 'w', encoding='utf-8') as f:
        f.write(src)
    say('  修了 %d 处坐标类型（不修的话拉框会闪退）' % hit)


def preset_classes():
    """放到 labelImg 的 class_file 参数默认值位置，裸敲就有预设类别。"""
    dst_dir = os.path.join(VENV, 'Lib', 'site-packages', 'labelImg', 'data')
    if not os.path.isdir(dst_dir):
        os.makedirs(dst_dir, exist_ok=True)
    shutil.copyfile(CLASSES, os.path.join(dst_dir, 'predefined_classes.txt'))
    say('  预设类别：%s' % ', '.join(open(CLASSES, encoding='utf-8').read().split()))


def preset_yolo_format():
    """默认导出 YOLO txt。用 venv 里的真枚举写 pickle，保证能反序列化。"""
    code = (
        'import pickle, os\n'
        'from libs.labelFile import LabelFileFormat\n'
        'from libs.constants import SETTING_LABEL_FILE_FORMAT\n'
        "p = os.path.join(os.path.expanduser('~'), '.labelImgSettings.pkl')\n"
        "data = {}\n"
        'if os.path.exists(p):\n'
        "    try:\n"
        "        data = pickle.load(open(p, 'rb'))\n"
        '    except Exception:\n'
        '        data = {}\n'
        'data[SETTING_LABEL_FILE_FORMAT] = LabelFileFormat.YOLO\n'
        "pickle.dump(data, open(p, 'wb'), pickle.HIGHEST_PROTOCOL)\n"
        'print(data[SETTING_LABEL_FILE_FORMAT])\n'
    )
    try:
        r = subprocess.run([VENV_PY, '-c', code], capture_output=True, text=True, timeout=60)
        if r.returncode == 0:
            say('  默认导出格式：YOLO')
        else:
            say('  设置格式失败（不影响使用，进去点一下格式按钮即可）')
    except Exception:  # noqa: BLE001
        say('  设置格式跳过')


def write_launcher():
    os.makedirs(BIN, exist_ok=True)
    cmd = (
        '@echo off\r\n'
        'rem labelImg launcher. Uses %~dp0 so it works from any folder,\r\n'
        'rem including paths with Chinese characters (the official labelImg.exe\r\n'
        'rem cannot start from such a path).\r\n'
        '"%~dp0..\\.venv\\Scripts\\python.exe" '
        '"%~dp0..\\.venv\\Scripts\\labelImg-script.py" %*\r\n'
    )
    with open(os.path.join(BIN, 'labelImg.cmd'), 'w', encoding='ascii', newline='') as f:
        f.write(cmd)
    say('  启动器：bin\\labelImg.cmd')


def add_to_user_path():
    import winreg

    want = BIN
    try:
        key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, 'Environment', 0,
                             winreg.KEY_READ | winreg.KEY_WRITE)
    except OSError:
        say('  打不开用户环境变量，跳过（可手动把 bin 目录加进 PATH）')
        return

    try:
        try:
            cur, typ = winreg.QueryValueEx(key, 'Path')
        except FileNotFoundError:
            cur, typ = '', winreg.REG_EXPAND_SZ

        parts = [p for p in cur.split(';') if p.strip()]
        norm = lambda s: os.path.normcase(s.rstrip('\\'))  # noqa: E731
        if any(norm(p) == norm(want) for p in parts):
            say('  PATH 已包含，跳过')
            return

        parts.append(want)
        winreg.SetValueEx(key, 'Path', 0, typ, ';'.join(parts))
        say('  已把 %s 加入用户 PATH' % want)
    finally:
        winreg.CloseKey(key)

    # 通知系统环境变量变了；已经在跑的终端仍要重开才会认
    try:
        import ctypes
        ctypes.windll.user32.SendMessageTimeoutW(
            0xFFFF, 0x001A, 0, 'Environment', 0x0002, 5000, ctypes.byref(ctypes.c_ulong()))
    except Exception:  # noqa: BLE001
        pass


def verify():
    """真起一次，能活过 4 秒才算成功（立即退出就是崩了）。"""
    env = dict(os.environ)
    env['QT_QPA_PLATFORM'] = 'offscreen'
    p = subprocess.Popen([os.path.join(BIN, 'labelImg.cmd')],
                         stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=env)
    time.sleep(4)
    alive = p.poll() is None
    if not alive:
        err = (p.stderr.read() or b'').decode('utf-8', 'replace')[-400:]
        say('  启动失败，退出码 %s' % p.returncode)
        if err.strip():
            say('  ' + err.strip())
        return False
    p.kill()
    return True


def main():
    say('=' * 58)
    say('  labelImg 标注工具 · 离线安装')
    say('=' * 58)

    step(1, '检查 Python')
    if not check_python():
        return 1

    step(2, '准备虚拟环境')
    if not make_venv():
        return 1

    step(3, '安装 labelImg + PyQt5')
    if not pip_install():
        return 1

    step(4, '修 Qt 插件路径与拉框闪退')
    write_sitecustomize()
    patch_canvas_drawline()

    step(5, '预置类别与导出格式')
    preset_classes()
    preset_yolo_format()

    step(6, '生成启动器')
    write_launcher()

    step(7, '加入 PATH')
    add_to_user_path()

    step(8, '启动自检')
    if not verify():
        return 1
    say('  可以正常启动')

    say()
    say('-' * 58)
    say('  装好了。用法：')
    say('    labelImg                   打开空窗口，进去点「打开目录」')
    say('    labelImg "D:\\某文件夹"      直接打开该文件夹')
    say()
    say('  注意：PATH 是给**新开的**终端用的，当前这个窗口要重开。')
    say('        如果敲 labelImg 没反应，直接用 bin\\labelImg.cmd。')
    say('-' * 58)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
