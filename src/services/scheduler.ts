import cron from 'node-cron';
import { createHash } from 'node:crypto';
import {
  findArticlesToPost,
  formatNewsMessage,
  formatNoNewsMessage,
} from './newsService.js';
import { DateTime } from 'luxon';
import { Telegraf } from 'telegraf';
import { prisma } from '../lib/prisma.js';
import { formatBugReport } from '../lib/errorReport.js';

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
}

export function startScheduler(bot: Telegraf<any>) {
  // Run every minute
  cron.schedule('* * * * *', async () => {
    const now = DateTime.now();
    
    // Get all active channels
    const channels = (await prisma.channelConfig.findMany({
      where: { isActive: true }
    })) as StoredChannelConfig[];

    for (const channel of channels) {
      const {
        id,
        scheduledTimes,
        isRandom,
        postsPerDay,
        timezone,
        categories,
        lastPostedAt,
        sentArticleUrls,
      } = channel;
      const localNow = now.setZone(timezone || 'UTC');
      const timeStr = localNow.toFormat('HH:mm');

      // 1. Work out today's times. Random times are derived from the channel and
      // local date, so they stay the same all day (and across restarts).
      const currentScheduledTimes = isRandom
        ? getRandomTimesForDay(id, localNow.toISODate() ?? '', postsPerDay)
        : scheduledTimes;

      // 2. Check if we should post now
      if (currentScheduledTimes.includes(timeStr)) {
        // Prevent double posting in the same minute
        if (lastPostedAt && DateTime.fromJSDate(lastPostedAt).hasSame(now, 'minute')) {
          continue;
        }

        console.log(`Posting news to channel ${id} at ${timeStr}`);
        
        const availableCategories = categories.length > 0 ? categories : ['general'];
        const category =
          availableCategories[Math.floor(Math.random() * availableCategories.length)] ||
          'general';

        try {
          const articles = await findArticlesToPost(
            category,
            sentArticleUrls ?? [],
          );

          if (articles.length === 0) {
            await bot.telegram.sendMessage(
              channel.ownerId.toString(),
              formatNoNewsMessage(category, channel.name ?? channel.id),
            ).catch((dmError: any) => {
              console.error(`Failed to send no-news DM to owner ${channel.ownerId}:`, dmError.message);
            });
            continue;
          }

          const message = formatNewsMessage(articles, category);
          
          await bot.telegram.sendMessage(id, message, {
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true }
          });
          
          await (prisma.channelConfig as any).update({
            where: { id },
            data: {
              lastPostedAt: new Date(),
              sentArticleUrls: [
                ...new Set([...(sentArticleUrls ?? []), ...articles.map((article) => article.url)]),
              ].slice(-200),
            }
          });
        } catch (err) {
          console.error(`Failed to post to channel ${id}:`, err);
          await bot.telegram
            .sendMessage(
              channel.ownerId.toString(),
              formatBugReport(`cron:post ${channel.name ?? id}`, err),
            )
            .catch((dmError: any) => {
              console.error(`Failed to send bug report DM to owner ${channel.ownerId}:`, dmError.message);
            });
        }
      }
    }
  });
}

export function getRandomTimesForDay(channelId: string, date: string, count: number): string[] {
  const times = new Set<string>();
  for (let i = 0; times.size < count; i++) {
    const hash = createHash('sha256').update(`${channelId}:${date}:${i}`).digest();
    const minuteOfDay = hash.readUInt32BE(0) % (24 * 60);
    const hour = Math.floor(minuteOfDay / 60);
    const minute = minuteOfDay % 60;
    times.add(`${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`);
  }
  return [...times].sort();
}
