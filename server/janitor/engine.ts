import type { AppContext } from '../context.js';
import { nowIso, parseJson } from '../db/index.js';
import { ProviderError, errorMessage } from '../http/errors.js';
import { scrub } from '../logger.js';
import { sonarrSeasons, type SonarrSeries } from '../providers/sonarr.js';
import { triggerJob } from '../sync/scheduler.js';
import { DESTRUCTIVE_STEPS, GATE_LABEL, STEP_LABEL, unitLabel, type JanitorRule, type JanitorStep, type JanitorUnit } from '../../shared/janitor.js';
import { announce, discordWanted, syncDiscordMessages } from './discord.js';
import { formatBytes, formatDate, notifyAdmin, renderTemplate } from './notify.js';
import { evaluatePolicy } from './policy.js';
import { JanitorStore, type CandidateContext, type CandidateRow, type ExclusionRow } from './store.js';
import { arrIndex, buildUnits, findSeries, linkedPeople, personName, progressFor, type ArrSnapshot, type Unit, type UnitRequest } from './units.js';
import { runAutoRequests } from './watchlists.js';

/**
 * The Janitor: finds requests everyone needed has finished watching, then walks each through its
 * rule's steps (waits, notifications, approval, gates, deletions in Sonarr, Radarr and Seerr).
 * Runs as the `janitor` job. Every step is written to janitor_log; deletions that fail are retried
 * with backoff and reported.
 */

const MAX_ATTEMPTS = 5;
/** How soon a step waiting for Sonarr, Radarr or Seerr to be reachable again is tried again (on the next run after it). */
const UNREACHABLE_RETRY_MS = 15 * 60_000;

type Service = 'sonarr' | 'radarr' | 'seerr';
const SERVICE_NAME: Record<Service, string> = { sonarr: 'Sonarr', radarr: 'Radarr', seerr: 'Seerr' };
/** The service each step talks to. */
const STEP_SERVICE: Partial<Record<JanitorStep['type'], Service>> = {
  gate: 'sonarr',
  sonarr_delete_season: 'sonarr',
  sonarr_delete_series: 'sonarr',
  radarr_delete_movie: 'radarr',
  seerr_delete_request: 'seerr',
  seerr_delete_media: 'seerr',
};

/**
 * The service is down or restarting rather than refusing: no connection, no answer in time, or a
 * proxy or the service saying it is unavailable (502, 503, 504). Waiting for it is not a failure. A
 * plain 500 is the service failing at the job itself (e.g. no permission to delete a file) and is.
 */
export function unreachable(err: unknown): boolean {
  return err instanceof ProviderError && (err.kind === 'network' || err.kind === 'timeout' || [502, 503, 504].includes(err.status ?? 0));
}

/** Files deleted before a deletion stopped halfway (they are gone, so the cleanup has acted). */
export interface PartialDelete {
  files: number;
  bytes: number;
}
const partialOf = (err: unknown): PartialDelete | null => {
  const p = (err as { partial?: PartialDelete } | null)?.partial;
  return p && p.files > 0 ? p : null;
};

/** Season rules: the seasons a cleanup of the whole show stands for (nothing of it was left to watch). */
export function wholeShowSeasons(c: Pick<CandidateRow, 'season'>, ctxt: CandidateContext): number[] | null {
  return c.season === -1 && ctxt.seasons?.length ? ctxt.seasons : null;
}

export interface EvaluationRow {
  ruleId: number;
  titleId: number;
  title: string;
  season: number;
  mediaType: 'movie' | 'tv';
  requesters: string[];
  status: 'eligible' | 'waiting' | 'excluded' | 'incomplete' | 'not_in_library' | 'claimed';
  reason: string | null;
  eligibleAt: string | null;
  sizeBytes: number | null;
  candidateId: number | null;
  /** Nothing to show or clean up: gone from Jellyfin and Sonarr/Radarr, or a season the request moved past. */
  hidden?: boolean;
  /** Season rules: nothing of the show is left to watch, so it is cleaned up as a whole (these seasons). */
  wholeShow?: number[];
}

/** Reads Sonarr and Radarr once, only when a rule needs them. */
export async function loadArr(ctx: AppContext, rules: Pick<JanitorRule, 'mediaType'>[]): Promise<ArrSnapshot> {
  const errors: string[] = [];
  const down: ('sonarr' | 'radarr')[] = [];
  const needTv = rules.some((r) => r.mediaType === 'tv');
  const needMovies = rules.some((r) => r.mediaType === 'movie');
  const sonarr = needTv ? ctx.integrations.sonarr() : null;
  const radarr = needMovies ? ctx.integrations.radarr() : null;
  const [series, movies] = await Promise.all([
    sonarr
      ? sonarr.allSeries().then(
          (s) => {
            ctx.integrations.markOk('sonarr');
            return s;
          },
          (err) => {
            ctx.integrations.markError('sonarr', err);
            errors.push(`Sonarr: ${errorMessage(err)}`);
            if (unreachable(err)) down.push('sonarr');
            return null;
          },
        )
      : null,
    radarr
      ? radarr.movies().then(
          (m) => {
            ctx.integrations.markOk('radarr');
            return m;
          },
          (err) => {
            ctx.integrations.markError('radarr', err);
            errors.push(`Radarr: ${errorMessage(err)}`);
            if (unreachable(err)) down.push('radarr');
            return null;
          },
        )
      : null,
  ]);
  return { ...arrIndex(series, movies, errors), unreachable: down };
}

/** `season` -1 stands for the whole title (movies, whole shows): keeping any season of it counts. */
function excludedBy(ex: ExclusionRow[] | undefined, ruleId: number, season: number): ExclusionRow | null {
  return ex?.find((e) => (e.rule_id === null || e.rule_id === ruleId) && (e.season === -1 || season === -1 || e.season === season)) ?? null;
}

function matches(rule: JanitorRule, unit: Unit): boolean {
  const m = rule.match;
  if (m.requestedBy.length && !unit.requests.some((r) => r.userId !== null && m.requestedBy.includes(r.userId))) return false;
  if (m.is4k === 'yes' && !unit.requests.some((r) => r.is4k)) return false;
  if (m.is4k === 'no' && unit.requests.every((r) => r.is4k)) return false;
  if (rule.mediaType === 'tv' && m.seriesStatus !== 'any') {
    if (!unit.seriesStatus) return false;
    const ended = unit.seriesStatus === 'ended';
    if ((m.seriesStatus === 'ended') !== ended) return false;
  }
  return true;
}

/** The unit's requests this rule counts (its 4K filter). */
const ruleRequests = (rule: JanitorRule, unit: Unit): UnitRequest[] => (rule.match.is4k === 'any' ? unit.requests : unit.requests.filter((r) => r.is4k === (rule.match.is4k === 'yes')));

interface Judged {
  row: EvaluationRow;
  unit: Unit;
  context: CandidateContext;
  /** A whole show: the cleanups of its seasons it takes the place of (none of them started yet). */
  replaces?: CandidateRow[];
}

