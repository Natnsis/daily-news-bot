import type { Telegram } from "telegraf";
import { prisma } from "../lib/prisma.js";
import {
  escapeHtml,
  findArticlesToPost,
  formatNewsMessage,
  getAvailableCategories,
  toHistoryEntry,
} from "./newsService.js";

const HISTORY_LIMIT = 200;

// Optional sign-off per channel, as JSON: {"-1001234567890": "@mychannel"}.
// Telegram doesn't let a separate watermark bot edit posts made by this bot.
function loadWatermarks(): Record<string, unknown> {
  try {
    return JSON.parse(process.env.CHANNEL_WATERMARKS || "{}") ?? {};
  } catch {
    console.error("CHANNEL_WATERMARKS is not valid JSON; posting without watermarks.");
    return {};
  }
}
const watermarks = loadWatermarks();

function addWatermark(message: string, channelId: string): string {
  const watermark = watermarks[channelId];
  return typeof watermark === "string" && watermark
    ? `${message}\n\n${escapeHtml(watermark)}`
    : message;
}

const postingChannels = new Set<string>();

export type PostResult =
  | { status: "posted"; count: number }
  | { status: "no-news"; category: string }
  | { status: "busy" }
  | { status: "missing" };

// The only way news reaches a channel, so scheduled posts and "Post Now" share
// one history and can never send the same stories side by side.
export async function postNews(
  telegram: Telegram,
  channelId: string,
): Promise<PostResult> {
  if (postingChannels.has(channelId)) return { status: "busy" };
  postingChannels.add(channelId);

  try {
    const config = await prisma.channelConfig.findUnique({
      where: { id: channelId },
    });
    if (!config) return { status: "missing" };

    const allowed = getAvailableCategories();
    const configured = config.categories.filter((c) => allowed.includes(c));
    const categories = configured.length > 0 ? configured : ["general"];
    // Start with a random category; fall back to the others if it has nothing new.
    const start = Math.floor(Math.random() * categories.length);
    const ordered = [...categories.slice(start), ...categories.slice(0, start)];

    for (const category of ordered) {
      const articles = await findArticlesToPost(category, config.sentArticleUrls);
      if (articles.length === 0) continue;

      // Saved before sending: if anything fails afterwards we lose a few
      // stories rather than risk repeating them.
      await prisma.channelConfig.update({
        where: { id: channelId },
        data: {
          sentArticleUrls: [
            ...config.sentArticleUrls,
            ...articles.map(toHistoryEntry),
          ].slice(-HISTORY_LIMIT),
        },
      });
      await telegram.sendMessage(channelId, addWatermark(formatNewsMessage(articles, category), channelId), {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      });
      await prisma.channelConfig.update({
        where: { id: channelId },
        data: { lastPostedAt: new Date() },
      });
      return { status: "posted", count: articles.length };
    }

    return { status: "no-news", category: ordered[0] ?? "general" };
  } finally {
    postingChannels.delete(channelId);
  }
}
