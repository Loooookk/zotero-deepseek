"""Regression tests for the two plugin builds. Run with Python 3.9+ and Node 24."""
from pathlib import Path
import json
import subprocess
import sys
import tempfile
import unittest
import zipfile
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from package import build
from english import substitute, English


class Editions(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.out = Path(temp.name)
        cls.version = json.loads((ROOT / "manifest.json").read_bytes())["version"]
        for en in (False, True):
            build(cls.out, english=en)
        cls.zh = zipfile.ZipFile(cls.out / f"zotero-deepseek-{cls.version}.xpi")
        cls.en = zipfile.ZipFile(cls.out / f"zotero-deepseek-{cls.version}-en.xpi")
        cls.addClassCleanup(cls.zh.close)
        cls.addClassCleanup(cls.en.close)

    def test_update_feeds(self):
        source = json.loads(self.zh.read("manifest.json"))
        for package, feed in ((self.zh, "update.json"), (self.en, "update-en.json")):
            info = json.loads(package.read("manifest.json"))
            self.assertEqual(source["version"], info["version"])
            app = info["applications"]["zotero"]
            self.assertEqual(app["id"], source["applications"]["zotero"]["id"])
            self.assertTrue(app["update_url"].endswith("/master/" + feed))
            update = json.loads((ROOT / feed).read_bytes())["addons"][app["id"]]["updates"][0]
            self.assertEqual(update["version"], self.version)
            self.assertTrue(update["update_link"].endswith("/v" + self.version + "/" + Path(package.filename).name))
            for key, value in update["applications"]["zotero"].items():
                self.assertEqual(app[key], value)

    def test_same_files_and_unchanged_chinese_build(self):
        self.assertEqual(self.zh.namelist(), self.en.namelist())
        for path in self.zh.namelist():
            self.assertEqual(self.zh.read(path), (ROOT / path).read_bytes(), path)
            if path.startswith("content/vendor/"):
                self.assertEqual(self.zh.read(path), self.en.read(path), path)

    def test_windows(self):
        js = {}
        for path in self.en.namelist():
            if path.endswith(".xhtml"):
                cn, en = (ET.fromstring(z.read(path)) for z in (self.zh, self.en))
                structure = lambda root: [(e.tag, e.get("id"), e.get("value"), e.get("name")) for e in root.iter()]
                self.assertEqual(structure(cn), structure(en), path)
                self.assertEqual(en.get("lang"), "en-US")
                self.assertNotRegex("".join(en.itertext()), r"[\u3400-\u9fff]", path)
            if path.endswith(".ftl"):
                self.assertNotRegex(self.en.read(path).decode(), r"[\u3400-\u9fff]", path)
            if path.endswith(".js") and not path.startswith("content/vendor/"):
                js[path] = self.en.read(path).decode()
        check = """const vm=require('node:vm'), fs=require('node:fs');
          for (const [filename, text] of Object.entries(JSON.parse(fs.readFileSync(0,'utf8')))) {
            new vm.Script(text, { filename });
          }"""
        subprocess.run(["node", "-e", check], input=json.dumps(js).encode(), check=True)
        self.assertIn('answerLang", "en"', js["prefs.js"])
        self.assertIn('answerLang", "zh"', self.zh.read("prefs.js").decode())
        for label in ("Research Updates", "Library Q&A", "Data and Backup"):
            self.assertIn(label, js["content/core.js"])
        for key in ("DeepSeek 同步快照",):
            for z in (self.en, self.zh):
                self.assertIn(key, z.read("content/sync-zotero.js").decode())

    def test_catalogs_fail_on_stale_keys_and_handle_newlines(self):
        with self.assertRaises(ValueError):
            substitute("missing.js", "x", {"old": "new"})
        for path in ("content/windows/library.xhtml", "content/windows/prefs.xhtml"):
            src = self.zh.read(path).replace(b"\r\n", b"\n")
            for newline in (b"\n", b"\r\n"):
                self.assertEqual(English().render(path, src.replace(b"\n", newline)), self.en.read(path))


if __name__ == "__main__":
    unittest.main()
