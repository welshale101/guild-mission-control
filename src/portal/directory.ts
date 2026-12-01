import {
  ChannelFlagsBitField,
  ChannelType,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  channelLink,
  type Client,
  type ForumChannel,
  type Guild,
  type GuildMember,
} from 'discord.js';
import { CATEGORIES, type Board } from '../domain.js';
import { controlTag, forumPermissions } from '../discord/board.js';
import { hasDiscordCode } from '../discord/errors.js';
import { fetchPost } from '../discord/forum.js';

export interface Access {
  /** Can view the mission forum and use the member site. */
  member: boolean;
  /** Manage Threads in the mission forum: moderates missions and opens the staff console. */
  moderator: boolean;
  /** Manage Server: backups and exports. */
  operator: boolean;
}

export interface Person {
  id: string;
  name: string;
  avatarUrl: string | null;
}

export interface Viewer extends Person {
  access: Access;
}

export interface BoardCheck {
  configured: boolean;
  forum: { id: string; name: string; url: string } | null;
  controlPost: { url: string; pinned: boolean } | null;
  missingTags: string[];
  missingPermissions: string[];
  problems: string[];
}

/** Discord lookups the portal needs. Tests substitute an in-memory implementation. */
export interface Directory {
  applicationId(): string | null;
  /** Null when the user is not a member of the configured server. */
  viewer(userId: string, fresh?: boolean): Promise<Viewer | null>;
  people(ids: readonly string[]): Promise<Map<string, Person>>;
  boardCheck(board: Board | null): Promise<BoardCheck>;
}

export class UnavailableError extends Error {
  constructor() {
    super('Discord is not connected yet. Try again in a moment.');
    this.name = 'UnavailableError';
  }
}

const viewerTtl = 15_000;
const personTtl = 10 * 60_000;
const lookupBatch = 5;

function displayName(member: GuildMember): string {
  return member.displayName || member.user.username;
}

export class DiscordDirectory implements Directory {
  private readonly viewers = new Map<string, { at: number; forumId?: string; viewer: Viewer | null }>();
  private readonly persons = new Map<string, { at: number; person: Person }>();

  constructor(private readonly client: Client, private readonly guildId: string, private readonly board: () => Board | null) {}

  applicationId(): string | null {
    return this.client.isReady() ? this.client.application.id : null;
  }

  private guild(): Guild {
    const guild = this.client.isReady() ? this.client.guilds.cache.get(this.guildId) : undefined;
    if (!guild?.available) throw new UnavailableError();
    return guild;
  }

  private async forum(guild: Guild, forumId: string, force = false): Promise<ForumChannel | null> {
    try {
      const channel = await guild.channels.fetch(forumId, { force });
      return channel?.type === ChannelType.GuildForum ? channel : null;
    } catch (error) {
      if (hasDiscordCode(error, RESTJSONErrorCodes.UnknownChannel) || hasDiscordCode(error, RESTJSONErrorCodes.MissingAccess)) return null;
      throw error;
    }
  }

  async viewer(userId: string, fresh = false): Promise<Viewer | null> {
    const guild = this.guild();
    const forumId = this.board()?.forumId;
    const cached = this.viewers.get(userId);
    if (!fresh && cached && cached.forumId === forumId && Date.now() - cached.at < viewerTtl) return cached.viewer;
    let member: GuildMember;
    try {
      member = await guild.members.fetch({ user: userId, force: true });
    } catch (error) {
      if (hasDiscordCode(error, RESTJSONErrorCodes.UnknownMember) || hasDiscordCode(error, RESTJSONErrorCodes.UnknownUser)) {
        this.viewers.set(userId, { at: Date.now(), forumId, viewer: null });
        return null;
      }
      throw error;
    }
    const forum = forumId ? await this.forum(guild, forumId, fresh) : null;
    // Before initial setup allow the site to show the setup state. Once bound,
    // a missing or inaccessible forum cannot fall back to guild-wide access.
    const permissions = forum ? forum.permissionsFor(member) : forumId ? null : member.permissions;
    const canView = !member.user.bot && Boolean(permissions?.has(PermissionFlagsBits.ViewChannel));
    const viewer: Viewer = {
      id: member.id,
      name: displayName(member),
      avatarUrl: member.displayAvatarURL({ size: 64, extension: 'webp' }),
      access: {
        member: canView,
        moderator: canView && Boolean(permissions?.has(PermissionFlagsBits.ManageThreads)),
        operator: canView && member.permissions.has(PermissionFlagsBits.ManageGuild),
      },
    };
    this.viewers.set(userId, { at: Date.now(), forumId, viewer });
    this.persons.set(userId, { at: Date.now(), person: { id: viewer.id, name: viewer.name, avatarUrl: viewer.avatarUrl } });
    return viewer;
  }

