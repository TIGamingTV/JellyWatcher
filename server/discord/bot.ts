import type { AppContext } from '../context.js';
import { errorMessage } from '../http/errors.js';
import { handleInteraction, parseInteraction } from '../janitor/discord.js';
import { scrub } from '../logger.js';
import { DISCORD_GATEWAY } from '../providers/discord.js';
import { randomToken } from '../security/crypto.js';
import { DiscordGateway, type GatewayState, type WSCtor } from './gateway.js';

export interface DiscordStatus {
  state: 'off' | 'connecting' | 'connected' | 'error';
  botName: string | null;
  error: string | null;
}

/**
 * The Janitor's Discord bot: one outbound gateway connection while the Discord integration is set
 * up (and JW_JANITOR is on), answering presses of JellyWatcher's buttons. Started by the server
 * process; tests start it with a fake WebSocket.
 */
export class DiscordBot {
  private gateway: DiscordGateway | null = null;
  private started = false;
  private generation = 0;
  private WebSocket: WSCtor | null = null;
  private applicationId: string | null = null;
  private current: DiscordStatus = { state: 'off', botName: null, error: null };
  /** Test buttons: nonce → expiry. */
  private readonly tests = new Map<string, number>();

  constructor(private readonly ctx: AppContext) {}

  start(opts: { WebSocket?: WSCtor } = {}): void {
    if (!this.ctx.config.janitor) return;
    const ws = opts.WebSocket ?? (globalThis as { WebSocket?: unknown }).WebSocket;
    if (typeof ws !== 'function') {
      this.ctx.log.warn('this Node.js has no WebSocket; Discord buttons are off');
      return;
    }
    this.WebSocket = ws as WSCtor;
    this.started = true;
    void this.refresh();
  }

  stop(): void {
    this.started = false;
    this.generation++;
    this.gateway?.stop();
    this.gateway = null;
    this.current = { state: 'off', botName: null, error: null };
  }

  status(): DiscordStatus {
    return { ...this.current };
  }

  /** (Re)connects with the saved settings; called on start and whenever the integration changes. */
  async refresh(): Promise<void> {
    const gen = ++this.generation;
    this.gateway?.stop();
    this.gateway = null;
    this.applicationId = null;
    if (!this.started || !this.WebSocket) return;
    const client = this.ctx.integrations.discord();
    const token = this.ctx.integrations.get('discord').secrets.botToken;
    if (!client || !token) {
      this.current = { state: 'off', botName: null, error: null };
      return;
    }
    this.current = { state: 'connecting', botName: null, error: null };
    const url = await client.gatewayUrl().catch(() => DISCORD_GATEWAY);
    if (gen !== this.generation) return;
    const gateway = new DiscordGateway({
      token,
      url,
      WebSocket: this.WebSocket,
      log: this.ctx.log.child({ component: 'discord' }),
      onState: (s) => {
        if (gen === this.generation) this.onState(s);
      },
      onInteraction: (raw) => {
        if (gen === this.generation) void this.onInteraction(raw);
      },
    });
    this.gateway = gateway;
    gateway.start();
  }

  private onState(s: GatewayState) {
    if (s.state === 'connected') {
      this.applicationId = s.applicationId || null;
      this.current = { state: 'connected', botName: s.botName || null, error: null };
      this.ctx.integrations.markOk('discord');
      return;
    }
    if (s.state === 'connecting') {
      if (this.current.state !== 'connected') this.current = { ...this.current, state: 'connecting' };
      return;
    }
    this.current = { state: 'error', botName: this.current.botName, error: s.error };
    if (s.fatal) this.ctx.integrations.markError('discord', new Error(s.error));
  }

  /** A button for the test message; clicks on it within 15 minutes are answered. */
  testNonce(): string {
    const now = Date.now();
    for (const [k, exp] of this.tests) if (exp < now) this.tests.delete(k);
    const nonce = randomToken(18);
    this.tests.set(nonce, now + 15 * 60_000);
    return nonce;
  }

  private async onInteraction(raw: unknown): Promise<void> {
    const i = parseInteraction(raw);
    if (!i) return;
    let res;
    try {
      res = handleInteraction(this.ctx, i, { applicationId: this.applicationId, isTest: (n) => (this.tests.get(n) ?? 0) > Date.now() });
    } catch (err) {
      this.ctx.log.warn({ err: scrub(errorMessage(err)) }, 'discord button failed');
      res = { type: 4, data: { content: 'Something went wrong in JellyWatcher. Try again later.', flags: 64, allowed_mentions: { parse: [] } } };
    }
    if (!res) return;
    const client = this.ctx.integrations.discord();
    if (!client) return;
    try {
      await client.respond(i.id, i.token, res);
    } catch (err) {
      this.ctx.log.warn({ err: scrub(errorMessage(err)) }, 'discord interaction response failed');
    }
  }
}
