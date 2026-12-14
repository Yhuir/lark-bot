import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { crc32, deflateRawSync } from "node:zlib";
import {
  cleanText,
  createExtractor,
  loadSource,
  parseImportArgs,
  resolveImportOutPath,
  runImport,
  splitEpisodes,
} from "../../scripts/import-history.js";
import { loadHistoryLibraryFromEntries } from "../../src/bots/history/library.js";

async function workspace(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "history-import-test-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function makeZip(entries: { name: string; text: string; method: 0 | 8 }[]): Buffer {
  const data: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { name, text, method } of entries) {
    const fileName = Buffer.from(name);
    const raw = Buffer.from(text);
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const checksum = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    data.push(local, fileName, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(fileName.length, 28);
    central.writeUInt32LE(offset, 42);
    directory.push(central, fileName);
    offset += local.length + fileName.length + body.length;
  }
  const central = Buffer.concat(directory);
  const comment = Buffer.from("EPUB test fixture");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...data, central, end, comment]);
}

function xhtml(title: string, body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
    <html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
      <head><title>${title}</title></head><body>${body}</body>
    </html>`;
}

test("reads an EPUB ZIP in spine order, resolves heading and TOC titles, and skips front matter", async (t) => {
  const directory = await workspace(t);
  const path = join(directory, "历史.epub");
  const manifest = [
    ["second", "Text/%E4%BA%8C.xhtml", ""],
    ["nav", "toc.xhtml", " properties='nav'"],
    ["first", "Text/one.xhtml", ""],
    ["cover", "cover.xhtml", ""],
    ["copyright", "copyright.xhtml", ""],
  ].map(([id, href, props]) => `<item id="${id}" href="${href}" media-type="application/xhtml+xml"${props}/>`);
  const archive = makeZip([
    { name: "mimetype", text: "application/epub+zip", method: 0 },
    {
      name: "META-INF/container.xml", method: 8,
      text: '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    },
    {
      name: "OEBPS/content.opf", method: 8,
      text: `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:identifier id="book-id">urn:example:history</dc:identifier><dc:title>历史</dc:title>
          <dc:language>zh</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
        </metadata>
        <manifest>${manifest.join("")}</manifest>
        <spine>${["cover", "copyright", "nav", "first", "second"].map((id) => `<itemref idref="${id}"/>`).join("")}</spine>
      </package>`,
    },
    { name: "OEBPS/cover.xhtml", text: xhtml("封面", "<h1>封面</h1><p>历史丛书</p>"), method: 0 },
    { name: "OEBPS/copyright.xhtml", text: xhtml("版权页", "<p>版权所有，翻印必究。</p>"), method: 8 },
    {
      name: "OEBPS/toc.xhtml", method: 8,
      text: xhtml("目录", '<nav epub:type="toc"><ol><li><a href="Text/one.xhtml">目录旧标题</a></li><li><a href="Text/%E4%BA%8C.xhtml#section">第二章 <em>战国</em></a></li></ol></nav>'),
    },
    {
      name: "OEBPS/Text/one.xhtml", method: 0,
      text: xhtml("全书标题", "<h1>第一章 春秋</h1><p>齐国出兵[12]，诸侯会盟。</p><div>字例&nbsp;&amp;&lt;&gt;&quot;&#x7532;&#20057;。<br/>随后归国。</div><ol><li>记于史册。</li></ol>"),
    },
    {
      name: "OEBPS/Text/二.xhtml", method: 8,
      text: xhtml("全书标题", '<p id="section">各国重新划定边界。</p><h2>使臣出发</h2><p>使臣沿河而行。</p>'),
    },
  ]);
  await writeFile(path, archive);

  const source = await loadSource(path);
  assert.deepEqual(source.chapters, [
    { title: "第一章 春秋", paragraphs: ["齐国出兵，诸侯会盟。", '字例 &<>"甲乙。', "随后归国。", "记于史册。"] },
    { title: "第二章 战国", paragraphs: ["各国重新划定边界。", "使臣出发", "使臣沿河而行。"] },
  ]);
  assert.deepEqual(source.skipped.map(({ file }) => file), ["OEBPS/cover.xhtml", "OEBPS/copyright.xhtml", "OEBPS/toc.xhtml"]);
  assert.match(source.skipped[0]!.reason, /清洗后仅 4 字/);
  assert.match(source.skipped[2]!.reason, /无正文/);
});

test("loads TXT chapter headings, Markdown chapter headings, and a titleless single chapter", async (t) => {
  const directory = await workspace(t);
  const txt = join(directory, "01-史稿.txt");
  const md = join(directory, "02-旧稿.md");
  const titleless = join(directory, "03 手记.TXT");
  await Promise.all([
    writeFile(txt, "\uFEFF第一卷 国都\r\n\r\n国都临水。\r\n一、来的客人\r\n远方使者来了。\r\n第2回 渡河\r\n船从上游回来了。"),
    writeFile(md, "# 政局\n\n国君问策。\n\n### 出兵 ###\n将军带领军队出发。"),
    writeFile(titleless, "他拂去竹简上的灰。\n\n这段话仍能辨识。"),
  ]);
  assert.deepEqual((await loadSource(txt)).chapters, [
    { title: "第一卷 国都", paragraphs: ["国都临水。"] },
    { title: "一、来的客人", paragraphs: ["远方使者来了。"] },
    { title: "第2回 渡河", paragraphs: ["船从上游回来了。"] },
  ]);
  assert.deepEqual((await loadSource(md)).chapters, [
    { title: "政局", paragraphs: ["国君问策。"] },
    { title: "出兵", paragraphs: ["将军带领军队出发。"] },
  ]);
  assert.deepEqual((await loadSource(titleless)).chapters, [
    { title: "手记", paragraphs: ["他拂去竹简上的灰。", "这段话仍能辨识。"] },
  ]);
});

test("takes one chapter per TXT or MD file in natural filename order", async (t) => {
  const directory = await workspace(t);
  await Promise.all([
    writeFile(join(directory, "10-晚期.md"), "政局又变了。"),
    writeFile(join(directory, "2_中期.txt"), "国君听了群臣的议论。\n\n过了三日才决定出兵。"),
    writeFile(join(directory, "1.初期.TXT"), "这时诸侯尚未会盟。"),
    writeFile(join(directory, "11-空白.txt"), "———"),
    writeFile(join(directory, "notes.json"), "{}"),
    mkdir(join(directory, "0-子目录.md")),
  ]);
  assert.deepEqual(await loadSource(directory), {
    chapters: [
      { title: "初期", paragraphs: ["这时诸侯尚未会盟。"] },
      { title: "中期", paragraphs: ["国君听了群臣的议论。", "过了三日才决定出兵。"] },
      { title: "晚期", paragraphs: ["政局又变了。"] },
    ],
    skipped: [{ file: "11-空白.txt", reason: "清洗后无正文" }],
  });
});

test("removes only presentation noise and preserves narrative wording and punctuation", () => {
  const text = [
    "　国君[1]等了三天，才派使者出门。①", "12", "- 14 -", "第 15 页", " *** ", "",
    "见下图", "如图所示。", "图 1-1 城门遗址", "", "  国都之内⑳，有  两座粮仓。[12]",
    "如图所示，东门恰好在河边。", "图 2 是使者唯一带回的文书。", "赵王在路上说：“请见下图。”",
  ].join("\r\n");
  // A figure caption is only removed when it matches the whole line.
  assert.deepEqual(cleanText(text), [
    "国君等了三天，才派使者出门。",
    "国都之内，有  两座粮仓。\n如图所示，东门恰好在河边。\n图 2 是使者唯一带回的文书。\n赵王在路上说：“请见下图。”",
  ]);
});

test("prefers paragraph boundaries, uses the minimum and merges a short tail only within its chapter", () => {
  const paragraphs = ["春".repeat(1100), "秋".repeat(600), "冬".repeat(250)];
  const next = ["国".repeat(1600), "城".repeat(450), "关".repeat(100)];
  const episodes = splitEpisodes([
    { title: "第一章", paragraphs },
    { title: "第二章", paragraphs: next },
    { title: "第三章", paragraphs: ["夏".repeat(200)] },
  ]);
  assert.deepEqual(episodes.map(({ orderIndex, title, audioScript }) => [orderIndex, title, audioScript]), [
    [1, "第一章", paragraphs.join("\n\n")],
    [2, "第二章（上）", next[0]],
    [3, "第二章（下）", next.slice(1).join("\n\n")],
    [4, "第三章", "夏".repeat(200)],
  ]);
  const noRoom = splitEpisodes([{ title: "孤立短尾", paragraphs: ["春".repeat(1750), "秋".repeat(300)] }]);
  assert.deepEqual(noRoom.map(({ audioScript }) => audioScript.length), [1750, 300]);

  const balanced = splitEpisodes([{ title: "均衡章", paragraphs: ["甲".repeat(600), "乙".repeat(600), "丙".repeat(600), "丁".repeat(300)] }], {
    minChars: 1400, targetChars: 1950, maxChars: 2000,
  });
  assert.deepEqual(balanced.map(({ title, audioScript }) => [title, audioScript.length]), [
    ["均衡章（上）", 1202], ["均衡章（下）", 902],
  ]);
});

test("splits long paragraphs at sentence ends, numbers three or more parts and preserves every character", () => {
  const sentences = [
    "春".repeat(699) + "。", "夏".repeat(699) + "！", "秋".repeat(698) + "？”",
    "冬".repeat(699) + "；", "秦".repeat(699) + "。", "汉".repeat(699) + "。",
  ];
  const paragraph = sentences.join("");
  const episodes = splitEpisodes([{ title: "四时", paragraphs: [paragraph] }]);
  assert.deepEqual(episodes.map(({ title }) => title), ["四时（1/3）", "四时（2/3）", "四时（3/3）"]);
  assert.deepEqual(episodes.map(({ audioScript }) => audioScript), [
    sentences.slice(0, 2).join(""), sentences.slice(2, 4).join(""), sentences.slice(4).join(""),
  ]);
  assert.equal(episodes.map(({ audioScript }) => audioScript).join(""), paragraph);
  assert.ok(episodes.every(({ audioScript }) => audioScript.length <= 2000));

  const noPunctuation = "史".repeat(1999) + "𠮷" + "书".repeat(420);
  const fallback = splitEpisodes([{ title: "古籍", paragraphs: [noPunctuation] }]);
  assert.deepEqual(fallback.map(({ audioScript }) => audioScript.length), [1999, 422]);
  assert.equal(fallback[1]!.audioScript[Symbol.iterator]().next().value, "𠮷");
  assert.equal(fallback.map(({ audioScript }) => audioScript).join(""), noPunctuation);
  assert.throws(() => splitEpisodes([{ title: "长句", paragraphs: ["史".repeat(2000) + "。"] }]), /《长句》有单句超过 2000 字/);
  assert.throws(() => splitEpisodes([], { minChars: 10, targetChars: 20, maxChars: 2001 }), /--max-chars <= 2000/);
});

const editorial = {
  focus: "渡河的决定",
  displayTranscript: "使臣回报河道情况，国君决定从上游渡河。",
  summary: "使臣先探路，军队随后出发。",
  q1: "军队为什么选择从上游渡河？",
  q2: "国君如何根据使臣的回报作出决定？",
  defaultQ3: "使臣若没有回来，国君还能如何掌握河道情况？",
  newCards: [
    { question: "谁先到河边？", referenceAnswer: "使臣。" },
    { question: "军队从何处渡河？", referenceAnswer: "上游。" },
  ],
};

test("dry run logs chapter, skipped file, limited episode and total, without extraction or output", async (t) => {
  const directory = await workspace(t);
  await writeFile(join(directory, "1-第一章.txt"), "使臣先到河边。");
  await writeFile(join(directory, "2-第二章.md"), "军队随后出发。");
  await writeFile(join(directory, "3-空.txt"), "———");
  const out = join(directory, "output", "river.json");
  const args = ["--input", directory, "--id", "river", "--title", "渡河", "--out", out, "--dry-run", "--limit", "1"];
  const logs: string[] = [];
  const result = await runImport(parseImportArgs(args)!, {
    log: (message) => logs.push(message),
    extract: async () => { assert.fail("dry run attempted extraction"); },
  });
  assert.equal(result, undefined);
  assert.deepEqual(logs, [
    "章节 第一章 · 1 段", "章节 第二章 · 1 段", "跳过 3-空.txt · 清洗后无正文",
    "第 1 集 · 第一章 · 7 字 · 约 0.0 分钟", "合计 1/2 集 · 7 字",
  ]);
  await assert.rejects(access(out), { code: "ENOENT" });

  // A directory at .env makes opening it fail, so the CLI must skip dotenv entirely.
  await mkdir(join(directory, ".env"));
  const script = fileURLToPath(new URL("../../scripts/import-history.ts", import.meta.url));
  const tsx = fileURLToPath(import.meta.resolve("tsx"));
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", tsx, script, ...args], { cwd: directory });
  assert.equal(stdout.trim(), logs.join("\n"));
});

test("formal import extracts only the selected episodes and writes a validated topic with original scripts", async (t) => {
  const directory = await workspace(t);
  const input = join(directory, "渡河.md");
  const out = join(directory, "library", "river.json");
  const original = ["使臣先到河边。", "军队随后出发。", "渡河之后在岸边驻扎。"];
  await writeFile(input, ["# 第一章", original[0], "# 第二章", original[1], "# 第三章", original[2]].join("\n"));
  const options = parseImportArgs([
    "--input", input, "--id", "river", "--title", "渡河", "--aliases", "古渡, 过河",
    "--out", out, "--limit", "2", "--min-chars", "10", "--target-chars", "20", "--max-chars", "30",
  ])!;
  const seen: string[] = [];
  const topic = await runImport(options, {
    log: () => {},
    extract: async ({ audioScript }) => { seen.push(audioScript); return editorial; },
  });
  assert.deepEqual(seen, original.slice(0, 2));
  const rawText = await readFile(out, "utf8");
  assert.match(rawText, /\n {2}"id": "river"/u);
  const loaded = loadHistoryLibraryFromEntries([{ fileName: out, rawText }]).topics[0]!;
  assert.deepEqual(loaded, topic);
  assert.deepEqual(loaded.aliases, ["古渡", "过河"]);
  assert.deepEqual(loaded.episodes.map(({ orderIndex, title, audioScript, newCards }) =>
    [orderIndex, title, audioScript, newCards.map(({ cardKey }) => cardKey)]), [
    [1, "第一章", original[0], ["lib:river:ep01:c1", "lib:river:ep01:c2"]],
    [2, "第二章", original[1], ["lib:river:ep02:c1", "lib:river:ep02:c2"]],
  ]);

  await assert.rejects(runImport(options, {
    log: () => {}, extract: async () => ({ ...editorial, displayTranscript: "要".repeat(801) }),
  }), /episodes\[0\]\.displayTranscript.*800/);
  assert.equal(await readFile(out, "utf8"), rawText);
});

test("checks positive limits and resolves default output from .env HISTORY_LIBRARY_PATH", async (t) => {
  const args = ["--input", "原稿.txt", "--id", "book", "--title", "历史"];
  assert.equal(parseImportArgs(args)?.out, undefined);
  assert.equal(resolveImportOutPath(parseImportArgs(args)!, { HISTORY_LIBRARY_PATH: "/example/library" }), "/example/library/book.json");
  assert.equal(resolveImportOutPath(parseImportArgs(args)!, { HISTORY_LIBRARY_PATH: "   " }), join("./data/history-library", "book.json"));
  assert.throws(() => parseImportArgs([...args, "--limit", "0"]), /--limit 必须是正整数/);
  assert.throws(() => parseImportArgs([...args, "--limit", "2.5"]), /--limit 必须是正整数/);

  const directory = await workspace(t);
  const input = join(directory, "river.txt");
  const customDir = join(directory, "custom-lib");
  await writeFile(input, "使臣先到河边。");
  await writeFile(join(directory, ".env"), `HISTORY_LIBRARY_PATH=${customDir}\n`);
  const originalLibPath = process.env.HISTORY_LIBRARY_PATH;
  delete process.env.HISTORY_LIBRARY_PATH;
  t.after(() => {
    if (originalLibPath !== undefined) process.env.HISTORY_LIBRARY_PATH = originalLibPath;
  });
  await runImport(parseImportArgs(["--input", input, "--id", "river", "--title", "渡河"])!, {
    cwd: directory,
    log: () => {},
    extract: async () => editorial,
  });
  const saved = await readFile(join(customDir, "river.json"), "utf8");
  assert.equal(loadHistoryLibraryFromEntries([{ fileName: "river.json", rawText: saved }]).topics[0]?.id, "river");
});

test("createExtractor reads LLM_* from .env and retries once on validation error", async (t) => {
  const requests: { auth: string | undefined; model: string; messages: unknown[] }[] = [];
  let attempt = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const parsed = JSON.parse(body) as { model: string; messages: unknown[] };
      requests.push({ auth: req.headers.authorization, model: parsed.model, messages: parsed.messages });
      attempt += 1;
      const content = attempt === 1
        ? JSON.stringify({ ...editorial, displayTranscript: "要".repeat(801) })
        : JSON.stringify(editorial);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "cmpl-1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert(address && typeof address === "object");

  assert.throws(() => createExtractor({ LLM_API_KEY: "   " }), /正式导入需要 LLM_API_KEY/);

  const directory = await workspace(t);
  const input = join(directory, "river.txt");
  const customDir = join(directory, "lib");
  await writeFile(input, "使臣先到河边。");
  await writeFile(join(directory, ".env"), [
    "LLM_API_KEY=test-key-from-dotenv",
    `LLM_BASE_URL=http://127.0.0.1:${address.port}/v1`,
    "LLM_MODEL=",
    `HISTORY_LIBRARY_PATH=${customDir}`,
  ].join("\n"));

  const envBackup = {
    LLM_API_KEY: process.env.LLM_API_KEY,
    LLM_BASE_URL: process.env.LLM_BASE_URL,
    LLM_MODEL: process.env.LLM_MODEL,
    HISTORY_LIBRARY_PATH: process.env.HISTORY_LIBRARY_PATH,
  };
  delete process.env.LLM_API_KEY;
  delete process.env.LLM_BASE_URL;
  delete process.env.LLM_MODEL;
  delete process.env.HISTORY_LIBRARY_PATH;
  t.after(() => {
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const topic = await runImport(parseImportArgs(["--input", input, "--id", "river", "--title", "渡河"])!, {
    cwd: directory,
    log: () => {},
  });
  assert.equal(topic?.episodes.length, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.auth, "Bearer test-key-from-dotenv");
  assert.equal(requests[0]?.model, "deepseek-flash");
  assert.equal(requests[1]?.messages.length, 4);
});
