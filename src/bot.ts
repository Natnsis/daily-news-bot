import { Telegraf, Markup, Context } from "telegraf";
import dotenv from "dotenv";
import { prisma } from "./lib/prisma.js";
import { startScheduler } from "./services/scheduler.js";
import {
  escapeHtml,
  findArticlesToPost,
  formatNoNewsMessage,
  formatPreviewDigest,
  getAvailableCategories,
  getCategoryEmoji,
  getCategoryLabel,
  toHistoryEntry,
} from "./services/newsService.js";
import { postNews } from "./services/poster.js";
import { DateTime } from "luxon";
import { formatBugReport } from "./lib/errorReport.js";

dotenv.config();

const bot = new Telegraf<Context>(process.env.TELEGRAM_BOT_TOKEN!);

// State management for setup wizard
interface SetupState {
  step:
    | "AWAITING_CHANNEL"
    | "AWAITING_CATEGORIES"
    | "AWAITING_TIMING_TYPE"
    | "AWAITING_SPECIFIC_TIMES"
    | "AWAITING_FREQUENCY";
  channelId?: string;
  channelName?: string;
  categories: string[];
  isRandom?: boolean;
  scheduledTimes: string[];
  postsPerDay: number;
}

interface StoredChannelConfig {
  id: string;
  name: string | null;
  ownerId: bigint;
  categories: string[];
  sentArticleUrls?: string[];
  scheduledTimes: string[];
  postsPerDay: number;
  isRandom: boolean;
  timezone: string;
  lastPostedAt: Date | null;
  nextRunAt: Date | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const userStates = new Map<number, SetupState>();

function getConfiguredCategories(categories: string[]): string[] {
  const allowed = new Set(getAvailableCategories());
  const filtered = categories.filter((category) => allowed.has(category));
  return filtered.length > 0 ? filtered : ["general"];
}

function buildCategoryKeyboard(selectedCategories: string[]) {
  const buttons = getAvailableCategories().map((category) => {
    const isSelected = selectedCategories.includes(category);
    return Markup.button.callback(
      `${isSelected ? "✅ " : ""}${getCategoryEmoji(category)} ${getCategoryLabel(category)}`,
      `setup_toggle_${category}`,
    );
  });

  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2));
  }
  rows.push([
    Markup.button.callback("✅ Done Selecting", "setup_categories_done"),
  ]);

  return Markup.inlineKeyboard(rows);
}

const HELP_TEXT =
  "🤖 **Daily News Bot**\n\n" +
  "I post 💻 Technology and 🌍 World news to your Telegram channels on a schedule you control — set it up once and forget about it.\n\n" +
  "**Commands**\n" +
  "/setup — register a new channel (forward a message from it, or send its @username)\n" +
  "/config — manage your channels (categories, timing, pause/resume, delete)\n" +
  "/test — live preview of Technology + World news (doesn't touch your channels)\n" +
  "/status — quick health check across all your channels\n" +
  "/cancel — cancel whatever setup step you're in\n" +
  "/help — show this message\n\n" +
  "**How to add a channel**\n" +
  "1. Add me to your channel as an **administrator**\n" +
  "2. Send /setup here, then forward any message from that channel\n" +
  "3. Pick categories and a posting schedule\n\n" +
  "I check the schedule every minute and post automatically — no manual triggering needed.";

// Welcome message
bot.start((ctx) => {
  ctx.reply(HELP_TEXT, { parse_mode: "Markdown" });
});

bot.help((ctx) => {
  ctx.reply(HELP_TEXT, { parse_mode: "Markdown" });
});

bot.command("cancel", (ctx) => {
  const userId = ctx.from.id;
  if (userStates.delete(userId)) {
    ctx.reply("❌ Setup cancelled.");
  } else {
    ctx.reply("Nothing to cancel.");
  }
});

// Stories each user has already previewed, so repeated /test runs show new ones.
const previewHistory = new Map<number, string[]>();

