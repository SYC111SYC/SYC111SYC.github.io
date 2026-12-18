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

GUARD_SNIPPET = """<style>html.pg-pending{visibility:hidden}</style>
<script>document.documentElement.classList.add("pg-pending");</script>
<script src="{src}" data-preview-guard></script>
"""


def inject_guard(path: Path, script_src: str) -> None:
    text = path.read_text(encoding="utf-8", errors="replace")
    if "data-preview-guard" in text:
        return
    if "</head>" not in text:
        raise RuntimeError(f"{path} 没有 </head>，无法注入预览门禁")
    text = text.replace("</head>", GUARD_SNIPPET.replace("{src}", script_src) + "</head>", 1)
    path.write_text(text, encoding="utf-8")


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

    for html in DST.rglob("*.html"):
        relative = html.relative_to(DST).as_posix()
        script_src = "../js/preview-guard.js" if relative.startswith("super-mona/") else "js/preview-guard.js"
        inject_guard(html, script_src)

    (DST / "README.txt").write_text(
        "这是 Insider 预览空间的静态副本，由 tools/build_preview.py 生成。\n"
        "所有 HTML 页面都注入了 js/preview-guard.js：未登录、非 Insider 或开关关闭时会显示门禁。\n"
        "admin.html、supabase 与备份文件不会复制到这里。\n",
        encoding="utf-8",
    )
    print(f"preview generated: {DST}")


if __name__ == "__main__":
    main()
