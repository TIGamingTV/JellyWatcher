import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../app.js';
import type { AppContext } from '../context.js';
import { nowIso } from '../db/index.js';
import { normalizeServiceUrl } from '../http/client.js';
import { ApiError, ProviderError } from '../http/errors.js';
import { parse } from '../http/validate.js';
import { scrub } from '../logger.js';
import { closeAllDiscordMessages } from '../janitor/discord.js';
import { DISCORD_PERMISSIONS, DISCORD_TEXT_CHANNELS, DiscordClient, SNOWFLAKE } from '../providers/discord.js';
import { HomeAssistantClient } from '../providers/homeassistant.js';
import { JellyfinClient } from '../providers/jellyfin.js';
import { RadarrClient } from '../providers/radarr.js';
import { SeerrClient } from '../providers/seerr.js';
import { SonarrClient } from '../providers/sonarr.js';
import { TmdbClient } from '../providers/tmdb.js';
import { TraktClient } from '../providers/trakt.js';
import { randomToken } from '../security/crypto.js';
import { requireAdmin, requireUser } from '../security/auth.js';
import { activeIntegrations, JANITOR_INTEGRATIONS, type ServerIntegration } from '../services/integrations.js';
import { triggerJob } from '../sync/scheduler.js';

const url = z.string().trim().min(1).max(500).transform((v, c) => {
  try {
    return normalizeServiceUrl(v);
  } catch (e) {
    c.addIssue({ code: 'custom', message: (e as Error).message });
    return z.NEVER;
  }
});
const optionalUrl = z.union([z.literal(''), url]).optional().transform((v) => (v ? v : undefined));
const secret = z.string().trim().max(2000).optional();

const Schemas = {
  jellyfin: z.object({ config: z.object({ url, publicUrl: optionalUrl }), secrets: z.object({ apiKey: secret }).default({}) }),
  seerr: z.object({ config: z.object({ url, publicUrl: optionalUrl }), secrets: z.object({ apiKey: secret }).default({}) }),
  tmdb: z.object({ config: z.object({}).default({}), secrets: z.object({ token: secret }).default({}) }),
  trakt: z.object({ config: z.object({ clientId: z.string().trim().regex(/^[A-Za-z0-9]{16,128}$/, 'That does not look like a Trakt Client ID.') }), secrets: z.object({ clientSecret: secret }).default({}) }),
  sonarr: z.object({ config: z.object({ url, publicUrl: optionalUrl }), secrets: z.object({ apiKey: secret }).default({}) }),
  radarr: z.object({ config: z.object({ url, publicUrl: optionalUrl }), secrets: z.object({ apiKey: secret }).default({}) }),
  homeassistant: z.object({
    config: z.object({
      url,
      service: z
        .string()
        .trim()
        .transform((v) => v.replace(/^notify\./, ''))
        .pipe(z.string().regex(/^[a-z0-9_]{1,100}$/, 'Enter the notify service name, e.g. mobile_app_pixel_8.')),
    }),
    secrets: z.object({ token: secret }).default({}),
  }),
  discord: z.object({
    config: z.object({ channelId: z.string().trim().regex(SNOWFLAKE, 'Enter the channel ID: in Discord, turn on Developer Mode, then right-click the channel › Copy Channel ID.') }),
    secrets: z.object({ botToken: z.string().trim().max(200).regex(/^[A-Za-z0-9._-]*$/, 'That does not look like a bot token.').optional() }).default({}),
  }),
} as const;

type TestResult = { ok: true; info: Record<string, unknown>; warnings: string[] } | { ok: false; message: string; kind?: string };

