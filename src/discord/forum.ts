import {
  ChannelType,
  RESTJSONErrorCodes,
  type ForumChannel,
  type Message,
  type ThreadChannel,
} from 'discord.js';
import { hasDiscordCode } from './errors.js';

export function hasMarker(message: Message, botId: string, marker: string): boolean {
  return message.author.id === botId && message.embeds[0]?.footer?.text === marker;
}

export async function fetchPost(
  forum: ForumChannel,
  id: string,
): Promise<ThreadChannel | null> {
  try {
    const thread = await forum.threads.fetch(id, { force: true });
    return thread?.parentId === forum.id && thread.type === ChannelType.PublicThread ? thread : null;
  } catch (error) {
    if (hasDiscordCode(error, RESTJSONErrorCodes.UnknownChannel)) return null;
    throw error;
  }
}

export async function findPostMessage(thread: ThreadChannel, marker: string): Promise<Message<true> | null> {
  try {
    const starter = await thread.fetchStarterMessage({ force: true });
    if (starter && hasMarker(starter, thread.client.user.id, marker)) return starter;
  } catch (error) {
    if (!hasDiscordCode(error, RESTJSONErrorCodes.UnknownMessage)) throw error;
  }
  const messages = await thread.messages.fetch({ limit: 50, cache: false });
  return messages.find((message) => hasMarker(message, thread.client.user.id, marker)) ?? null;
}

/**
 * The thread create and database write cannot share a transaction. Recover a
 * previously accepted create by its deterministic name and bot-only marker.
 */
export async function recoverPost(
  forum: ForumChannel,
  name: string,
  marker: string,
  oldestPossibleArchiveMs: number,
): Promise<ThreadChannel | null> {
  async function match(threads: Iterable<ThreadChannel>): Promise<ThreadChannel | null> {
    for (const thread of threads) {
      if (thread.ownerId !== forum.client.user.id || thread.name !== name) continue;
      if (await findPostMessage(thread, marker)) return thread;
    }
    return null;
  }

  const active = await forum.threads.fetchActive(false);
  const activeMatch = await match(active.threads.values());
  if (activeMatch) return activeMatch;

  let before: Date | undefined;
  for (;;) {
    const archived = await forum.threads.fetchArchived({ before, limit: 100 }, false);
    const archivedMatch = await match(archived.threads.values());
    if (archivedMatch) return archivedMatch;
    const oldest = Math.min(...archived.threads.map((thread) => thread.archiveTimestamp ?? Infinity));
    if (!archived.hasMore || !Number.isFinite(oldest) || oldest <= oldestPossibleArchiveMs) return null;
    if (before && oldest >= before.getTime()) throw new Error('Discord archive pagination did not advance.');
    before = new Date(oldest);
  }
}
