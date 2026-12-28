# Build the English edition

Run these commands at the repository root with Python 3.9 or later. The tests also use Node.js 24.

```sh
python scripts/package.py dist
python scripts/package.py --english dist
python tests/test_editions.py
node --test tests/*.test.js
```

The regular build packages the original Chinese sources. The English build writes translated resources directly to the XPI and leaves those sources untouched. Both editions use the same plugin ID, storage layout and personal-library identifiers. Install one edition per Zotero profile. Switch editions by installing the other package over the existing one.

The English package uses `update-en.json` and downloads an asset ending in `-en.xpi`. The Chinese package uses `update.json`. Keep both feeds, the manifest and the release assets on the same version. Set each feed’s `update_hash` to `sha256:` followed by the SHA-256 digest of the actual release file. ZIP metadata such as timestamps can vary by build. Verify both downloads before updating the default branch.

## Maintaining translations

- Each entry in `general.json`, `models.json`, `tracker.json` and `windows.json` maps a source file to exact source strings and their English equivalents. Include the JavaScript string delimiters or the XML attribute quotes and text boundaries. Escape XML entities in XHTML. The build normalizes line endings before matching.
- The builder applies the string translations in one pass. The `*-extra.json` files then apply narrowly scoped changes to language selection, formatting, compatibility and display labels in alphabetical file order. Missing matches stop the build. A CSS file in this directory extends the corresponding stylesheet in the English package.
- Keep stored enum values, tag identifiers, lookup aliases and sync filenames compatible across languages. Map them to readable labels at the point of display. Keep paper text, notes, chat history and user-defined prompts unchanged.
- Test both fresh and existing model profiles. The interface language follows the installed edition. The answer language follows the selected profile. In a fresh English installation it defaults to English.
- Verify the reader, library, research updates and backup windows in a disposable Zotero profile using synthetic papers. Check the English edition at narrow widths, then check that saved work still opens after switching editions.
