import { afterEach, describe, expect, it, vi } from 'vitest';
import { runJanitor } from '../server/janitor/engine';
import { syncJellyfin } from '../server/sync/jellyfin';
import { syncSeerr } from '../server/sync/seerr';
import { Client, SETUP_CODE, settle, testApp } from './helpers/app';
import { JF, SEERR, SONARR, createMocks } from './helpers/mocks';

const DAY = 86400_000;

/**
 * Season rules that delete the show after its last season: a show with nothing left to watch is one
 * cleanup for the whole show, announced once and deleted in one go, not season by season (file by
 * file) first.
 */
describe('Janitor: shows with nothing left to watch go as a whole', () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  let s: Setup | null = null;
  const DELETE_SHOW = [
    { type: 'sonarr_delete_season', unmonitor: true },
    { type: 'gate', condition: 'series_ended', otherwise: 'recheck' },
    { type: 'gate', condition: 'no_files_left', otherwise: 'stop' },
    { type: 'sonarr_delete_series', importListExclusion: false },
    { type: 'seerr_delete_request' },
  ];

  /** Severance, seasons 1 and 2 requested by Alice, both watched; ended in Sonarr unless `continuing`. */
  async function setup(opts: { continuing?: boolean } = {}) {
    const mocks = createMocks();
    vi.stubGlobal('fetch', mocks.fetch);
    const t = await testApp({ JW_JANITOR: '1' });
    const admin = new Client(t.app);
    await admin.post('/api/setup', { setupCode: SETUP_CODE, username: 'admin', password: 'a-long-password', displayName: 'Alice' });
    const adminId = (await admin.get('/api/auth/me')).data.user.id as number;
    await admin.put('/api/integrations/jellyfin', { config: { url: JF.url }, secrets: { apiKey: JF.key } });
    await admin.put('/api/integrations/seerr', { config: { url: SEERR.url }, secrets: { apiKey: SEERR.key } });
    await admin.put('/api/integrations/sonarr', { config: { url: SONARR.url }, secrets: { apiKey: SONARR.key } });
    await admin.post('/api/connections/jellyfin', { username: 'alice', password: 'alicepw' });
    await settle(t.ctx);
    mocks.state.sonarrStatus = opts.continuing ? 'continuing' : 'ended';
    mocks.state.seerrMedia.set('tv:95396', { id: 2, tmdbId: 95396, tvdbId: 371980, mediaType: 'tv', status: 4 });
    mocks.state.seerrRequests.push({ id: 501, status: 2, is4k: false, media: { id: 2, tmdbId: 95396, tvdbId: 371980, mediaType: 'tv', status: 4 }, requestedBy: { id: 1, displayName: 'Admin' }, seasons: [{ seasonNumber: 1 }, { seasonNumber: 2 }], createdAt: '2026-08-01T00:00:00.000Z' });
    await syncJellyfin(t.ctx);
    await syncSeerr(t.ctx);
    await syncJellyfin(t.ctx);
    const sevId = (t.ctx.db.prepare('SELECT id FROM titles WHERE tmdb_id = 95396').get() as { id: number }).id;
    const T0 = Date.now();
    const watchSeason2 = () => t.ctx.watches.mark(adminId, sevId, { season: 2 }, new Date(T0).toISOString());
    const run = async (days: number) => {
      const r = await runJanitor(t.ctx, { now: new Date(T0 + days * DAY) });
      await settle(t.ctx);
      return r;
    };
    const rule = async (steps: unknown[], mode = 'auto') => {
      const r = (await admin.post('/api/admin/janitor/rules', { name: 'Seasons', enabled: true, mediaType: 'tv', unit: 'season', mode, steps })).data.rule as { id: number };
      await settle(t.ctx);
      return r;
    };
    const candidates = async () => ((await admin.get('/api/admin/janitor/candidates')).data.candidates as any[]).filter((c) => c.state !== 'done' || c.acted);
    const preview = async () => ((await admin.post('/api/admin/janitor/preview', {})).data.rows as any[]).map((r) => [r.label, r.status]);
    const log = async () => ((await admin.get('/api/admin/janitor/log')).data.entries as any[]).filter((e) => e.titleId === sevId).reverse();
    s = { t } as never;
    return { t, admin, mocks, sevId, watchSeason2, run, rule, candidates, preview, log };
  }
  afterEach(async () => {
    if (!s) return;
    await settle(s.t.ctx);
    await s.t.close();
    vi.unstubAllGlobals();
    s = null;
  });

  it('is one cleanup once every season is watched and the show has ended', async () => {
    const { mocks, watchSeason2, rule, preview } = await setup({ continuing: true });
    await rule([{ type: 'wait', days: 3650, hours: 0 }, ...DELETE_SHOW]);
    expect(await preview()).toEqual([
      ['Severance · Season 1', 'eligible'],
      ['Severance · Season 2', 'waiting'],
    ]);
    // Every season watched, but new ones may still come: season by season.
    watchSeason2();
    expect(await preview()).toEqual([
      ['Severance · Season 1', 'eligible'],
      ['Severance · Season 2', 'eligible'],
    ]);
    mocks.state.sonarrStatus = 'ended';
    expect(await preview()).toEqual([['Severance · Whole show', 'eligible']]);
  });

  it('announces the show once and deletes it in one go, not its episode files first', async () => {
    const { mocks, watchSeason2, run, rule, candidates, log } = await setup();
    watchSeason2();
    await rule([{ type: 'notify', message: '{title} will be deleted on {date}.' }, { type: 'wait', days: 1, hours: 0 }, ...DELETE_SHOW]);
    await run(0);
    expect(await candidates()).toMatchObject([{ season: -1, label: 'Severance · Whole show', wholeShow: [1, 2], state: 'waiting', nextStep: 'Wait', sizeBytes: 19 * 1024 ** 3 }]);
    await run(1.1);
    expect(mocks.state.sonarrSeriesDeleted).toBe(true);
    expect(mocks.state.sonarrCalls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/series/42?deleteFiles=true&addImportListExclusion=false']);
    expect(mocks.state.seerrCalls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/request/501']);
    expect(await candidates()).toMatchObject([{ season: -1, state: 'done', acted: true, freedBytes: 19 * 1024 ** 3 }]);
    expect((await log()).filter((e) => e.outcome !== 'info').map((e) => [e.step, e.outcome])).toEqual([
      ['notify', 'skipped'], // no notification service connected
      ['sonarr_delete_season', 'skipped'],
      ['sonarr_delete_series', 'ok'],
      ['seerr_delete_request', 'ok'],
    ]);
  });

  it('says so in dry run', async () => {
    const { mocks, watchSeason2, run, rule, log } = await setup();
    watchSeason2();
    await rule(DELETE_SHOW, 'dry_run');
    await run(0);
    const would = (await log()).filter((e) => e.outcome === 'would').map((e) => [e.step, e.message]);
    expect(would).toEqual([
      ['sonarr_delete_season', 'Would not delete it season by season: nothing of the show is left to watch, so the whole show is deleted next in one go.'],
      ['sonarr_delete_series', 'Would delete the show and its files from Sonarr (19 GB).'],
      ['seerr_delete_request', 'Would delete 1 request(s) in Seerr.'],
    ]);
    expect(mocks.state.sonarrCalls.filter((c) => c.method === 'DELETE')).toEqual([]);
  });

  it('a season cleanup that was already announced finishes season by season', async () => {
    const { mocks, watchSeason2, run, rule, candidates } = await setup({ continuing: true });
    await rule([{ type: 'notify', message: '{title}' }, { type: 'wait', days: 3, hours: 0 }, ...DELETE_SHOW]);
    await run(0);
    expect((await candidates()).map((c) => [c.season, c.nextStep])).toEqual([[1, 'Wait']]);
    watchSeason2();
    mocks.state.sonarrStatus = 'ended';
    await run(1);
    expect((await candidates()).map((c) => c.season).sort()).toEqual([1, 2]);
  });

  it('season cleanups that have not started give way to the whole show', async () => {
    const { mocks, watchSeason2, run, rule, candidates, log } = await setup({ continuing: true });
    await rule([{ type: 'wait', days: 3650, hours: 0 }, ...DELETE_SHOW]);
    watchSeason2();
    await run(0);
    expect((await candidates()).map((c) => c.season)).toEqual([2, 1]);
    mocks.state.sonarrStatus = 'ended';
    await run(0.1);
    expect((await candidates()).map((c) => c.season)).toEqual([-1]);
    expect((await log()).filter((e) => e.step === 'cancel').map((e) => [e.season, e.message])).toEqual([
      [1, 'Nothing of the show is left to watch: it is cleaned up as a whole instead.'],
      [2, 'Nothing of the show is left to watch: it is cleaned up as a whole instead.'],
    ]);
  });

  it('splits up again when something new to watch turns up', async () => {
    const { mocks, watchSeason2, run, rule, candidates, log } = await setup();
    await rule([{ type: 'wait', days: 3650, hours: 0 }, ...DELETE_SHOW]);
    watchSeason2();
    await run(0);
    expect((await candidates()).map((c) => c.season)).toEqual([-1]);
    // Season 3 aired and is monitored, not downloaded yet.
    mocks.state.sonarrSeasonCounts[3] = 8;
    mocks.state.sonarrSeasonMonitored[3] = true;
    await run(0.1);
    expect((await candidates()).map((c) => c.season).sort()).toEqual([1, 2]);
    expect((await log()).find((e) => e.step === 'cancel' && e.season === -1).message).toBe('Something of the show is left to watch or still to come again: its seasons are cleaned up one by one.');
  });

  it('keeping one season stops it at once', async () => {
    const { admin, mocks, sevId, watchSeason2, run, rule, candidates } = await setup();
    await rule([{ type: 'wait', days: 1, hours: 0 }, ...DELETE_SHOW]);
    watchSeason2();
    await run(0);
    expect((await candidates()).map((c) => c.season)).toEqual([-1]);
    expect((await admin.post('/api/admin/janitor/exclusions', { titleId: sevId, season: 2 })).data.stopped).toBe(1);
    await run(1.1);
    expect(mocks.state.sonarrSeriesDeleted).toBe(false);
    expect(mocks.state.sonarrFiles.filter((f) => f.seasonNumber === 2)).toHaveLength(10);
  });
});