async function testIntegration(ctx: AppContext, provider: ServerIntegration, config: Record<string, unknown>, secrets: Record<string, string | undefined>): Promise<TestResult> {
  try {
    switch (provider) {
      case 'jellyfin': {
        if (!secrets.apiKey) return { ok: false, message: 'Enter an API key.' };
        const c = new JellyfinClient(String(config.url), secrets.apiKey, `jellywatcher-${ctx.settings.instanceId()}`, ctx.config.version);
        const pub = await c.publicInfo();
        let sys;
        try {
          sys = await c.systemInfo();
        } catch (err) {
          if (err instanceof ProviderError && (err.kind === 'auth' || err.kind === 'forbidden')) {
            return { ok: false, kind: 'auth', message: 'Jellyfin is reachable, but it rejected the API key. Create a key in Dashboard › API Keys.' };
          }
          throw err;
        }
        const users = await c.users();
        const warnings: string[] = [];
        const major = Number((sys.Version ?? pub.Version ?? '0').split('.')[0]);
        if (major === 10 && Number((sys.Version ?? '').split('.')[1]) < 10) warnings.push('This Jellyfin version is older than 10.10 and is not tested.');
        return { ok: true, info: { serverName: sys.ServerName ?? pub.ServerName, version: sys.Version ?? pub.Version, serverId: sys.Id ?? pub.Id, users: users.length }, warnings };
      }
      case 'seerr': {
        if (!secrets.apiKey) return { ok: false, message: 'Enter an API key.' };
        const c = new SeerrClient(String(config.url), secrets.apiKey);
        const status = await c.status();
        let me;
        try {
          me = await c.me();
        } catch (err) {
          if (err instanceof ProviderError && (err.kind === 'auth' || err.kind === 'forbidden')) {
            return { ok: false, kind: 'auth', message: 'Seerr is reachable, but it rejected the API key. Copy it from Seerr › Settings › General.' };
          }
          throw err;
        }
        const pub = await c.publicSettings().catch(() => null);
        const warnings: string[] = [];
        if (pub?.mediaServerType && pub.mediaServerType !== 2) warnings.push('This Seerr instance is not configured for Jellyfin; availability may not match your Jellyfin library.');
        return { ok: true, info: { version: status.version, applicationTitle: pub?.applicationTitle ?? 'Seerr', apiUser: me.displayName ?? me.username ?? `#${me.id}` }, warnings };
      }
      case 'tmdb': {
        if (!secrets.token) return { ok: false, message: 'Enter an API Read Access Token.' };
        await new TmdbClient(secrets.token).validate();
        return { ok: true, info: {}, warnings: [] };
      }
      case 'trakt': {
        const c = new TraktClient(String(config.clientId), secrets.clientSecret);
        await c.api.get('/lists/trending', { page: 1, limit: 1 }, { retries: 0 });
        const warnings = secrets.clientSecret ? [] : ['No Client Secret set. Device sign-in may still work, but Trakt recommends sending it from the server.'];
        return { ok: true, info: {}, warnings };
      }
      case 'sonarr':
      case 'radarr': {
        if (!secrets.apiKey) return { ok: false, message: 'Enter an API key.' };
        const c = provider === 'sonarr' ? new SonarrClient(String(config.url), secrets.apiKey) : new RadarrClient(String(config.url), secrets.apiKey);
        const st = await c.status();
        const expected = provider === 'sonarr' ? 'Sonarr' : 'Radarr';
        const warnings = st.appName && st.appName !== expected ? [`This looks like ${st.appName}, not ${expected}.`] : [];
        return { ok: true, info: { applicationName: st.instanceName ?? st.appName ?? expected, version: st.version ?? null }, warnings };
      }
      case 'homeassistant': {
        if (!secrets.token) return { ok: false, message: 'Enter a long-lived access token.' };
        const c = new HomeAssistantClient(String(config.url), secrets.token, String(config.service));
        await c.ping();
        const services = await c.notifyServices().catch(() => null);
        const warnings = services && !services.includes(String(config.service)) ? [`Home Assistant has no notify.${String(config.service)} service. Check Developer Tools › Actions for the right name.`] : [];
        return { ok: true, info: { notifyService: `notify.${String(config.service)}` }, warnings };
      }
      case 'discord': {
        if (!secrets.botToken) return { ok: false, message: 'Enter the bot token.' };
        const c = new DiscordClient(secrets.botToken);
        const me = await c.me();
        const application = await c.application().catch(() => null);
        const invite = application ? ` Invite it with https://discord.com/oauth2/authorize?client_id=${application.id}&scope=bot&permissions=${DISCORD_PERMISSIONS}` : '';
        let channel;
        try {
          channel = await c.channel(String(config.channelId));
        } catch (err) {
          if (err instanceof ProviderError && (err.kind === 'not_found' || err.kind === 'forbidden')) {
            return { ok: false, kind: err.kind, message: `The bot cannot see that channel. Check the channel ID, and that the bot is in the server and may view the channel.${invite}` };
          }
          throw err;
        }
        if (!channel.guild_id || !DISCORD_TEXT_CHANNELS.has(channel.type)) return { ok: false, message: 'Pick a text channel of a server.' };
        const guilds = await c.guilds().catch(() => null);
        const warnings: string[] = [];
        if (application?.bot_public) warnings.push('Anyone can add this bot to their server. Turn off “Public Bot” in the Discord Developer Portal › Bot.');
        if (guilds && guilds.length > 1) warnings.push(`The bot is in ${guilds.length} servers. Buttons only work in the channel above, but use a bot that is only for JellyWatcher.`);
        return { ok: true, info: { bot: me.username, server: guilds?.find((g) => g.id === channel.guild_id)?.name ?? null, channel: channel.name ? `#${channel.name}` : channel.id }, warnings };
      }
    }
  } catch (err) {
    if (err instanceof ProviderError) {
      if (err.kind === 'auth' || err.kind === 'forbidden') {
        const message =
          provider === 'trakt'
            ? 'Trakt rejected the Client ID.'
            : provider === 'tmdb'
              ? 'TMDb rejected the token. Use the “API Read Access Token”, not the API key.'
              : provider === 'sonarr' || provider === 'radarr'
                ? `${provider === 'sonarr' ? 'Sonarr' : 'Radarr'} is reachable, but it rejected the API key. Copy it from Settings › General.`
                : provider === 'homeassistant'
                  ? 'Home Assistant rejected the token. Create a long-lived access token in your profile › Security.'
                  : provider === 'discord'
                    ? 'Discord rejected the bot token. Copy it from the Discord Developer Portal › Bot › Reset Token.'
                    : err.message;
        return { ok: false, kind: err.kind, message };
      }
      if (err.kind === 'not_found') return { ok: false, kind: err.kind, message: 'The address responded, but the API was not found. Check the URL (include any base path).' };
      return { ok: false, kind: err.kind, message: err.message };
    }
    return { ok: false, message: scrub((err as Error).message) };
  }
}