/** Judges one rule's units. `claimed` holds titles an earlier rule already handles. */
function judgeRule(ctx: AppContext, rule: JanitorRule, units: Unit[], arr: ArrSnapshot, exclusions: Map<number, ExclusionRow[]>, claimed: Set<number>, now: Date): Judged[] {
  const people = linkedPeople(ctx);
  const out: Judged[] = [];
  for (const unit of units) {
    if (!matches(rule, unit)) continue;
    // The 4K filter narrows which requests count for this rule.
    const requests = ruleRequests(rule, unit);
    const requesterIds = [...new Set(requests.map((r) => r.userId).filter((id): id is number => id !== null))];
    const known = requesterIds.map((id) => ({ id, name: personName(ctx, id) })).filter((p): p is { id: number; name: string } => p.name !== null);
    const unknown = [...new Set(requests.filter((r) => r.userId === null || !known.some((k) => k.id === r.userId)).map((r) => r.requestedBy ?? 'someone'))];
    const requesterNames = [...known.map((k) => k.name), ...unknown];
    const context: CandidateContext = {
      title: unit.title,
      requestIds: requests.map((r) => r.id),
      seerrRequestIds: requests.map((r) => r.seerrRequestId),
      requesterIds,
      requesters: requesterNames,
      sizeBytes: unit.sizeBytes,
    };
    const row: EvaluationRow = {
      ruleId: rule.id,
      titleId: unit.titleId,
      title: unit.title,
      season: unit.season,
      mediaType: unit.mediaType,
      requesters: requesterNames,
      status: 'waiting',
      reason: null,
      eligibleAt: null,
      sizeBytes: unit.sizeBytes,
      candidateId: null,
    };
    out.push({ row, unit, context });
    if (claimed.has(unit.titleId)) {
      row.status = 'claimed';
      row.reason = 'An earlier rule handles this title.';
      continue;
    }
    const ex = excludedBy(exclusions.get(unit.titleId), rule.id, unit.season);
    if (ex) {
      row.status = 'excluded';
      row.reason = ex.until ? `Kept until ${formatDate(ex.until)}${ex.reason ? `: ${ex.reason}` : ''}.` : `Kept${ex.reason ? `: ${ex.reason}` : ''}.`;
      continue;
    }
    if (!unit.inLibrary) {
      row.status = 'not_in_library';
      const later = unit.kind === 'season' ? Math.max(-1, ...requests.flatMap((r) => r.seasons)) : -1;
      // Deleted from Radarr/Sonarr too (by hand, or by Seerr): nothing left to clean up.
      const gone = unit.kind === 'movie' ? arr.radarr !== null && unit.radarrId === null : arr.sonarr !== null && unit.sonarrId === null;
      row.hidden = gone || later > unit.season;
      row.reason = gone
        ? `Gone from Jellyfin and ${unit.kind === 'movie' ? 'Radarr' : 'Sonarr'}.`
        : unit.kind === 'movie'
          ? 'Not in Jellyfin.'
          : later > unit.season
            ? `No longer in Jellyfin; the request continues with season ${later}.`
            : 'No episodes of it are in Jellyfin.';
      continue;
    }
    if (unit.incomplete) {
      row.status = 'incomplete';
      row.reason = unit.incomplete;
      continue;
    }
    const requesters = known.map((p) => progressFor(ctx, p, unit));
    const others = people.filter((p) => !requesterIds.includes(p.id)).map((p) => progressFor(ctx, p, unit));
    const requestedAt = requests.map((r) => r.createdAt).sort().at(-1) ?? null;
    const res = evaluatePolicy({ watchers: rule.watchers, requesters, unknownRequesters: unknown, others, requestedAt, now });
    if (res.eligible) {
      row.status = 'eligible';
      row.eligibleAt = res.eligibleAt;
    } else row.reason = res.reason;
  }
  // A title belongs to the first rule that matches it, whatever its state.
  for (const j of out) claimed.add(j.unit.titleId);
  return out;
}

/** A season cleanup that has not started: nothing deleted, approved or announced yet (only waits behind it). */
const notStarted = (rule: JanitorRule, c: CandidateRow) =>
  !c.acted && c.state !== 'running' && c.state !== 'done' && !c.approved_at && rule.steps.slice(0, c.step_index).every((s) => s.type === 'wait');

/**
 * Season rules that delete the show after its last season: a show with nothing left to watch (every
 * season in the library ready, nothing else of it left or to come, see showFinished) becomes one
 * cleanup for the whole show (season -1), so it is announced once and deleted in one go rather than
 * season by season. Not while one of its season cleanups is under way (announced, approved or
 * deleting); those finish one by one.
 */
function wholeShows(ctx: AppContext, store: JanitorStore, rule: JanitorRule, judged: Judged[], arr: ArrSnapshot): Judged[] {
  if (!wholeShowGates(rule) || !arr.sonarr) return judged;
  const byTitle = new Map<number, Judged[]>();
  for (const j of judged) byTitle.set(j.unit.titleId, [...(byTitle.get(j.unit.titleId) ?? []), j]);
  const out: Judged[] = [];
  for (const [titleId, list] of byTitle) {
    const whole = wholeShow(ctx, store, rule, titleId, list, arr);
    if (whole) out.push(whole);
    else out.push(...list);
  }
  return out;
}

function wholeShow(ctx: AppContext, store: JanitorStore, rule: JanitorRule, titleId: number, list: Judged[], arr: ArrSnapshot): Judged | null {
  const ready = list.filter((j) => j.row.status === 'eligible');
  // Every season is ready or gone from Jellyfin (what Sonarr still has of it is checked below).
  if (!ready.length || list.some((j) => j.row.status !== 'eligible' && j.row.status !== 'not_in_library')) return null;
  const first = list[0]!;
  const series = findSeries(arr, { tvdb_id: first.unit.tvdbId, tmdb_id: first.unit.tmdbId });
  if (!series) return null;
  const open = store.forTitle(titleId).filter((c) => c.rule_id === rule.id && c.season >= 0 && c.state !== 'done');
  if (open.some((c) => !notStarted(rule, c))) return null;
  const seasons = ready.map((j) => j.unit.season).sort((a, b) => a - b);
  if (!showFinished(ctx, rule, titleId, series, seasons)) return null;
  const uniq = <T>(xs: T[]) => [...new Set(xs)];
  const all = list.map((j) => j.context);
  const sizeBytes = series.statistics?.sizeOnDisk ?? null;
  const context: CandidateContext = {
    title: first.unit.title,
    requestIds: uniq(all.flatMap((x) => x.requestIds ?? [])),
    seerrRequestIds: uniq(all.flatMap((x) => x.seerrRequestIds ?? [])),
    requesterIds: uniq(all.flatMap((x) => x.requesterIds ?? [])),
    requesters: uniq(all.flatMap((x) => x.requesters ?? [])),
    sizeBytes,
    seasons,
  };
  const unit: Unit = {
    ...first.unit,
    season: -1,
    requests: [...new Map(list.flatMap((j) => j.unit.requests).map((r) => [r.id, r])).values()],
    episodes: ready.flatMap((j) => j.unit.episodes),
    episodeCount: ready.reduce((n, j) => n + j.unit.episodeCount, 0),
    next: null,
    inLibrary: true,
    incomplete: null,
    sizeBytes,
  };
  const row: EvaluationRow = {
    ...first.row,
    season: -1,
    requesters: context.requesters!,
    status: 'eligible',
    reason: null,
    eligibleAt: ready.map((j) => j.row.eligibleAt!).sort().at(-1)!,
    sizeBytes,
    candidateId: null,
    hidden: false,
    wholeShow: seasons,
  };
  return { row, unit, context, replaces: open };
}

/** What every rule would do right now, without changing anything (rule preview). */
export async function previewRules(ctx: AppContext, rules: JanitorRule[], now = new Date()): Promise<{ rows: EvaluationRow[]; errors: string[] }> {
  const store = new JanitorStore(ctx.db);
  const arr = await loadArr(ctx, rules);
  const exclusions = store.activeExclusions(now);
  const claimed = new Set<number>();
  const cache = new Map<JanitorUnit, Unit[]>();
  const rows: EvaluationRow[] = [];
  for (const rule of rules) {
    if (!cache.has(rule.unit)) cache.set(rule.unit, buildUnits(ctx, rule.unit, arr));
    for (const j of wholeShows(ctx, store, rule, judgeRule(ctx, rule, cache.get(rule.unit)!, arr, exclusions, claimed, now), arr)) {
      if (j.row.hidden) continue;
      j.row.candidateId = store.candidateFor(rule.id, j.unit.titleId, j.unit.season)?.id ?? null;
      rows.push(j.row);
    }
  }
  return { rows, errors: arr.errors };
}

