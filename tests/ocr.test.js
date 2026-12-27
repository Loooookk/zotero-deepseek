const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

function setup() {
  const disk = new Map();
  const pdf = {
    id: 7, key: "DOC123", libraryID: 1, attachmentModificationTime: 4242,
    isPDFAttachment: () => true, getFilePathAsync: async () => "/tmp/O'Brien 论文 $!.pdf",
  };
  const IOUtils = {
    makeDirectory: async () => {}, exists: async () => true,
    readJSON: async path => JSON.parse(disk.get(path)),
    writeJSON: async (path, row, options) => {
      assert.equal(options.tmpPath, path + ".tmp");
      disk.set(path, JSON.stringify(row));
    },
    remove: async (path, options) => {
      if (options.recursive) {
        for (const file of disk.keys()) if (file.startsWith(path + "/")) disk.delete(file);
      } else disk.delete(path);
    },
  };
  const env = {
    Services: { appinfo: { OS: "Darwin" } },
    Zotero: { getMainWindow: () => ({ AbortController }), DataDirectory: { dir: "/local" } },
    PathUtils: { join }, IOUtils, ChromeUtils: {},
  };
  for (const name of ["sources", "library-index", "ocr"]) {
    runInNewContext(readFileSync(join(__dirname, "../content", name + ".js"), "utf8"), env);
  }
  const plugin = { sources: env.DeepSeekSources };
  plugin.library = { index: new env.DeepSeekLibraryIndex(plugin) };
  const ocr = plugin.ocr = new env.DeepSeekOCR(plugin);
  const calls = [];
  const generate = async (path, start, signal, read) => {
    calls.push(start);
    for (let page = start; page <= Math.min(10, start + 7); page++) {
      ocr.check(signal);
      read({ page, count: 10, text: page === 3 ? "" : "扫描件第 " + page + " 页" });
    }
  };
  return { disk, pdf, env, ocr, calls, generate };
}

test("分批处理扫描件，保留空白页和原始页码，写入后只移除该附件旧向量", async () => {
  const { ocr, disk, pdf, calls, generate } = setup();
  const paths = ocr.paths(pdf);
  disk.set(paths.vector, "old");
  disk.set(paths.vector + ".other", "keep");
  ocr.batch = generate;
  const progress = [];
  const result = await ocr.recognize(pdf, s => progress.push(s.page)).promise;
  assert.deepEqual(calls, [1, 9]);
  assert.equal(progress.length, 10);
  assert.equal(result.blocks.length, 9);
  assert.equal(result.blocks[2].id, "P4.1");
  assert.equal(result.blocks[8].id, "P10.1");
  assert.equal(result.ocr.count, 10);
  assert.equal(result.ocr.pages.length, 9);
  assert.ok(!disk.has(paths.vector));
  assert.equal(disk.get(paths.vector + ".other"), "keep");
  assert.equal((await ocr.cached(pdf, 4242)).blocks.length, 9);
  await ocr.clear(pdf);
  assert.equal(await ocr.cached(pdf, 4242), null);
  assert.equal(disk.get(paths.vector + ".other"), "keep");
});

test("识别取消、插件退出、缺页、空件或 PDF 中途改变不会覆盖旧结果", async () => {
  for (const outcome of ["cancel", "exit", "missing", "moved", "blank", "truncated", "changed"]) {
    const { ocr, pdf, disk, generate } = setup();
    const paths = ocr.paths(pdf);
    disk.set(paths.data, "old");
    ocr.batch = async (path, start, signal, read) => {
      if (outcome === "missing") return read({ page: 2, count: 2, text: "误序" });
      if (outcome === "truncated") return read({ page: 1, count: 2, text: "中断" });
      if (outcome === "moved") pdf.getFilePathAsync = async () => "/tmp/other.pdf";
      if (outcome === "changed") pdf.attachmentModificationTime++;
      if (outcome === "blank") return read({ page: 1, count: 1, text: "  " });
      await generate(path, start, signal, read);
    };
    const job = ocr.recognize(pdf, () => { if (outcome === "cancel") job.controller.abort(); });
    assert.throws(() => ocr.recognize(pdf), /正在识别/);
    if (outcome === "exit") await ocr.shutdown();
    await assert.rejects(job.promise);
    assert.equal(disk.get(paths.data), "old", outcome);
    assert.equal(ocr.jobs.size, 0);
  }
});

test("读 OCR 缓存核对版本、文库、附件、修改时间、段落顺序和物理页数", async () => {
  const { ocr, pdf, disk, generate } = setup();
  ocr.batch = generate;
  const result = await ocr.recognize(pdf).promise;
  assert.equal(await ocr.cached(pdf, 9999), null);
  assert.equal(await ocr.cached({ ...pdf, libraryID: 2 }, 4242), null);
  assert.equal(await ocr.cached({ ...pdf, deleted: true }, 4242), null);
  for (const invalid of [{ version: 2 }, { key: "1-OTHER" }, { ocr: { ...result.ocr, count: 9 } },
    { ocr: { ...result.ocr, pages: [2, 4, 7] } },
    { blocks: [{ id: "P3.2", text: "out-of-order" }] }, { ocr: { ...result.ocr, pages: [2, 1] } }]) {
    disk.set(ocr.paths(pdf).data, JSON.stringify({ ...result, ...invalid }));
    assert.equal(await ocr.cached(pdf, 4242), null);
  }
});

test("macOS 只运行系统工具，PDF 路径独立传入，跨块 JSON 拼接正确", async () => {
  const { ocr, pdf, env } = setup();
  const path = await pdf.getFilePathAsync(), frames = ['{"count":1,"pa','ge":1,"text":"分块"}\n', ""];
  const result = [];
  env.ChromeUtils.importESModule = () => ({ Subprocess: {
    async call(opts) {
      assert.equal(opts.command, "/usr/bin/osascript");
      assert.deepEqual([...opts.arguments.slice(-3)], ["--", path, "1"]);
      assert.ok(!opts.arguments[3].includes(path));
      return { stdout: { readString: async () => frames.shift() }, wait: async () => ({ exitCode: 0 }) };
    },
  } });
  await ocr.batch(path, 1, new AbortController().signal, row => result.push(row));
  assert.equal(result[0].text, "分块");
  env.Services.appinfo.OS = "WINNT";
  assert.throws(() => ocr.recognize(pdf), /不支持/);
});

test("手动清除全部索引会停止尚未写入的 OCR，禁止在清空后重新出现", async () => {
  const { ocr, pdf, disk, generate } = setup();
  ocr.batch = generate;
  const pending = ocr.recognize(pdf).promise;
  await ocr.index.clear();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(disk.size, 0);
});