// Live preview of the news pipeline — no DB, no saved channels involved.
bot.command("test", async (ctx) => {
  await ctx.reply(
    "🧪 Pulling a live preview from NewsAPI... this does not touch any of your saved channels.",
  );

  try {
    const userId = ctx.from.id;
    const loadPreview = async (seen: string[]) => {
      const technology = await findArticlesToPost("technology", seen, 2);
      const history = [...seen, ...technology.map(toHistoryEntry)];
      const general = await findArticlesToPost("general", history, 2);
      return {
        technology,
        general,
        history: [...history, ...general.map(toHistoryEntry)],
      };
    };

    const seen = previewHistory.get(userId) ?? [];
    let preview = await loadPreview(seen);
    // Every current story has been previewed: start again from the top.
    if (
      seen.length > 0 &&
      preview.technology.length + preview.general.length === 0
    ) {
      preview = await loadPreview([]);
    }
    const { technology, general, history } = preview;
    previewHistory.set(userId, history);

    if (technology.length === 0 && general.length === 0) {
      return ctx.reply(
        "⚠️ NewsAPI returned no articles just now. Double-check NEWS_API_KEY, or try again shortly.",
      );
    }

    const digest = formatPreviewDigest({ technology, general });
    await ctx.reply(digest, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  } catch (err) {
    console.error("Preview failed:", err);
    await ctx.reply(formatBugReport("/test", err));
  }
});

bot.command("status", async (ctx) => {
  const userId = ctx.from.id;
  const configs = (await prisma.channelConfig.findMany({
    where: { ownerId: BigInt(userId) },
  })) as StoredChannelConfig[];

  if (configs.length === 0) {
    return ctx.reply("No channels configured yet. Use /setup to add one.");
  }

  const lines = ["📊 <b>Status Overview</b>", ""];
  for (const config of configs) {
    lines.push(
      `📺 <b>${escapeHtml(config.name ?? config.id)}</b> — ${config.isActive ? "✅ Active" : "⏸ Paused"}`,
      `   Categories: ${config.categories.map(getCategoryLabel).join(", ")}`,
      `   Next post: ${escapeHtml(getNextRunLabel(config))}`,
      `   Last posted: ${config.lastPostedAt ? DateTime.fromJSDate(config.lastPostedAt).setZone(config.timezone || "UTC").toFormat("yyyy-MM-dd HH:mm") : "never"}`,
      "",
    );
  }

  ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
});

// Setup command
bot.command("setup", async (ctx) => {
  const userId = ctx.from.id;
  userStates.set(userId, {
    step: "AWAITING_CHANNEL",
    categories: [],
    scheduledTimes: [],
    postsPerDay: 1,
  });

  ctx.reply(
    "🚀 Let's set up your channel!\n\nPlease **forward a message** from the channel here, or send the channel **username** (e.g., @mychannel).",
    { parse_mode: "Markdown" },
  );
});

bot.command("config", async (ctx) => {
  const userId = ctx.from.id;
  const configs = await prisma.channelConfig.findMany({
    where: { ownerId: BigInt(userId) },
  });

  if (configs.length === 0) {
    return ctx.reply("No channels configured yet. Use /setup to add one.");
  }

  const buttons = configs.map((c) => [
    Markup.button.callback(`📺 ${c.name || c.id}`, `manage_${c.id}`),
  ]);
  ctx.reply(
    "🛠 Your Configured Channels:\nSelect a channel to manage:",
    Markup.inlineKeyboard(buttons),
  );
});

// Runs before every per-channel action below: only the user who configured a
// channel may view, change, post to, or delete it.
bot.action(
  /(?:manage|pause|resume|confirm_delete|delete_final|edit_cat|edit_time|trigger_post)_(.+)/,
  async (ctx, next) => {
    const channelId = (ctx.match as any)[1];
    const config = await prisma.channelConfig.findUnique({
      where: { id: channelId },
      select: { ownerId: true },
    });
    if (!config || config.ownerId !== BigInt(ctx.from.id)) {
      return ctx.answerCbQuery("❌ Channel not found, or it isn't yours.");
    }
    return next();
  },
);

bot.action(/manage_(.+)/, async (ctx) => {
  const channelId = (ctx.match as any)[1];
  return manageChannelPanel(ctx, channelId);
});

bot.action(/pause_(.+)/, async (ctx) => {
  const channelId = (ctx.match as any)[1];
  await prisma.channelConfig.update({
    where: { id: channelId },
    data: { isActive: false },
  });
  await ctx.answerCbQuery("⏸ Posting paused.");
  return manageChannelPanel(ctx, channelId);
});

bot.action(/resume_(.+)/, async (ctx) => {
  const channelId = (ctx.match as any)[1];
  await prisma.channelConfig.update({
    where: { id: channelId },
    data: { isActive: true },
  });
  await ctx.answerCbQuery("▶️ Posting resumed.");
  return manageChannelPanel(ctx, channelId);
});

async function manageChannelPanel(ctx: Context, channelId: string) {
  const config = (await prisma.channelConfig.findUnique({
    where: { id: channelId },
  })) as StoredChannelConfig | null;
  if (!config) {
    return ctx.reply("Config not found.");
  }

  const message =
    `⚙️ <b>Managing: ${escapeHtml(config.name ?? config.id)}</b>\n\n` +
    `Categories: ${config.categories.map(getCategoryLabel).join(", ")}\n` +
    `Timing: ${config.isRandom ? "🎲 Random" : "🕒 " + config.scheduledTimes.join(", ")}\n` +
    `Frequency: ${config.postsPerDay} per day\n` +
    `Next post: ${escapeHtml(getNextRunLabel(config))}\n` +
    `Status: ${config.isActive ? "✅ Active" : "⏸ Paused"}`;

  return ctx.editMessageText(message, {
    parse_mode: "HTML",
    ...Markup.inlineKeyboard([
      [Markup.button.callback("📢 Post Now", `trigger_post_${channelId}`)],
      [Markup.button.callback("📂 Change Categories", `edit_cat_${channelId}`)],
      [Markup.button.callback("⏰ Change Timing", `edit_time_${channelId}`)],
      [
        config.isActive
          ? Markup.button.callback("⏸ Pause Posting", `pause_${channelId}`)
          : Markup.button.callback("▶️ Resume Posting", `resume_${channelId}`),
      ],
      [
        Markup.button.callback(
          "🗑 Delete Config",
          `confirm_delete_${channelId}`,
        ),
      ],
      [Markup.button.callback("⬅️ Back to List", "config")],
    ]),
  });
}

function getNextRunLabel(config: StoredChannelConfig): string {
  if (!config.isActive) return "—";
  if (config.isRandom) return "🎲 randomly generated each day";
  if (config.scheduledTimes.length === 0) return "not scheduled yet";

  const now = DateTime.now().setZone(config.timezone || "UTC");
  const todayTimes = config.scheduledTimes
    .map((t) => {
      const [h, m] = t.split(":").map(Number);
      return now.set({ hour: h, minute: m, second: 0, millisecond: 0 });
    })
    .sort((a, b) => a.toMillis() - b.toMillis());

  const upcoming = todayTimes.find((t) => t > now);
  const next = upcoming ?? todayTimes[0]?.plus({ days: 1 });
  if (!next) return "not scheduled yet";

  return `🕒 ${next.toFormat("HH:mm")} ${config.timezone} (${next.toRelative()})`;
}

bot.action(/confirm_delete_(.+)/, async (ctx) => {
  const channelId = (ctx.match as any)[1];
  ctx.editMessageText(
    "⚠️ Are you sure you want to delete this configuration?",
    Markup.inlineKeyboard([
      [Markup.button.callback("❌ Yes, Delete", `delete_final_${channelId}`)],
      [Markup.button.callback("⬅️ Cancel", `manage_${channelId}`)],
    ]),
  );
});

bot.action(/delete_final_(.+)/, async (ctx) => {
  const channelId = (ctx.match as any)[1];
  await prisma.channelConfig.delete({ where: { id: channelId } });
  ctx.answerCbQuery("Configuration deleted.");
  ctx.editMessageText("✅ Configuration removed successfully.");
});

bot.action(/edit_cat_(.+)/, async (ctx) => {
  const channelId = (ctx.match as any)[1];
  const config = (await prisma.channelConfig.findUnique({
    where: { id: channelId },
  })) as StoredChannelConfig | null;
  if (!config) return;

  const userId = ctx.from!.id;
  userStates.set(userId, {
    step: "AWAITING_CATEGORIES",
    channelId: config.id,
    channelName: config.name ?? config.id,
    categories: getConfiguredCategories(config.categories),
    scheduledTimes: config.scheduledTimes,
    postsPerDay: config.postsPerDay,
    isRandom: config.isRandom,
  });

  await ctx.editMessageText(
    "Select news categories:",
    buildCategoryKeyboard(getConfiguredCategories(config.categories)),
  );
});

bot.action(/edit_time_(.+)/, async (ctx) => {
  const channelId = (ctx.match as any)[1];
  const config = (await prisma.channelConfig.findUnique({
    where: { id: channelId },
  })) as StoredChannelConfig | null;
  if (!config) return;

  const userId = ctx.from!.id;
  userStates.set(userId, {
    step: "AWAITING_TIMING_TYPE",
    channelId: config.id,
    channelName: config.name ?? config.id,
    categories: getConfiguredCategories(config.categories),
    scheduledTimes: config.scheduledTimes,
    postsPerDay: config.postsPerDay,
    isRandom: config.isRandom,
  });

  await ctx.editMessageText(
    "⏰ How would you like the posts to be timed?",
    Markup.inlineKeyboard([
      [Markup.button.callback("🕒 Specific Times", "timing_specific")],
      [Markup.button.callback("🎲 Random Times", "timing_random")],
    ]),
  );
});

bot.action("config", async (ctx) => {
  const userId = ctx.from!.id;
  const configs = await prisma.channelConfig.findMany({
    where: { ownerId: BigInt(userId) },
  });

  if (configs.length === 0) {
    return ctx.editMessageText(
      "No channels configured yet. Use /setup to add one.",
    );
  }

  const buttons = configs.map((c) => [
    Markup.button.callback(`📺 ${c.name || c.id}`, `manage_${c.id}`),
  ]);
  ctx.editMessageText(
    "🛠 Your Configured Channels:\nSelect a channel to manage:",
    Markup.inlineKeyboard(buttons),
  );
});

bot.action("setup_new", async (ctx) => {
  const userId = ctx.from!.id;
  userStates.set(userId, {
    step: "AWAITING_CHANNEL",
    categories: [],
    scheduledTimes: [],
    postsPerDay: 1,
  });

  ctx.editMessageText(
    "🚀 Let's set up your channel!\n\nPlease **forward a message** from the channel here, or send the channel **username** (e.g., @mychannel).",
  );
});

async function triggerNewsPost(ctx: Context, channelId: string) {
  // Answer straight away: fetching stories can outlast Telegram's button timeout.
  await ctx.answerCbQuery("Finding fresh stories...");

  const config = await prisma.channelConfig.findUnique({
    where: { id: channelId },
    select: { name: true },
  });
  const name = config?.name ?? channelId;

  try {
    const result = await postNews(ctx.telegram, channelId);
    switch (result.status) {
      case "posted":
        await ctx.reply(
          `Posted ${result.count} stor${result.count === 1 ? "y" : "ies"} to ${name}.`,
        );
        break;
      case "no-news":
        await ctx.reply(formatNoNewsMessage(result.category, name));
        break;
      case "busy":
        await ctx.reply("⏳ A post to that channel is already on its way.");
        break;
      case "missing":
        await ctx.reply("❌ Configuration not found.");
        break;
    }
  } catch (err: any) {
    console.error(`Post Now failed for ${channelId}:`, err);
    await ctx.reply(`❌ Failed to post news: ${err.message}`);
  }
}

bot.action(/trigger_post_(.+)/, async (ctx) => {
  const channelId = (ctx.match as any)[1];
  if (channelId) {
    await triggerNewsPost(ctx, channelId);
  }
});

// Handle every incoming message while a user is mid-setup. Using the generic
// "message" filter (rather than sub-type filters like "forward_date") keeps
// this working regardless of which forward-related fields Telegram's Bot API
// populates on a given message (forward_origin replaced the older
// forward_from_chat/forward_date fields).
bot.on("message", async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;
  const state = userStates.get(userId);
  if (!state) return;

  if (state.step === "AWAITING_CHANNEL") {
    let channelId: string | undefined;
    let channelName: string | undefined;

    const msg = ctx.message as any;
    if (!msg) return;

    const forwardedChat =
      (msg.forward_origin?.type === "channel" && msg.forward_origin.chat) ||
      msg.forward_from_chat;

    if (forwardedChat) {
      if (forwardedChat.type === "channel") {
        channelId = forwardedChat.id.toString();
        channelName = forwardedChat.title || forwardedChat.id.toString();
      }
    } else if (msg.text) {
      const text = msg.text;
      try {
        const chat = await ctx.telegram.getChat(text);
        if (chat.type === "channel") {
          channelId = chat.id.toString();
          channelName = (chat as any).title || chat.id.toString();
        }
      } catch (err) {
        return ctx.reply(
          "❌ Could not find that channel. Make sure it's public and I am added to it.",
        );
      }
    }

    if (channelId) {
      // Check if already exists
      const existing = await prisma.channelConfig.findUnique({
        where: { id: channelId },
      });
      if (existing && existing.ownerId !== BigInt(userId)) {
        return ctx.reply(
          "❌ That channel is already configured by another user.",
        );
      }
      if (existing) {
        return ctx.reply(
          `⚠️ <b>${escapeHtml(existing.name ?? existing.id)}</b> is already configured.\n\nWould you like to manage its settings instead?`,
          {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([
              [
                Markup.button.callback(
                  "⚙️ Manage Settings",
                  `manage_${channelId}`,
                ),
              ],
              [Markup.button.callback("🔄 Start Over", "setup_new")],
            ]),
          },
        );
      }
      // Check admin permissions
      try {
        const member = await ctx.telegram.getChatMember(
          channelId,
          ctx.botInfo.id,
        );
        if (member.status !== "administrator") {
          return ctx.reply(
            `❌ I am in the channel but I am not an **administrator**. Please promote me and then send the username again.`,
            { parse_mode: "Markdown" },
          );
        }
      } catch (err) {
        return ctx.reply(
          "❌ I am not a member of that channel. Please add me as an administrator first.",
        );
      }

      // The bot being an admin isn't enough: the requester must be one too,
      // or anyone could claim a channel the bot has been added to.
      try {
        const requester = await ctx.telegram.getChatMember(channelId, userId);
        if (!["creator", "administrator"].includes(requester.status)) {
          return ctx.reply("❌ Only an admin of that channel can set it up.");
        }
      } catch (err) {
        console.error("Requester admin check failed:", err);
        return ctx.reply(
          "❌ I couldn't verify that you're an admin of that channel. Please try again.",
        );
      }

      state.channelId = channelId;
      state.channelName = channelName || channelId;
      state.step = "AWAITING_CATEGORIES";

      ctx.reply(
        `✅ Found channel: <b>${escapeHtml(channelName || channelId)}</b>\n\nSelect news categories:`,
        {
          parse_mode: "HTML",
          ...buildCategoryKeyboard(state.categories),
        },
      );
    } else if (msg.text) {
      ctx.reply(
        "❌ That doesn't seem to be a channel. Please forward a message from a channel or send a username.",
      );
    } else {
      ctx.reply(
        "❌ I couldn't read a channel from that. Please forward a message from a channel, or send its @username as text.",
      );
    }
  } else if (state.step === "AWAITING_SPECIFIC_TIMES") {
    if (ctx.message && "text" in ctx.message) {
      const parts = ctx.message.text
        .split(",")
        .map((t: string) => t.trim().toLowerCase());
      const validTimes: string[] = [];

      for (const part of parts) {
        // Try 24h format HH:mm
        if (/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/.test(part)) {
          validTimes.push(part.padStart(5, "0"));
          continue;
        }

        // Try AM/PM format h:mm am/pm
        const ampmMatch = part.match(/^(\d{1,2}):(\d{2})\s*(am|pm)$/);
        if (ampmMatch) {
          const [, hourText, minute, period] = ampmMatch;
          if (!hourText || !minute || !period) {
            continue;
          }

          let hour = parseInt(hourText, 10);

          if (hour >= 1 && hour <= 12) {
            if (period === "pm" && hour < 12) hour += 12;
            if (period === "am" && hour === 12) hour = 0;

            const formatted = `${hour.toString().padStart(2, "0")}:${minute}`;
            validTimes.push(formatted);
            continue;
          }
        }
      }

      if (validTimes.length === 0) {
        return ctx.reply(
          "❌ Invalid format. Please enter times like `01:20 am`, `2:00 pm`, or `14:00`.",
          { parse_mode: "Markdown" },
        );
      }

      state.scheduledTimes = validTimes;
      state.postsPerDay = validTimes.length;
      state.isRandom = false;
      await saveConfiguration(ctx, userId, state);
    }
  } else if (state.step === "AWAITING_FREQUENCY") {
    if (ctx.message && "text" in ctx.message) {
      const freq = parseInt(ctx.message.text);
      if (isNaN(freq) || freq < 1 || freq > 20) {
        return ctx.reply("❌ Please enter a number between 1 and 20.");
      }
      state.postsPerDay = freq;
      state.isRandom = true;
      await saveConfiguration(ctx, userId, state);
    }
  }
});