export function inWindow(now: Date, start: string, end: string): boolean {
  if (!start || !end || start === end) return true;
  const m = now.getHours() * 60 + now.getMinutes();
  const [sh, sm] = start.split(':').map(Number) as [number, number];
  const [eh, em] = end.split(':').map(Number) as [number, number];
  const s = sh * 60 + sm;
  const e = eh * 60 + em;
  return s < e ? m >= s && m < e : m >= s || m < e;
}

const waitMs = (s: Extract<JanitorStep, { type: 'wait' }>) => (s.days * 24 + s.hours) * 3600_000;

/** Whether the steps from `from` on still stop for an approval that has not been given. */
export function approvalAhead(rule: Pick<JanitorRule, 'mode' | 'steps'>, c: Pick<CandidateRow, 'approved_at' | 'dry_run'>, from: number): boolean {
  if (c.approved_at || c.dry_run === 1) return false;
  const rest = rule.steps.slice(from);
  return rest.some((s) => s.type === 'approval') || (rule.mode === 'approval' && rest.some((s) => DESTRUCTIVE_STEPS.has(s.type)));
}

const APPROVE_HINT = 'Approve or keep it in JellyWatcher.';

/**
 * Why "Delete now" cannot take a cleanup straight to its deletions, or null when it can: it has to
 * be waiting (or waiting for approval) under a rule that is on, with a deletion still ahead. One
 * parked at a condition keeps waiting for it; Delete now skips waits, never conditions.
 */
export function deleteNowBlocker(rule: Pick<JanitorRule, 'enabled' | 'steps'> | null | undefined, c: Pick<CandidateRow, 'state' | 'step_index' | 'context'>): string | null {
  if (c.state !== 'waiting' && c.state !== 'awaiting_approval') return c.state === 'failed' ? 'It stopped after repeated failures; retry it instead.' : 'This cleanup is not waiting.';
  if (!rule?.enabled) return 'Its rule is turned off.';
  const ctxt = parseJson<CandidateContext>(c.context, {});
  if (ctxt.deleteNow) return 'It is already being deleted.';
  if (ctxt.parked) return `${ctxt.parked} Delete now does not skip conditions.`;
  if (!rule.steps.slice(c.step_index).some((s) => DESTRUCTIVE_STEPS.has(s.type))) return 'Its rule has nothing left to delete.';
  return null;
}

/** When the next deletion after `from` is due, counting the waits before it. */
function nextDeletionAt(steps: JanitorStep[], from: number, anchor: Date): string | null {
  let t = anchor.getTime();
  for (let i = from; i < steps.length; i++) {
    const s = steps[i]!;
    if (s.type === 'wait') t += waitMs(s);
    else if (DESTRUCTIVE_STEPS.has(s.type)) return new Date(t).toISOString();
  }
  return null;
}

export interface RunStats {
  rules: number;
  units: number;
  eligible: number;
  created: number;
  cancelled: number;
  steps: number;
  deleted: number;
  wouldDelete: number;
  failed: number;
  awaitingApproval: number;
  freedBytes: number;
  /** Seasons added to requests (and monitored) by the next-season option. */
  nextSeasons: number;
  /** Movies and seasons watchlists requested on their own. */
  autoRequests: number;
  /** Watchlists that could not request something. */
  autoRequestProblems?: number;
  blocked?: string;
  errors?: string[];
  /** Services steps waited for because they could not be reached. */
  unreachable?: string[];
}

export async function runJanitor(ctx: AppContext, opts: { now?: Date } = {}): Promise<{ status: 'ok' | 'partial' | 'skipped'; stats: Record<string, unknown> }> {
  if (!ctx.config.janitor) return { status: 'skipped', stats: { reason: 'JW_JANITOR is off' } };
  try {
    return await runOnce(ctx, opts);
  } finally {
    // Discord announcements follow what happened to their cleanups (deleted, kept, cancelled).
    await syncDiscordMessages(ctx);
  }
}

