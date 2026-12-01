import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js';
import { readConfig, type Config } from './config.js';
import { createBoardSetup, setupCommand } from './discord/board.js';
import { safeError } from './discord/errors.js';
import { createInteractionHandler } from './discord/interactions.js';
import { DiscordSync } from './discord/sync.js';
import { createHttp } from './http.js';
import { DiscordDirectory } from './portal/directory.js';
import { discordOAuth } from './portal/oauth.js';
import { registerPortal } from './portal/portal.js';
import { Store } from './store.js';

async function start(config: Config): Promise<void> {
  mkdirSync(dirname(config.database), { recursive: true });
  const store = new Store(config.database);
  const client = new Client({
    intents: [GatewayIntentBits.Guilds],
    allowedMentions: { parse: [], repliedUser: false },
    // Forum writes retry through reconciliation, which can detect an accepted POST.
    rest: { timeout: 15_000, retries: 0 },
  });
  let stopping = false;
  let commandRegistered = false;
  let registering: Promise<void> | undefined;
  const http = createHttp(
    () => !stopping && commandRegistered && client.isReady() && store.ping(),
    { level: config.logLevel },
  );
  const sync = new DiscordSync(client, store, http.log, config.guildId);
  const interact = createInteractionHandler({
    store,
    syncMission: (guildId, id) => sync.syncMission(guildId, id),
    setupBoard: createBoardSetup(store, config.web?.origin),
    logger: http.log,
  });
  const interactions = new Set<Promise<void>>();
  if (config.web && config.guildId) {
    const guildId = config.guildId;
    registerPortal(http, {
      config: config.web,
      guildId,
      store,
      directory: new DiscordDirectory(client, guildId, () => store.board(guildId)),
      oauth: discordOAuth(),
      sync,
      health: () => ({ discord: client.isReady(), command: commandRegistered, database: store.ping() }),
      dataDirectory: config.dataDirectory,
      rootDirectory: fileURLToPath(new URL('..', import.meta.url)),
      logger: http.log,
    });
    http.log.info({ origin: config.web.origin }, 'Web portal enabled');
  }

  function register(): void {
    if (stopping || registering || commandRegistered || !client.isReady()) return;
    const command = setupCommand.toJSON();
    // Discord accepts the context field on global commands only.
    if (config.guildId) delete command.contexts;
    registering = client.application.commands.create(command, config.guildId)
      .then(() => {
        commandRegistered = true;
        http.log.info('Discord is connected and /gmc-setup is registered');
      })
      .catch((error: unknown) => http.log.warn({ error: safeError(error) }, 'Discord command registration failed'))
      .finally(() => { registering = undefined; });
  }

  client.on(Events.ClientReady, () => {
    register();
    sync.tick();
  });
  client.on(Events.Error, (error) => http.log.warn({ error: safeError(error) }, 'Discord client error'));
  client.on(Events.ShardError, (error, shard) =>
    http.log.warn({ shard, error: safeError(error) }, 'Discord gateway error'));
  client.on(Events.InteractionCreate, (interaction) => {
    if (stopping) return;
    const outsideGuild = config.guildId && interaction.guildId !== config.guildId;
    if (outsideGuild && (!interaction.isChatInputCommand() || interaction.commandName !== 'gmc-setup')) return;
    const task = outsideGuild && interaction.isChatInputCommand()
      ? interaction.reply({ content: 'Guild Mission Control is configured for a different server.', flags: MessageFlags.Ephemeral }).then(() => {})
      : interact(interaction);
    interactions.add(task);
    void task.catch((error: unknown) =>
      http.log.warn({ error: safeError(error) }, 'Discord interaction could not be answered'))
      .finally(() => interactions.delete(task));
  });

  const tick = setInterval(() => {
    register();
    sync.tick();
  }, 15_000);
  tick.unref();
  async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    clearInterval(tick);
    const deadline = setTimeout(() => process.exit(1), 25_000);
    deadline.unref();
    try {
      await Promise.allSettled([sync.stop(), http.close(), registering, ...interactions]);
      await client.destroy();
    } finally {
      store.close();
      clearTimeout(deadline);
    }
  }
  function onSignal(): void {
    void shutdown().catch((error: unknown) => {
      http.log.error({ error: safeError(error) }, 'GMC shutdown failed');
      process.exitCode = 1;
    });
  }
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    await http.listen({ host: config.host, port: config.port });
    await client.login(config.token);
  } catch (error) {
    if (!stopping) {
      http.log.fatal({ error: safeError(error) }, 'GMC could not start. Check bot credentials, network, and HTTP binding.');
      process.exitCode = 1;
      await shutdown();
    }
  }
}

let config: Config | undefined;
try {
  config = readConfig();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid GMC configuration.');
  process.exitCode = 1;
}
if (config) {
  try {
    await start(config);
  } catch (error) {
    console.error('GMC initialization failed.', safeError(error));
    process.exitCode = 1;
  }
}