export function webhookToken(ctx: AppContext, regenerate = false): string {
  const row = ctx.db.prepare("SELECT value FROM app_settings WHERE key = 'internal.webhookToken'").get() as { value: string } | undefined;
  if (row && !regenerate) {
    try {
      return ctx.box.decrypt(JSON.parse(row.value) as string);
    } catch {
      /* regenerate below */
    }
  }
  const token = randomToken(24);
  ctx.db
    .prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('internal.webhookToken', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(JSON.stringify(ctx.box.encrypt(token)), nowIso());
  return token;
}

export async function integrationRoutes(app: FastifyInstance, { ctx }: AppDeps) {
  const available = activeIntegrations(ctx.config.janitor);
  const providerParam = z.object({ provider: z.enum(available as [ServerIntegration, ...ServerIntegration[]]) });

  app.get('/integrations', async (req) => {
    const u = requireUser(req);
    if (u.role === 'admin') return { integrations: available.map((p) => ctx.integrations.view(p)) };
    // Non-admins only see whether services work, not their configuration; the Janitor's services are admin tools.
    const views = available.filter((p) => !JANITOR_INTEGRATIONS.includes(p)).map((p) => ctx.integrations.view(p));
    return { integrations: views.map((v) => ({ provider: v.provider, ready: v.ready, status: v.status, lastOkAt: v.lastOkAt, lastError: v.status === 'error' ? 'The service is currently unavailable.' : null })) };
  });

  /**
   * Stored secrets are only reused for the server they were entered for. Otherwise a changed address
   * (or a hijacked admin session) could send the saved Jellyfin or Seerr API key to another host.
   */
  const storedSecretsFor = (provider: ServerIntegration, config: Record<string, unknown>): Record<string, string> => {
    const stored = ctx.integrations.get(provider);
    if (typeof config.url !== 'string') return stored.secrets;
    const origin = (u: unknown) => {
      try {
        return typeof u === 'string' ? new URL(u).origin : null;
      } catch {
        return null;
      }
    };
    return origin(config.url) !== null && origin(config.url) === origin(stored.config.url) ? stored.secrets : {};
  };
  const given = (secrets: Record<string, string | undefined>) => Object.fromEntries(Object.entries(secrets).filter(([, v]) => v)) as Record<string, string>;

  app.put('/integrations/:provider', async (req) => {
    requireAdmin(req);
    const { provider } = parse(providerParam, req.params);
    const body = parse(Schemas[provider], req.body) as { config: Record<string, unknown>; secrets: Record<string, string | undefined> };
    const current = ctx.integrations.get(provider).secrets;
    const reusable = storedSecretsFor(provider, body.config);
    const missing = Object.keys(current).filter((k) => !(k in reusable) && !given(body.secrets)[k]);
    if (missing.length > 0) {
      throw new ApiError(400, 'secret_required', 'The server address changed. Enter the API key again to save it for the new address.');
    }
    // Buttons only work in the configured channel: messages in the old one lose theirs first.
    if (provider === 'discord') {
      const before = ctx.integrations.discord();
      if (before && ctx.integrations.discordChannel() !== body.config.channelId) await closeAllDiscordMessages(ctx, before);
    }
    const saved = ctx.integrations.save(provider, body.config, body.secrets);
    const test = await testIntegration(ctx, provider, saved.config, saved.secrets);
    if (test.ok) {
      ctx.integrations.markOk(provider, test.info);
      if (provider === 'jellyfin') void triggerJob(ctx, 'jellyfin', 'event');
      if (provider === 'seerr') void triggerJob(ctx, 'seerr', 'event');
      if (provider === 'tmdb' || provider === 'seerr') void triggerJob(ctx, 'match', 'event');
    } else ctx.integrations.markError(provider, new Error(test.message));
    if (provider === 'discord') void ctx.discord.refresh();
    return { integration: ctx.integrations.view(provider), test };
  });

  /** Tests unsaved values (falls back to stored secrets for the same server when a secret field is left empty). */
  app.post('/integrations/:provider/test', async (req) => {
    requireAdmin(req);
    const { provider } = parse(providerParam, req.params);
    const body = parse(Schemas[provider], req.body) as { config: Record<string, unknown>; secrets: Record<string, string | undefined> };
    const secrets = { ...storedSecretsFor(provider, body.config), ...given(body.secrets) };
    return { test: await testIntegration(ctx, provider, body.config, secrets) };
  });

  app.post('/integrations/:provider/check', async (req) => {
    requireAdmin(req);
    const { provider } = parse(providerParam, req.params);
    const rec = ctx.integrations.get(provider);
    if (!ctx.integrations.isReady(provider)) throw new ApiError(400, 'not_configured', 'This integration is not configured.');
    const test = await testIntegration(ctx, provider, rec.config, rec.secrets);
    if (test.ok) ctx.integrations.markOk(provider, test.info);
    else ctx.integrations.markError(provider, new Error(test.message));
    return { integration: ctx.integrations.view(provider), test };
  });

  app.delete('/integrations/:provider', async (req) => {
    requireAdmin(req);
    const { provider } = parse(providerParam, req.params);
    if (provider === 'discord') {
      const client = ctx.integrations.discord();
      if (client) await closeAllDiscordMessages(ctx, client);
    }
    ctx.integrations.remove(provider);
    if (provider === 'discord') void ctx.discord.refresh();
    if (provider === 'jellyfin') {
      // Library data from a disconnected server must not be shown as current.
      ctx.db.prepare('DELETE FROM jellyfin_items').run();
    }
    if (provider === 'seerr') ctx.db.prepare('DELETE FROM seerr_media').run();
    return { ok: true };
  });

  app.get('/integrations/webhook', async (req) => {
    requireAdmin(req);
    return { token: webhookToken(ctx) };
  });

  app.post('/integrations/webhook/regenerate', async (req) => {
    requireAdmin(req);
    return { token: webhookToken(ctx, true) };
  });
}