async function runOnce(ctx: AppContext, opts: { now?: Date }): Promise<{ status: 'ok' | 'partial' | 'skipped'; stats: Record<string, unknown> }> {
  const now = opts.now ?? new Date();
  const store = new JanitorStore(ctx.db);
  const settings = ctx.settings.all();
  const rules = store.rules().filter((r) => r.enabled);
  const stats: RunStats = { rules: rules.length, units: 0, eligible: 0, created: 0, cancelled: 0, steps: 0, deleted: 0, wouldDelete: 0, failed: 0, awaitingApproval: 0, freedBytes: 0, nextSeasons: 0, autoRequests: 0 };
  store.pruneExclusions(now);

  // ---- 1. Evaluate: create candidates for units that became eligible, drop those that no longer are.
  const arr = await loadArr(ctx, rules);
  if (arr.errors.length) stats.errors = arr.errors.map((e) => scrub(e).slice(0, 200));
  const exclusions = store.activeExclusions(now);
  const claimed = new Set<number>();
  const cache = new Map<JanitorUnit, Unit[]>();
  const seen = new Set<number>();
  const nowIsoStr = now.toISOString();
  const nextSeasonUnits: { rule: JanitorRule; unit: Unit }[] = [];
  // Without Sonarr data for shows (or Radarr for movies) the evaluation would be incomplete (no
  // seasons to come, sizes or show status): nothing starts and nothing is dropped until it is back.
  const arrFailed = (rule: Pick<JanitorRule, 'mediaType'>) => (rule.mediaType === 'tv' ? ctx.integrations.isReady('sonarr') && !arr.sonarr : ctx.integrations.isReady('radarr') && !arr.radarr);
  // Requesters already past the seasons they asked for: those seasons join their request first.
  if (!arrFailed({ mediaType: 'tv' })) stats.nextSeasons += catchUp(ctx, store, rules, arr, now);
  for (const rule of rules) {
    if (!cache.has(rule.unit)) cache.set(rule.unit, buildUnits(ctx, rule.unit, arr));
    const all = judgeRule(ctx, rule, cache.get(rule.unit)!, arr, exclusions, claimed, now);
    const judged = wholeShows(ctx, store, rule, all, arr);
    stats.units += judged.length;
    for (const { row, unit } of all) {
      if (rule.unit === 'season' && rule.nextSeason.enabled && row.status !== 'claimed' && unit.next) nextSeasonUnits.push({ rule, unit });
    }
    for (const { row, unit, context, replaces } of judged) {
      const existing = store.candidateFor(rule.id, unit.titleId, unit.season);
      if (arrFailed(rule)) {
        if (existing) seen.add(existing.id);
        continue;
      }
      if (row.status === 'eligible') {
        // Nothing of the show is left to watch: its season cleanups that have not started give way to one for the whole show.
        for (const old of replaces ?? []) {
          store.removeCandidate(old.id);
          stats.cancelled++;
          store.log({ candidateId: old.id, ruleId: rule.id, ruleName: rule.name, titleId: unit.titleId, title: unit.title, season: old.season, step: 'cancel', outcome: 'info', message: 'Nothing of the show is left to watch: it is cleaned up as a whole instead.', at: nowIsoStr });
        }
        stats.eligible++;
        const prev = existing ? parseJson<CandidateContext>(existing.context, {}) : null;
        const sameRequests = prev && JSON.stringify([...(prev.requestIds ?? [])].sort()) === JSON.stringify([...(context.requestIds ?? [])].sort());
        if (existing && (existing.state !== 'done' || sameRequests)) {
          seen.add(existing.id);
          if (existing.state !== 'done' && existing.state !== 'running') {
            existing.context = JSON.stringify({ ...prev, ...context, dueAt: prev?.dueAt ?? null, freedBytes: prev?.freedBytes ?? 0 });
            store.saveCandidate(existing);
          }
          continue;
        }
        if (existing) store.removeCandidate(existing.id); // done before, requested again since
        const id = store.insertCandidate({ ruleId: rule.id, titleId: unit.titleId, season: unit.season, eligibleAt: row.eligibleAt!, dryRun: rule.mode === 'dry_run', context, now: nowIsoStr });
        seen.add(id);
        stats.created++;
        store.log({ candidateId: id, ruleId: rule.id, ruleName: rule.name, titleId: unit.titleId, title: unit.title, season: unit.season, step: 'start', outcome: 'info', message: `Everyone needed finished it (${formatDate(row.eligibleAt)}).`, at: nowIsoStr });
      } else if (existing) {
        // Kept since: it stops even after deleting something (what is gone stays gone).
        const kept = row.status === 'excluded' && existing.state !== 'done' && existing.state !== 'running';
        if (!kept && (existing.acted || existing.state === 'done' || existing.state === 'running' || arrFailed(rule))) {
          seen.add(existing.id);
          continue;
        }
        store.removeCandidate(existing.id);
        stats.cancelled++;
        store.log({ candidateId: existing.id, ruleId: rule.id, ruleName: rule.name, titleId: unit.titleId, title: unit.title, season: unit.season, step: 'cancel', outcome: 'info', message: row.reason ?? 'No longer eligible.', at: nowIsoStr });
      }
    }
    // Whole-show cleanups of shows with something left again (or kept since) stop like any cleanup
    // that is no longer ready; their seasons are cleaned up one by one again.
    if (wholeShowGates(rule) && !arrFailed(rule)) {
      const whole = new Set(judged.filter((j) => j.row.wholeShow).map((j) => j.unit.titleId));
      for (const titleId of new Set(all.map((j) => j.unit.titleId))) {
        const existing = whole.has(titleId) ? undefined : store.candidateFor(rule.id, titleId, -1);
        if (!existing || seen.has(existing.id)) continue;
        const rows = all.filter((j) => j.unit.titleId === titleId);
        if (rows.some((j) => j.row.status === 'claimed')) continue;
        const ex = rows.find((j) => j.row.status === 'excluded');
        const kept = ex !== undefined && existing.state !== 'done' && existing.state !== 'running';
        if (!kept && (existing.acted || existing.state === 'done' || existing.state === 'running')) {
          seen.add(existing.id);
          continue;
        }
        store.removeCandidate(existing.id);
        stats.cancelled++;
        const message = ex?.row.reason ?? 'Something of the show is left to watch or still to come again: its seasons are cleaned up one by one.';
        store.log({ candidateId: existing.id, ruleId: rule.id, ruleName: rule.name, titleId, title: rows[0]!.unit.title, season: -1, step: 'cancel', outcome: 'info', message, at: nowIsoStr });
      }
    }
  }
  // Candidates no rule picked up this time (rule turned off, request gone) stop unless they already deleted something.
  for (const c of store.candidates(['waiting', 'awaiting_approval', 'failed'])) {
    if (seen.has(c.id) || c.acted) continue;
    const rule = rules.find((r) => r.id === c.rule_id);
    if (rule && arrFailed(rule)) continue;
    store.removeCandidate(c.id);
    stats.cancelled++;
    const ctxt = parseJson<CandidateContext>(c.context, {});
    const message = !rule ? 'The rule was turned off.' : wholeShowSeasons(c, ctxt) ? 'Something of the show is left to watch or still to come again: its seasons are cleaned up one by one.' : 'No longer matches the rule.';
    store.log({ candidateId: c.id, ruleId: c.rule_id, ruleName: rule?.name ?? store.rule(c.rule_id)?.name, titleId: c.title_id, title: ctxt.title ?? `Title ${c.title_id}`, season: c.season, step: 'cancel', outcome: 'info', message, at: nowIsoStr });
  }

  // ---- 2. Next seasons for requesters close to the end of a season, and watchlists that request
  // their next entries (not deletions: no window or limit).
  if (!settings['janitor.paused']) {
    for (const { rule, unit } of nextSeasonUnits) {
      if (await nextSeason(ctx, store, rule, unit, now)) stats.nextSeasons++;
    }
    const lists = await runAutoRequests(ctx, now);
    stats.autoRequests = lists.requested;
    if (lists.problems) stats.autoRequestProblems = lists.problems;
  }

  // ---- 3. Advance candidates that are due.
  if (settings['janitor.paused']) {
    stats.blocked = 'paused';
    return { status: 'ok', stats: { ...stats } };
  }
  const jf = ctx.integrations.get('jellyfin');
  const staleMs = 3 * settings['sync.jellyfinIntervalMinutes'] * 60_000;
  // Freshness of the data is about the real clock, whatever time the run is evaluated for.
  const jellyfinFresh = jf.status === 'ok' && jf.lastOkAt !== null && Date.now() - Date.parse(jf.lastOkAt) <= Math.max(staleMs, 3600_000);
  const windowOpen = inWindow(now, settings['janitor.windowStart'], settings['janitor.windowEnd']);
  let actions = 0;
  let deletedSomething = false;
  // Services found unreachable in this run: steps that need them wait without trying (and timing out) again.
  const down = new Set<Service>(arr.unreachable ?? []);

  const isDue = (c: CandidateRow) => !c.next_run_at || Date.parse(c.next_run_at) <= now.getTime();
  const due = store.candidates(['waiting']).filter(isDue);
  for (const { id } of due) {
    // Earlier candidates can take a while (Sonarr, Home Assistant): read everything again, so whatever
    // an administrator did meanwhile (keep, approve, remove, edit or turn off the rule, pause) counts.
    if (ctx.settings.get('janitor.paused')) {
      stats.blocked = 'paused';
      break;
    }
    const c = store.candidate(id);
    if (!c || c.state !== 'waiting' || !isDue(c)) continue;
    const rule = store.rule(c.rule_id);
    if (!rule?.enabled) continue;
    const ctxt = parseJson<CandidateContext>(c.context, {});
    const title = ctxt.title ?? `Title ${c.title_id}`;
    const label = unitLabel(title, c.season);
    const log = (step: string, outcome: Parameters<JanitorStore['log']>[0]['outcome'], message: string | null, freedBytes = 0) =>
      store.log({ candidateId: c.id, ruleId: rule.id, ruleName: rule.name, titleId: c.title_id, title, season: c.season, step, outcome, message, freedBytes, at: new Date().toISOString() });
    const save = () => {
      c.context = JSON.stringify(ctxt);
      store.saveCandidate(c);
    };
    // Sonarr, Radarr or Seerr is down or restarting: the step waits for it, logged once per outage.
    // It does not count as a failed attempt, so an outage of any length never stops a cleanup.
    const waitFor = (service: Service, step: string, err?: unknown) => {
      down.add(service);
      if (err) ctx.integrations.markError(service, err);
      const msg = `${SERVICE_NAME[service]} could not be reached, so this waits for it and tries again on the next run.`;
      if (c.last_error !== msg) log(step, 'failed', err ? `${msg} (${scrub(errorMessage(err)).slice(0, 200)})` : msg);
      c.last_error = msg;
      c.next_run_at = new Date(now.getTime() + UNREACHABLE_RETRY_MS).toISOString();
      stats.unreachable = [...down].map((s) => SERVICE_NAME[s]);
    };
    // A rule switched to dry run stops deleting at once, also for cleanups that already deleted something.
    const dry = c.dry_run === 1 || rule.mode === 'dry_run';
    const prefix = dry ? '[Dry run] ' : '';
    c.state = 'running';
    save();
    let finished = false;
    let stop = false;
    let kept = false;

    while (!stop) {
      const step = rule.steps[c.step_index];
      if (!step) {
        finished = true;
        break;
      }
      const anchor = new Date(c.anchor_at);
      switch (step.type) {
        case 'wait': {
          // Delete now: no more waiting.
          if (ctxt.deleteNow) {
            c.anchor_at = now.toISOString();
            c.step_index++;
            break;
          }
          const dueAt = anchor.getTime() + waitMs(step);
          if (now.getTime() < dueAt) {
            c.next_run_at = new Date(dueAt).toISOString();
            ctxt.dueAt = nextDeletionAt(rule.steps, c.step_index, anchor);
            stop = true;
            break;
          }
          c.anchor_at = new Date(dueAt).toISOString();
          c.step_index++;
          break;
        }
        case 'notify': {
          ctxt.dueAt = nextDeletionAt(rule.steps, c.step_index + 1, now);
          // Delete now: a warning of a deletion that happens right away tells nobody anything.
          if (ctxt.deleteNow && ctxt.dueAt) {
            log('notify', 'skipped', 'Not sent: deleted now.');
            c.step_index++;
            c.anchor_at = now.toISOString();
            break;
          }
          let msg = renderTemplate(step.message, { title, season: c.season, requester: (ctxt.requesters ?? []).join(', '), date: ctxt.dueAt, size: ctxt.sizeBytes ?? null, rule: rule.name });
          // The warning doubles as the approval request: one message, and it can be approved right away.
          if (approvalAhead(rule, c, c.step_index + 1)) {
            msg = `${msg} ${APPROVE_HINT}`;
            ctxt.approvalAsked = true;
          }
          // Home Assistant tells the administrator; Discord (when on) tells everyone in its channel,
          // with a Keep button. Dry runs never reach Discord: nothing is really going to be deleted.
          const toDiscord = discordWanted(ctx, dry);
          const r = toDiscord && !ctx.integrations.isReady('homeassistant') ? null : await notifyAdmin(ctx, `${prefix}JellyWatcher Janitor`, msg);
          const d = toDiscord ? await announce(ctx, c, label, ctxt.dueAt) : null;
          const notes = [r && !r.ok ? `not sent: ${r.error}` : null, d ? (d.ok ? 'posted in Discord' : `not posted in Discord: ${d.error}`) : null].filter(Boolean);
          log('notify', r?.ok || d?.ok ? 'ok' : 'skipped', notes.length ? `${msg} (${notes.join('; ')})` : msg);
          c.step_index++;
          c.anchor_at = now.toISOString();
          stats.steps++;
          break;
        }
        case 'approval': {
          if (!c.approved_at) {
            c.state = 'awaiting_approval';
            c.next_run_at = null;
            ctxt.dueAt = null;
            stats.awaitingApproval++;
            log('approval', 'info', 'Waiting for an administrator to approve.');
            if (settings['janitor.notifyApproval'] && !ctxt.approvalAsked) await notifyAdmin(ctx, `${prefix}Janitor: approval needed`, `${label} is ready to be deleted (${formatBytes(ctxt.sizeBytes)}). ${APPROVE_HINT}`);
            save();
            stop = true;
            break;
          }
          c.step_index++;
          c.anchor_at = now.toISOString();
          break;
        }
        case 'gate': {
          const g = await gate(ctx, step.condition, c, down);
          if (g === 'unknown') {
            // Sonarr unreachable: try again later rather than guessing.
            const msg = 'Sonarr could not be reached, so the condition cannot be checked. Trying again every hour.';
            if (c.last_error !== msg) log('gate', 'failed', msg);
            c.last_error = msg;
            c.next_run_at = new Date(now.getTime() + 3600_000).toISOString();
            stop = true;
            break;
          }
          if (g === 'gone') {
            log('gate', 'info', 'The show is no longer in Sonarr; nothing more to do.');
            finished = true;
            stop = true;
            break;
          }
          if (g === 'no') {
            if (step.otherwise === 'recheck') {
              const note = `Waiting until ${GATE_LABEL[step.condition]}; checked again every day.`;
              if (ctxt.parked !== note) log('gate', 'info', note);
              ctxt.parked = note;
              ctxt.dueAt = null;
              // Delete now was about now: whatever follows the condition runs on its own schedule.
              delete ctxt.deleteNow;
              c.next_run_at = new Date(now.getTime() + 86400_000).toISOString();
            } else {
              log('gate', 'info', `Stopped here: it is not true that ${GATE_LABEL[step.condition]}.`);
              finished = true;
            }
            stop = true;
            break;
          }
          ctxt.parked = null;
          c.last_error = null;
          c.step_index++;
          c.anchor_at = now.toISOString();
          break;
        }
        default: {
          // Destructive steps. Only a season's own files spare the rest of the show; everything else
          // removes the whole title, so keeping any of it stops the cleanup.
          const ex = excludedBy(store.activeExclusions(now).get(c.title_id), rule.id, step.type === 'sonarr_delete_season' ? c.season : -1);
          if (ex) {
            log('keep', 'info', `Kept, so it stopped before: ${STEP_LABEL[step.type]}.`);
            kept = true;
            stop = true;
            break;
          }
          if (rule.mode === 'approval' && !c.approved_at && !dry) {
            c.state = 'awaiting_approval';
            c.next_run_at = null;
            ctxt.dueAt = null;
            stats.awaitingApproval++;
            log('approval', 'info', `Waiting for approval before: ${STEP_LABEL[step.type]}.`);
            if (settings['janitor.notifyApproval'] && !ctxt.approvalAsked) await notifyAdmin(ctx, 'Janitor: approval needed', `${label} is ready to be deleted (${formatBytes(ctxt.sizeBytes)}). ${APPROVE_HINT}`);
            save();
            stop = true;
            break;
          }
          const service = STEP_SERVICE[step.type]!;
          if (dry) {
            if (down.has(service)) {
              waitFor(service, step.type);
              stop = true;
              break;
            }
            let what: string;
            try {
              what = await describe(ctx, rule, step, c);
            } catch (err) {
              waitFor(service, step.type, err);
              stop = true;
              break;
            }
            log(step.type, 'would', what);
            stats.wouldDelete++;
            c.step_index++;
            c.anchor_at = now.toISOString();
            stats.steps++;
            break;
          }
          // Delete now is an administrator's decision about this title: the window, the limit and the
          // freshness of the viewing data (which only decide when to delete on their own) do not apply.
          const blocked = ctxt.deleteNow
            ? null
            : !windowOpen
              ? 'outside the deletion window'
              : actions >= settings['janitor.maxActionsPerRun']
                ? 'deletion limit for this run reached'
                : !jellyfinFresh
                  ? 'Jellyfin data is not up to date'
                  : null;
          if (blocked) {
            stats.blocked = blocked;
            c.next_run_at = now.toISOString();
            stop = true;
            break;
          }
          if (down.has(service)) {
            waitFor(service, step.type);
            stop = true;
            break;
          }
          try {
            const r = await execute(ctx, rule, step, c);
            stats.steps++;
            // Nothing there to delete: no deletion to count against the limit, and nothing done yet.
            if (!r.skipped) {
              actions++;
              stats.deleted++;
              stats.freedBytes += r.freedBytes;
              ctxt.freedBytes = (ctxt.freedBytes ?? 0) + r.freedBytes;
              c.acted = 1;
              deletedSomething = true;
            }
            c.attempts = 0;
            c.last_error = null;
            log(step.type, r.skipped ? 'skipped' : 'ok', r.message, r.freedBytes);
            c.step_index++;
            c.anchor_at = now.toISOString();
          } catch (err) {
            // Files deleted before it stopped are gone: the cleanup has acted, and they count as freed.
            const partial = partialOf(err);
            if (partial) {
              stats.freedBytes += partial.bytes;
              ctxt.freedBytes = (ctxt.freedBytes ?? 0) + partial.bytes;
              c.acted = 1;
              deletedSomething = true;
              log(step.type, 'ok', `Deleted ${partial.files} episode ${partial.files === 1 ? 'file' : 'files'} (${formatBytes(partial.bytes)}) before it stopped.`, partial.bytes);
            }
            // Down or restarting: wait for it without using up the attempts.
            if (unreachable(err)) {
              waitFor(service, step.type, err);
              stop = true;
              break;
            }
            const message = scrub(errorMessage(err)).slice(0, 500);
            c.attempts++;
            c.last_error = message;
            stats.failed++;
            log(step.type, 'failed', message);
            if (c.attempts >= MAX_ATTEMPTS) {
              c.state = 'failed';
              c.next_run_at = null;
              if (settings['janitor.notifyFailed']) await notifyAdmin(ctx, 'Janitor: deletion failed', `${STEP_LABEL[step.type]} failed for ${label} ${MAX_ATTEMPTS} times: ${message}`);
              save();
            } else {
              c.next_run_at = new Date(now.getTime() + 15 * 60_000 * 2 ** (c.attempts - 1)).toISOString();
            }
            stop = true;
          }
        }
      }
      if (!stop) save();
    }

    if (kept) {
      // Like Keep in the UI: the cleanup goes; once a time-limited keep ends, it starts over.
      store.removeCandidate(c.id);
      continue;
    }
    if (finished) {
      c.state = 'done';
      c.next_run_at = null;
      ctxt.dueAt = null;
      log('finish', 'info', dry ? 'Dry run finished; nothing was deleted.' : c.acted ? `Finished. ${formatBytes(ctxt.freedBytes ?? 0)} freed.` : 'Finished.');
      if (!dry && c.acted && settings['janitor.notifyDone']) await notifyAdmin(ctx, 'Janitor: cleaned up', `${label} was deleted (${formatBytes(ctxt.freedBytes ?? 0)} freed).`);
      save();
    } else if (c.state === 'running') {
      c.state = 'waiting';
      save();
    }
  }

  if (deletedSomething) {
    void triggerJob(ctx, 'seerr', 'event');
    void triggerJob(ctx, 'jellyfin', 'event');
  }
  return { status: stats.failed > 0 || arr.errors.length > 0 || stats.unreachable ? 'partial' : 'ok', stats: { ...stats } };
}

