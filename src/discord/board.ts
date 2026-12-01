import {
  ChannelFlagsBitField,
  ChannelType,
  InteractionContextType,
  MessageFlags,
  PermissionsBitField,
  SlashCommandBuilder,
  ThreadAutoArchiveDuration,
  type ChatInputCommandInteraction,
  type ForumChannel,
  type Guild,
} from 'discord.js';
import { CATEGORIES, DomainError, type Board } from '../domain.js';
import type { Store } from '../store.js';
import { fetchPost, findPostMessage, recoverPost } from './forum.js';
import { dashboardMessage } from './ui.js';

const forumName = '📋・mission-board';
const dashboardName = 'Guild Mission Control';
const dashboardMarker = 'GMC mission control';
export const controlTag = 'Mission Control';
const setupReason = 'Guild Mission Control setup';
export const forumPermissions = new PermissionsBitField([
  'ViewChannel', 'SendMessages', 'SendMessagesInThreads', 'ReadMessageHistory',
  'EmbedLinks', 'ManageChannels', 'ManageThreads',
]);

export const setupCommand = new SlashCommandBuilder()
  .setName('gmc-setup')
  .setDescription('Set up or repair the Guild Mission Control forum and pinned post')
  .setContexts(InteractionContextType.Guild)
  .setDefaultMemberPermissions(PermissionsBitField.Flags.ManageChannels)
  .addChannelOption((option) => option
    .setName('forum')
    .setDescription('Use an existing Discord forum channel')
    .addChannelTypes(ChannelType.GuildForum));

async function requireForum(guild: Guild, id: string): Promise<ForumChannel> {
  const channel = await guild.channels.fetch(id, { force: true });
  if (channel?.type !== ChannelType.GuildForum) {
    throw new DomainError('The configured mission board must be an accessible Discord forum.');
  }
  return channel;
}

async function pinnedPost(forum: ForumChannel) {
  const { threads } = await forum.threads.fetchActive(false);
  return threads.find((thread) => thread.flags.has(ChannelFlagsBitField.Flags.Pinned));
}

export function createBoardSetup(store: Store, portalOrigin?: string) {
  const busy = new Set<string>();
  return async function setup(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.guild || !interaction.memberPermissions?.has('ManageChannels')) {
      throw new DomainError('Manage Channels permission is required to set up the mission board.');
    }
    const { guild } = interaction;
    const selected = interaction.options.getChannel('forum')?.id;
    if (busy.has(guild.id)) throw new DomainError('Mission board setup is already running.');
    busy.add(guild.id);
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const saved = store.board(guild.id);
      if (saved && selected && selected !== saved.forumId) {
        throw new DomainError('This server already has a mission board. Run /gmc-setup without a forum to repair it.');
      }
      const forumId = saved?.forumId ?? selected;
      let forum = forumId ? await requireForum(guild, forumId) : null;
      const member = await guild.members.fetch(interaction.user.id);
      if (!forum) {
        const channels = await guild.channels.fetch();
        forum = channels.find((channel): channel is ForumChannel =>
          channel?.type === ChannelType.GuildForum && channel.name === forumName) ?? null;
      }
      if (forum && !forum.permissionsFor(member).has(['ViewChannel', 'ManageChannels'])) {
        throw new DomainError('View Channel and Manage Channels are required in the target forum.');
      }
      if (!forum) {
        if (!member.permissions.has('ManageChannels')) {
          throw new DomainError('Creating a forum requires the server-level Manage Channels permission.');
        }
        forum = await guild.channels.create({
          name: forumName,
          type: ChannelType.GuildForum,
          topic: 'Open the pinned Guild Mission Control post to create, join, or manage missions.',
          defaultAutoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
          reason: setupReason,
        });
      }
      const bot = guild.members.me ?? await guild.members.fetchMe();
      const missing = forum.permissionsFor(bot).missing(forumPermissions);
      if (missing.length) throw new DomainError(`The bot needs these forum permissions: ${missing.join(', ')}.`);
      const pinned = await pinnedPost(forum);
      if (pinned && pinned.id !== saved?.controlThreadId) {
        if (pinned.ownerId !== bot.id || pinned.name !== dashboardName || !await findPostMessage(pinned, dashboardMarker)) {
          throw new DomainError('The forum already has a pinned post. Use a dedicated forum or unpin that post before setup.');
        }
      }

      const existingTags = forum.availableTags;
      const tags = [...CATEGORIES, controlTag];
      const missingTags = tags.filter((name) =>
        !existingTags.some((tag) => tag.name.toLowerCase() === name.toLowerCase()));
      if (forum.availableTags.length + missingTags.length > 20) {
        throw new DomainError('This forum has too many existing tags for every GMC category. Free up tag slots or choose a dedicated forum.');
      }
      if (missingTags.length) {
        forum = await forum.setAvailableTags([
          ...forum.availableTags,
          ...missingTags.map((name) => ({ name, moderated: name === controlTag })),
        ], setupReason);
      }

      let post = pinned ?? (saved ? await fetchPost(forum, saved.controlThreadId) : null);
      if (!post) post = await recoverPost(forum, dashboardName, dashboardMarker, 0);
      const payload = dashboardMessage(portalOrigin);
      let messageId: string;
      if (!post) {
        const tag = forum.availableTags.find((item) => item.name.toLowerCase() === controlTag.toLowerCase());
        if (!tag) throw new Error('Discord did not return the mission control tag.');
        post = await forum.threads.create({
          name: dashboardName,
          appliedTags: [tag.id],
          autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
          message: payload,
          reason: setupReason,
        });
        messageId = post.id;
      } else {
        if (post.archived) post = await post.setArchived(false, setupReason);
        const message = await findPostMessage(post, dashboardMarker);
        messageId = (message ? await message.edit(payload) : await post.send(payload)).id;
      }

      const board: Board = {
        guildId: guild.id,
        forumId: forum.id,
        controlThreadId: post.id,
        controlMessageId: messageId,
      };
      store.saveBoard(board);
      if (!post.flags.has(ChannelFlagsBitField.Flags.Pinned)) {
        const currentPin = await pinnedPost(forum);
        if (currentPin && currentPin.id !== post.id) {
          throw new DomainError('Another post was pinned during setup. Unpin that post and rerun /gmc-setup.');
        }
        if (!currentPin) await post.pin(setupReason);
      }
      await interaction.editReply({
        content: `Guild Mission Control is ready in <#${forum.id}>. Open the [pinned control post](${post.url}).`,
        allowedMentions: { parse: [] },
      });
    } finally {
      busy.delete(guild.id);
    }
  };
}
