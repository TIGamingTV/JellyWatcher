import { z } from 'zod';
import type { AppContext } from '../context.js';
import { nowIso, parseJson } from '../db/index.js';
import { errorMessage } from '../http/errors.js';
import { scrub } from '../logger.js';
import { SNOWFLAKE, type DiscordClient, type DiscordMessagePayload } from '../providers/discord.js';
import { randomToken } from '../security/crypto.js';
import { keepLabel } from '../../shared/janitor.js';
import { JanitorStore, type CandidateRow, type ExclusionRow } from './store.js';

/**
 * Janitor announcements in Discord. A rule's Notify step posts the title and when it will be deleted
 * in the configured channel, with a Keep menu anyone there can use: they choose how long, from
 * the options the administrator set (`janitor.discordKeepOptions`). Nothing else leaves JellyWatcher: no requesters, sizes, rules, links,
 * images or internal ids (the menu carries a random nonce). Once the cleanup is over the message
 * loses its button and says what happened, or is removed (`janitor.discordDeleteMessages`).
 */

export interface DiscordMessageRow {
  id: number;
  candidate_id: number;
  rule_id: number;
  title_id: number;
  season: number;
  channel_id: string;
  message_id: string;
  nonce: string;
  state: 'open' | 'kept' | 'deleted' | 'closed';
  label: string;
  keep_options: string;
  due_at: string | null;
  created_at: string;
  updated_at: string;
}

const COLOR = { upcoming: 0xf0a020, kept: 0x34c759, over: 0x8e8e93 };
const NO_MENTIONS = { parse: [] as string[] };
const EPHEMERAL = 64;
/** Interaction callback types. */
const REPLY = 4;
const UPDATE = 7;