bot.action(/setup_toggle_(.+)/, async (ctx) => {
  const userId = ctx.from?.id;
  const state = userStates.get(userId);
  if (!state || state.step !== "AWAITING_CATEGORIES")
    return ctx.answerCbQuery();

  const category = (ctx.match as any)[1];
  if (!getAvailableCategories().includes(category)) {
    return ctx.answerCbQuery("That category is not available.");
  }

  if (state.categories.includes(category)) {
    state.categories = state.categories.filter((c) => c !== category);
  } else {
    state.categories.push(category);
  }

  await ctx.editMessageText(
    `Selected: ${state.categories.map(getCategoryLabel).join(", ") || "None"}\n\nSelect news categories:`,
    buildCategoryKeyboard(state.categories),
  );
  ctx.answerCbQuery();
});

// Category Done -> Timing Type
bot.action("setup_categories_done", async (ctx) => {
  const userId = ctx.from?.id;
  const state = userStates.get(userId);
  if (!state || state.categories.length === 0)
    return ctx.answerCbQuery("Select at least one category!");

  state.categories = getConfiguredCategories(state.categories);

  state.step = "AWAITING_TIMING_TYPE";
  await ctx.editMessageText(
    "⏰ How would you like the posts to be timed?",
    Markup.inlineKeyboard([
      [Markup.button.callback("🕒 Specific Times", "timing_specific")],
      [Markup.button.callback("🎲 Random Times", "timing_random")],
    ]),
  );
  ctx.answerCbQuery();
});

