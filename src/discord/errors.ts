import { DiscordAPIError } from 'discord.js';

export function hasDiscordCode(error: unknown, code: number): boolean {
  return error instanceof DiscordAPIError && error.code === code;
}

// Discord REST errors can contain the full submitted payload.
export function safeError(error: unknown): { name: string; code?: string | number; status?: number } {
  if (error instanceof DiscordAPIError) return { name: error.name, code: error.code, status: error.status };
  if (error instanceof Error) return { name: error.name };
  return { name: 'UnknownError' };
}
