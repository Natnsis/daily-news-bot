import axios from "axios";
import dotenv from "dotenv";

dotenv.config();

const NEWS_API_BASE_URL = "https://newsapi.org/v2";
const API_KEY = process.env.NEWS_API_KEY;

// Bot is scoped to tech news + general world news only, by design.
export const CATEGORIES = ["technology", "general"] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Article {
  title: string;
  description: string;
  url: string;
  source: string;
  publishedAt: string;
}

export interface FetchArticlesOptions {
  category?: string;
  page?: number;
  pageSize?: number;
}

export async function findArticlesToPost(
  category: string,
  sentArticleUrls: string[],
  desiredCount = 5,
): Promise<Article[]> {
  const sentUrlSet = new Set(sentArticleUrls);
  const selected: Article[] = [];

  for (let page = 1; page <= 3 && selected.length < desiredCount; page += 1) {
    const batch = await fetchTopHeadlines(category, "us", 10, page);

    for (const article of batch) {
      if (sentUrlSet.has(article.url)) {
        continue;
      }

      sentUrlSet.add(article.url);
      selected.push(article);

      if (selected.length >= desiredCount) {
        break;
      }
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

  return `${value.slice(0, maxLength - 3).trimEnd()}...`;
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
  country = "us",
  pageSize = 10,
  page = 1,
): Promise<Article[]> {
  try {
    const response = await axios.get(`${NEWS_API_BASE_URL}/top-headlines`, {
      params: {
        category,
        country,
        page,
        pageSize,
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

export function formatNewsMessage(articles: Article[], category: string): string {
  const headerCategory = getCategoryLabel(category);
  const emoji = getCategoryEmoji(category);
  const lines = [`${emoji} Daily ${headerCategory} Update`, "Source: NewsAPI", ""];

  articles.slice(0, 5).forEach((article, index) => {
    lines.push(`${index + 1}. ${article.title}`);
    if (article.description) {
      lines.push(`   ${article.description}`);
    }
    lines.push(`   From: ${article.source}`);
    lines.push(`   Read: ${article.url}`);
    lines.push("");
  });

  return lines.join("\n").trim();
}

// Escapes legacy Telegram Markdown entity characters so untrusted text
// (article titles/URLs from NewsAPI) can't break parse_mode: "Markdown".
function escapeMarkdown(value: string): string {
  return value.replace(/([_*`[])/g, "\\$1");
}

// Used by /test: a quick, DB-free sanity check of the news pipeline.
export function formatPreviewDigest(byCategory: Record<string, Article[]>): string {
  const lines = ["🧪 **Live preview** (not posted to any channel)", ""];

  for (const category of CATEGORIES) {
    const articles = byCategory[category] ?? [];
    const emoji = getCategoryEmoji(category);
    lines.push(`${emoji} *${getCategoryLabel(category)}*`);

    if (articles.length === 0) {
      lines.push("   No articles available right now.");
    } else {
      articles.forEach((article, index) => {
        lines.push(`   ${index + 1}. ${escapeMarkdown(article.title)}`);
        lines.push(`      ${escapeMarkdown(article.url)}`);
      });
    }
    lines.push("");
  }

  return lines.join("\n").trim();
}
