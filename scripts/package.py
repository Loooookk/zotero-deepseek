"""Create and verify a Zotero add-on locally. Python 3.9+, no dependencies."""
import argparse
import json
import re
import zipfile
from pathlib import Path
from xml.etree import ElementTree

root = Path(__file__).resolve().parents[1]


def build(out, english=False):
    translator = None
    if english:
        from english import English
        translator = English()
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf8"))
    out.mkdir(exist_ok=True, parents=True)
    name = out / ("zotero-deepseek-" + manifest["version"] + ("-en.xpi" if english else ".xpi"))
    files = [root / path for path in ("bootstrap.js", "chrome.manifest", "manifest.json", "prefs.js")]
    for directory in ("content", "locale"):
        for path in sorted((root / directory).rglob("*")):
            if path.is_file() and not path.name.startswith(".") and not path.is_symlink():
                files.append(path)
    with zipfile.ZipFile(name, "w", zipfile.ZIP_DEFLATED, compresslevel=7) as z:
        for p in files:
            path = p.relative_to(root).as_posix()
            if translator:
                entry = zipfile.ZipInfo.from_file(p, path)
                z.writestr(entry, translator.render(path, p.read_bytes()), zipfile.ZIP_DEFLATED, 7)
            else:
                z.write(p, path)
        if translator:
            translator.check()
    with zipfile.ZipFile(name) as z:
        assert z.testzip() is None
        for script in re.findall(r'"(content/[^"]+\.js)"', z.read("bootstrap.js").decode()):
            assert script in z.namelist(), script
        for file in z.namelist():
            if file.endswith(".xhtml"):
                doc = ElementTree.fromstring(z.read(file))
                for e in doc.iter():
                    for k in ("src", "href"):
                        url = e.get(k, "")
                        if url.startswith("chrome://zdsfinal/content/"):
                            assert url.replace("chrome://zdsfinal/", "") in z.namelist(), url
        print(name, len(z.namelist()), "files")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("output", nargs="?", default=".")
    ap.add_argument("--english", action="store_true", help="Build the English XPI with its own update feed")
    args = ap.parse_args()
    build(Path(args.output), args.english)
