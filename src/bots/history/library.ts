export interface HistoryLibraryCard {
  cardKey: string;
  question: string;
  referenceAnswer: string;
}

export interface HistoryLibraryEpisode {
  orderIndex: number;
  title: string;
  focus: string;
  audioScript: string;
  displayTranscript: string;
  summary: string;
  q1: string;
  q2: string;
  defaultQ3: string;
  newCards: HistoryLibraryCard[];
}

export interface HistoryLibraryTopic {
  id: string;
  title: string;
  aliases?: string[];
  episodes: HistoryLibraryEpisode[];
}

export interface HistoryLibrary {
  topics: HistoryLibraryTopic[];
}

const normalize = (value: string) => value.trim().toLowerCase();

function invalid(path: string, message: string): never {
  throw new Error(`${path}: ${message}`);
}

function parseFile(fileName: string, rawText: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } finally {
    if (parsed === undefined) invalid(`${fileName} JSON`, "不是合法的 JSON");
  }
  return parsed;
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(path, "应为对象");
  return value as Record<string, unknown>;
}

function array(value: unknown, path: string, min: number, max = Infinity): readonly unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    invalid(path, max === Infinity ? `应为至少包含 ${min} 项的数组` : `应为包含 ${min}–${max} 项的数组`);
  }
  return value;
}

function nonBlank(value: unknown, path: string, max = Infinity): string {
  if (typeof value !== "string" || !value.trim()) invalid(path, "应为非空字符串");
  if (value.length > max) invalid(path, `长度不得超过 ${max}`);
  return value;
}

export function loadHistoryLibraryFromEntries(
  entries: ReadonlyArray<{ fileName: string; rawText: string }>,
): HistoryLibrary {
  const topicKeys = new Map<string, { index: number; path: string }>();
  const cardKeys = new Map<string, string>();
  const topics = entries.map(({ fileName, rawText }, topicIndex): HistoryLibraryTopic => {
    const input = object(parseFile(fileName, rawText), `${fileName} topic`);
    const id = nonBlank(input.id, `${fileName} id`);
    const title = nonBlank(input.title, `${fileName} title`);
    const registerTopicKey = (value: string, path: string) => {
      const key = normalize(value);
      const previous = topicKeys.get(key);
      if (previous && previous.index !== topicIndex) invalid(path, `卷目标识与 ${previous.path} 重复`);
      topicKeys.set(key, { index: topicIndex, path });
    };
    registerTopicKey(id, `${fileName} id`);
    registerTopicKey(title, `${fileName} title`);
    const aliases = input.aliases === undefined ? undefined : array(input.aliases, `${fileName} aliases`, 0)
      .map((alias, index) => {
        const path = `${fileName} aliases[${index}]`;
        const value = nonBlank(alias, path);
        registerTopicKey(value, path);
        return value;
      });
    const episodes = array(input.episodes, `${fileName} episodes`, 1).map((value, episodeIndex): HistoryLibraryEpisode => {
      const path = `${fileName} episodes[${episodeIndex}]`;
      const episode = object(value, path);
      const orderIndex = episodeIndex + 1;
      if (episode.orderIndex !== orderIndex) invalid(`${path}.orderIndex`, `应为 ${orderIndex}，序号必须从 1 开始连续递增`);
      const newCards = array(episode.newCards, `${path}.newCards`, 1, 2).map((value, cardIndex): HistoryLibraryCard => {
        const cardPath = `${path}.newCards[${cardIndex}]`;
        const card = object(value, cardPath);
        const keyPath = `${cardPath}.cardKey`;
        const cardKey = nonBlank(card.cardKey, keyPath);
        if (!cardKey.startsWith("lib:")) invalid(keyPath, "必须以 lib: 开头");
        const previous = cardKeys.get(cardKey);
        if (previous) invalid(keyPath, `cardKey 与 ${previous} 重复`);
        cardKeys.set(cardKey, keyPath);
        return {
          cardKey,
          question: nonBlank(card.question, `${cardPath}.question`),
          referenceAnswer: nonBlank(card.referenceAnswer, `${cardPath}.referenceAnswer`),
        };
      });
      return {
        orderIndex,
        title: nonBlank(episode.title, `${path}.title`),
        focus: nonBlank(episode.focus, `${path}.focus`),
        audioScript: nonBlank(episode.audioScript, `${path}.audioScript`, 2000),
        displayTranscript: nonBlank(episode.displayTranscript, `${path}.displayTranscript`, 800),
        summary: nonBlank(episode.summary, `${path}.summary`),
        q1: nonBlank(episode.q1, `${path}.q1`),
        q2: nonBlank(episode.q2, `${path}.q2`),
        defaultQ3: nonBlank(episode.defaultQ3, `${path}.defaultQ3`),
        newCards,
      };
    });
    return { id, title, ...(aliases === undefined ? {} : { aliases }), episodes };
  });
  return { topics };
}

export function resolveHistoryTopic(library: HistoryLibrary, query?: string): HistoryLibraryTopic | undefined {
  if (query === undefined) return library.topics[0];
  const key = normalize(query);
  return library.topics.find(({ id, title, aliases }) =>
    [id, title, ...(aliases ?? [])].some((value) => normalize(value) === key));
}
