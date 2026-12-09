import type { AppContext } from '../context.js';
import { nowIso, parseJson } from '../db/index.js';
import { ApiError, errorMessage } from '../http/errors.js';
import { scrub } from '../logger.js';
import { toSessionUser, type SessionUser } from '../security/auth.js';
import { posterUrl } from '../services/cards.js';
import { ITEM_ORDER, type ListRow } from '../services/lists.js';
import { submitRequest, syncTitleFromSeerr } from '../services/requests.js';
import { epKey, loadSkips, seasonSizes } from '../services/watched.js';
import { triggerJob } from '../sync/scheduler.js';
import { DEFAULT_NEXT_SEASON, unitLabel, type ListPauseDelete } from '../../shared/janitor.js';
import { forgetRequests, radarrMovie, sonarrSeries } from './engine.js';
import { formatBytes } from './notify.js';
import { JanitorStore } from './store.js';
import { linkedPeople, progressFor, type Unit } from './units.js';

/**
 * Watchlists with automatic requesting: the entry being watched and the next one stay requested in
 * Seerr, as the list's owner. A movie is one entry, and so is each season of a show (a whole-show
 * entry stands for its aired seasons). The list moves on when the current entry is watched (or
 * marked Not Watching) or, for a season, once at most N episodes of it are left, N being the
 * next-season setting of the Janitor's season rule; the entry after the next one is requested then.
 * The Janitor's rules delete what was watched as usual. Pausing stops the requests and can delete
 * what the list itself requested and nobody else needs. Runs with the `janitor` job.
 */

export interface AutoItem {
  titleId: number;
  /** -1: a movie. */
  season: number;
  title: string;
  label: string;
  mediaType: 'movie' | 'tv';
  /** Place among the list's entries (whole shows count once per season). */
  index: number;
  /** A whole show whose seasons are not known yet (metadata still loading): holds the list up. */
  unknownSeasons?: boolean;
}

interface Progress {
  /** Watched, or marked Not Watching. */
  done: boolean;
  /** A season with at most N episodes left, one of them watched at least: the list moves on. */
  nearlyDone: boolean;
  /** Seasons: episodes still to watch, those not downloaded yet included. */
  left: number | null;
}

export type PlannedItem = AutoItem & Progress;

export interface AutoPlan {
  items: AutoItem[];
  /** The entry being watched first, then what has to be requested ahead of it. */
  window: PlannedItem[];
  episodesLeft: number;
  ruleName: string | null;
}

export type ItemState = 'in_library' | 'requested' | 'to_request';

/** Seerr refused because it already has it, or someone is requesting it right now: nothing to do. */
const ALREADY = new Set(['already_requested', 'already_available', 'no_seasons', 'seerr_duplicate', 'seerr_no_seasons', 'request_in_progress']);
const ACTIVE = '(1, 2, 5)';

// ---- One run at a time per list (the janitor job, a toggle, Pause and Resume).

const locks = new Map<number, Promise<unknown>>();

function withLock<T>(listId: number, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(listId) ?? Promise.resolve()).catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  locks.set(listId, tail);
  void tail.then(() => {
    if (locks.get(listId) === tail) locks.delete(listId);
  });
  return run;
}

function ownerOf(ctx: AppContext, userId: number): SessionUser | null {
  const row = ctx.db.prepare('SELECT * FROM users WHERE id = ? AND disabled = 0').get(userId) as Parameters<typeof toSessionUser>[0] | undefined;
  return row ? toSessionUser(row) : null;
}

/** N of "request the next one when N episodes are left": the first season rule with the next-season option that covers the person. */
export function episodesLeftFor(ctx: AppContext, userId: number): { episodesLeft: number; ruleName: string | null } {
  const rule = new JanitorStore(ctx.db)
    .rules()
    .find((r) => r.enabled && r.unit === 'season' && r.nextSeason.enabled && (r.match.requestedBy.length === 0 || r.match.requestedBy.includes(userId)));
  return rule ? { episodesLeft: rule.nextSeason.episodesLeft, ruleName: rule.name } : { episodesLeft: DEFAULT_NEXT_SEASON.episodesLeft, ruleName: null };
}

