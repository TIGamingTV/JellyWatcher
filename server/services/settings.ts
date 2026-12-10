import crypto from 'node:crypto';
import { z } from 'zod';
import { nowIso, parseJson, type DB } from '../db/index.js';
import { DEFAULT_DISCORD_KEEP_OPTIONS, MAX_DISCORD_KEEP_DAYS, MAX_DISCORD_KEEP_OPTIONS } from '../../shared/janitor.js';

export const SettingsSchema = z.object({
  'sync.listsIntervalMinutes': z.number().int().min(15).max(10080),
  'sync.jellyfinIntervalMinutes': z.number().int().min(5).max(1440),
  'sync.seerrIntervalMinutes': z.number().int().min(2).max(1440),
  'sync.metadataIntervalMinutes': z.number().int().min(60).max(10080),
  'auth.jellyfinLogin': z.boolean(),
  'auth.jellyfinAutoCreate': z.boolean(),
  'requests.defaultIs4k': z.boolean(),
  'janitor.intervalMinutes': z.number().int().min(5).max(1440),
  /** Kill switch: nothing advances while paused. */
  'janitor.paused': z.boolean(),
  /** Deletions (real ones) per run at most. */
  'janitor.maxActionsPerRun': z.number().int().min(1).max(500),
  /** Deletions only run between these local times (HH:MM); both empty: any time. */
  'janitor.windowStart': z.union([z.literal(''), z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)]),
  'janitor.windowEnd': z.union([z.literal(''), z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)]),
  'janitor.notifyDone': z.boolean(),
  'janitor.notifyFailed': z.boolean(),
  'janitor.notifyApproval': z.boolean(),
  /** Notify steps also post in the Discord channel, with a Keep button for everyone there. */
  'janitor.discordAnnounce': z.boolean(),
  /** What people choose from when they keep something in Discord (days, sorted, no duplicates). */
  'janitor.discordKeepOptions': z
    .array(z.number().int().min(1, 'Keep for at least 1 day.').max(MAX_DISCORD_KEEP_DAYS, `Keep for at most ${MAX_DISCORD_KEEP_DAYS} days.`))
    .min(1, 'Offer at least one way to keep it.')
    .max(MAX_DISCORD_KEEP_OPTIONS, `Offer at most ${MAX_DISCORD_KEEP_OPTIONS} ways to keep it.`)
    .refine((a) => new Set(a).size === a.length, 'Each option can only be there once.')
    .transform((a) => [...a].sort((x, y) => x - y)),
  /** Remove the Discord message once its item was deleted (otherwise it says so). */
  'janitor.discordDeleteMessages': z.boolean(),
});
export type AppSettings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: AppSettings = {
  'sync.listsIntervalMinutes': 360,
  'sync.jellyfinIntervalMinutes': 30,
  'sync.seerrIntervalMinutes': 10,
  'sync.metadataIntervalMinutes': 720,
  'auth.jellyfinLogin': true,
  'auth.jellyfinAutoCreate': false,
  'requests.defaultIs4k': false,
  'janitor.intervalMinutes': 60,
  'janitor.paused': false,
  'janitor.maxActionsPerRun': 5,
  'janitor.windowStart': '',
  'janitor.windowEnd': '',
  'janitor.notifyDone': true,
  'janitor.notifyFailed': true,
  'janitor.notifyApproval': true,
  'janitor.discordAnnounce': false,
  'janitor.discordKeepOptions': DEFAULT_DISCORD_KEEP_OPTIONS,
  'janitor.discordDeleteMessages': false,
};

export class SettingsStore {
  constructor(private readonly db: DB) {}

  all(): AppSettings {
    const rows = this.db.prepare("SELECT key, value FROM app_settings WHERE key NOT LIKE 'internal.%'").all() as { key: string; value: string }[];
    const out: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    for (const r of rows) if (r.key in DEFAULT_SETTINGS) out[r.key] = parseJson(r.value, out[r.key]);
    const parsed = SettingsSchema.safeParse(out);
    return parsed.success ? parsed.data : DEFAULT_SETTINGS;
  }

  get<K extends keyof AppSettings>(key: K): AppSettings[K] {
    return this.all()[key];
  }

  update(patch: Partial<AppSettings>): AppSettings {
    const merged = SettingsSchema.parse({ ...this.all(), ...patch });
    const stmt = this.db.prepare(
      'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    );
    this.db.transaction(() => {
      for (const [k, v] of Object.entries(patch)) if (k in DEFAULT_SETTINGS) stmt.run(k, JSON.stringify((merged as Record<string, unknown>)[k]), nowIso());
    })();
    return merged;
  }

  /** Stable per-installation id (used as the Jellyfin DeviceId). */
  instanceId(): string {
    const row = this.db.prepare("SELECT value FROM app_settings WHERE key = 'internal.instanceId'").get() as { value: string } | undefined;
    if (row) return JSON.parse(row.value) as string;
    const id = crypto.randomUUID();
    this.db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run('internal.instanceId', JSON.stringify(id), nowIso());
    return id;
  }
}
