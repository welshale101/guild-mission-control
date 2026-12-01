import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  DiscordAPIError,
  EmbedBuilder,
  RESTJSONErrorCodes,
  ThreadAutoArchiveDuration,
  type Client,
} from 'discord.js';
import type { FastifyBaseLogger } from 'fastify';
import { DomainError, type Mission, type PendingNotification } from '../domain.js';
import type { Store } from '../store.js';
import { hasDiscordCode, safeError } from './errors.js';
import { fetchPost, findPostMessage, recoverPost } from './forum.js';
import { missionMessage } from './ui.js';

const syncReason = 'Sync Guild Mission Control';
const completedArchiveReason = 'Archive completed Guild Mission Control mission';
const statusLabels: Record<string, string> = {
  open: 'Open',
  in_progress: 'In progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
};
const notificationLabels = {
  newMissions: 'New mission',
  missionUpdates: 'Mission status updated',
  assistance: 'Assistance requested',
};

export function missionPostName(title: string, id: string): string {
  const suffix = ` · ${id}`;
  return `${title.slice(0, 100 - suffix.length).toWellFormed().trimEnd()}${suffix}`;
}

export interface SyncFailure {
  attempts: number;
  /** Earliest time, in epoch milliseconds, of the next automatic attempt. */
  at: number;
  error: string;
}

/** Describe a synchronization failure without echoing Discord request payloads. */
export function describeSyncError(error: unknown): string {
  if (error instanceof DiscordAPIError) return `Discord rejected the forum update (code ${error.code}).`;
  if (error instanceof DomainError || (error instanceof Error && Object.getPrototypeOf(error) === Error.prototype)) {
    return error.message.slice(0, 200);
  }
  return error instanceof Error ? `${error.name} while updating the forum.` : 'Unknown error while updating the forum.';
}

export class DiscordSync {
  private readonly jobs = new Map<string, Promise<Mission>>();
  private readonly retries = new Map<string, SyncFailure>();
  private sweep?: Promise<void>;
  private stopping = false;

  constructor(
    private readonly client: Client,
    private readonly store: Store,
    private readonly logger: Pick<FastifyBaseLogger, 'warn'>,
    private readonly guildId?: string,
  ) {}

  async syncMission(guildId: string, id: string): Promise<Mission> {
    if (this.stopping) throw new Error('Mission synchronization is stopping.');
    const previous = this.jobs.get(id)?.catch(() => undefined) ?? Promise.resolve();
    const job = previous.then(() => this.publishMission(guildId, id));
    this.jobs.set(id, job);
    try {
      const mission = await job;
      this.retries.delete(id);
      return mission;
    } catch (error) {
      const attempts = (this.retries.get(id)?.attempts ?? 0) + 1;
      this.retries.set(id, {
        attempts,
        at: Date.now() + Math.min(300_000, 5_000 * 2 ** attempts),
        error: describeSyncError(error),
      });
      this.logger.warn({ guildId, missionId: id, error: safeError(error) }, 'Forum synchronization failed');
      throw error;
    } finally {
      if (this.jobs.get(id) === job) this.jobs.delete(id);
    }
  }

  /** Failed missions that the background sweep will retry, keyed by mission ID. */
  failures(): Map<string, SyncFailure> {
    return new Map([...this.retries].map(([id, failure]) => [id, { ...failure }]));
  }

  /** Skip the retry delay for one mission and publish it now. */
  retryNow(guildId: string, id: string): Promise<Mission> {
    const failure = this.retries.get(id);
    if (failure) this.retries.set(id, { ...failure, at: 0 });
    return this.syncMission(guildId, id);
  }

  tick(): void {
    if (this.stopping || this.sweep || !this.client.isReady()) return;
    this.sweep = this.runSweep().catch((error: unknown) => {
      this.logger.warn({ error: safeError(error) }, 'Discord background synchronization failed');
    }).finally(() => { this.sweep = undefined; });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.allSettled([this.sweep, ...this.jobs.values()]);
  }