/** Requests a watchlist made with automatic requesting. */
function listRequestIds(ctx: AppContext): Set<number> {
  return new Set((ctx.db.prepare('SELECT request_id FROM list_auto_requests WHERE request_id IS NOT NULL').all() as { request_id: number }[]).map((r) => r.request_id));
}

/**
 * Seasons a requester moved on to before the next-season option (or the Janitor) followed them,
 * e.g. by monitoring them in Sonarr by hand: a request for season 1 while they watch season 4. For
 * season rules with the option on, every later season that is in Jellyfin or monitored in Sonarr
 * joins the request of a requester who watched anything after their requested seasons, or whose
 * requested seasons are gone from Jellyfin and Sonarr. Bookkeeping
 * only (Sonarr is not touched), so dry runs do it too. Returns how many seasons were added.
 */
function catchUp(ctx: AppContext, store: JanitorStore, rules: JanitorRule[], arr: ArrSnapshot, now: Date): number {
  const seasonRules = rules.filter((r) => r.unit === 'season');
  if (!seasonRules.some((r) => r.nextSeason.enabled)) return 0;
  const units = buildUnits(ctx, 'season', arr);
  const byTitle = new Map<number, Unit[]>();
  for (const u of units) byTitle.set(u.titleId, [...(byTitle.get(u.titleId) ?? []), u]);
  const lastWatched = ctx.db.prepare(
    `SELECT MAX(season) AS s FROM (SELECT season FROM watched_episodes WHERE user_id = ? AND title_id = ? UNION ALL SELECT season FROM manual_watches WHERE user_id = ? AND title_id = ? AND season > 0)`,
  );
  const claimed = new Set<number>();
  const fromLists = listRequestIds(ctx);
  let added = 0;
  // Season units only reach rules of the same kind, so only those claim titles here.
  for (const rule of seasonRules) {
    for (const [titleId, list] of byTitle) {
      if (claimed.has(titleId) || !list.some((u) => matches(rule, u))) continue;
      claimed.add(titleId);
      if (!rule.nextSeason.enabled) continue;
      const unit = list[0]!;
      const present = unit.presentSeasons;
      const requests = [...new Map(list.flatMap((u) => ruleRequests(rule, u)).map((r) => [r.id, r])).values()];
      for (const r of requests) {
        if (r.userId === null || r.seasons.length === 0 || fromLists.has(r.id)) continue;
        const max = Math.max(...r.seasons);
        const seasons = present.filter((s) => s > max);
        if (!seasons.length) continue;
        // They moved on: watched something after the requested seasons, or those are gone already.
        const watched = (lastWatched.get(r.userId, titleId, r.userId, titleId) as { s: number | null }).s;
        if (!((watched !== null && watched > max) || r.seasons.every((s) => !present.includes(s)))) continue;
        const name = personName(ctx, r.userId) ?? r.requestedBy ?? 'someone';
        for (const season of seasons) store.addSeason({ requestIds: [r.id], season, titleId, ruleId: rule.id, monitored: false, now: now.toISOString() });
        added += seasons.length;
        const list2 = seasons.length === 1 ? `season ${seasons[0]}` : `seasons ${seasons.slice(0, -1).join(', ')} and ${seasons.at(-1)}`;
        store.log({
          ruleId: rule.id,
          ruleName: rule.name,
          titleId,
          title: unit.title,
          season: seasons[0]!,
          step: 'next_season',
          outcome: 'ok',
          message: `${name} requested ${r.seasons.length === 1 ? `season ${r.seasons[0]}` : `seasons ${r.seasons.join(', ')}`}, but the show has moved on: ${list2} now ${seasons.length === 1 ? 'counts' : 'count'} as requested by ${name}.`,
          at: now.toISOString(),
        });
      }
    }
  }
  return added;
}

