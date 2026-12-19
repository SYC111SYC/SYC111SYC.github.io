#!/usr/bin/env python3
"""生成 /preview 的完整小站副本，并给每个页面注入 Insider 门禁。

用法：python3 tools/build_preview.py
生成物只包含公开页面；admin.html、supabase、备份文件不会进入预览空间。
"""
from pathlib import Path
import shutil

ROOT = Path(__file__).resolve().parent.parent
DST = ROOT / "preview"

SKIP_HTML = {
    "admin.html",
    "pvpgame copy.html",
    "index.html.bak",
}
COPY_DIRS = ["css", "js", "images", "files", "super-mona"]
COPY_FILES = ["posts.json"]

STORAGE_SNIPPET = """<script src="{src}" data-preview-storage></script>
"""

GUARD_SNIPPET = """<style>html.pg-pending{visibility:hidden}</style>
<script>document.documentElement.classList.add("pg-pending");</script>
<script src="{src}" data-preview-guard></script>
"""


def inject_preview_assets(path: Path, storage_src: str, guard_src: str) -> None:
    text = path.read_text(encoding="utf-8", errors="replace")
    if "data-preview-storage" not in text:
        snippet = STORAGE_SNIPPET.replace("{src}", storage_src)
        charset = '<meta charset="UTF-8">'
        if charset in text:
            text = text.replace(charset, charset + "\n" + snippet, 1)
        elif "<head>" in text:
            text = text.replace("<head>", "<head>\n" + snippet, 1)
        else:
            raise RuntimeError(f"{path} 没有 <head>，无法注入预览隔离脚本")
    if "data-preview-guard" not in text:
        if "</head>" not in text:
            raise RuntimeError(f"{path} 没有 </head>，无法注入预览门禁")
        text = text.replace("</head>", GUARD_SNIPPET.replace("{src}", guard_src) + "</head>", 1)
    path.write_text(text, encoding="utf-8")


TEXT_EXTENSIONS = {".html", ".css", ".js", ".json", ".txt", ".md", ".cpp", ".h", ".svg"}


def normalize_text_tree(root: Path) -> None:
    for path in root.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in TEXT_EXTENSIONS:
            continue
        data = path.read_bytes()
        if data.startswith(b"\xef\xbb\xbf"):
            data = data[3:]
        data = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
        path.write_bytes(data)


def copy_file(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)


def main() -> None:
    if DST.exists():
        shutil.rmtree(DST)
    DST.mkdir(parents=True)

    for html in sorted(ROOT.glob("*.html")):
        if html.name in SKIP_HTML:
            continue
        copy_file(html, DST / html.name)

    for name in COPY_DIRS:
        source = ROOT / name
        if source.is_dir():
            shutil.copytree(source, DST / name)

    for name in COPY_FILES:
        source = ROOT / name
        if source.is_file():
            copy_file(source, DST / name)

    normalize_text_tree(DST)

    for html in DST.rglob("*.html"):
        relative = html.relative_to(DST).as_posix()
        base = "../js/" if relative.startswith("super-mona/") else "js/"
        inject_preview_assets(html, base + "preview-storage.js", base + "preview-guard.js")

    (DST / "README.txt").write_text(
        "这是 Insider 预览空间的静态副本，由 tools/build_preview.py 生成。\n"
        "所有 HTML 页面都注入了 js/preview-guard.js：未登录、非 Insider 或开关关闭时会显示门禁。\n"
        "预览空间的积分、猫粮和库存与主站隔离，并由服务端经济操作记账；客户端不能直接同步余额。\n"
        "无法由服务端验证结果的本地游戏奖励、积分红包、礼品码兑换和跨账户转移在预览空间不可用。\n"
        "admin.html、supabase 与备份文件不会复制到这里。\n",
        encoding="utf-8",
    )
    print(f"preview generated: {DST}")


if __name__ == "__main__":
    main()
