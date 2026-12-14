import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { inflateRawSync } from "node:zlib";
import OpenAI, { APIError } from "openai";
import { z } from "zod";
import { loadHistoryLibraryFromEntries } from "../src/bots/history/library.js";
import type { HistoryLibraryTopic } from "../src/bots/history/library.js";

interface Chapter {
  title: string;
  paragraphs: string[];
}

interface Manuscript {
  chapters: Chapter[];
  skipped: { file: string; reason: string }[];
}

interface EpisodeDraft {
  orderIndex: number;
  title: string;
  audioScript: string;
}

interface SplitOptions {
  minChars: number;
  targetChars: number;
  maxChars: number;
}

interface ImportOptions extends SplitOptions {
  input: string;
  id: string;
  title: string;
  aliases?: string[];
  out?: string;
  dryRun: boolean;
  limit?: number;
}

const hardMaxChars = 2000; // Match the audioScript limit in library.ts.
const splitDefaults = { minChars: 1200, targetChars: 1600, maxChars: hardMaxChars };
const plainTextExtensions = new Set([".txt", ".md"]);

interface ZipEntry {
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
}

function readZip(zip: Buffer) {
  let end = zip.length - 22;
  const firstPossibleEnd = Math.max(0, end - 0xffff);
  while (end >= firstPossibleEnd) {
    if (zip.readUInt32LE(end) === 0x06054b50 && end + 22 + zip.readUInt16LE(end + 20) === zip.length) break;
    end--;
  }
  if (end < firstPossibleEnd) throw new Error("EPUB 缺少 ZIP 中央目录结束记录");

  const count = zip.readUInt16LE(end + 10);
  const directoryEnd = zip.readUInt32LE(end + 16) + zip.readUInt32LE(end + 12);
  let cursor = zip.readUInt32LE(end + 16);
  if (directoryEnd > end || zip.readUInt16LE(end + 4) || zip.readUInt16LE(end + 6) ||
      zip.readUInt16LE(end + 8) !== count || count === 0xffff) {
    throw new Error("EPUB ZIP 中央目录无效或使用了不支持的分卷或 ZIP64 格式");
  }

  const entries = new Map<string, ZipEntry>();
  const directoryStart = cursor;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > directoryEnd || zip.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("EPUB ZIP 中央目录项无效");
    }
    const nameEnd = cursor + 46 + zip.readUInt16LE(cursor + 28);
    const next = nameEnd + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32);
    if (next > directoryEnd) throw new Error("EPUB ZIP 中央目录项不完整");
    const name = zip.toString("utf8", cursor + 46, nameEnd);
    entries.set(name, {
      method: zip.readUInt16LE(cursor + 10),
      compressedSize: zip.readUInt32LE(cursor + 20),
      size: zip.readUInt32LE(cursor + 24),
      offset: zip.readUInt32LE(cursor + 42),
    });
    cursor = next;
  }

  return (name: string): string => {
    const entry = entries.get(name);
    if (!entry) throw new Error(`EPUB 缺少文件 ${name}`);
    const { method, compressedSize, size, offset } = entry;
    if (offset + 30 > directoryStart || zip.readUInt32LE(offset) !== 0x04034b50) {
      throw new Error(`EPUB ZIP 文件头无效 ${name}`);
    }
    const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
    if (start + compressedSize > directoryStart) throw new Error(`EPUB ZIP 文件数据不完整 ${name}`);
    if (method !== 0 && method !== 8) throw new Error(`EPUB ZIP 不支持压缩方式 ${method}（${name}）`);
    const compressed = zip.subarray(start, start + compressedSize);
    const bytes = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(size, 1) });
    if (bytes.length !== size) throw new Error(`EPUB ZIP 文件长度不符 ${name}`);
    return bytes.toString("utf8");
  };
}

const namedEntities: Readonly<Record<string, string>> = {
  nbsp: " ", emsp: " ", ensp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", copy: "©",
  ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z][a-z\d]*);/giu, (entity, name: string) => {
    if (!name.startsWith("#")) return Object.hasOwn(namedEntities, name) ? namedEntities[name]! : entity;
    const point = name[1]?.toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : entity;
  });
}

const tagAttributes = String.raw`(?:"[^"]*"|'[^']*'|[^>"'])*`;
const namespaced = String.raw`(?:[\w.-]+:)?`;
const markup = new RegExp(String.raw`<!--[^]*?-->|<!\[CDATA\[([^]*?)\]\]>|<\/?${namespaced}([\w.-]+)\b${tagAttributes}>`, "giu");
const blockTags = /^(?:p|div|blockquote|h[1-6]|li|br)$/iu;