const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);
/** Titles come from metadata: shown as text, never as markdown, links or mentions. */
export const escapeMarkdown = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200).replace(/([\\*_~`|>#[\]()<@:!-])/g, '\\$1');
function view(description: string, color: number, extra: { footer?: string; components?: Record<string, unknown>[] } = {}): DiscordMessagePayload {
  return {
    embeds: [{ description, color, ...(extra.footer ? { footer: { text: extra.footer } } : {}) }],
    components: extra.components ?? [],
    allowed_mentions: NO_MENTIONS,
  };
}

/** The Keep menu (a string select): one option per keep duration. */
function keepMenu(nonce: string, options: number[]) {
  return [{ type: 1, components: [{ type: 3, custom_id: `jw:keep:${nonce}`, placeholder: 'Keep it for…', min_values: 1, max_values: 1, options: options.map((d) => ({ label: `Keep for ${keepLabel(d)}`, value: String(d) })) }] }];
}

export function upcomingView(label: string, dueAt: string, keepOptions: number[], nonce: string): DiscordMessagePayload {
  const when = Date.parse(dueAt) > Date.now() ? `<t:${unix(dueAt)}:R> (<t:${unix(dueAt)}:f>)` : 'soon';
  return view(`**${escapeMarkdown(label)}** will be deleted ${when}.`, COLOR.upcoming, { footer: 'Still watching it? Choose how long to keep it.', components: keepMenu(nonce, keepOptions) });
}

export const keptView = (label: string, userId: string, until: string) => view(`**${escapeMarkdown(label)}** is kept until <t:${unix(until)}:D> (kept by <@${userId}>).`, COLOR.kept);
const deletedView = (label: string) => view(`**${escapeMarkdown(label)}** was deleted <t:${unix(nowIso())}:R>.`, COLOR.over);
const closedView = (label: string, kept: boolean) => view(kept ? `**${escapeMarkdown(label)}** is kept.` : `**${escapeMarkdown(label)}** is no longer scheduled for deletion.`, kept ? COLOR.kept : COLOR.over);

const ephemeral = (content: string) => ({ type: REPLY, data: { content, flags: EPHEMERAL, allowed_mentions: NO_MENTIONS } });
const update = (payload: DiscordMessagePayload) => ({ type: UPDATE, data: payload });
export type InteractionResponse = ReturnType<typeof ephemeral> | ReturnType<typeof update>;

function openRows(ctx: AppContext): DiscordMessageRow[] {
  return ctx.db.prepare("SELECT * FROM janitor_discord_messages WHERE state = 'open' ORDER BY id").all() as DiscordMessageRow[];
}

/** Moves a message out of `open` (or back); false when it was not in the expected state (someone else took it). */
function claim(ctx: AppContext, id: number, to: DiscordMessageRow['state'], from: DiscordMessageRow['state'] = 'open'): boolean {
  return ctx.db.prepare('UPDATE janitor_discord_messages SET state = ?, updated_at = ? WHERE id = ? AND state = ?').run(to, nowIso(), id, from).changes > 0;
}

/** The cleanup a message is about; ids of removed cleanups can be reused, so everything has to agree. */
function candidateOf(store: JanitorStore, row: Pick<DiscordMessageRow, 'candidate_id' | 'title_id' | 'season' | 'rule_id'>): CandidateRow | undefined {
  const c = store.candidate(row.candidate_id);
  return c && c.title_id === row.title_id && c.season === row.season && c.rule_id === row.rule_id ? c : undefined;
}

const covers = (ex: ExclusionRow[] | undefined, ruleId: number, season: number) => Boolean(ex?.some((e) => (e.rule_id === null || e.rule_id === ruleId) && (e.season === -1 || season === -1 || e.season === season)));

/** Whether a Notify step of this cleanup posts in Discord. */
export function discordWanted(ctx: AppContext, dry: boolean): boolean {
  return !dry && ctx.settings.get('janitor.discordAnnounce') && ctx.integrations.isReady('discord');
}

/**
 * Posts the announcement of a cleanup. An earlier one of the same cleanup (a rule with more than one
 * Notify step) is removed, so the channel only ever shows the latest.
 */
export async function announce(ctx: AppContext, c: CandidateRow, label: string, dueAt: string | null): Promise<{ ok: boolean; error?: string }> {
  const client = ctx.integrations.discord();
  const channel = ctx.integrations.discordChannel();
  if (!client || !channel) return { ok: false, error: 'Discord is not connected.' };
  if (!dueAt) return { ok: false, error: 'nothing left to delete.' };
  const nonce = randomToken(18);
  const keepOptions = ctx.settings.get('janitor.discordKeepOptions');
  try {
    const msg = await client.send(channel, upcomingView(label, dueAt, keepOptions, nonce));
    if (!SNOWFLAKE.test(msg.id)) throw new Error('Discord returned no message id.');
    const now = nowIso();
    const earlier = openRows(ctx).filter((r) => r.candidate_id === c.id && r.title_id === c.title_id && r.season === c.season && r.rule_id === c.rule_id);
    ctx.db
      .prepare('INSERT INTO janitor_discord_messages (candidate_id, rule_id, title_id, season, channel_id, message_id, nonce, state, label, keep_options, due_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(c.id, c.rule_id, c.title_id, c.season, channel, msg.id, nonce, 'open', label.slice(0, 300), JSON.stringify(keepOptions), dueAt, now, now);
    for (const r of earlier) {
      if (!claim(ctx, r.id, 'closed')) continue;
      await client.delete(r.channel_id, r.message_id).catch(() => undefined);
    }
    return { ok: true };
  } catch (err) {
    const error = scrub(errorMessage(err)).slice(0, 300);
    ctx.log.warn({ err: error }, 'discord announcement failed');
    return { ok: false, error };
  }
}

const Snowflake = z.string().regex(SNOWFLAKE);
const DiscordUser = z.object({ id: Snowflake, username: z.string().max(100), global_name: z.string().max(100).nullish() });
const Interaction = z.object({
  id: Snowflake,
  application_id: Snowflake,
  type: z.number().int(),
  token: z.string().min(1).max(500),
  guild_id: Snowflake.nullish(),
  channel_id: Snowflake.nullish(),
  member: z.object({ nick: z.string().max(100).nullish(), user: DiscordUser }).nullish(),
  message: z.object({ id: Snowflake }).nullish(),
  data: z.object({ custom_id: z.string().max(100).optional(), component_type: z.number().int().optional(), values: z.array(z.string().max(16)).max(25).optional() }).nullish(),
});
export type ParsedInteraction = z.infer<typeof Interaction>;

export function parseInteraction(raw: unknown): ParsedInteraction | null {
  const r = Interaction.safeParse(raw);
  return r.success ? r.data : null;
}

/** A name for the Janitor log (control characters removed, short). */
const cleanName = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) || 'someone';

/**
 * Answers a button press or a choice in a Keep menu. Only JellyWatcher's own messages in the
 * configured channel of a server count: the application, the channel and the message have to match
 * the stored announcement, whose random nonce is the component's id, and the chosen duration has to
 * be one the message offered. Returns null for interactions of another application.
 */
export function handleInteraction(ctx: AppContext, i: ParsedInteraction, me: { applicationId: string | null; isTest: (nonce: string) => boolean }): InteractionResponse | null {
  if (!me.applicationId || i.application_id !== me.applicationId) return null;
  if (i.type !== 3) return ephemeral('JellyWatcher only answers its own buttons.');
  const m = /^jw:(keep|test):([A-Za-z0-9_-]{16,64})$/.exec(i.data?.custom_id ?? '');
  if (!m) return ephemeral('This button does not work.');
  const channel = ctx.integrations.discordChannel();
  // Buttons only work in the configured channel of a server: never in direct messages or elsewhere.
  if (!i.member || !i.guild_id || !channel || i.channel_id !== channel) return ephemeral('This button does not work here.');
  const nonce = m[2]!;
  if (m[1] === 'test') return ephemeral(me.isTest(nonce) ? 'JellyWatcher got your click: Keep buttons work.' : 'This test has expired.');

  const row = ctx.db.prepare('SELECT * FROM janitor_discord_messages WHERE nonce = ?').get(nonce) as DiscordMessageRow | undefined;
  if (!row || row.channel_id !== i.channel_id || !i.message || row.message_id !== i.message.id) return ephemeral('This button no longer works.');
  if (row.state !== 'open') return ephemeral(row.state === 'kept' ? 'It is kept already.' : 'This is no longer scheduled for deletion.');
  // Exactly one of the durations this message offered (whatever the settings say now).
  const offered = parseJson<unknown>(row.keep_options, []);
  const choice = i.data?.component_type === 3 && i.data.values?.length === 1 && /^\d{1,3}$/.test(i.data.values[0]!) ? Number(i.data.values[0]) : null;
  if (choice === null || !Array.isArray(offered) || !offered.includes(choice)) return ephemeral('Choose one of the options in the menu.');

  const store = new JanitorStore(ctx.db);
  const c = candidateOf(store, row);
  const now = new Date();
  if (!c || c.state === 'done') {
    const deleted = c?.state === 'done' && c.acted === 1 && c.dry_run === 0;
    claim(ctx, row.id, deleted ? 'deleted' : 'closed');
    return update(deleted ? deletedView(row.label) : closedView(row.label, covers(store.activeExclusions(now).get(row.title_id), row.rule_id, row.season)));
  }

  const keepDays = choice;
  const until = new Date(now.getTime() + keepDays * 86400_000).toISOString();
  const user = i.member.user;
  const name = cleanName(i.member.nick ?? user.global_name ?? user.username);
  const running = c.state === 'running';
  // Claimed first: a second press (or a run finishing it) cannot act on it again.
  if (!running && !claim(ctx, row.id, 'kept')) return ephemeral('It is kept already.');
  if (!covers(store.activeExclusions(now).get(c.title_id), c.rule_id, c.season)) {
    store.addExclusion({ titleId: c.title_id, season: c.season, ruleId: null, until, reason: `Kept in Discord by ${name}`, userId: null });
  }
  store.log({ candidateId: c.id, ruleId: c.rule_id, ruleName: store.rule(c.rule_id)?.name, titleId: c.title_id, title: row.label, season: c.season, step: 'keep', outcome: 'info', message: `Kept in Discord by ${name} for ${keepLabel(keepDays)}.` });
  if (running) {
    // Like Keep in JellyWatcher: the run stops before its next deletion; the message follows once it is over.
    return ephemeral('It is being deleted right now. JellyWatcher stops before its next deletion, if there is one left.');
  }
  store.removeCandidate(c.id);
  return update(keptView(row.label, user.id, until));
}

let chain: Promise<void> = Promise.resolve();

/**
 * Brings open announcements up to date with their cleanups: deleted (message removed or updated),
 * kept or cancelled (button removed). Runs after every Janitor run and after administrators keep or
 * remove cleanups. Messages that cannot be updated right now stay open and are tried again.
 */
export function syncDiscordMessages(ctx: AppContext): Promise<void> {
  const run = chain.then(() => sync(ctx)).catch((err) => ctx.log.warn({ err: scrub(errorMessage(err)) }, 'discord message sync failed'));
  chain = run;
  return run;
}

async function sync(ctx: AppContext): Promise<void> {
  const client = ctx.integrations.discord();
  if (!client) return;
  const store = new JanitorStore(ctx.db);
  const removeDeleted = ctx.settings.get('janitor.discordDeleteMessages');
  const exclusions = store.activeExclusions(new Date());
  for (const row of openRows(ctx)) {
    const c = candidateOf(store, row);
    if (c && c.state !== 'done') continue;
    const deleted = c?.state === 'done' && c.acted === 1 && c.dry_run === 0;
    const to = deleted ? 'deleted' : 'closed';
    if (!claim(ctx, row.id, to)) continue;
    try {
      if (deleted && removeDeleted) await client.delete(row.channel_id, row.message_id);
      else await client.edit(row.channel_id, row.message_id, deleted ? deletedView(row.label) : closedView(row.label, covers(exclusions.get(row.title_id), row.rule_id, row.season)));
    } catch (err) {
      claim(ctx, row.id, 'open', to);
      ctx.log.warn({ err: scrub(errorMessage(err)) }, 'discord message update failed');
    }
  }
  ctx.db.prepare("DELETE FROM janitor_discord_messages WHERE state != 'open' AND updated_at < ?").run(new Date(Date.now() - 90 * 86400_000).toISOString());
}

/** Before Discord is disconnected: open messages lose their button (it could not be answered any more). */
export async function closeAllDiscordMessages(ctx: AppContext, client: DiscordClient): Promise<void> {
  await Promise.allSettled(
    openRows(ctx).map(async (row) => {
      if (!claim(ctx, row.id, 'closed')) return;
      await client.edit(row.channel_id, row.message_id, view(`**${escapeMarkdown(row.label)}**: Keep is no longer available here.`, COLOR.over));
    }),
  );
}