bot.action("timing_specific", async (ctx) => {
  const userId = ctx.from?.id;
  const state = userStates.get(userId);
  if (!state) return;

  state.step = "AWAITING_SPECIFIC_TIMES";
  await ctx.editMessageText(
    "Enter the times for posting separated by commas.\nYou can use 24-hour format or AM/PM (e.g., `1:20 am, 2:00 pm, 20:30`):",
    { parse_mode: "Markdown" },
  );
});

bot.action("timing_random", async (ctx) => {
  const userId = ctx.from?.id;
  const state = userStates.get(userId);
  if (!state) return;

  state.step = "AWAITING_FREQUENCY";
  await ctx.editMessageText(
    "How many posts per day would you like? (Enter a number between 1 and 20):",
  );
});

async function saveConfiguration(
  ctx: Context,
  userId: number,
  state: SetupState,
) {
  const channelId = state.channelId;
  if (!channelId) return;

  const categories = getConfiguredCategories(state.categories);

  try {
    // Another user may have claimed the channel while this wizard was open.
    const existing = await prisma.channelConfig.findUnique({
      where: { id: channelId },
      select: { ownerId: true },
    });
    if (existing && existing.ownerId !== BigInt(userId)) {
      userStates.delete(userId);
      await ctx.reply("❌ That channel is already configured by another user.");
      return;
    }

    await prisma.channelConfig.upsert({
      where: { id: channelId },
      update: {
        name: state.channelName ?? null,
        ownerId: BigInt(userId),
        categories,
        scheduledTimes: state.scheduledTimes,
        postsPerDay: state.postsPerDay,
        isRandom: state.isRandom ?? false,
        timezone: process.env.DEFAULT_TIMEZONE || "UTC",
        isActive: true,
      },
      create: {
        id: channelId,
        name: state.channelName ?? null,
        ownerId: BigInt(userId),
        categories,
        scheduledTimes: state.scheduledTimes,
        postsPerDay: state.postsPerDay,
        isRandom: state.isRandom ?? false,
        timezone: process.env.DEFAULT_TIMEZONE || "UTC",
      },
    });

    userStates.delete(userId);
    await ctx.reply(
      `🎉 <b>Configuration saved!</b>\n\nChannel: ${escapeHtml(state.channelName ?? channelId)}\nCategories: ${categories.map(getCategoryLabel).join(", ")}\nTiming: ${state.isRandom ? "Randomly" : state.scheduledTimes.join(", ")} (${state.postsPerDay} per day)\n\nI will start posting news automatically — nothing else to do.`,
      {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([
          [Markup.button.callback("📢 Post News Now", `trigger_post_${state.channelId}`)],
          [Markup.button.callback("⚙️ Manage Configuration", `manage_${state.channelId}`)]
        ])
      },
    );
  } catch (err: any) {
    console.error("Save failed:", err);
    const errorMessage = String(err?.message ?? "");
    const isPrismaSchemaMismatch =
      errorMessage.includes("Unknown argument") ||
      errorMessage.includes("column") ||
      errorMessage.includes("does not exist");

    if (isPrismaSchemaMismatch) {
      await ctx.reply(
        "❌ Configuration could not be saved because Prisma is not synced with the latest schema yet.\n\nRun `npm run prisma:sync` and restart the bot, then try again.",
        { parse_mode: "Markdown" },
      );
      return;
    }

    await ctx.reply(formatBugReport("setup:save", err));
  }
}

// Global error handler so a single failing update can't crash the process
bot.catch((err, ctx) => {
  const scope =
    (ctx.message as any)?.text?.split(" ")[0] ??
    (ctx.callbackQuery as any)?.data ??
    ctx.updateType;
  console.error(`Unhandled error for update ${ctx.updateType}:`, err);
  ctx.reply(formatBugReport(scope, err)).catch(() => {});
});

export function launchBot() {
  console.log("Attempting to launch Telegram bot...");
  // With long polling, launch()'s promise only settles when the bot stops, so
  // startup work has to go in the onLaunch callback rather than .then().
  bot
    .launch(() => {
      console.log("Bot started successfully!");
      startScheduler(bot);
    })
    .catch((err) => {
      console.error("Failed to launch bot:", err);
    });

  process.once("SIGINT", () => bot.stop("SIGINT"));
  process.once("SIGTERM", () => bot.stop("SIGTERM"));

  return bot;
}

export default bot;