/**
 * The next-season option for one season unit: requesters with at most `episodesLeft` episodes of it
 * to go get the next season added to their request, and Sonarr monitors it (and searches for it)
 * unless it already does. Returns whether a season was added.
 */
async function nextSeason(ctx: AppContext, store: JanitorStore, rule: JanitorRule, unit: Unit, now: Date): Promise<boolean> {
  const next = unit.next!;
  const opt = rule.nextSeason;
  const triggered: { name: string; left: number; requests: UnitRequest[] }[] = [];
  // The show is already past that season (a later one is here): never bring an old one back.
  if (unit.presentSeasons.some((s) => s > next.season)) return false;
  // Seasons a watchlist requested follow the list: it decides what comes next, not this option.
  const fromLists = listRequestIds(ctx);
  const requests = ruleRequests(rule, unit).filter((r) => !fromLists.has(r.id));
  const seenNext = ctx.db.prepare('SELECT 1 FROM watched_episodes WHERE user_id = ? AND title_id = ? AND season = ? LIMIT 1');
  for (const userId of new Set(requests.map((r) => r.userId).filter((id): id is number => id !== null))) {
    // Only requests listing seasons can miss one; a request for the whole show already has it. Only
    // the season after the last one of the request: never an earlier one they already moved past.
    const missing = requests.filter((r) => r.userId === userId && r.seasons.length > 0 && next.season > Math.max(...r.seasons));
    if (!missing.length) continue;
    const name = personName(ctx, userId);
    if (!name) continue;
    const p = progressFor(ctx, { id: userId, name }, unit);
    if (p.left === null || p.left === undefined || p.left > opt.episodesLeft || !p.watched) continue;
    // Watched some of the next season already (deleted since): it is behind them.
    if (!next.monitored && seenNext.get(userId, unit.titleId, next.season)) continue;
    triggered.push({ name, left: p.left, requests: missing });
  }
  if (!triggered.length) return false;

  const nowIsoStr = now.toISOString();
  const who = triggered.map((t) => (t.left === 0 ? `${t.name} finished season ${unit.season}` : `${t.name} has ${t.left} ${t.left === 1 ? 'episode' : 'episodes'} of season ${unit.season} left`)).join(', ');
  const names = triggered.map((t) => t.name).join(', ');
  const log = (outcome: Parameters<JanitorStore['log']>[0]['outcome'], message: string) =>
    store.log({ ruleId: rule.id, ruleName: rule.name, titleId: unit.titleId, title: unit.title, season: next.season, step: 'next_season', outcome, message, at: nowIsoStr });
  const last = store.lastLog(unit.titleId, next.season, 'next_season');
  if (rule.mode === 'dry_run') {
    // Said once; it happens for real when the rule leaves dry run.
    if (last?.outcome !== 'would') log('would', `${who}: would ${next.monitored ? `count season ${next.season} (already monitored in Sonarr)` : `monitor season ${next.season} in Sonarr${opt.search ? ' and search for it' : ''}, and count it`} as requested by ${names}.`);
    return false;
  }
  const sonarr = ctx.integrations.sonarr();
  try {
    if (!sonarr || unit.sonarrId === null) throw new Error('Sonarr is not connected.');
    if (!next.monitored) {
      if (!(await sonarr.setSeasonMonitored(unit.sonarrId, next.season, true))) throw new Error(`Sonarr has no season ${next.season} of this show.`);
      if (opt.search) await sonarr.searchSeason(unit.sonarrId, next.season);
    }
  } catch (err) {
    const message = `Could not monitor season ${next.season} in Sonarr: ${scrub(errorMessage(err)).slice(0, 300)}`;
    if (last?.outcome !== 'failed' || last.message !== message) log('failed', message);
    return false;
  }
  store.addSeason({ requestIds: triggered.flatMap((t) => t.requests.map((r) => r.id)), season: next.season, titleId: unit.titleId, ruleId: rule.id, monitored: !next.monitored, now: nowIsoStr });
  const did = next.monitored ? `season ${next.season} was already monitored in Sonarr` : `monitored season ${next.season} in Sonarr${opt.search ? ' and searched for it' : ''}`;
  log('ok', `${who}: ${did}. It now counts as requested by ${names}.`);
  return true;
}