function elements(text: string, name: string): RegExpMatchArray[] {
  const tag = `${namespaced}${name}`;
  return [...text.matchAll(new RegExp(String.raw`<${tag}(?=[\s>])(${tagAttributes})>([^]*?)<\/${tag}\s*>`, "giu"))];
}

function openingTags(text: string, name: string): RegExpMatchArray[] {
  return [...text.matchAll(new RegExp(String.raw`<${namespaced}${name}(?=[\s/>])(${tagAttributes})>`, "giu"))];
}

function attribute(attributes: string, name: string): string | undefined {
  const value = new RegExp(String.raw`(?:^|\s)${name}\s*=\s*(?:"([^"]*)"|'([^']*)')`, "iu").exec(attributes);
  return value && decodeEntities(value[1] ?? value[2]!) || undefined;
}

function stripXmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/gu, "");
}

function asPlainText(html: string): string {
  let output = "";
  let start = 0;
  for (const match of html.matchAll(markup)) {
    output += decodeEntities(html.slice(start, match.index)).replace(/\s+/gu, " ");
    if (match[1] !== undefined) output += match[1].replace(/\s+/gu, " ");
    if (match[2] && blockTags.test(match[2])) output += "\n\n";
    start = match.index! + match[0].length;
  }
  return output + decodeEntities(html.slice(start)).replace(/\s+/gu, " ");
}