  private async lookup(guild: Guild, id: string): Promise<Person> {
    try {
      const member = await guild.members.fetch({ user: id });
      return { id, name: displayName(member), avatarUrl: member.displayAvatarURL({ size: 64, extension: 'webp' }) };
    } catch (error) {
      if (!hasDiscordCode(error, RESTJSONErrorCodes.UnknownMember)) throw error;
    }
    try {
      const user = await this.client.users.fetch(id);
      return { id, name: user.globalName ?? user.username, avatarUrl: user.displayAvatarURL({ size: 64, extension: 'webp' }) };
    } catch {
      return { id, name: 'Former member', avatarUrl: null };
    }
  }

  async people(ids: readonly string[]): Promise<Map<string, Person>> {
    const result = new Map<string, Person>();
    const missing: string[] = [];
    for (const id of new Set(ids)) {
      const cached = this.persons.get(id);
      if (cached && Date.now() - cached.at < personTtl) result.set(id, cached.person);
      else missing.push(id);
    }
    if (!missing.length) return result;
    const guild = this.guild();
    for (let start = 0; start < missing.length; start += lookupBatch) {
      const batch = missing.slice(start, start + lookupBatch);
      const found = await Promise.all(batch.map(async (id) => {
        try {
          return await this.lookup(guild, id);
        } catch {
          return { id, name: 'Unknown member', avatarUrl: null };
        }
      }));
      for (const person of found) {
        result.set(person.id, person);
        if (person.name !== 'Unknown member') this.persons.set(person.id, { at: Date.now(), person });
      }
    }
    return result;
  }

  async boardCheck(board: Board | null): Promise<BoardCheck> {
    const check: BoardCheck = {
      configured: Boolean(board),
      forum: null,
      controlPost: null,
      missingTags: [],
      missingPermissions: [],
      problems: [],
    };
    if (!board) {
      check.problems.push('No mission forum is bound. Run /gmc-setup in Discord to create or bind one.');
      return check;
    }
    const guild = this.guild();
    const forum = await this.forum(guild, board.forumId, true);
    if (!forum) {
      check.problems.push('The bound forum is missing or the bot cannot view it. Restore access, then rerun /gmc-setup.');
      return check;
    }
    check.forum = { id: forum.id, name: forum.name, url: channelLink(forum.id, guild.id) };
    const tagNames = forum.availableTags.map((tag) => tag.name.toLowerCase());
    check.missingTags = [...CATEGORIES, controlTag].filter((name) => !tagNames.includes(name.toLowerCase()));
    const bot = guild.members.me ?? await guild.members.fetchMe();
    check.missingPermissions = forum.permissionsFor(bot).missing(forumPermissions);
    const post = await fetchPost(forum, board.controlThreadId);
    if (post) {
      check.controlPost = { url: channelLink(post.id, guild.id), pinned: post.flags.has(ChannelFlagsBitField.Flags.Pinned) };
      if (!check.controlPost.pinned) check.problems.push('The control post is not pinned. Rerun /gmc-setup to pin it.');
    } else {
      check.problems.push('The pinned control post is missing. Rerun /gmc-setup to recreate it.');
    }
    if (check.missingTags.length) check.problems.push('Some category tags are missing. Rerun /gmc-setup to add them.');
    if (check.missingPermissions.length) check.problems.push('The bot is missing forum permissions it needs to publish missions.');
    return check;
  }
}
