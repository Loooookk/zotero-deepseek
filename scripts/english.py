"""Build the English edition from the same plugin sources, without editing them."""
import json
import re
from pathlib import Path
from xml.etree import ElementTree

HERE = Path(__file__).resolve().parent / "i18n"


def load_catalogs(extra):
    catalogs = {}
    for name in sorted(HERE.glob("*.json")):
        if name.stem.endswith("-extra") != extra:
            continue
        for path, replacements in json.loads(name.read_text(encoding="utf-8")).items():
            replacements = {k.replace("\r\n", "\n"): v.replace("\r\n", "\n")
                            for k, v in replacements.items()}
            target = catalogs.setdefault(path, {})
            dupes = target.keys() & replacements.keys()
            if dupes:
                raise ValueError(f"Duplicate translation in {path}: {dupes}")
            target.update(replacements)
    return catalogs


def substitute(path, source, pairs):
    # Simultaneous literal replacements. Never translate a user's runtime data.
    if not pairs:
        return source
    missing = set(pairs)
    def replace(m):
        missing.discard(m.group())
        return pairs[m.group()]
    pattern = "|".join(map(re.escape, sorted(pairs, key=len, reverse=True)))
    result = re.sub(pattern, replace, source)
    if missing:
        raise ValueError(f"Stale translations in {path}: {sorted(missing)[:3]}")
    return result


class English:
    def __init__(self):
        self.strings = load_catalogs(False)
        self.adaptations = load_catalogs(True)

    def render(self, path, data):
        if path.startswith("content/vendor/") or not path.endswith((".js", ".xhtml", ".css", ".ftl", ".json")):
            return data
        if path == "manifest.json":
            manifest = json.loads(data)
            manifest["name"] = "Zotero DeepSeek Assistant"
            manifest["description"] = "Read PDFs with AI, compare papers across collections, track new research and back up or sync your work."
            zotero = manifest["applications"]["zotero"]
            zotero["update_url"] = zotero["update_url"].replace("/update.json", "/update-en.json")
            return (json.dumps(manifest, indent=2) + "\n").encode()
        if path.endswith(".ftl"):
            return (HERE / "en-US.ftl").read_bytes()
        text = data.decode("utf-8").replace("\r\n", "\n")
        text = substitute(path, text, self.strings.pop(path, {}))
        # Explicit compatibility edits run after translations and before locale formatting.
        for old, new in self.adaptations.pop(path, {}).items():
            if old not in text:
                raise ValueError(f"Stale adaptation in {path}: {old[:90]}")
            text = text.replace(old, new)
        if path.endswith(".xhtml"):
            text = text.replace('lang="zh-CN"', 'lang="en-US"')
            for element in ElementTree.fromstring(text).iter():
                for value in [element.text, element.tail] + [element.get(k) for k in ("title", "placeholder", "aria-label", "alt", "label")]:
                    if value and re.search(r"[\u3400-\u9fff]", value):
                        raise ValueError(f"Untranslated {path}: {value[:80]}")
        if path.endswith(".js"):
            text = text.replace('"zh-CN"', '"en-US"')
            # Only punctuation literals. Leave regular expressions and search terms intact.
            if path.startswith("content/windows/") or path in ("content/core.js", "content/chat-ui.js", "content/usage.js"):
                for old, new in (("，", ", "), ("、", ", "), ("。", "."), ("「", "“"), ("」", "”"), ("」。", "”."), ("《", "“"), ("》", "”"), ("（", " ("), ("）", ")"), ("【", "["), ("】", "]")):
                    text = text.replace('"' + old + '"', '"' + new + '"')
        css = HERE / Path(path).name
        if path.endswith(".css") and css.is_file():
            text += "\n" + css.read_text(encoding="utf-8")
        return text.encode("utf-8")

    def check(self):
        if self.strings or self.adaptations:
            raise ValueError(f"Translation refers to missing sources: {self.strings.keys()}, {self.adaptations.keys()}")
