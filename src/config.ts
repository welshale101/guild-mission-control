import { dirname, resolve } from 'node:path';

const logLevels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
type LogLevel = typeof logLevels[number];

export interface WebConfig {
  /** Public origin of the web portal, such as https://missions.example.org. */
  origin: string;
  clientId?: string;
  clientSecret: string;
  sessionSecret: string;
}

export interface Config {
  token: string;
  guildId?: string;
  database: string;
  dataDirectory: string;
  host: string;
  port: number;
  logLevel: LogLevel;
  web?: WebConfig;
}

export function databasePath(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.SQLITE_PATH?.trim() || 'data/gmc.sqlite');
}

function readWebConfig(env: NodeJS.ProcessEnv, guildId: string | undefined): WebConfig | undefined {
  const values = {
    WEB_BASE_URL: env.WEB_BASE_URL?.trim() ?? '',
    DISCORD_CLIENT_SECRET: env.DISCORD_CLIENT_SECRET?.trim() ?? '',
    WEB_SESSION_SECRET: env.WEB_SESSION_SECRET?.trim() ?? '',
  };
  const missing = Object.entries(values).filter(([, value]) => !value).map(([name]) => name);
  if (missing.length === 3) return undefined;
  if (missing.length) throw new Error(`Set ${missing.join(', ')} to enable the web portal, or leave all web portal settings empty.`);
  if (!guildId) throw new Error('The web portal requires DISCORD_GUILD_ID.');

  let url: URL;
  try {
    url = new URL(values.WEB_BASE_URL);
  } catch {
    throw new Error('WEB_BASE_URL must be a full URL such as https://missions.example.org.');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('WEB_BASE_URL must use https:// unless it points to localhost.');
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('WEB_BASE_URL must be an origin without a path, such as https://missions.example.org.');
  }
  if (values.WEB_SESSION_SECRET.length < 32) throw new Error('WEB_SESSION_SECRET must be at least 32 characters.');
  if (/\s/.test(values.DISCORD_CLIENT_SECRET)) throw new Error('DISCORD_CLIENT_SECRET is invalid.');
  const clientId = env.DISCORD_CLIENT_ID?.trim() || undefined;
  if (clientId && !/^\d{17,20}$/.test(clientId)) throw new Error('DISCORD_CLIENT_ID must be a Discord application ID.');
  return {
    origin: url.origin,
    clientSecret: values.DISCORD_CLIENT_SECRET,
    sessionSecret: values.WEB_SESSION_SECRET,
    ...(clientId ? { clientId } : {}),
  };
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const token = env.DISCORD_TOKEN?.trim();
  if (!token || token === 'replace-me' || /\s/.test(token)) {
    throw new Error('Set DISCORD_TOKEN to the bot token from the Discord Developer Portal.');
  }
  const guildId = env.DISCORD_GUILD_ID?.trim() || undefined;
  if (guildId && !/^\d{17,20}$/.test(guildId)) {
    throw new Error('DISCORD_GUILD_ID must be a Discord server ID.');
  }
  const port = Number(env.PORT?.trim() || '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }
  const logLevel = logLevels.find((level) => level === (env.LOG_LEVEL?.trim() || 'info'));
  if (!logLevel) throw new Error('LOG_LEVEL is invalid.');
  const database = databasePath(env);
  const web = readWebConfig(env, guildId);
  return {
    token,
    guildId,
    database,
    dataDirectory: dirname(database),
    host: env.HOST?.trim() || '127.0.0.1',
    port,
    logLevel,
    ...(web ? { web } : {}),
  };
}
