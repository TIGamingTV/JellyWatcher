import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../server/context';
import { DiscordGateway, type WSLike } from '../server/discord/gateway';
import { runJanitor } from '../server/janitor/engine';
import { syncDiscordMessages } from '../server/janitor/discord';
import { scrub } from '../server/logger';
import { syncJellyfin } from '../server/sync/jellyfin';
import { syncSeerr } from '../server/sync/seerr';
import { Client, SETUP_CODE, settle, testApp } from './helpers/app';
import { DISCORD, JF, RADARR, SEERR, createMocks } from './helpers/mocks';

const DAY = 86400_000;

/** A WebSocket the test plays Discord's gateway on. */
class FakeWS implements WSLike {
  static all: FakeWS[] = [];
  readyState = 1;
  sent: any[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly url: string) {
    FakeWS.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }
  server(payload: unknown) {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  }
}

async function until<T>(fn: () => T | undefined | null | false, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const READY = { op: 0, t: 'READY', s: 1, d: { session_id: 'session-1', resume_gateway_url: 'wss://gateway-us-east1-b.discord.gg', user: { id: DISCORD.appId, username: 'JellyWatcher' }, application: { id: DISCORD.appId } } };

describe('Discord: announcements with a Keep button', () => {
  const mocks = createMocks();
  let t: Awaited<ReturnType<typeof testApp>>;
  let ctx: AppContext;
  let admin: Client;
  let heatId: number;
  let ws: FakeWS;
  let n = 0;
  const run = async (days: number) => {
    const r = await runJanitor(ctx, { now: new Date(Date.now() + days * DAY) });
    await settle(ctx);
    return r;
  };
  const messages = () => [...mocks.state.discordMessages.entries()].map(([id, m]) => ({ id, ...m }));
  const keepId = (m: { payload: any }) => m.payload.components?.[0]?.components?.[0]?.custom_id as string | undefined;
  const keepChoices = (m: { payload: any }) => (m.payload.components?.[0]?.components?.[0]?.options ?? []) as { label: string; value: string }[];
  const exclusions = () => ctx.db.prepare('SELECT * FROM janitor_exclusions').all() as any[];
  const candidate = () => ctx.db.prepare('SELECT * FROM janitor_candidates WHERE title_id = ?').get(heatId) as any;

  /** A button press as Discord delivers it over the gateway; resolves with JellyWatcher's answer (or null). */
  const press = async (over: Record<string, unknown>) => {
    const before = mocks.state.discordCallbacks.length;
    const id = (500000000000000000n + BigInt(++n)).toString();
    ws.server({
      op: 0,
      t: 'INTERACTION_CREATE',
      s: 10 + n,
      d: {
        id,
        application_id: DISCORD.appId,
        type: 3,
        token: `interaction-token-${n}`,
        guild_id: DISCORD.guildId,
        channel_id: DISCORD.channelId,
        member: { nick: null, user: { id: '666666666666666666', username: 'bob', global_name: 'Bob' } },
        data: { component_type: 2 },
        ...over,
      },
    });
    try {
      await until(() => mocks.state.discordCallbacks.length > before, 300);
    } catch {
      return null;
    }
    return mocks.state.discordCallbacks.at(-1)!.body;
  };
  /** Chooses a duration in a message's Keep menu. */
  const pressKeep = (m: { id: string; payload: any }, over: Record<string, unknown> = {}, values = ['7']) => press({ message: { id: m.id }, data: { custom_id: keepId(m), component_type: 3, values }, ...over });

  beforeAll(async () => {
    vi.stubGlobal('fetch', mocks.fetch);
    t = await testApp({ JW_JANITOR: '1', JW_PUBLIC_URL: 'https://jw.example.com' });
    ctx = t.ctx;
    admin = new Client(t.app);
    await admin.post('/api/setup', { setupCode: SETUP_CODE, username: 'admin', password: 'a-long-password', displayName: 'Alice' });
    await admin.get('/api/auth/me');
    await admin.put('/api/integrations/jellyfin', { config: { url: JF.url }, secrets: { apiKey: JF.key } });
    await admin.put('/api/integrations/seerr', { config: { url: SEERR.url }, secrets: { apiKey: SEERR.key } });
    await admin.put('/api/integrations/radarr', { config: { url: RADARR.url }, secrets: { apiKey: RADARR.key } });
    await admin.post('/api/connections/jellyfin', { username: 'alice', password: 'alicepw' });
    await settle(ctx);
    mocks.state.seerrRequests.push({ id: 500, status: 2, is4k: false, media: { id: 1, tmdbId: 949, mediaType: 'movie', status: 5 }, requestedBy: { id: 1, displayName: 'Admin' }, seasons: [], createdAt: '2026-08-01T00:00:00.000Z' });
    await syncJellyfin(ctx);
    await syncSeerr(ctx);
    heatId = (ctx.db.prepare('SELECT id FROM titles WHERE tmdb_id = 949').get() as { id: number }).id;
  });
  afterAll(async () => {
    await settle(ctx);
    await t.close();
    vi.unstubAllGlobals();
  });

  it('checks the bot, the channel and how exposed the bot is, and never shows the token', async () => {
    const wrongToken = await admin.put('/api/integrations/discord', { config: { channelId: DISCORD.channelId }, secrets: { botToken: 'not-the-token-0123456789' } });
    expect(wrongToken.data.test).toMatchObject({ ok: false });
    expect(wrongToken.data.test.message).toMatch(/rejected the bot token/);
    expect((await admin.put('/api/integrations/discord', { config: { channelId: 'general' }, secrets: { botToken: DISCORD.token } })).status).toBe(400);
    expect((await admin.put('/api/integrations/discord', { config: { channelId: DISCORD.channelId }, secrets: { botToken: 'Bot <script>' } })).status).toBe(400);

    const wrongChannel = await admin.put('/api/integrations/discord', { config: { channelId: '999999999999999999' }, secrets: { botToken: DISCORD.token } });
    expect(wrongChannel.data.test.ok).toBe(false);
    expect(wrongChannel.data.test.message).toMatch(/cannot see that channel.*client_id=444444444444444444&scope=bot&permissions=19456/);

    mocks.state.discordPublic = true;
    mocks.state.discordGuilds = 2;
    const exposed = await admin.put('/api/integrations/discord', { config: { channelId: DISCORD.channelId }, secrets: {} });
    expect(exposed.data.test.ok).toBe(true);
    expect(exposed.data.test.warnings.join(' ')).toMatch(/Public Bot.*2 servers/);
    mocks.state.discordPublic = false;
    mocks.state.discordGuilds = 1;
    const ok = await admin.put('/api/integrations/discord', { config: { channelId: DISCORD.channelId }, secrets: {} });
    expect(ok.data.test).toMatchObject({ ok: true, warnings: [], info: { bot: 'JellyWatcher', server: 'Home', channel: '#media' } });

    const all = await admin.get('/api/integrations');
    expect(all.body).not.toContain(DISCORD.token);
    expect(all.data.integrations.find((i: any) => i.provider === 'discord')).toMatchObject({ ready: true, secretsSet: { botToken: true } });
    expect(JSON.stringify(ctx.db.prepare("SELECT * FROM integrations WHERE provider = 'discord'").get())).not.toContain(DISCORD.token);
  });

  it('connects out to the gateway with no intents and answers the test button', async () => {
    ctx.discord.start({ WebSocket: FakeWS });
    ws = await until(() => FakeWS.all.at(-1));
    expect(ws.url).toBe('wss://gateway.discord.gg/?v=10&encoding=json');
    ws.server({ op: 10, d: { heartbeat_interval: 45_000 } });
    expect(ws.sent[0]).toMatchObject({ op: 2, d: { token: DISCORD.token, intents: 0 } });
    ws.server({ op: 1, d: null });
    expect(ws.sent.at(-1)).toEqual({ op: 1, d: null });
    ws.server('x'.repeat(2 * 1024 * 1024)); // dropped
    ws.server(READY);
    expect((await admin.get('/api/admin/janitor/discord')).data).toMatchObject({ ready: true, state: 'connected', botName: 'JellyWatcher' });

    expect((await admin.post('/api/admin/janitor/discord/test')).data).toEqual({ ok: true, connected: true });
    const test = messages().at(-1)!;
    expect(test.payload.allowed_mentions).toEqual({ parse: [] });
    const answer = await press({ message: { id: test.id }, data: { custom_id: keepId(test) } });
    expect(answer).toMatchObject({ type: 4, data: { flags: 64, content: expect.stringMatching(/Keep buttons work/) } });
    expect(mocks.state.discordCallbacks.at(-1)!.token).toBe(`interaction-token-${n}`);
  });

  it('posts nothing unless turned on, and never for dry runs', async () => {
    const dry = (await admin.post('/api/admin/janitor/rules', { name: 'Dry', enabled: true, mediaType: 'movie', unit: 'movie', mode: 'dry_run', steps: [{ type: 'notify', message: '{title} goes on {date}' }, { type: 'radarr_delete_movie', importExclusion: false }] })).data.rule;
    const before = mocks.state.discordMessages.size;
    await admin.put('/api/admin/settings', { 'janitor.discordAnnounce': true });
    await run(0);
    expect(candidate()).toMatchObject({ dry_run: 1 });
    expect(mocks.state.discordMessages.size).toBe(before);
    await admin.del(`/api/admin/janitor/rules/${dry.id}`);
  });

  let first: ReturnType<typeof messages>[number];
  it('announces only the title and the date, with a Keep menu of the default options', async () => {
    await admin.post('/api/admin/janitor/rules', {
      name: 'Secret rule name',
      enabled: true,
      mediaType: 'movie',
      unit: 'movie',
      mode: 'auto',
      steps: [{ type: 'notify', message: '{title} for {requester} ({size}) goes on {date}' }, { type: 'wait', days: 3, hours: 0 }, { type: 'radarr_delete_movie', importExclusion: false }, { type: 'seerr_delete_request' }],
    });
    const before = mocks.state.discordMessages.size;
    await run(0);
    expect(mocks.state.discordMessages.size).toBe(before + 1);
    first = messages().at(-1)!;
    const text = JSON.stringify(first.payload);
    expect(first.payload.embeds[0].description).toMatch(/^\*\*Heat\*\* will be deleted <t:\d+:R> \(<t:\d+:f>\)\.$/);
    expect(first.payload.allowed_mentions).toEqual({ parse: [] });
    expect(keepId(first)).toMatch(/^jw:keep:[A-Za-z0-9_-]{24}$/);
    expect(first.payload.components[0].components[0]).toMatchObject({ type: 3, placeholder: 'Keep it for…', min_values: 1, max_values: 1 });
    expect(keepChoices(first)).toEqual([
      { label: 'Keep for 3 days', value: '3' },
      { label: 'Keep for 1 week', value: '7' },
      { label: 'Keep for 2 weeks', value: '14' },
    ]);
    for (const leak of ['Alice', 'Admin', 'GB', 'Secret rule', 'jw.example.com', 'requester', DISCORD.token]) expect(text).not.toContain(leak);
    const log = (await admin.get('/api/admin/janitor/log')).data.entries.find((e: any) => e.step === 'notify');
    expect(log).toMatchObject({ outcome: 'ok', message: expect.stringMatching(/posted in Discord/) });
  });

  it('ignores buttons pressed anywhere else, by anyone else, or forged', async () => {
    const other = { message: { id: first.id }, data: { custom_id: keepId(first) } };
    expect(await pressKeep(first, { application_id: '777777777777777777' })).toBeNull();
    expect((await pressKeep(first, { channel_id: '333333333333333333' }))!.data.content).toMatch(/does not work here/);
    expect((await pressKeep(first, { guild_id: undefined, member: undefined, user: { id: '666666666666666666', username: 'bob' } }))!.data.content).toMatch(/does not work here/);
    expect((await pressKeep(first, { message: { id: '888888888888888888' } }))!.data.content).toMatch(/no longer works/);
    expect((await press({ ...other, data: { custom_id: 'jw:keep:AAAAAAAAAAAAAAAAAAAAAAAA' } }))!.data.content).toMatch(/no longer works/);
    expect((await press({ ...other, data: { custom_id: `jw:keep:1' OR 1=1 --` } }))!.data.content).toMatch(/does not work/);
    expect((await press({ ...other, type: 2 }))!.data.content).toMatch(/only answers its own buttons/);
    // Only one of the durations the message offered.
    expect((await pressKeep(first, {}, ['30']))!.data.content).toMatch(/Choose one of the options/);
    expect((await pressKeep(first, {}, ['3', '7']))!.data.content).toMatch(/Choose one of the options/);
    expect((await pressKeep(first, {}, ['7.5']))!.data.content).toMatch(/Choose one of the options/);
    expect((await pressKeep(first, {}, []))!.data.content).toMatch(/Choose one of the options/);
    expect((await press({ ...other, data: { custom_id: keepId(first), component_type: 2 } }))!.data.content).toMatch(/Choose one of the options/);
    expect(await press({ ...other, id: 'not-a-snowflake' })).toBeNull();
    for (const a of mocks.state.discordCallbacks.slice(-11)) expect(a.body.data.flags).toBe(64);
    expect(exclusions()).toHaveLength(0);
    expect(candidate()).toMatchObject({ state: 'waiting' });
  });

  it('keeps it for the chosen duration, once', async () => {
    const answer = await pressKeep(first);
    expect(answer.type).toBe(7);
    expect(answer.data.components).toEqual([]);
    expect(answer.data.embeds[0].description).toMatch(/^\*\*Heat\*\* is kept until <t:\d+:D> \(kept by <@666666666666666666>\)\.$/);
    expect(answer.data.allowed_mentions).toEqual({ parse: [] });
    const [ex] = exclusions();
    expect(ex).toMatchObject({ title_id: heatId, season: -1, rule_id: null, reason: 'Kept in Discord by Bob', created_by: null });
    expect(Math.abs(Date.parse(ex.until) - (Date.now() + 7 * DAY))).toBeLessThan(60_000);
    expect(candidate()).toBeUndefined();
    const log = (await admin.get('/api/admin/janitor/log')).data.entries[0];
    expect(log).toMatchObject({ step: 'keep', message: 'Kept in Discord by Bob for 1 week.' });
    expect((await pressKeep(first))!.data).toMatchObject({ flags: 64, content: 'It is kept already.' });
    expect(exclusions()).toHaveLength(1);
    await run(4);
    expect(mocks.state.radarrMovies).toHaveLength(1);
  });

  it('lets administrators set the keep options', async () => {
    for (const bad of [[], [0], [366], [3, 3], Array.from({ length: 11 }, (_, i) => i + 1), ['7'], [1.5]]) {
      expect((await admin.put('/api/admin/settings', { 'janitor.discordKeepOptions': bad })).status).toBe(400);
    }
    const saved = await admin.put('/api/admin/settings', { 'janitor.discordKeepOptions': [12, 2, 7] });
    expect(saved.data.settings['janitor.discordKeepOptions']).toEqual([2, 7, 12]);
    expect((await admin.get('/api/admin/janitor/overview')).data.settings['janitor.discordKeepOptions']).toEqual([2, 7, 12]);
  });

  it('takes the menu away when an administrator keeps it, and removes the message once deleted', async () => {
    await admin.del(`/api/admin/janitor/exclusions/${exclusions()[0].id}`);
    await run(0);
    const second = messages().at(-1)!;
    expect(keepChoices(second).map((o) => o.label)).toEqual(['Keep for 2 days', 'Keep for 1 week', 'Keep for 12 days']);
    // The options the message offered count, not what the settings say later.
    await admin.put('/api/admin/settings', { 'janitor.discordKeepOptions': [3] });
    expect((await pressKeep(second, {}, ['3']))!.data.content).toMatch(/Choose one of the options/);
    expect((await admin.post(`/api/admin/janitor/candidates/${candidate().id}/keep`, {})).status).toBe(200);
    await until(() => mocks.state.discordMessages.get(second.id)!.edits > 0);
    expect(mocks.state.discordMessages.get(second.id)!.payload).toMatchObject({ components: [], embeds: [{ description: '**Heat** is kept.' }] });
    expect((await pressKeep(second, {}, ['12']))!.data.content).toMatch(/no longer scheduled/);

    await admin.del(`/api/admin/janitor/exclusions/${exclusions()[0].id}`);
    await admin.put('/api/admin/settings', { 'janitor.discordDeleteMessages': true });
    await run(0);
    const third = messages().at(-1)!;
    expect(third.id).not.toBe(second.id);
    await run(4);
    expect(mocks.state.radarrMovies).toHaveLength(0);
    expect(candidate()).toMatchObject({ state: 'done', acted: 1 });
    expect(mocks.state.discordMessages.get(third.id)!.deleted).toBe(true);
    // A press that arrives after all that: nothing to keep any more.
    expect((await pressKeep(third))!.data.content).toMatch(/no longer scheduled/);
  });

  it('says it was deleted when messages are not removed', async () => {
    await admin.put('/api/admin/settings', { 'janitor.discordDeleteMessages': false });
    const c = candidate();
    const msg = await ctx.integrations.discord()!.send(DISCORD.channelId, { content: 'x' });
    ctx.db
      .prepare("INSERT INTO janitor_discord_messages (candidate_id, rule_id, title_id, season, channel_id, message_id, nonce, state, label, due_at, created_at, updated_at) VALUES (?, ?, ?, -1, ?, ?, 'nonce-nonce-nonce-01', 'open', 'Heat', NULL, '2026-01-01', '2026-01-01')")
      .run(c.id, c.rule_id, heatId, DISCORD.channelId, msg.id);
    await syncDiscordMessages(ctx);
    expect(mocks.state.discordMessages.get(msg.id)!.payload).toMatchObject({ components: [], embeds: [{ description: expect.stringMatching(/^\*\*Heat\*\* was deleted <t:\d+:R>\.$/) }] });
  });

  it('takes the buttons away and disconnects when Discord is removed', async () => {
    const msg = await ctx.integrations.discord()!.send(DISCORD.channelId, { content: 'x' });
    ctx.db
      .prepare("INSERT INTO janitor_discord_messages (candidate_id, rule_id, title_id, season, channel_id, message_id, nonce, state, label, due_at, created_at, updated_at) VALUES (999, 1, ?, -1, ?, ?, 'nonce-nonce-nonce-02', 'open', 'Heat', NULL, '2026-01-01', '2026-01-01')")
      .run(heatId, DISCORD.channelId, msg.id);
    expect((await admin.del('/api/integrations/discord')).status).toBe(200);
    expect(mocks.state.discordMessages.get(msg.id)!.payload.components).toEqual([]);
    await until(() => ctx.discord.status().state === 'off');
    expect(ws.readyState).toBe(3);
  });

  it('never logs the bot token or interaction tokens', () => {
    expect(scrub(`Authorization: Bot ${DISCORD.token}`)).not.toContain(DISCORD.token);
    expect(scrub('POST https://discord.com/api/v10/interactions/123456789012345678/aW50ZXJhY3Rpb24.token-value/callback')).not.toContain('token-value');
  });
});

describe('Discord gateway', () => {
  const log = pino({ level: 'silent' });
  const make = () => {
    const states: any[] = [];
    const interactions: unknown[] = [];
    const gw = new DiscordGateway({ token: 'tok', url: 'wss://gateway.discord.gg', WebSocket: FakeWS, log, onState: (s) => states.push(s), onInteraction: (i) => interactions.push(i) });
    return { gw, states, interactions };
  };

  it('resumes after a drop, only ever on Discord’s hosts', async () => {
    FakeWS.all = [];
    const { gw, states } = make();
    gw.start();
    const a = FakeWS.all[0]!;
    a.server({ op: 10, d: { heartbeat_interval: 45_000 } });
    a.server({ ...READY, d: { ...READY.d, resume_gateway_url: 'wss://evil.example.com' } });
    expect(states.at(-1)).toMatchObject({ state: 'connected', applicationId: DISCORD.appId });
    a.close(1006);
    const b = await until(() => FakeWS.all[1], 3000);
    expect(b.url).toBe('wss://gateway.discord.gg/?v=10&encoding=json');
    b.server({ op: 10, d: { heartbeat_interval: 45_000 } });
    expect(b.sent[0]).toEqual({ op: 6, d: { token: 'tok', session_id: 'session-1', seq: 1 } });
    gw.stop();
  });

  it('stops for good when Discord rejects the token', async () => {
    FakeWS.all = [];
    const { gw, states } = make();
    gw.start();
    FakeWS.all[0]!.close(4004);
    expect(states.at(-1)).toMatchObject({ state: 'error', fatal: true, error: expect.stringMatching(/rejected the bot token/) });
    await new Promise((r) => setTimeout(r, 1200));
    expect(FakeWS.all).toHaveLength(1);
    gw.stop();
  });

  it('passes interactions on and nothing else', () => {
    FakeWS.all = [];
    const { gw, interactions } = make();
    gw.start();
    const a = FakeWS.all[0]!;
    a.server({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { content: 'hi' } });
    a.server({ op: 0, t: 'INTERACTION_CREATE', s: 3, d: { id: '1' } });
    a.server('{not json');
    expect(interactions).toEqual([{ id: '1' }]);
    gw.stop();
  });
});