interface StepResult {
  freedBytes: number;
  message: string;
  skipped?: boolean;
}

function titleIds(ctx: AppContext, titleId: number) {
  return ctx.db.prepare('SELECT media_type, tmdb_id, tvdb_id FROM titles WHERE id = ?').get(titleId) as { media_type: 'movie' | 'tv'; tmdb_id: number | null; tvdb_id: number | null } | undefined;
}

export async function sonarrSeries(ctx: AppContext, c: Pick<CandidateRow, 'title_id'>) {
  const sonarr = ctx.integrations.sonarr();
  if (!sonarr) throw new Error('Sonarr is not connected.');
  const t = titleIds(ctx, c.title_id);
  if (!t) return { sonarr, series: null };
  const all = await sonarr.allSeries();
  const series = findSeries(arrIndex(all, null), t);
  // Never act on a different show: the ids must agree.
  if (series && ((t.tvdb_id && series.tvdbId && series.tvdbId !== t.tvdb_id) || (t.tmdb_id && series.tmdbId && series.tmdbId !== t.tmdb_id))) throw new Error('Sonarr’s show does not match this title’s ids.');
  return { sonarr, series };
}

export async function radarrMovie(ctx: AppContext, c: Pick<CandidateRow, 'title_id'>) {
  const radarr = ctx.integrations.radarr();
  if (!radarr) throw new Error('Radarr is not connected.');
  const t = titleIds(ctx, c.title_id);
  const movie = t?.tmdb_id ? ((await radarr.movies()).find((m) => m.tmdbId === t.tmdb_id) ?? null) : null;
  return { radarr, movie };
}

/** Marks the local copies of requests as removed, so they leave the Janitor and the Requests page at once. */
export function forgetRequests(ctx: AppContext, ids: number[], why = 'Removed by the Janitor after it was watched.') {
  const stmt = ctx.db.prepare('UPDATE requests SET request_status = NULL, media_status = NULL, last_error = ?, synced_at = ? WHERE id = ?');
  ctx.db.transaction(() => ids.forEach((id) => stmt.run(why, nowIso(), id)))();
}

const seasonList = (seasons: number[]) => (seasons.length === 1 ? `season ${seasons[0]}` : `seasons ${seasons.slice(0, -1).join(', ')} and ${seasons.at(-1)}`);

const WHOLE_SHOW_NOTE = 'nothing of the show is left to watch, so the whole show is deleted next in one go.';

async function execute(ctx: AppContext, rule: JanitorRule, step: JanitorStep, c: CandidateRow): Promise<StepResult> {
  const ctxt = parseJson<CandidateContext>(c.context, {});
  switch (step.type) {
    case 'sonarr_delete_season': {
      const { sonarr, series } = await sonarrSeries(ctx, c);
      if (!series) return { freedBytes: 0, message: 'The show is not in Sonarr; nothing to delete.', skipped: true };
      // A whole show: deleted in one go by the show deletion right after, unless something of it is
      // left after all (checked again now); then its seasons' files go one by one as usual.
      const whole = wholeShowSeasons(c, ctxt);
      if (whole && showFinished(ctx, rule, c.title_id, series, whole)) return { freedBytes: 0, message: `Not deleted season by season: ${WHOLE_SHOW_NOTE}`, skipped: true };
      const seasons = whole ?? [c.season];
      let files = 0;
      let bytes = 0;
      try {
        for (const season of seasons) {
          if (step.unmonitor) await sonarr.setSeasonMonitored(series.id, season, false);
          const r = await sonarr.deleteSeasonFiles(series.id, season);
          files += r.files;
          bytes += r.bytes;
        }
      } catch (err) {
        const p = partialOf(err);
        if (files + (p?.files ?? 0) > 0 && err instanceof Error) Object.assign(err, { partial: { files: files + (p?.files ?? 0), bytes: bytes + (p?.bytes ?? 0) } });
        throw err;
      }
      return {
        freedBytes: bytes,
        message: `Deleted ${files} episode ${files === 1 ? 'file' : 'files'} of ${seasonList(seasons)} (${formatBytes(bytes)})${step.unmonitor ? ` and unmonitored ${seasons.length === 1 ? 'it' : 'them'}` : ''}.`,
      };
    }
    case 'sonarr_delete_series': {
      const { sonarr, series } = await sonarrSeries(ctx, c);
      if (!series) return { freedBytes: 0, message: 'The show is not in Sonarr; nothing to delete.', skipped: true };
      const size = series.statistics?.sizeOnDisk ?? 0;
      const gone = !(await sonarr.deleteSeries(series.id, { importListExclusion: step.importListExclusion }));
      return { freedBytes: gone ? 0 : size, message: gone ? 'The show was already gone from Sonarr.' : `Deleted the show and its files from Sonarr (${formatBytes(size)}).`, skipped: gone };
    }
    case 'radarr_delete_movie': {
      const { radarr, movie } = await radarrMovie(ctx, c);
      if (!movie) return { freedBytes: 0, message: 'The movie is not in Radarr; nothing to delete.', skipped: true };
      const size = movie.sizeOnDisk ?? 0;
      const gone = !(await radarr.deleteMovie(movie.id, { importExclusion: step.importExclusion }));
      return { freedBytes: gone ? 0 : size, message: gone ? 'The movie was already gone from Radarr.' : `Deleted the movie and its files from Radarr (${formatBytes(size)}).`, skipped: gone };
    }
    case 'seerr_delete_request': {
      const seerr = ctx.integrations.seerr();
      if (!seerr) throw new Error('Seerr is not connected.');
      const ids = ctxt.seerrRequestIds ?? [];
      let deleted = 0;
      for (const id of ids) if (await seerr.deleteRequest(id)) deleted++;
      forgetRequests(ctx, ctxt.requestIds ?? []);
      return { freedBytes: 0, message: ids.length ? `Deleted ${deleted} of ${ids.length} ${ids.length === 1 ? 'request' : 'requests'} in Seerr.` : 'No request to delete.', skipped: deleted === 0 };
    }
    case 'seerr_delete_media': {
      const seerr = ctx.integrations.seerr();
      if (!seerr) throw new Error('Seerr is not connected.');
      const t = titleIds(ctx, c.title_id);
      const row = t?.tmdb_id ? (ctx.db.prepare('SELECT seerr_media_id FROM seerr_media WHERE media_type = ? AND tmdb_id = ?').get(t.media_type, t.tmdb_id) as { seerr_media_id: number | null } | undefined) : undefined;
      forgetRequests(ctx, ctxt.requestIds ?? []);
      if (!row?.seerr_media_id) return { freedBytes: 0, message: 'Seerr does not track this title; nothing to remove.', skipped: true };
      const ok = await seerr.deleteMedia(row.seerr_media_id);
      if (t?.tmdb_id) ctx.db.prepare('DELETE FROM seerr_media WHERE media_type = ? AND tmdb_id = ?').run(t.media_type, t.tmdb_id);
      return { freedBytes: 0, message: ok ? 'Removed the title and its requests from Seerr.' : 'Seerr no longer had this title.', skipped: !ok };
    }
    default:
      throw new Error(`Not a deletion step: ${step.type}`);
  }
}

