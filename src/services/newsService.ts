import axios from "axios";
import dotenv from "dotenv";

dotenv.config();

const NEWS_API_BASE_URL = "https://newsapi.org/v2";
const API_KEY = process.env.NEWS_API_KEY;

// Bot is scoped to tech news + general world news only, by design.
export const CATEGORIES = ["technology", "general"] as const;
export type Category = (typeof CATEGORIES)[number];

// NewsAPI's own category labels are unreliable (cricket under "technology", NFL
// under "general"), so each category is a fixed list of outlets instead.
const CATEGORY_SOURCES: Record<Category, string> = {
  technology: "techcrunch,the-verge,wired",
  general: "bbc-news,al-jazeera-english",
};
const MAX_ARTICLE_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const UNWANTED_TITLE =
  /gift guide|\bgifts\b|best .*deals|\$\d+ off|on[- ]sale|newspaper headlines/i;
const UNWANTED_URL = /\/sports?\//i;

export interface Article {
  title: string;
  description: string;
  detail?: string;
  url: string;
  source: string;
  publishedAt: string;
}

const COMMON_WORDS = new Set(
  "says said after over with from into that this what when have been will their about more than amid news latest live update updates report reports".split(" "),
);

// Outlets add tracking parameters or fragments; the page itself is the same.
function getUrlKey(url: string): string {
  return url
    .replace(/[?#].*$/, "")
    .replace(/^https?:\/\/(www\.)?/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

// Significant headline words, cut to 5 letters so "trained" matches "training".
function getStoryWords(title: string): Set<string> {
  const words = title.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
  return new Set(
    words.filter((word) => !COMMON_WORDS.has(word)).map((word) => word.slice(0, 5)),
  );
}

function isSameStory(a: Set<string>, b: Set<string>): boolean {
  const shared = [...a].filter((word) => b.has(word)).length;
  return shared >= 3 && shared / Math.min(a.size, b.size) >= 0.5;
}

// History entries are "<url>#<headline words>", so a story can be recognised
// later even when another outlet covers it. Older entries are plain URLs.
export function toHistoryEntry(article: Article): string {
  const url = article.url.replace(/#.*$/, "");
  return `${url}#${[...getStoryWords(article.title)].join("-")}`;
}

function getHistoryWords(entry: string): Set<string> {
  const [url = "", words] = entry.split("#");
  if (words) return new Set(words.split("-"));
  // Plain URL: most outlets put the headline in the last part of the path.
  return getStoryWords(getUrlKey(url).split("/").pop() ?? "");
}

export async function findArticlesToPost(
  category: string,
  history: string[],
  desiredCount = 3,
): Promise<Article[]> {
  const seenUrls = new Set(history.map(getUrlKey));
  const seenStories = history.map(getHistoryWords);
  const bySource = new Map<string, Article[]>();

  for (const article of await fetchTopHeadlines(category)) {
    const urlKey = getUrlKey(article.url);
    const words = getStoryWords(article.title);
    const age = Date.now() - Date.parse(article.publishedAt);
    if (
      seenUrls.has(urlKey) ||
      seenStories.some((seen) => isSameStory(seen, words)) ||
      !(age <= MAX_ARTICLE_AGE_MS) ||
      UNWANTED_TITLE.test(article.title) ||
      UNWANTED_URL.test(article.url)
    ) {
      continue;
    }
    seenUrls.add(urlKey);
    seenStories.push(words);
    bySource.set(article.source, [
      ...(bySource.get(article.source) ?? []),
      article,
    ]);
  }

  // Take turns between outlets so one prolific source can't fill the post.
  const selected: Article[] = [];
  const queues = [...bySource.values()];
  while (selected.length < desiredCount && queues.some((q) => q.length > 0)) {
    for (const queue of queues) {
      const article = queue.shift();
      if (article && selected.length < desiredCount) selected.push(article);
    }
  }
  return Promise.all(selected.map(addDetail));
}

const MAX_DETAIL_LENGTH = 420;
const BOILERPLATE =
  /^(watch|image|listen|read more|related)\b|posts from this (topic|author)|originally appeared|original version of this story|newsletter|sign up|subscribe|cookies|if you buy something|all rights reserved/i;

function decodeEntities(value: string): string {
  const named: Record<string, string> = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
    rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", mdash: "—", ndash: "–", hellip: "…",
  };
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] !== "#") return named[code.toLowerCase()] ?? match;
    const point = /^#x/i.test(code)
      ? parseInt(code.slice(2), 16)
      : parseInt(code.slice(1), 10);
    return point <= 0x10ffff ? String.fromCodePoint(point) : match;
  });
}