  private async publishMission(guildId: string, id: string): Promise<Mission> {
    if (this.guildId && this.guildId !== guildId) throw new Error('Guild is outside this instance scope.');
    const mission = this.store.getMission(guildId, id);
    if (!mission) throw new DomainError('That mission could not be found.');
    if (mission.threadId && mission.revision === mission.syncedRevision) return mission;
    const board = this.store.board(guildId);
    const forum = await this.client.channels.fetch(mission.forumId, { force: true });
    if (forum?.type !== ChannelType.GuildForum || forum.guildId !== guildId || board?.forumId !== forum.id) {
      throw new Error('The configured mission forum is unavailable.');
    }
    const payload = missionMessage(mission);
    const marker = `GMC mission ${id}`;
    const name = missionPostName(mission.title, id);
    const tag = forum.availableTags.find((item) => item.name.toLowerCase() === mission.category.toLowerCase());
    if (!tag) throw new Error('The category tag for this mission is no longer configured.');

    let thread = mission.threadId ? await fetchPost(forum, mission.threadId) : null;
    if (mission.threadId && !thread) {
      throw new Error('The previously published forum post no longer exists.');
    }
    if (!thread) thread = await recoverPost(forum, name, marker, Date.parse(mission.createdAt) - 60_000);
    if (!thread) {
      thread = await forum.threads.create({
        name,
        appliedTags: [tag.id],
        autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
        message: payload,
        reason: syncReason,
      });
      this.store.recordThread(guildId, id, thread.id);
    } else {
      this.store.recordThread(guildId, id, thread.id);
      if (thread.locked) throw new Error('The mission forum post is locked by a moderator.');
      const wasArchived = thread.archived;
      if (wasArchived) thread = await thread.setArchived(false, syncReason);
      try {
        const message = await findPostMessage(thread, marker);
        if (message) {
          await message.edit(payload);
        } else {
          await thread.send(payload);
        }
      } finally {
        if (wasArchived) thread = await thread.setArchived(true, syncReason);
      }
    }
    // Keep the revision pending until Discord accepts both the card and its archive.
    if (mission.status === 'completed' && !thread.archived) {
      await thread.setArchived(true, completedArchiveReason);
    }
    this.store.markSynced(guildId, id, mission.revision);
    const updated = this.store.getMission(guildId, id);
    if (!updated) throw new Error('The synchronized mission is missing.');
    return updated;
  }

  private async runSweep(): Promise<void> {
    const now = Date.now();
    const excludedIds = [...this.jobs.keys()];
    for (const [id, retry] of this.retries) {
      if (retry.at > now) excludedIds.push(id);
    }
    const pending = this.store.pendingMissions(10, this.guildId, excludedIds);
    for (const mission of pending) {
      if (this.stopping) return;
      await this.syncMission(mission.guildId, mission.id).catch(() => undefined);
    }
    const notifications = this.store.pendingNotifications(25, this.guildId);
    for (const job of notifications) {
      if (this.stopping) return;
      await this.handleNotification(job);
    }
  }

  private async handleNotification(job: PendingNotification): Promise<void> {
    try {
      await this.sendNotification(job);
      this.store.markNotificationSent(job.id);
    } catch (error) {
      if (hasDiscordCode(error, RESTJSONErrorCodes.UnknownMember)
        || hasDiscordCode(error, RESTJSONErrorCodes.UnknownUser)
        || hasDiscordCode(error, RESTJSONErrorCodes.UnknownChannel)
        || hasDiscordCode(error, RESTJSONErrorCodes.CannotSendMessagesToThisUser)
        || hasDiscordCode(error, RESTJSONErrorCodes.MissingAccess)
        || job.attempts >= 5) {
        this.store.dropNotification(job.id);
        return;
      }
      this.store.retryNotification(job.id, Math.min(900_000, 15_000 * 2 ** job.attempts));
      this.logger.warn({ guildId: job.guildId, error: safeError(error) }, 'A mission notification will be retried');
    }
  }

  private async sendNotification(job: PendingNotification): Promise<void> {
    const mission = this.store.getMission(job.guildId, job.missionId);
    const guild = this.client.guilds.cache.get(job.guildId);
    if (!mission?.threadId || !guild) return;
    if (!guild.available) throw new Error('The mission server is temporarily unavailable.');
    const forum = await guild.channels.fetch(mission.forumId, { force: true });
    if (forum?.type !== ChannelType.GuildForum) return;
    const member = await guild.members.fetch({ user: job.userId, force: true, cache: false });
    if (member.user.bot || !forum.permissionsFor(member).has('ViewChannel')) return;
    if (!this.store.getPreferences(job.guildId, job.userId)[job.kind]) return;
    if (!await fetchPost(forum, mission.threadId)) return;
    if (!this.store.getPreferences(job.guildId, job.userId)[job.kind]) return;

    const embed = new EmbedBuilder()
      .setColor(0x5ed3da)
      .setAuthor({ name: notificationLabels[job.kind] })
      .setTitle(mission.title);
    if (job.kind === 'assistance') embed.setDescription(job.detail);
    if (job.kind === 'missionUpdates') embed.setDescription(statusLabels[job.detail] ?? 'Status changed');
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setLabel('Open mission')
        .setStyle(ButtonStyle.Link)
        .setURL(`https://discord.com/channels/${job.guildId}/${mission.threadId}`),
    );
    await member.send({
      embeds: [embed],
      components: [row],
      allowedMentions: { parse: [] },
      nonce: job.id.replaceAll('-', '').slice(0, 25),
      enforceNonce: true,
    });
  }
}