/** What a destructive step would do (dry runs). Throws only when the service cannot be reached, so the step waits for it. */
async function describe(ctx: AppContext, rule: JanitorRule, step: JanitorStep, c: CandidateRow): Promise<string> {
  const ctxt = parseJson<CandidateContext>(c.context, {});
  try {
    switch (step.type) {
      case 'sonarr_delete_season': {
        const { series } = await sonarrSeries(ctx, c);
        if (!series) return 'Would delete season files, but the show is not in Sonarr.';
        const whole = wholeShowSeasons(c, ctxt);
        if (whole && showFinished(ctx, rule, c.title_id, series, whole)) return `Would not delete it season by season: ${WHOLE_SHOW_NOTE}`;
        const seasons = whole ?? [c.season];
        const these = sonarrSeasons(series).filter((x) => seasons.includes(x.season));
        const files = these.reduce((n, s) => n + s.files, 0);
        const size = these.reduce((n, s) => n + s.sizeOnDisk, 0);
        return `Would delete ${files} episode files of ${seasonList(seasons)} (${formatBytes(size)})${step.unmonitor ? ` and unmonitor ${seasons.length === 1 ? 'it' : 'them'}` : ''}.`;
      }
      case 'sonarr_delete_series': {
        const { series } = await sonarrSeries(ctx, c);
        return series ? `Would delete the show and its files from Sonarr (${formatBytes(series.statistics?.sizeOnDisk)}).` : 'Would delete the show, but it is not in Sonarr.';
      }
      case 'radarr_delete_movie': {
        const { movie } = await radarrMovie(ctx, c);
        return movie ? `Would delete the movie and its files from Radarr (${formatBytes(movie.sizeOnDisk)}).` : 'Would delete the movie, but it is not in Radarr.';
      }
      case 'seerr_delete_request':
        return `Would delete ${(ctxt.seerrRequestIds ?? []).length} request(s) in Seerr${ctx.integrations.seerr() ? '' : ' (Seerr is not connected)'}.`;
      case 'seerr_delete_media':
        return `Would remove the title and its requests from Seerr${ctx.integrations.seerr() ? '' : ' (Seerr is not connected)'}.`;
      default:
        return STEP_LABEL[step.type];
    }
  } catch (err) {
    if (unreachable(err)) throw err;
    return `Would run “${STEP_LABEL[step.type]}”, but: ${scrub(errorMessage(err))}`;
  }
}

/** Seasons of a title the Janitor deleted itself (for real). */
function cleanedSeasons(ctx: AppContext, titleId: number): Set<number> {
  return new Set((ctx.db.prepare('SELECT season FROM janitor_candidates WHERE title_id = ? AND acted = 1 AND dry_run = 0').all(titleId) as { season: number }[]).map((r) => r.season));
}

/**
 * Whether nothing of a show is left apart from the seasons in `mine` (specials aside): no episode
 * files, no monitored season with aired episodes still to download, and no season added to a request
 * still to come, unless the Janitor deleted it. `filesOfMine`: the files of `mine` count too.
 */
function nothingLeft(ctx: AppContext, titleId: number, series: SonarrSeries, mine: Set<number>, filesOfMine: boolean): boolean {
  const seasons = sonarrSeasons(series).filter((s) => s.season > 0);
  if (seasons.some((s) => s.files > 0 && (filesOfMine || !mine.has(s.season)))) return false;
  // Seasons the Janitor deleted itself are done, even when the step left them monitored.
  const cleaned = cleanedSeasons(ctx, titleId);
  // A monitored season with aired episodes but no files has not been downloaded yet: still to come.
  if (seasons.some((s) => !mine.has(s.season) && s.monitored && s.episodes > 0 && !cleaned.has(s.season))) return false;
  // A season added to a request is still to come (maybe not downloaded yet) until the Janitor deleted it.
  const skip = [...mine];
  const pending = ctx.db
    .prepare(
      `SELECT 1 FROM janitor_request_seasons s JOIN requests r ON r.id = s.request_id
        WHERE s.title_id = ? AND s.season NOT IN (${skip.map(() => '?').join(',')}) AND r.request_status IN (2, 5)
          AND NOT EXISTS (SELECT 1 FROM janitor_candidates c WHERE c.title_id = s.title_id AND c.season = s.season AND c.acted = 1 AND c.dry_run = 0)
        LIMIT 1`,
    )
    .get(titleId, ...skip);
  return !pending;
}

/**
 * Season rules whose season deletion is followed (past conditions only) by the show's deletion can
 * clean up a finished show as a whole: returns those conditions, or null for other rules.
 */
export function wholeShowGates(rule: Pick<JanitorRule, 'unit' | 'steps'>): Extract<JanitorStep, { type: 'gate' }>[] | null {
  if (rule.unit !== 'season') return null;
  const i = rule.steps.findIndex((s) => s.type === 'sonarr_delete_season');
  if (i < 0) return null;
  const gates: Extract<JanitorStep, { type: 'gate' }>[] = [];
  for (const s of rule.steps.slice(i + 1)) {
    if (s.type === 'sonarr_delete_series') return gates;
    if (s.type !== 'gate') return null;
    gates.push(s);
  }
  return null;
}

/**
 * Whether a show is finished once `seasons` are cleaned up: the rule would delete the show right
 * after them (its conditions hold), and nothing else of it is left or to come: no other files, no
 * season still downloading or airing, and (with the next-season option) no later season to follow.
 */
function showFinished(ctx: AppContext, rule: JanitorRule, titleId: number, series: SonarrSeries, seasons: number[]): boolean {
  const gates = wholeShowGates(rule);
  if (!gates || !seasons.length) return false;
  if (gates.some((g) => g.condition === 'series_ended') && series.status !== 'ended') return false;
  const all = sonarrSeasons(series).filter((s) => s.season > 0);
  if (all.some((s) => s.monitored && s.nextAiring)) return false;
  const last = Math.max(...seasons);
  const cleaned = cleanedSeasons(ctx, titleId);
  if (rule.nextSeason.enabled && all.some((s) => s.season > last && s.total > 0 && !cleaned.has(s.season))) return false;
  return nothingLeft(ctx, titleId, series, new Set(seasons), false);
}

/** Whether a gate's condition holds; `gone` when the show left Sonarr, `unknown` when Sonarr cannot be read. */
async function gate(ctx: AppContext, condition: 'series_ended' | 'no_files_left', c: CandidateRow, down: Set<Service>): Promise<'yes' | 'no' | 'gone' | 'unknown'> {
  if (down.has('sonarr')) return 'unknown';
  let series;
  try {
    series = (await sonarrSeries(ctx, c)).series;
  } catch (err) {
    if (unreachable(err)) {
      down.add('sonarr');
      ctx.integrations.markError('sonarr', err);
    }
    return 'unknown';
  }
  if (!series) return 'gone';
  if (condition === 'series_ended') return series.status === 'ended' ? 'yes' : 'no';
  // A whole show's own seasons go with the show (their files may still be there).
  const whole = wholeShowSeasons(c, parseJson<CandidateContext>(c.context, {}));
  return nothingLeft(ctx, c.title_id, series, new Set(whole ?? [c.season]), !whole) ? 'yes' : 'no';
}
