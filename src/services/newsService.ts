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
  url: string;
  source: string;
  publishedAt: string;
}

export async function findArticlesToPost(
  category: string,
  sentArticleUrls: string[],
  desiredCount = 3,
): Promise<Article[]> {
  const seenUrls = new Set(sentArticleUrls);
  const bySource = new Map<string, Article[]>();

  for (const article of await fetchTopHeadlines(category)) {
    const age = Date.now() - Date.parse(article.publishedAt);
    if (
      seenUrls.has(article.url) ||
      !(age <= MAX_ARTICLE_AGE_MS) ||
      UNWANTED_TITLE.test(article.title) ||
      UNWANTED_URL.test(article.url)
    ) {
      continue;
    }
    seenUrls.add(article.url);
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
  return selected;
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

// Article text is untrusted, so escape it for parse_mode: "HTML".
function escapeHtml(value: string): string {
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