/**
 * The list's entries as requestable units in the person's order: movies and seasons. A whole show
 * becomes its aired seasons, unless parts of it follow in the list (then it only heads them).
 * Specials, single episodes and unmatched entries are passed over.
 */
export function listItems(ctx: AppContext, listId: number, now: Date): AutoItem[] {
  const rows = ctx.db
    .prepare(`SELECT title_id, season_number, episode_number FROM list_items WHERE list_id = ? AND match_status = 'matched' AND title_id IS NOT NULL ORDER BY ${ITEM_ORDER}`)
    .all(listId) as { title_id: number; season_number: number | null; episode_number: number | null }[];
  const ids = [...new Set(rows.map((r) => r.title_id))];
  const titles = new Map<number, { media_type: 'movie' | 'tv'; title: string; seasons: string | null }>();
  for (let i = 0; i < ids.length; i += 500) {
    const c = ids.slice(i, i + 500);
    for (const t of ctx.db.prepare(`SELECT id, media_type, title, seasons FROM titles WHERE id IN (${c.map(() => '?').join(',')})`).all(...c) as { id: number; media_type: 'movie' | 'tv'; title: string; seasons: string | null }[]) {
      titles.set(t.id, t);
    }
  }
  // Shows followed later by their own seasons or episodes are section titles, not the whole show.
  const headed = new Set<number>();
  const header = new Set<number>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.season_number !== null && r.season_number !== 0) headed.add(r.title_id);
    else if (r.season_number === null && headed.has(r.title_id)) header.add(i);
  }
  const today = now.toISOString().slice(0, 10);
  const out: AutoItem[] = [];
  const seen = new Set<string>();
  const push = (it: Omit<AutoItem, 'index' | 'label'>) => {
    const key = `${it.titleId}:${it.season}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...it, label: it.unknownSeasons ? it.title : unitLabel(it.title, it.season), index: out.length });
  };
  rows.forEach((r, i) => {
    const t = titles.get(r.title_id);
    if (!t || header.has(i)) return;
    const base = { titleId: r.title_id, title: t.title, mediaType: t.media_type };
    if (t.media_type === 'movie') return push({ ...base, season: -1 });
    if (r.season_number !== null) {
      if (r.season_number > 0 && r.episode_number === null) push({ ...base, season: r.season_number });
      return;
    }
    const seasons = parseJson<{ season: number; episodes: number | null; airDate?: string | null }[]>(t.seasons, []).filter((s) => s.season > 0);
    if (seasons.length === 0) return push({ ...base, season: -2, unknownSeasons: true });
    for (const s of seasons.sort((a, b) => a.season - b.season)) {
      const aired = s.airDate ? s.airDate.slice(0, 10) <= today : (s.episodes ?? 0) > 0;
      if (aired) push({ ...base, season: s.season });
    }
  });
  return out;
}

function unitFor(it: AutoItem, episodes: string[], count: number): Unit {
  return {
    titleId: it.titleId,
    title: it.title,
    mediaType: it.mediaType,
    kind: it.season < 0 ? 'movie' : 'season',
    season: it.season,
    tmdbId: null,
    tvdbId: null,
    requests: [],
    episodes,
    episodeCount: count,
    next: null,
    requestedSeasons: null,
    presentSeasons: [],
    inLibrary: episodes.length > 0,
    incomplete: null,
    sizeBytes: null,
    seriesStatus: null,
    sonarrId: null,
    radarrId: null,
  };
}

/** A season as the Janitor's season units see it: episodes in Jellyfin, and how many it has. */
function seasonUnit(ctx: AppContext, it: AutoItem): Unit {
  const episodes = (
    ctx.db
      .prepare('SELECT DISTINCT je.episode FROM jellyfin_episodes je JOIN jellyfin_items ji ON ji.id = je.series_id WHERE ji.title_id = ? AND je.season = ?')
      .all(it.titleId, it.season) as { episode: number }[]
  ).map((e) => epKey(it.season, e.episode));
  const sizes = seasonSizes((ctx.db.prepare('SELECT seasons FROM titles WHERE id = ?').get(it.titleId) as { seasons: string | null } | undefined)?.seasons);
  const guide = (ctx.db.prepare('SELECT COUNT(*) AS n FROM title_episodes WHERE title_id = ? AND season = ?').get(it.titleId, it.season) as { n: number }).n;
  return unitFor(it, episodes, Math.max(sizes.get(it.season) ?? 0, guide, episodes.length));
}

/** How far the person is with one entry, the way the Janitor counts it (Jellyfin, own marks, Not Watching). */
function progressOf(ctx: AppContext, person: { id: number; name: string }, it: AutoItem, episodesLeft: number): Progress {
  if (it.unknownSeasons) return { done: false, nearlyDone: false, left: null };
  if (it.season < 0) return { done: progressFor(ctx, person, unitFor(it, [], 0)).done, nearlyDone: false, left: null };
  const skips = loadSkips(ctx.db, person.id, [it.titleId]).get(it.titleId);
  if (skips && (skips.title || skips.seasons.has(it.season))) return { done: true, nearlyDone: false, left: 0 };
  const unit = seasonUnit(ctx, it);
  // Nothing known about the season yet: never count it as watched.
  if (unit.episodeCount === 0) return { done: false, nearlyDone: false, left: null };
  const p = progressFor(ctx, person, unit);
  const left = p.left ?? null;
  const done = left === 0;
  return { done, nearlyDone: !done && left !== null && (p.watched ?? 0) > 0 && left <= episodesLeft, left };
}

/**
 * What the list keeps requested now: the first entry not watched, and the one after it; when that
 * first entry is a season with at most N episodes left, the one after that as well. Entries watched
 * (or marked Not Watching) are passed over wherever they are.
 */
export function planFor(ctx: AppContext, list: Pick<ListRow, 'id'>, owner: Pick<SessionUser, 'id' | 'displayName'>, now: Date): AutoPlan {
  const { episodesLeft, ruleName } = episodesLeftFor(ctx, owner.id);
  const items = listItems(ctx, list.id, now);
  const person = { id: owner.id, name: owner.displayName };
  const window: PlannedItem[] = [];
  for (const it of items) {
    const p = progressOf(ctx, person, it, episodesLeft);
    if (p.done) continue;
    window.push({ ...it, ...p });
    if (window.length >= (window[0]!.nearlyDone ? 3 : 2)) break;
  }
  return { items, window, episodesLeft, ruleName };
}

interface ActiveRequest {
  id: number;
  seerrRequestId: number;
  userId: number | null;
  /** Empty: every season. */
  seasons: number[];
}

/** Approved, pending or completed requests of a title that still exist in Seerr (regular, not 4K). */
function activeRequests(ctx: AppContext, titleId: number, opts: { any4k?: boolean } = {}): ActiveRequest[] {
  const rows = ctx.db
    .prepare(`SELECT id, seerr_request_id, user_id, seasons FROM requests WHERE title_id = ? AND seerr_request_id IS NOT NULL AND request_status IN ${ACTIVE} ${opts.any4k ? '' : 'AND is4k = 0'}`)
    .all(titleId) as { id: number; seerr_request_id: number; user_id: number | null; seasons: string | null }[];
  const added = ctx.db.prepare('SELECT season FROM janitor_request_seasons WHERE request_id = ?');
  return rows.map((r) => {
    const seasons = parseJson<number[]>(r.seasons, []);
    return {
      id: r.id,
      seerrRequestId: r.seerr_request_id,
      userId: r.user_id,
      seasons: seasons.length ? [...seasons, ...(added.all(r.id) as { season: number }[]).map((s) => s.season)] : [],
    };
  });
}

const covers = (r: ActiveRequest, season: number) => season < 0 || r.seasons.length === 0 || r.seasons.includes(season);

/** Whether the entry is in Jellyfin, on its way (requested, or known to Seerr), or still to request. */
export function stateOf(ctx: AppContext, it: AutoItem): ItemState {
  if (it.unknownSeasons) return 'to_request';
  const inLibrary =
    it.season < 0
      ? ctx.db.prepare('SELECT 1 FROM jellyfin_items WHERE title_id = ? LIMIT 1').get(it.titleId)
      : ctx.db.prepare('SELECT 1 FROM jellyfin_episodes je JOIN jellyfin_items ji ON ji.id = je.series_id WHERE ji.title_id = ? AND je.season = ? LIMIT 1').get(it.titleId, it.season);
  if (inLibrary) return 'in_library';
  if (activeRequests(ctx, it.titleId).some((r) => covers(r, it.season))) return 'requested';
  const m = ctx.db.prepare('SELECT m.status, m.seasons FROM seerr_media m JOIN titles t ON t.media_type = m.media_type AND t.tmdb_id = m.tmdb_id WHERE t.id = ?').get(it.titleId) as
    | { status: number | null; seasons: string | null }
    | undefined;
  // Pending, processing, partly or fully available in Seerr.
  const known = (s: number | null | undefined) => s !== null && s !== undefined && s >= 2 && s <= 5;
  if (m && (it.season < 0 ? known(m.status) : known(parseJson<{ seasonNumber: number; status?: number | null }[]>(m.seasons, []).find((s) => s.seasonNumber === it.season)?.status))) return 'requested';
  return 'to_request';
}

const tracked = (ctx: AppContext, listId: number) =>
  new Map(
    (ctx.db.prepare('SELECT title_id, season, request_id FROM list_auto_requests WHERE list_id = ?').all(listId) as { title_id: number; season: number; request_id: number | null }[]).map((r) => [
      `${r.title_id}:${r.season}`,
      r.request_id,
    ]),
  );

/** Requests what the list needs ahead of the person. Returns how many requests were made. */
async function requestAhead(ctx: AppContext, listId: number, now: Date): Promise<{ requested: number; problem: boolean }> {
  return withLock(listId, async () => {
    const list = ctx.lists.get(listId);
    if (!list?.auto_request || list.auto_request_paused_at) return { requested: 0, problem: false };
    // Entries still being matched may be what comes next: wait for them.
    if (ctx.db.prepare("SELECT 1 FROM list_items WHERE list_id = ? AND match_status = 'pending' LIMIT 1").get(listId)) return { requested: 0, problem: false };
    const owner = ownerOf(ctx, list.user_id);
    if (!owner) return { requested: 0, problem: false };
    const store = new JanitorStore(ctx.db);
    const problems: string[] = [];
    let requested = 0;
    if (!ctx.integrations.seerr()) problems.push('Seerr is not connected.');
    else if (!owner.seerrUserId) problems.push('Your account is not linked to a Seerr user. An administrator can link it in Settings › People.');
    else {
      const plan = planFor(ctx, list, owner, now);
      for (const [i, it] of plan.window.entries()) {
        if (it.unknownSeasons) {
          problems.push(`${it.title}: waiting for its season details.`);
          break;
        }
        if (stateOf(ctx, it) !== 'to_request') continue;
        const why = i === 0 ? 'up now' : `next after ${plan.window[i - 1]!.label}`;
        const log = (outcome: 'ok' | 'failed', message: string) =>
          store.log({ titleId: it.titleId, title: it.title, season: it.season, step: 'auto_request', outcome, message: `${owner.displayName}’s list “${list.name}”: ${message}`, at: nowIso() });
        try {
          const r = await submitRequest(ctx, owner, it.titleId, it.season >= 0 ? { seasons: [it.season] } : {});
          ctx.db
            .prepare('INSERT OR REPLACE INTO list_auto_requests (list_id, title_id, season, request_id, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(list.id, it.titleId, it.season, r.requestId, nowIso());
          requested++;
          log('ok', `requested ${it.label} (${why}). ${r.message}`);
        } catch (err) {
          if (err instanceof ApiError && ALREADY.has(err.code)) {
            // Seerr has it although our copy does not know yet: refresh the copy.
            if (err.code === 'no_seasons' || err.code === 'seerr_no_seasons') void syncTitleFromSeerr(ctx, it.titleId);
            continue;
          }
          const message = scrub(errorMessage(err)).slice(0, 300);
          problems.push(`${it.label}: ${message}`);
          const last = store.lastLog(it.titleId, it.season, 'auto_request');
          const text = `${owner.displayName}’s list “${list.name}”: could not request ${it.label}: ${message}`;
          if (last?.outcome !== 'failed' || last.message !== text) log('failed', `could not request ${it.label}: ${message}`);
        }
      }
    }
    const error = problems.join(' ').slice(0, 1000) || null;
    if (error !== list.auto_request_error) ctx.db.prepare('UPDATE lists SET auto_request_error = ? WHERE id = ?').run(error, list.id);
    return { requested, problem: error !== null };
  });
}

/** Every list with automatic requesting on and not paused (part of the janitor job). */
export async function runAutoRequests(ctx: AppContext, now = new Date()): Promise<{ requested: number; problems: number }> {
  if (!ctx.config.janitor) return { requested: 0, problems: 0 };
  const ids = (
    ctx.db
      .prepare('SELECT l.id FROM lists l JOIN users u ON u.id = l.user_id WHERE l.auto_request = 1 AND l.auto_request_paused_at IS NULL AND u.disabled = 0 ORDER BY l.id')
      .all() as { id: number }[]
  ).map((r) => r.id);
  let requested = 0;
  let problems = 0;
  for (const id of ids) {
    const r = await requestAhead(ctx, id, now);
    requested += r.requested;
    if (r.problem) problems++;
  }
  return { requested, problems };
}

/** Turns automatic requesting on (requesting right away) or off. */
export async function setAutoRequest(ctx: AppContext, list: ListRow, owner: SessionUser, enabled: boolean, now = new Date()): Promise<void> {
  if (enabled) {
    if (!ctx.config.janitor) throw new ApiError(400, 'not_available', 'Automatic requesting needs the Janitor, which is not turned on on this server.');
    if (!ctx.integrations.isReady('seerr')) throw new ApiError(400, 'seerr_not_configured', 'Automatic requesting needs Seerr. An administrator can connect it in Integrations.');
    if (!owner.seerrUserId) throw new ApiError(400, 'seerr_not_linked', 'Your account is not linked to a Seerr user yet. Ask an administrator to link it in Settings › People.');
  }
  await withLock(list.id, async () => {
    ctx.db
      .prepare('UPDATE lists SET auto_request = ?, auto_request_paused_at = NULL, auto_request_error = NULL, updated_at = ? WHERE id = ?')
      .run(enabled ? 1 : 0, nowIso(), list.id);
  });
  if (enabled && !ctx.settings.get('janitor.paused')) await requestAhead(ctx, list.id, now);
}

/** Resumes a paused list: what is being watched and what comes next are requested again. */
export async function resumeList(ctx: AppContext, list: ListRow, now = new Date()): Promise<void> {
  if (!list.auto_request) throw new ApiError(409, 'not_enabled', 'Automatic requesting is off for this list.');
  await withLock(list.id, async () => {
    ctx.db.prepare('UPDATE lists SET auto_request_paused_at = NULL, auto_request_error = NULL, updated_at = ? WHERE id = ?').run(nowIso(), list.id);
  });
  if (!ctx.settings.get('janitor.paused')) await requestAhead(ctx, list.id, now);
}

export interface PauseResult {
  deleted: { label: string; message: string }[];
  kept: { label: string; reason: string }[];
  freedBytes: number;
}

/** Why pausing must not delete an entry the list requested, or null when it may. */
function keepReason(ctx: AppContext, owner: SessionUser, it: AutoItem, requestId: number | null | undefined, now: Date): string | null {
  const ours = requestId
    ? (ctx.db.prepare(`SELECT id FROM requests WHERE id = ? AND seerr_request_id IS NOT NULL AND request_status IN ${ACTIVE}`).get(requestId) as { id: number } | undefined)
    : undefined;
  if (!ours) return 'This list did not request it (or its request is gone).';
  if (activeRequests(ctx, it.titleId, { any4k: true }).some((r) => r.id !== ours.id && covers(r, it.season))) return 'It was also requested separately.';
  const kept = new JanitorStore(ctx.db).activeExclusions(now).get(it.titleId)?.some((e) => e.season === -1 || it.season < 0 || e.season === it.season);
  if (kept) return 'An administrator keeps it (Janitor › Kept).';
  // Someone else in the middle of it: never pull it from under them.
  for (const p of linkedPeople(ctx)) {
    if (p.id === owner.id) continue;
    if (it.season < 0) {
      const pr = progressFor(ctx, p, unitFor(it, [], 0));
      if (pr.started && !pr.done) return `${p.name} has started watching it.`;
    } else {
      const pr = progressFor(ctx, p, seasonUnit(ctx, it));
      if ((pr.watched ?? 0) > 0 && pr.left !== 0) return `${p.name} has started watching it.`;
    }
  }
  return null;
}

/** Deletes one entry the list requested: its files in Radarr or Sonarr, then the request in Seerr. */
async function deleteEntry(ctx: AppContext, it: AutoItem, requestId: number): Promise<{ message: string; freedBytes: number }> {
  const seerr = ctx.integrations.seerr();
  if (!seerr) throw new Error('Seerr is not connected.');
  const parts: string[] = [];
  let freed = 0;
  if (it.season < 0) {
    const { radarr, movie } = await radarrMovie(ctx, { title_id: it.titleId });
    if (movie && (await radarr.deleteMovie(movie.id, { importExclusion: false }))) {
      freed = movie.sizeOnDisk ?? 0;
      parts.push(`deleted the movie from Radarr (${formatBytes(freed)})`);
    }
  } else {
    const { sonarr, series } = await sonarrSeries(ctx, { title_id: it.titleId });
    if (series) {
      // Unmonitored first, so Sonarr does not download it again.
      await sonarr.setSeasonMonitored(series.id, it.season, false);
      const r = await sonarr.deleteSeasonFiles(series.id, it.season);
      freed = r.bytes;
      parts.push(`unmonitored it and deleted ${r.files} episode ${r.files === 1 ? 'file' : 'files'} in Sonarr (${formatBytes(r.bytes)})`);
    }
  }
  const req = ctx.db.prepare('SELECT seerr_request_id FROM requests WHERE id = ?').get(requestId) as { seerr_request_id: number | null } | undefined;
  if (req?.seerr_request_id && (await seerr.deleteRequest(req.seerr_request_id))) parts.push('deleted the request in Seerr');
  forgetRequests(ctx, [requestId], 'Deleted when its watchlist was paused.');
  return { message: parts.length ? `${parts.join(', ')}.` : 'Nothing was downloaded yet.', freedBytes: freed };
}

/**
 * Pauses a list. Requests stop; watching progress keeps syncing. With `next` the entries it requested
 * after the one being watched are deleted, with `current_and_next` that one too, but only what this
 * list requested, nobody else requested or is watching, and no administrator keeps.
 */
export async function pauseList(ctx: AppContext, list: ListRow, owner: SessionUser, what: ListPauseDelete, now = new Date()): Promise<PauseResult> {
  if (!list.auto_request) throw new ApiError(409, 'not_enabled', 'Automatic requesting is off for this list.');
  if (what !== 'none' && ctx.settings.get('janitor.paused')) {
    throw new ApiError(409, 'janitor_paused', 'The Janitor is paused by an administrator, so nothing can be deleted now. Pause without deleting, or try again later.');
  }
  return withLock(list.id, async () => {
    ctx.db.prepare('UPDATE lists SET auto_request_paused_at = COALESCE(auto_request_paused_at, ?), updated_at = ? WHERE id = ?').run(now.toISOString(), nowIso(), list.id);
    const result: PauseResult = { deleted: [], kept: [], freedBytes: 0 };
    if (what === 'none') return result;
    const plan = planFor(ctx, list, owner, now);
    const current = plan.window[0];
    if (!current) return result;
    const ours = tracked(ctx, list.id);
    const person = { id: owner.id, name: owner.displayName };
    // What comes next: everything after the current entry this list requested and that is not watched yet.
    const targets = [
      ...(what === 'current_and_next' ? [current] : []),
      ...plan.items.filter((it) => it.index > current.index && ours.has(`${it.titleId}:${it.season}`) && !progressOf(ctx, person, it, plan.episodesLeft).done),
    ];
    const store = new JanitorStore(ctx.db);
    const touched = new Set<number>();
    for (const it of targets) {
      const requestId = ours.get(`${it.titleId}:${it.season}`);
      const reason = keepReason(ctx, owner, it, requestId, now);
      if (reason) {
        result.kept.push({ label: it.label, reason });
        continue;
      }
      try {
        const r = await deleteEntry(ctx, it, requestId!);
        ctx.db.prepare('DELETE FROM list_auto_requests WHERE list_id = ? AND title_id = ? AND season = ?').run(list.id, it.titleId, it.season);
        touched.add(it.titleId);
        result.deleted.push({ label: it.label, message: r.message });
        result.freedBytes += r.freedBytes;
        store.log({ titleId: it.titleId, title: it.title, season: it.season, step: 'list_pause', outcome: 'ok', message: `${owner.displayName} paused the list “${list.name}”: ${r.message}`, freedBytes: r.freedBytes });
      } catch (err) {
        const message = scrub(errorMessage(err)).slice(0, 300);
        result.kept.push({ label: it.label, reason: message });
        store.log({ titleId: it.titleId, title: it.title, season: it.season, step: 'list_pause', outcome: 'failed', message: `${owner.displayName} paused the list “${list.name}”, but deleting it failed: ${message}` });
      }
    }
    // No request left: clear the title in Seerr, so resuming can request it again right away.
    const seerr = ctx.integrations.seerr();
    for (const titleId of touched) {
      if (!seerr || activeRequests(ctx, titleId, { any4k: true }).length > 0) continue;
      const t = ctx.titles.get(titleId);
      if (!t?.tmdb_id) continue;
      try {
        // Requested moments ago, the local copy may not know Seerr's media id yet: ask Seerr.
        const local = ctx.db.prepare('SELECT seerr_media_id FROM seerr_media WHERE media_type = ? AND tmdb_id = ?').get(t.media_type, t.tmdb_id) as { seerr_media_id: number | null } | undefined;
        const mediaId = local?.seerr_media_id ?? (await seerr.details(t.media_type, t.tmdb_id)).mediaInfo?.id ?? null;
        if (mediaId) await seerr.deleteMedia(mediaId);
        ctx.db.prepare('DELETE FROM seerr_media WHERE media_type = ? AND tmdb_id = ?').run(t.media_type, t.tmdb_id);
      } catch (err) {
        ctx.log.warn({ err: scrub(errorMessage(err)) }, 'clearing a title in Seerr after pausing a list failed');
      }
    }
    if (result.deleted.length) {
      void triggerJob(ctx, 'seerr', 'event');
      void triggerJob(ctx, 'jellyfin', 'event');
    }
    return result;
  });
}

/** What a list's automatic requesting is doing, for its page. */
export function autoRequestView(ctx: AppContext, list: ListRow, owner: SessionUser, now = new Date()) {
  const plan = planFor(ctx, list, owner, now);
  const ours = tracked(ctx, list.id);
  const poster = ctx.db.prepare(
    'SELECT t.poster_path, ji.id AS jf_id, ji.image_tag AS jf_tag FROM titles t LEFT JOIN jellyfin_items ji ON ji.title_id = t.id WHERE t.id = ? LIMIT 1',
  );
  const view = (it: PlannedItem) => {
    const p = poster.get(it.titleId) as { poster_path: string | null; jf_id: string | null; jf_tag: string | null } | undefined;
    return {
      titleId: it.titleId,
      season: it.season < 0 ? null : it.season,
      mediaType: it.mediaType,
      title: it.title,
      label: it.label,
      posterUrl: p ? posterUrl(p, p.jf_id ? { id: p.jf_id, image_tag: p.jf_tag } : null) : null,
      state: stateOf(ctx, it),
      /** Requested by this list (so pausing may delete it). */
      byList: ours.has(`${it.titleId}:${it.season}`),
      waitingForDetails: it.unknownSeasons ?? false,
      left: it.left,
      nearlyDone: it.nearlyDone,
    };
  };
  return {
    enabled: list.auto_request === 1,
    paused: list.auto_request_paused_at !== null,
    pausedAt: list.auto_request_paused_at,
    error: list.auto_request_error,
    episodesLeft: plan.episodesLeft,
    ruleName: plan.ruleName,
    /** An administrator paused the Janitor: nothing is requested or deleted meanwhile. */
    janitorPaused: Boolean(ctx.settings.get('janitor.paused')),
    seerrLinked: owner.seerrUserId !== null,
    current: plan.window[0] ? view(plan.window[0]) : null,
    next: plan.window.slice(1).map(view),
    /** Every entry is watched. */
    finished: plan.items.length > 0 && plan.window.length === 0,
    entries: plan.items.length,
  };
}