function extractParagraphs(html: string): string[] {
  const clean = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
  return [...clean.matchAll(/<p[\s>][\s\S]*?<\/p>/gi)]
    .map((match) =>
      normalizeText(
        decodeEntities(match[0].replace(/<[^>]+>/g, "")).replace(
          // Zero-width characters, and BBC's screen-reader label on links.
          /[\u200b-\u200d\u2060\ufeff]|, external\b/g,
          "",
        ),
      ),
    )
    .filter((text) => text.length >= 60 && /[.!?]["”’']?$/.test(text))
    .filter((text) => !BOILERPLATE.test(text));
}

function getWords(value: string): Set<string> {
  return new Set(value.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);
}

// True when most of the shorter text's words already appear in the other.
function isRepeat(a: string, b: string): boolean {
  const [small, large] = [getWords(a), getWords(b)].sort((x, y) => x.size - y.size);
  if (!small || !large || small.size === 0) return false;
  return [...small].filter((word) => large.has(word)).length / small.size > 0.6;
}

// NewsAPI only supplies a one-line description, so add a short excerpt (whole
// sentences only) from the opening of the article itself.
async function addDetail(article: Article): Promise<Article> {
  try {
    const { data } = await axios.get<string>(article.url, {
      timeout: 10_000,
      maxContentLength: 5_000_000,
      responseType: "text",
      headers: { "User-Agent": "Mozilla/5.0" },
    });

    let detail = "";
    for (const paragraph of extractParagraphs(data).slice(0, 5)) {
      // Only skip repeats at the start: a gap later on could orphan a quote.
      if (!detail && isRepeat(paragraph, article.description)) continue;
      const sentences = paragraph.split(/(?<=[.!?]["”’']?)\s+(?=["“‘']?\p{Lu})/u);
      for (const sentence of sentences) {
        const next = detail ? `${detail} ${sentence}` : sentence;
        if (next.length > MAX_DETAIL_LENGTH) return { ...article, detail };
        detail = next;
      }
    }
    return { ...article, detail };
  } catch (error: any) {
    console.warn(`No extra detail for ${article.url}:`, error.message);
    return article;
  }
}

function normalizeText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function trimText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  const cut = value.slice(0, maxLength - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${cut.slice(0, lastSpace > 0 ? lastSpace : cut.length)}…`;
}

export function getAvailableCategories(): string[] {
  return [...CATEGORIES];
}

export function getCategoryLabel(category: string): string {
  if (category === "general") return "World";
  return category.charAt(0).toUpperCase() + category.slice(1).toLowerCase();
}

export function getCategoryEmoji(category: string): string {
  return category === "technology" ? "💻" : "🌍";
}

export async function fetchTopHeadlines(
  category = "general",
): Promise<Article[]> {
  try {
    const response = await axios.get(`${NEWS_API_BASE_URL}/top-headlines`, {
      params: {
        sources:
          CATEGORY_SOURCES[category as Category] ?? CATEGORY_SOURCES.general,
        pageSize: 100,
        apiKey: API_KEY,
      },
    });

    if (response.data.status !== "ok") {
      throw new Error(`NewsAPI Error: ${response.data.message}`);
    }

    return (response.data.articles as Array<Record<string, unknown>>)
      .map((article) => ({
        title: normalizeText(String(article.title ?? "")),
        description: trimText(
          normalizeText(String(article.description ?? article.content ?? "")),
          220,
        ),
        url: normalizeText(String(article.url ?? "")),
        source: normalizeText(
          String(
            typeof article.source === "object" &&
              article.source !== null &&
              "name" in article.source
              ? (article.source as { name?: unknown }).name ?? "NewsAPI"
              : "NewsAPI",
          ),
        ),
        publishedAt: normalizeText(String(article.publishedAt ?? "")),
      }))
      .filter((article) => article.title && article.url);
  } catch (error: any) {
    console.error("Error fetching NewsAPI articles:", error.message);
    return [];
  }
}

export function formatNoNewsMessage(category: string, channelName: string): string {
  return `Nothing was posted to ${channelName} because NewsAPI had no unsent ${getCategoryLabel(category)} stories available right now.`;
}

// Escapes text we do not control (articles, channel names, timezones) for
// parse_mode: "HTML".
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Opening lines, rotated so posts read like the channel owner wrote them.
const INTROS: Record<Category, string[]> = {
  technology: [
    "Some tech stories worth a read 👇",
    "What's going on in tech right now:",
    "A few things in tech that caught my eye:",
    "Catching up on tech? Start here 👇",
  ],
  general: [
    "What's happening around the world 👇",
    "A few world stories worth knowing about:",
    "Around the world right now:",
    "Some world news to catch up on 👇",
  ],
};

// Returns Telegram HTML: send it with parse_mode "HTML".
export function formatNewsMessage(articles: Article[], category: string): string {
  const intros = INTROS[category as Category] ?? INTROS.general;
  const intro = intros[Math.floor(Math.random() * intros.length)] ?? "";
  const stories = articles.map((article) =>
    [
      `<b><a href="${escapeHtml(article.url)}">${escapeHtml(article.title)}</a></b>`,
      ...(article.description ? [escapeHtml(article.description)] : []),
      ...(article.detail ? ["", escapeHtml(article.detail), ""] : []),
      `<i>${escapeHtml(article.source)}</i>`,
    ].join("\n"),
  );

  return [intro, ...stories].join("\n\n");
}

// Used by /test: shows stories exactly as a channel post would.
export function formatPreviewDigest(byCategory: Record<string, Article[]>): string {
  const sections = CATEGORIES.filter(
    (category) => (byCategory[category] ?? []).length > 0,
  ).map((category) => formatNewsMessage(byCategory[category] ?? [], category));

  return ["🧪 <i>Preview only, not posted to any channel</i>", ...sections].join(
    "\n\n",
  );
}
