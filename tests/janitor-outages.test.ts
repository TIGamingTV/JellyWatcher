import { afterEach, describe, expect, it, vi } from 'vitest';
import { runJanitor } from '../server/janitor/engine';
import { syncJellyfin } from '../server/sync/jellyfin';
import { syncSeerr } from '../server/sync/seerr';
import { Client, SETUP_CODE, settle, testApp } from './helpers/app';
import { JF, RADARR, SEERR, SONARR, createMocks } from './helpers/mocks';

const DAY = 86400_000;
const GB = 1024 ** 3;

/**
 * Sonarr, Radarr or Seerr down or restarting (connection refused, timeouts, 502/503/504), at the start
 * of a run or between its steps: cleanups wait for them however long it takes, and nothing is started
 * or dropped on incomplete data.
 */
describe('Janitor: Sonarr and Radarr out of reach', () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  let s: Setup | null = null;

  /** Heat (watched) and Severance seasons 1 and 2 (season 1 watched) requested by Alice. */
  async function setup(fetchImpl?: (mocks: ReturnType<typeof createMocks>) => typeof fetch) {
    const mocks = createMocks();
    vi.stubGlobal('fetch', fetchImpl ? fetchImpl(mocks) : mocks.fetch);
    const t = await testApp({ JW_JANITOR: '1' });
    const admin = new Client(t.app);
    await admin.post('/api/setup', { setupCode: SETUP_CODE, username: 'admin', password: 'a-long-password', displayName: 'Alice' });
    await admin.put('/api/integrations/jellyfin', { config: { url: JF.url }, secrets: { apiKey: JF.key } });
    await admin.put('/api/integrations/seerr', { config: { url: SEERR.url }, secrets: { apiKey: SEERR.key } });
    await admin.put('/api/integrations/sonarr', { config: { url: SONARR.url }, secrets: { apiKey: SONARR.key } });
    await admin.put('/api/integrations/radarr', { config: { url: RADARR.url }, secrets: { apiKey: RADARR.key } });
    await admin.post('/api/connections/jellyfin', { username: 'alice', password: 'alicepw' });
    await settle(t.ctx);
    mocks.state.seerrMedia.set('tv:95396', { id: 2, tmdbId: 95396, tvdbId: 371980, mediaType: 'tv', status: 4 });
    mocks.state.seerrRequests.push(
      { id: 500, status: 2, is4k: false, media: { id: 1, tmdbId: 949, mediaType: 'movie', status: 5 }, requestedBy: { id: 1, displayName: 'Admin' }, seasons: [], createdAt: '2026-08-01T00:00:00.000Z' },
      { id: 501, status: 2, is4k: false, media: { id: 2, tmdbId: 95396, tvdbId: 371980, mediaType: 'tv', status: 4 }, requestedBy: { id: 1, displayName: 'Admin' }, seasons: [{ seasonNumber: 1 }, { seasonNumber: 2 }], createdAt: '2026-08-01T00:00:00.000Z' },
    );
    await syncJellyfin(t.ctx);
    await syncSeerr(t.ctx);
    await syncJellyfin(t.ctx);
    const T0 = Date.now();
    const run = async (days: number) => {
      const r = await runJanitor(t.ctx, { now: new Date(T0 + days * DAY) });
      await settle(t.ctx);
      return r;
    };
    const rule = async (body: Record<string, unknown>) => {
      const r = (await admin.post('/api/admin/janitor/rules', { name: 'Rule', enabled: true, mode: 'auto', ...body })).data.rule as { id: number };
      await settle(t.ctx);
      return r;
    };
    const candidates = async () => (await admin.get('/api/admin/janitor/candidates')).data.candidates as any[];
    const log = async () => ((await admin.get('/api/admin/janitor/log')).data.entries as any[]).reverse();
    s = { t, admin, mocks, run, rule, candidates, log } as never;
    return { t, admin, mocks, run, rule, candidates, log };
  }
  afterEach(async () => {
    if (!s) return;
    await settle(s.t.ctx);
    await s.t.close();
    vi.unstubAllGlobals();
    s = null;
  });

  it('a deletion waits for Radarr however long it is down, without using up its attempts', async () => {
    const { mocks, run, rule, candidates, log } = await setup();
    await rule({ mediaType: 'movie', unit: 'movie', steps: [{ type: 'wait', days: 1, hours: 0 }, { type: 'radarr_delete_movie', importExclusion: false }, { type: 'seerr_delete_request' }] });
    await run(0);
    expect(await candidates()).toMatchObject([{ state: 'waiting', nextStep: 'Wait' }]);

    mocks.state.radarrUnreachable = true;
    const first = await run(1.1);
    expect(first.status).toBe('partial');
    expect(first.stats).toMatchObject({ unreachable: ['Radarr'], failed: 0 });
    // More runs than a cleanup has attempts: still waiting, never "failed", and said once.
    for (let d = 2; d <= 6; d++) await run(d);
    const [c] = await candidates();
    expect(c).toMatchObject({ state: 'waiting', attempts: 0, nextStep: 'Delete movie in Radarr', lastError: 'Radarr could not be reached, so this waits for it and tries again on the next run.' });
    const waits = (await log()).filter((e) => e.step === 'radarr_delete_movie');
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ outcome: 'failed' });
    // Radarr was only read (once per run), never asked to delete while it was down.
    expect(mocks.state.radarrCalls.filter((x) => x.method === 'DELETE')).toHaveLength(0);

    mocks.state.radarrUnreachable = false;
    await run(8.5);
    const [done] = await candidates();
    expect(done).toMatchObject({ state: 'done', acted: true, lastError: null, freedBytes: 20 * GB });
    expect(mocks.state.radarrMovies).toHaveLength(0);
    expect(mocks.state.seerrCalls.filter((x) => x.method === 'DELETE').map((x) => x.path)).toEqual(['/request/500']);
  });

  it('Radarr going down between reading it and deleting counts as waiting too', async () => {
    let refuseDeletes = true;
    const { mocks, run, rule, candidates } = await setup((m) => (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (refuseDeletes && url.startsWith(RADARR.url) && init?.method === 'DELETE') throw new TypeError('fetch failed');
      return m.fetch(input, init);
    }) as typeof fetch);
    await rule({ mediaType: 'movie', unit: 'movie', steps: [{ type: 'radarr_delete_movie', importExclusion: false }] });
    for (let d = 0; d < 7; d++) await run(d);
    expect(await candidates()).toMatchObject([{ state: 'waiting', attempts: 0 }]);
    refuseDeletes = false;
    await run(7);
    expect(await candidates()).toMatchObject([{ state: 'done', acted: true }]);
    expect(mocks.state.radarrMovies).toHaveLength(0);
  });

  it('a real error still counts as a failed attempt', async () => {
    const { mocks, run, rule, candidates } = await setup();
    await rule({ mediaType: 'movie', unit: 'movie', steps: [{ type: 'wait', days: 1, hours: 0 }, { type: 'radarr_delete_movie', importExclusion: false }] });
    await run(0);
    mocks.state.radarrDown = true; // 500: Radarr answers, but fails at the job
    const r = await run(1.1);
    expect(r.stats).toMatchObject({ failed: 1 });
    expect(r.stats.unreachable).toBeUndefined();
    expect(await candidates()).toMatchObject([{ state: 'waiting', attempts: 1 }]);
  });

  it('nothing starts and nothing is dropped while Sonarr cannot be read', async () => {
    const { t, mocks, run, rule, candidates } = await setup();
    mocks.state.sonarrUnreachable = true;
    await rule({ mediaType: 'tv', unit: 'season', steps: [{ type: 'wait', days: 3650, hours: 0 }, { type: 'sonarr_delete_season', unmonitor: true }] });
    const r = await run(0);
    expect(r.stats.errors).toEqual([expect.stringMatching(/^Sonarr: /)]);
    expect(await candidates()).toEqual([]);

    mocks.state.sonarrUnreachable = false;
    await run(0.1);
    expect(await candidates()).toMatchObject([{ season: 1, state: 'waiting' }]);

    // Season 1 is no longer watched to the end (marked unwatched): not judged while Sonarr is down...
    t.ctx.db.prepare('DELETE FROM watched_episodes WHERE season = 1 AND episode = 9').run();
    mocks.state.sonarrUnreachable = true;
    await run(0.2);
    expect(await candidates()).toMatchObject([{ season: 1, state: 'waiting' }]);
    // ...only once it is back.
    mocks.state.sonarrUnreachable = false;
    await run(0.3);
    expect(await candidates()).toEqual([]);
  });

  it('a season deleted halfway counts as deleted, and the rest follows once Sonarr is back', async () => {
    const { mocks, run, rule, candidates, log } = await setup();
    await rule({ mediaType: 'tv', unit: 'season', steps: [{ type: 'sonarr_delete_season', unmonitor: true }, { type: 'gate', condition: 'series_ended', otherwise: 'recheck' }, { type: 'sonarr_delete_series', importListExclusion: false }] });
    mocks.state.sonarrDropAfterDeletes = 4;
    await run(0);
    expect(mocks.state.sonarrFiles.filter((f) => f.seasonNumber === 1)).toHaveLength(5);
    let [c] = await candidates();
    // It deleted something: no longer dropped when it stops being ready, and the space counts.
    expect(c).toMatchObject({ season: 1, state: 'waiting', acted: true, attempts: 0, freedBytes: 4 * GB, nextStep: 'Delete season in Sonarr' });
    expect((await log()).filter((e) => e.step === 'sonarr_delete_season').map((e) => [e.outcome, e.message])).toEqual([
      ['ok', 'Deleted 4 episode files (4.0 GB) before it stopped.'],
      ['failed', expect.stringMatching(/^Sonarr could not be reached, so this waits for it/)],
    ]);

    mocks.state.sonarrUnreachable = false;
    mocks.state.sonarrDropAfterDeletes = null;
    await run(0.5);
    [c] = await candidates();
    expect(mocks.state.sonarrFiles.filter((f) => f.seasonNumber === 1)).toHaveLength(0);
    expect(c).toMatchObject({ state: 'waiting', acted: true, freedBytes: 9 * GB, lastError: null, parked: expect.stringMatching(/^Waiting until the show has ended/) });
  });

  it('a condition waits for Sonarr instead of guessing', async () => {
    const { mocks, run, rule, candidates } = await setup();
    await rule({ mediaType: 'tv', unit: 'season', steps: [{ type: 'gate', condition: 'series_ended', otherwise: 'stop' }, { type: 'sonarr_delete_season', unmonitor: true }] });
    // Readable at the start of the run, gone by the time the condition is checked.
    const fetchOk = mocks.fetch;
    let reads = 0;
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(SONARR.url) && url.includes('/series') && ++reads > 1) throw new TypeError('fetch failed');
      return fetchOk(input, init);
    }) as typeof fetch);
    await run(0);
    expect(await candidates()).toMatchObject([{ season: 1, state: 'waiting', nextStep: 'Continue only if…', lastError: expect.stringMatching(/^Sonarr could not be reached/) }]);
    expect(mocks.state.sonarrFiles).toHaveLength(19);
  });
});