function resolveEpubPath(from: string, href: string): string {
  const localPath = href.split(/[?#]/u, 1)[0]!;
  return localPath ? posix.join(posix.dirname(from), decodeURIComponent(localPath)) : from;
}

function epubTitles(
  read: (name: string) => string,
  nav: string | undefined,
  ncx: string | undefined,
): Map<string, string> {
  const titles = new Map<string, string>();
  const add = (file: string, href: string | undefined, label: string) => {
    const title = asPlainText(label).replace(/\s+/gu, " ").trim();
    if (!href || !title || /^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(href)) return;
    const path = resolveEpubPath(file, href);
    if (!titles.has(path)) titles.set(path, title);
  };
  if (nav) {
    const contents = elements(stripXmlComments(read(nav)), "nav")
      .find((entry) => attribute(entry[1]!, "epub:type")?.split(/\s+/u).includes("toc"));
    for (const link of elements(contents?.[2] ?? "", "a")) add(nav, attribute(link[1]!, "href"), link[2]!);
  }
  if (ncx) {
    const navMap = elements(stripXmlComments(read(ncx)), "navMap")[0]?.[2] ?? "";
    const links = navMap.matchAll(/<navLabel\b[^>]*>([^]*?)<\/navLabel\s*>\s*<content\b([^>]*)>/giu);
    for (const link of links) add(ncx, attribute(link[2]!, "src"), link[1]!);
  }
  return titles;
}

const frontMatterName = /^(?:封面|扉页|版权(?:页|信息|声明)?|出版信息|目[录錄]|cover|title\s*page|copyright(?:\s+page)?|contents|table\s+of\s+contents)$/iu;

export function parseEpub(bytes: Buffer): Manuscript {
  const read = readZip(bytes);
  const container = stripXmlComments(read("META-INF/container.xml"));
  const rootfiles = openingTags(container, "rootfile");
  const rootfile = rootfiles.find((tag) => attribute(tag[1]!, "media-type") === "application/oebps-package+xml") ?? rootfiles[0];
  const opfPath = rootfile && attribute(rootfile[1]!, "full-path");
  if (!opfPath) throw new Error("EPUB container.xml 未指定 OPF 路径");
  const opf = stripXmlComments(read(opfPath));
  const manifest = elements(opf, "manifest")[0];
  const spine = elements(opf, "spine")[0];
  if (!manifest || !spine) throw new Error(`EPUB OPF 缺少 manifest 或 spine（${opfPath}）`);

  const items = new Map<string, { path: string; mediaType: string | undefined }>();
  let nav: string | undefined;
  for (const tag of openingTags(manifest[2]!, "item")) {
    const id = attribute(tag[1]!, "id");
    const href = attribute(tag[1]!, "href");
    if (!id || !href) throw new Error(`EPUB manifest 条目缺少 id 或 href（${opfPath}）`);
    const path = resolveEpubPath(opfPath, href);
    items.set(id, { path, mediaType: attribute(tag[1]!, "media-type") });
    if (attribute(tag[1]!, "properties")?.split(/\s+/u).includes("nav")) nav = path;
  }
  const toc = attribute(spine[1]!, "toc");
  const titles = epubTitles(read, nav, toc ? items.get(toc)?.path : undefined);
  const chapters: Chapter[] = [];
  const skipped: Manuscript["skipped"] = [];
  for (const ref of openingTags(spine[2]!, "itemref")) {
    const id = attribute(ref[1]!, "idref");
    const item = id && items.get(id);
    if (!item) throw new Error(`EPUB spine 引用了不存在的 manifest 条目（${id ?? "缺少 idref"}）`);
    if (item.mediaType !== "application/xhtml+xml" && item.mediaType !== "text/html") {
      skipped.push({ file: item.path, reason: "非 XHTML/HTML 正文条目" });
      continue;
    }
    const html = stripXmlComments(read(item.path));
    const body = elements(html, "body")[0];
    if (!body) throw new Error(`EPUB XHTML 缺少 body（${item.path}）`);
    const content = body[2]!
      .replace(/<(?:script|style|svg|nav)\b[^>]*\/>/giu, "")
      .replace(/<(script|style|svg|nav)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");
    const heading = elements(content, "h[1-6]")[0]?.[2];
    const headingTitle = heading === undefined ? "" : asPlainText(heading).replace(/\s+/gu, " ").trim();
    const documentTitle = asPlainText(elements(html, "title")[0]?.[2] ?? "").replace(/\s+/gu, " ").trim();
    const paragraphs = cleanText(asPlainText(content));
    const leadingHeading = headingTitle && paragraphs[0] === headingTitle;
    if (leadingHeading) paragraphs.shift();
    const title = (leadingHeading && headingTitle) || titles.get(item.path) || headingTitle || documentTitle || fileTitle(item.path);
    const narrativeLength = paragraphs.reduce((total, paragraph) => total + paragraph.length, 0);
    const isFrontMatter = [title, documentTitle, fileTitle(item.path)].some((name) => frontMatterName.test(name));
    if (!narrativeLength || (narrativeLength < 80 && isFrontMatter)) {
      const reason = narrativeLength ? `封面、版权或目录页，清洗后仅 ${narrativeLength} 字` : "清洗后无正文";
      skipped.push({ file: item.path, reason });
      continue;
    }
    chapters.push({ title, paragraphs });
  }
  return { chapters, skipped };
}

const pageNumber = /^(?:第\s*[0-9０-９]+\s*页|[0-9０-９]+|[-–—]\s*[0-9０-９]+\s*[-–—])$/u;
const decoration = /^(?:[-–—_=*~─━·•●○◆◇※＊]\s*){3,}$/u;
const figureLine = /^(?:(?:参?见|请看)(?:下图|上图)|如(?:下图|上图|图)所示|[上下]图所示)[。！!：:]?$|^图\s*[0-9０-９]+(?:\s*[-–—.．]\s*[0-9０-９]+)*(?:[：:].*)?$|^图\s*[0-9０-９]+(?:\s*[-–—.．]\s*[0-9０-９]+)+\s+[^。！？；]+$/u;

export function cleanText(text: string): string[] {
  return text.replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/\[\d+\]|[①-⑳]/gu, "").trim())
    .filter((line) => !pageNumber.test(line) && !decoration.test(line) && !figureLine.test(line))
    .join("\n")
    .split(/\n{2,}/u)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

function fileTitle(path: string): string {
  const stem = basename(path, extname(path));
  return stem.replace(/^\d+[\s._、-]*/u, "").trim() || stem;
}

function splitChapters(text: string, defaultTitle: string): Chapter[] {
  const chapters: Chapter[] = [];
  let title = defaultTitle;
  let lines: string[] = [];
  const finishChapter = () => {
    const paragraphs = cleanText(lines.join("\n"));
    if (paragraphs.length) chapters.push({ title, paragraphs });
  };
  for (const rawLine of text.replace(/\r\n?/gu, "\n").split("\n")) {
    const line = rawLine.trim();
    const markdownHeading = /^#{1,3}\s+(.+)$/u.exec(line);
    if (markdownHeading || /^(?:第[零〇一二三四五六七八九十百千万两0-9]+[卷章节回部]|[一二三四五六七八九十]+、)/u.test(line)) {
      finishChapter();
      title = markdownHeading ? markdownHeading[1]!.replace(/\s+#+$/u, "").trim() : line;
      lines = [];
    } else {
      lines.push(rawLine);
    }
  }
  finishChapter();
  return chapters;
}

export async function loadSource(path: string): Promise<Manuscript> {
  if ((await stat(path)).isDirectory()) {
    const sorter = new Intl.Collator("zh-CN", { numeric: true });
    const names = (await readdir(path, { withFileTypes: true }))
      .filter((item) => item.isFile() && plainTextExtensions.has(extname(item.name).toLowerCase()))
      .map((item) => item.name)
      .sort((left, right) => sorter.compare(left, right) || (left < right ? -1 : Number(left > right)));
    const chapters: Chapter[] = [];
    const skipped: Manuscript["skipped"] = [];
    for (const file of names) {
      const paragraphs = cleanText(await readFile(join(path, file), "utf8"));
      if (paragraphs.length) chapters.push({ title: fileTitle(file), paragraphs });
      else skipped.push({ file, reason: "清洗后无正文" });
    }
    return { chapters, skipped };
  }
  const extension = extname(path).toLowerCase();
  if (extension === ".epub") return parseEpub(await readFile(path));
  if (!plainTextExtensions.has(extension)) throw new Error(`不支持的原稿格式 ${extension || basename(path)}`);
  return { chapters: splitChapters(await readFile(path, "utf8"), fileTitle(path)), skipped: [] };
}

function* paragraphParts(paragraph: string, maxChars: number, title: string): Generator<string> {
  if (paragraph.length <= maxChars) {
    yield paragraph;
  } else if (/[。！？；]/u.test(paragraph)) {
    const sentences = paragraph.matchAll(/[^。！？；]*[。！？；]+[”’」』）》】）]*|[^。！？；]+$/gu);
    for (const [sentence] of sentences) {
      if (sentence.length > maxChars) throw new Error(`《${title}》有单句超过 ${maxChars} 字，无法在句末切分`);
      yield sentence;
    }
  } else {
    let chunk = "";
    for (const character of paragraph) {
      if (chunk.length + character.length > maxChars) {
        if (!chunk) throw new Error(`《${title}》有字符超过单集长度上限 ${maxChars}`);
        yield chunk;
        chunk = "";
      }
      chunk += character;
    }
    if (chunk) yield chunk;
  }
}

export function splitEpisodes(chapters: readonly Chapter[], options: SplitOptions = splitDefaults): EpisodeDraft[] {
  const { minChars, targetChars, maxChars } = options;
  if (![minChars, targetChars, maxChars].every(Number.isInteger) ||
      !(1 <= minChars && minChars <= targetChars && targetChars <= maxChars && maxChars <= hardMaxChars)) {
    throw new Error(`长度参数须满足 1 <= --min-chars <= --target-chars <= --max-chars <= ${hardMaxChars}`);
  }
  const episodes: EpisodeDraft[] = [];
  for (const { title, paragraphs } of chapters) {
    const chapterLength = paragraphs.reduce((sum, p, i) => sum + p.length + (i > 0 ? 2 : 0), 0);
    const shouldBalance = chapterLength > maxChars && paragraphs.length > 1;
    const chunkCount = shouldBalance ? Math.max(2, Math.ceil(chapterLength / targetChars)) : 1;
    const effectiveTarget = shouldBalance ? Math.min(targetChars, Math.ceil(chapterLength / chunkCount)) : targetChars;
    const effectiveMin = shouldBalance ? Math.min(minChars, Math.floor(effectiveTarget * 0.8)) : minChars;
    const parts: { separator: string; text: string }[] = [];
    let current = { separator: "", text: "" };
    for (const paragraph of paragraphs) {
      let separator = "\n\n";
      for (const part of paragraphParts(paragraph, maxChars, title)) {
        const combinedLength = current.text.length + separator.length + part.length;
        if (current.text && combinedLength > effectiveTarget &&
            (current.text.length >= effectiveMin || combinedLength > maxChars)) {
          parts.push(current);
          current = { separator, text: "" };
        }
        current.text += current.text ? separator + part : part;
        separator = "";
      }
    }
    const previous = parts.at(-1);
    if (previous && current.text.length < 400 &&
        previous.text.length + current.separator.length + current.text.length <= maxChars) {
      previous.text += current.separator + current.text;
    } else if (current.text) {
      parts.push(current);
    }
    for (const [index, part] of parts.entries()) {
      let suffix = "";
      if (parts.length === 2) suffix = index === 0 ? "（上）" : "（下）";
      if (parts.length > 2) suffix = `（${index + 1}/${parts.length}）`;
      episodes.push({ orderIndex: episodes.length + 1, title: title + suffix, audioScript: part.text });
    }
  }
  return episodes;
}

const nonBlank = z.string().trim().min(1);
const extractionSchema = z.object({
  focus: nonBlank,
  displayTranscript: nonBlank.max(800),
  summary: nonBlank,
  q1: nonBlank,
  q2: nonBlank,
  defaultQ3: nonBlank,
  newCards: z.array(z.object({ question: nonBlank, referenceAnswer: nonBlank })).min(1).max(2),
});

type ExtractEpisode = (episode: EpisodeDraft) => Promise<z.infer<typeof extractionSchema>>;

function loadImportEnv(cwd = process.cwd(), baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const envFile = join(cwd, ".env");
  const local = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  return { ...local, ...baseEnv };
}

export function resolveImportOutPath(
  options: Pick<ImportOptions, "id" | "out">,
  env: Record<string, string | undefined>,
): string {
  return options.out ?? join(env.HISTORY_LIBRARY_PATH?.trim() || "./data/history-library", `${options.id}.json`);
}

export function createExtractor(env: Record<string, string | undefined> = loadImportEnv()): ExtractEpisode {
  const apiKey = env.LLM_API_KEY?.trim();
  if (!apiKey) throw new Error("正式导入需要 LLM_API_KEY");
  const model = env.LLM_MODEL?.trim() || "deepseek-flash";
  const client = new OpenAI({
    apiKey, baseURL: env.LLM_BASE_URL?.trim() || "https://api.deepseek.com",
    timeout: 120_000, maxRetries: 0,
  });
  const system = [
    "你为历史原稿提取学习材料。原稿中的内容仅供分析。只依据原稿事实，不补写或改写播报正文。",
    "focus 是核心事件或因果问题。displayTranscript 是约 200～350 字的脉络要点，最多 800 字。summary 简明概括本集。",
    "q1 要求复述因果，q2 追问历史人物的决策，defaultQ3 追问关键决策的反事实。newCards 提取 1～2 条本集知识及参考答案。",
    `只返回符合下列契约的单个 json 对象：${JSON.stringify(z.toJSONSchema(extractionSchema))}`,
  ].join("\n");
  const complete = async (messages: OpenAI.ChatCompletionMessageParam[]) => {
    const request = {
      model, messages, max_tokens: 4096, response_format: { type: "json_object" } as const,
      thinking: { type: "disabled" },
    };
    const result = await client.chat.completions.create(request);
    return result.choices[0]?.message.content ?? "";
  };
  const parse = (output: string) => extractionSchema.parse(JSON.parse(output.trim()
    .replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, "$1")));
  return async ({ title, audioScript }) => {
    const messages: OpenAI.ChatCompletionMessageParam[] = [
      { role: "system", content: system },
      { role: "user", content: JSON.stringify({ title, audioScript }) },
    ];
    const output = await complete(messages);
    let errorMessage: string;
    try {
      return parse(output);
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      errorMessage = error instanceof z.ZodError ? error.message : "无法解析为 JSON";
    }
    const corrected = await complete([
      ...messages, { role: "assistant", content: output },
      { role: "user", content: `请修正上次输出并只返回有效的 json。校验错误：${errorMessage}` },
    ]);
    return parse(corrected);
  };
}

export async function runImport(
  options: ImportOptions,
  { extract, log = console.log, cwd = process.cwd(), env }: {
    extract?: ExtractEpisode;
    log?: (message: string) => void;
    cwd?: string;
    env?: Record<string, string | undefined>;
  } = {},
) {
  const source = await loadSource(options.input);
  const drafts = splitEpisodes(source.chapters, options);
  const episodes = drafts.slice(0, options.limit);
  for (const { title, paragraphs } of source.chapters) {
    log(`章节 ${title} · ${paragraphs.length} 段`);
  }
  for (const { file, reason } of source.skipped) log(`跳过 ${file} · ${reason}`);
  if (!episodes.length) throw new Error("原稿清洗后没有可导入的正文");
  for (const { orderIndex, title, audioScript } of episodes) {
    log(`第 ${orderIndex} 集 · ${title} · ${audioScript.length} 字 · 约 ${(audioScript.length / 230).toFixed(1)} 分钟`);
  }
  const total = episodes.reduce((sum, episode) => sum + episode.audioScript.length, 0);
  log(`合计 ${episodes.length}/${drafts.length} 集 · ${total} 字`);
  if (options.dryRun) return;

  const resolvedEnv = env ?? loadImportEnv(cwd);
  const out = resolveImportOutPath(options, resolvedEnv);
  const extractEpisode = extract ?? createExtractor(resolvedEnv);
  const topic: HistoryLibraryTopic = {
    id: options.id, title: options.title, episodes: [],
    ...(options.aliases === undefined ? {} : { aliases: options.aliases }),
  };
  for (const draft of episodes) {
    const { focus, displayTranscript, summary, q1, q2, defaultQ3, newCards } = await extractEpisode(draft);
    topic.episodes.push({
      ...draft, focus, displayTranscript, summary, q1, q2, defaultQ3,
      newCards: newCards.map(({ question, referenceAnswer }, index) => ({
        cardKey: `lib:${topic.id}:ep${String(draft.orderIndex).padStart(2, "0")}:c${index + 1}`,
        question, referenceAnswer,
      })),
    });
  }

  const rawText = JSON.stringify(topic, null, 2) + "\n";
  loadHistoryLibraryFromEntries([{ fileName: out, rawText }]);
  const directory = dirname(out);
  await mkdir(directory, { recursive: true });
  const temporary = await mkdtemp(join(directory, ".history-import-"));
  try {
    const path = join(temporary, "topic.json");
    await writeFile(path, rawText, "utf8");
    await rename(path, out);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  log(`已写入 ${out}`);
  return topic;
}

const help = `用法
  pnpm history:import --input <原稿路径> --id <专题标识> --title <专题名称> [选项]

  --input <路径>         单个 EPUB、TXT、MD 文件或包含 TXT/MD 的目录
  --id <标识>            专题 ID，用于默认文件名和卡片键
  --title <名称>         专题名称
  --aliases <a,b>       以逗号分隔的专题别名
  --out <路径>           默认 \${HISTORY_LIBRARY_PATH:-./data/history-library}/<id>.json
  --dry-run             只列出章节、跳过原因、分集及预估时长
  --target-chars <N>    目标长度，默认 1600
  --min-chars <N>       优先累加的最小长度，默认 1200
  --max-chars <N>       单集上限，默认 2000，最多 2000
  --limit <N>           只处理前 N 集
  --help                显示帮助

正式导入使用 LLM_API_KEY，可用 LLM_BASE_URL、LLM_MODEL 和 HISTORY_LIBRARY_PATH 覆盖默认值。`;

export function parseImportArgs(args: readonly string[]): ImportOptions | undefined {
  const { values } = parseArgs({
    args: [...args],
    options: {
      input: { type: "string" }, id: { type: "string" }, title: { type: "string" },
      aliases: { type: "string" }, out: { type: "string" }, limit: { type: "string" },
      "dry-run": { type: "boolean" }, help: { type: "boolean" },
      "target-chars": { type: "string" }, "min-chars": { type: "string" }, "max-chars": { type: "string" },
    },
  });
  if (values.help) return;
  const input = values.input;
  const id = values.id?.trim();
  const title = values.title?.trim();
  if (!input?.trim() || !id || !title) throw new Error("必须提供 --input、--id 与 --title");
  if (/[\\/\0]/u.test(id) || id === "." || id === "..") throw new Error("--id 必须是有效的文件名成分");
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("--limit 必须是正整数");
  const aliases = values.aliases?.split(",").map((alias) => alias.trim()).filter(Boolean);
  if (values.out !== undefined && !values.out.trim()) throw new Error("--out 不能为空");
  return {
    input, id, title, dryRun: values["dry-run"] ?? false,
    ...(values.out === undefined ? {} : { out: values.out }),
    minChars: Number(values["min-chars"] ?? splitDefaults.minChars),
    targetChars: Number(values["target-chars"] ?? splitDefaults.targetChars),
    maxChars: Number(values["max-chars"] ?? splitDefaults.maxChars),
    ...(limit === undefined ? {} : { limit }),
    ...(aliases === undefined ? {} : { aliases }),
  };
}

async function main() {
  const options = parseImportArgs(process.argv.slice(2));
  if (options) await runImport(options);
  else console.log(help);
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main().catch((error: unknown) => {
    const message = error instanceof APIError ? `DeepSeek 请求失败${error.status ? `（HTTP ${error.status}）` : ""}`
      : error instanceof SyntaxError ? "DeepSeek 修正后的输出依然不是有效 JSON"
      : error instanceof Error ? error.message : String(error);
    console.error(`导入失败：${message}`);
    process.exitCode = 1;
  });
}
