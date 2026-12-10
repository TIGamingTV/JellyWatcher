import { z } from 'zod';
import { HttpClient, type FetchLike } from '../http/client.js';
import { ProviderError } from '../http/errors.js';

/**
 * Discord REST API v10 adapter (Janitor announcements with a Keep button). The base address is
 * fixed: the bot token only ever goes to discord.com. Authorization: "Bot <token>".
 *  - GET /users/@me, /applications/@me, /users/@me/guilds, /channels/{id}: connection test
 *  - GET /gateway/bot: where the gateway (outbound WebSocket) lives
 *  - POST/PATCH/DELETE /channels/{id}/messages[/{id}]: announcements
 *  - POST /interactions/{id}/{token}/callback: answers a button press
 */

export const DISCORD_API = 'https://discord.com/api/v10';
export const DISCORD_GATEWAY = 'wss://gateway.discord.gg';
/** View Channel, Send Messages, Embed Links: all the bot needs. */
export const DISCORD_PERMISSIONS = 1024 + 2048 + 16384;
/** Text and announcement channels. */
export const DISCORD_TEXT_CHANNELS = new Set([0, 5]);

export const SNOWFLAKE = /^\d{17,20}$/;

/** Only Discord's own gateway hosts get the token (a gateway address comes from Discord, but check anyway). */
export function safeGatewayUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'wss:' || u.username || u.password) return null;
    if (u.hostname !== 'discord.gg' && !u.hostname.endsWith('.discord.gg')) return null;
    return `wss://${u.host}`;
  } catch {
    return null;
  }
}

export interface DiscordMessagePayload {
  content?: string;
  embeds?: Record<string, unknown>[];
  components?: Record<string, unknown>[];
  allowed_mentions?: { parse: string[] };
  flags?: number;
}

const User = z.object({ id: z.string(), username: z.string(), bot: z.boolean().optional() });
const Application = z.object({ id: z.string(), name: z.string().optional(), bot_public: z.boolean().optional() });
const Channel = z.object({ id: z.string(), type: z.number(), name: z.string().nullish(), guild_id: z.string().nullish() });
const Guild = z.object({ id: z.string(), name: z.string() });
const Message = z.object({ id: z.string(), channel_id: z.string() });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class DiscordClient {
  readonly http: HttpClient;

  constructor(token: string, fetchImpl?: FetchLike) {
    this.http = new HttpClient({
      provider: 'discord',
      baseUrl: DISCORD_API,
      headers: () => ({ Authorization: `Bot ${token}` }),
      timeoutMs: 15_000,
      // Discord asks bots for a "DiscordBot (…)" User-Agent.
      userAgent: 'DiscordBot (JellyWatcher, 1)',
      fetchImpl,
    });
  }

  /** Writes are not retried blindly (a message could be posted twice); a 429 was not processed, so wait once and retry. */
  private async once<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ProviderError && err.kind === 'rate_limited' && (err.retryAfterMs ?? 0) <= 10_000) {
        await sleep(err.retryAfterMs ?? 1000);
        return fn();
      }
      throw err;
    }
  }

  async me() {
    return User.parse((await this.http.get('/users/@me')).data);
  }

  async application() {
    return Application.parse((await this.http.get('/applications/@me')).data);
  }

  async guilds() {
    return z.array(Guild).parse((await this.http.get('/users/@me/guilds')).data);
  }

  async channel(id: string) {
    if (!SNOWFLAKE.test(id)) throw new ProviderError('discord', 'config', 'That is not a channel ID.');
    return Channel.parse((await this.http.get(`/channels/${id}`)).data);
  }

  async gatewayUrl(): Promise<string> {
    const res = await this.http.get('/gateway/bot');
    return safeGatewayUrl((res.data as { url?: unknown } | undefined)?.url) ?? DISCORD_GATEWAY;
  }

  async send(channelId: string, payload: DiscordMessagePayload) {
    if (!SNOWFLAKE.test(channelId)) throw new ProviderError('discord', 'config', 'That is not a channel ID.');
    return Message.parse((await this.once(() => this.http.post(`/channels/${channelId}/messages`, payload))).data);
  }

  async edit(channelId: string, messageId: string, payload: DiscordMessagePayload): Promise<boolean> {
    if (!SNOWFLAKE.test(channelId) || !SNOWFLAKE.test(messageId)) return false;
    const res = await this.once(() => this.http.patch(`/channels/${channelId}/messages/${messageId}`, payload, { acceptStatus: [404] }));
    return res.status !== 404;
  }

  /** False when the message was gone already. */
  async delete(channelId: string, messageId: string): Promise<boolean> {
    if (!SNOWFLAKE.test(channelId) || !SNOWFLAKE.test(messageId)) return false;
    const res = await this.once(() => this.http.delete(`/channels/${channelId}/messages/${messageId}`, undefined, { acceptStatus: [404] }));
    return res.status !== 404;
  }

  async respond(interactionId: string, token: string, body: { type: number; data?: DiscordMessagePayload }): Promise<void> {
    if (!SNOWFLAKE.test(interactionId) || !/^[A-Za-z0-9._~-]{1,500}$/.test(token)) throw new ProviderError('discord', 'bad_request', 'Not an interaction.');
    await this.http.post(`/interactions/${interactionId}/${token}/callback`, body, { timeoutMs: 3_000 });
  }
}
