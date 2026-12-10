import type { Logger } from 'pino';
import { DISCORD_GATEWAY, safeGatewayUrl } from '../providers/discord.js';

/**
 * A minimal Discord gateway connection: outbound only (JellyWatcher needs no public address), with
 * no intents at all. Without intents Discord sends no messages, members or presences; button presses
 * (INTERACTION_CREATE) arrive anyway. Handles heartbeats, resuming and reconnecting with backoff.
 */

export interface WSLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export type WSCtor = new (url: string) => WSLike;

export type GatewayState = { state: 'connecting' } | { state: 'connected'; botId: string; botName: string; applicationId: string } | { state: 'error'; error: string; fatal: boolean };

export interface GatewayOptions {
  token: string;
  url?: string;
  WebSocket: WSCtor;
  log: Logger;
  onInteraction: (interaction: unknown) => void;
  onState: (s: GatewayState) => void;
}

/** Frames larger than this are dropped (with no intents, nothing legitimate comes close). */
const MAX_FRAME = 1024 * 1024;
const MAX_BACKOFF = 5 * 60_000;

/** Close codes after which reconnecting cannot help. */
const FATAL: Record<number, string> = {
  4004: 'Discord rejected the bot token.',
  4010: 'Discord rejected the connection (invalid shard).',
  4011: 'Discord requires sharding for this bot.',
  4012: 'Discord rejected the gateway version.',
  4013: 'Discord rejected the intents.',
  4014: 'Discord rejected the intents.',
};

export class DiscordGateway {
  private ws: WSLike | null = null;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeUrl: string | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private acked = true;
  private attempts = 0;
  private stopped = false;
  private readonly url: string;

  constructor(private readonly opts: GatewayOptions) {
    this.url = safeGatewayUrl(opts.url) ?? DISCORD_GATEWAY;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close(1000);
    } catch {
      /* already closed */
    }
  }

  private clearTimers() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.heartbeat = null;
    this.reconnectTimer = null;
  }

  private connect(): void {
    if (this.stopped) return;
    this.opts.onState({ state: 'connecting' });
    const resume = Boolean(this.sessionId && this.resumeUrl);
    let ws: WSLike;
    try {
      ws = new this.opts.WebSocket(`${resume ? this.resumeUrl : this.url}/?v=10&encoding=json`);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.acked = true;
    ws.onmessage = (ev) => {
      if (this.ws === ws) this.onFrame(ws, ev.data, resume);
    };
    ws.onerror = () => undefined; // a close event follows
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.onClose(ev.code);
    };
  }

  private send(ws: WSLike, payload: unknown) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      /* the close event reconnects */
    }
  }

  private onFrame(ws: WSLike, raw: unknown, resume: boolean) {
    if (typeof raw !== 'string' || raw.length > MAX_FRAME) return;
    let p: { op?: unknown; d?: unknown; s?: unknown; t?: unknown };
    try {
      p = JSON.parse(raw) as typeof p;
    } catch {
      return;
    }
    if (typeof p.s === 'number') this.seq = p.s;
    switch (p.op) {
      case 10: {
        const interval = Number((p.d as { heartbeat_interval?: unknown } | null)?.heartbeat_interval);
        this.startHeartbeat(ws, Number.isFinite(interval) && interval >= 1000 ? interval : 41_250);
        if (resume && this.sessionId) this.send(ws, { op: 6, d: { token: this.opts.token, session_id: this.sessionId, seq: this.seq } });
        else this.send(ws, { op: 2, d: { token: this.opts.token, intents: 0, properties: { os: process.platform, browser: 'JellyWatcher', device: 'JellyWatcher' } } });
        return;
      }
      case 11:
        this.acked = true;
        return;
      case 1:
        this.send(ws, { op: 1, d: this.seq });
        return;
      case 7: // Discord asks to reconnect: resume on a new connection.
        ws.close(4000);
        return;
      case 9: // Invalid session: start a new one unless Discord says it can be resumed.
        if (p.d !== true) {
          this.sessionId = null;
          this.seq = null;
        }
        ws.close(4000);
        return;
      case 0:
        this.dispatch(String(p.t), p.d);
        return;
    }
  }

  private dispatch(type: string, d: unknown) {
    if (type === 'READY') {
      const r = d as { session_id?: unknown; resume_gateway_url?: unknown; user?: { id?: unknown; username?: unknown }; application?: { id?: unknown } } | null;
      this.sessionId = typeof r?.session_id === 'string' ? r.session_id : null;
      this.resumeUrl = safeGatewayUrl(r?.resume_gateway_url) ?? this.url;
      this.attempts = 0;
      this.opts.onState({ state: 'connected', botId: String(r?.user?.id ?? ''), botName: String(r?.user?.username ?? ''), applicationId: String(r?.application?.id ?? '') });
      return;
    }
    if (type === 'RESUMED') {
      this.attempts = 0;
      return;
    }
    if (type === 'INTERACTION_CREATE') {
      try {
        this.opts.onInteraction(d);
      } catch (err) {
        this.opts.log.warn({ err: (err as Error).message }, 'discord interaction handler failed');
      }
    }
  }

  private startHeartbeat(ws: WSLike, interval: number) {
    if (this.heartbeat) clearInterval(this.heartbeat);
    const beat = () => {
      if (this.ws !== ws) return;
      // No answer to the last heartbeat: the connection is dead. Close it and resume.
      if (!this.acked) {
        ws.close(4000);
        return;
      }
      this.acked = false;
      this.send(ws, { op: 1, d: this.seq });
    };
    // The first one at a random point of the interval, as Discord asks.
    const first = setTimeout(() => {
      beat();
      this.heartbeat = setInterval(beat, interval);
      this.heartbeat.unref?.();
    }, Math.floor(interval * Math.random()));
    first.unref?.();
    this.heartbeat = first as unknown as NodeJS.Timeout;
  }

  private onClose(code: number) {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      clearTimeout(this.heartbeat);
    }
    this.heartbeat = null;
    if (this.stopped) return;
    const fatal = FATAL[code];
    if (fatal) {
      this.opts.log.warn({ code }, 'discord gateway closed for good');
      this.opts.onState({ state: 'error', error: fatal, fatal: true });
      return;
    }
    // Sequence or session no longer valid: identify again.
    if (code === 4007 || code === 4009) {
      this.sessionId = null;
      this.seq = null;
    }
    this.opts.onState({ state: 'error', error: 'Disconnected from Discord; reconnecting.', fatal: false });
    this.scheduleReconnect();
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    const delay = Math.min(MAX_BACKOFF, 1000 * 2 ** this.attempts) * (0.5 + Math.random() / 2);
    this.attempts = Math.min(this.attempts + 1, 10);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
    this.reconnectTimer.unref?.();
  }
}
