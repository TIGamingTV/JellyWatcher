import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../server/context';
import { runJanitor } from '../server/janitor/engine';
import { syncJellyfin } from '../server/sync/jellyfin';
import { syncMetadata } from '../server/sync/metadata';
import { syncSeerr } from '../server/sync/seerr';
import { Client, SETUP_CODE, settle, testApp } from './helpers/app';
import { BOB_JF, JF, RADARR, SEERR, SONARR, createMocks, sevEpisode } from './helpers/mocks';

const GB = 1024 ** 3;

describe('Watchlists with automatic requesting (JW_JANITOR=1)', () => {
  const mocks = createMocks();
  let t: Awaited<ReturnType<typeof testApp>>;
  let ctx: AppContext;
  let admin: Client;
  let bob: Client;
  let listId: number;
  const ids: Record<string, number> = {};
  const run = async () => {
    const r = await runJanitor(ctx);
    await settle(ctx);
    return r;
  };
  const plan = async (id = listId) => (await admin.get(`/api/lists/${id}/auto-request`)).data;
  const posts = () => mocks.state.seerrCalls.filter((c) => c.method === 'POST' && c.path === '/request').map((c) => c.body as { mediaId: number; seasons?: number[] });
  const add = async (list: number, body: Record<string, unknown>) => {
    const r = await admin.post(`/api/lists/${list}/items`, body);
    expect(r.status).toBe(200);
  };
  const titleId = (tmdbId: number) => (ctx.db.prepare('SELECT id FROM titles WHERE tmdb_id = ?').get(tmdbId) as { id: number }).id;

  beforeAll(async () => {
    vi.stubGlobal('fetch', mocks.fetch);
    t = await testApp({ JW_JANITOR: '1' });
    ctx = t.ctx;
    admin = new Client(t.app);
    await admin.post('/api/setup', { setupCode: SETUP_CODE, username: 'admin', password: 'a-long-password', displayName: 'Alice' });
    await admin.get('/api/auth/me');
    await admin.put('/api/integrations/jellyfin', { config: { url: JF.url }, secrets: { apiKey: JF.key } });
    await admin.put('/api/integrations/seerr', { config: { url: SEERR.url }, secrets: { apiKey: SEERR.key } });
    await admin.put('/api/integrations/sonarr', { config: { url: SONARR.url }, secrets: { apiKey: SONARR.key } });
    await admin.put('/api/integrations/radarr', { config: { url: RADARR.url }, secrets: { apiKey: RADARR.key } });
    await admin.post('/api/connections/jellyfin', { username: 'alice', password: 'alicepw' });
    await admin.post('/api/admin/users/import-jellyfin', { ids: [BOB_JF] });
    await settle(ctx);
    await syncJellyfin(ctx);
    await syncSeerr(ctx);
    bob = new Client(t.app);
    await bob.post('/api/auth/jellyfin', { username: 'bob', password: 'bobpw' });
    await bob.get('/api/auth/me');

    listId = (await admin.post('/api/lists/local', { name: 'Mann Marathon' })).data.list.id;
    await add(listId, { tmdbId: 949, mediaType: 'movie', title: 'Heat', year: 1995 });
    await add(listId, { tmdbId: 11524, mediaType: 'movie', title: 'Thief', year: 1981 });
    await add(listId, { tmdbId: 438631, mediaType: 'movie', title: 'Dune', year: 2021 });
    await add(listId, { tmdbId: 666277, mediaType: 'movie', title: 'Past Lives', year: 2023 });
    await settle(ctx);
    for (const [k, v] of Object.entries({ heat: 949, thief: 11524, dune: 438631, past: 666277 })) ids[k] = titleId(v);
  });
  afterAll(async () => {
    await settle(ctx);
    await t.close();
    vi.unstubAllGlobals();
  });

  it('shows what it would request before it is turned on', async () => {
    const l = (await admin.get(`/api/lists/${listId}`)).data.list;
    expect(l.autoRequest).toEqual({ enabled: false, paused: false, pausedAt: null, error: null });
    const p = await plan();
    // Heat is watched (Jellyfin): Thief is current, Dune next.
    expect(p).toMatchObject({ enabled: false, episodesLeft: 3, ruleName: null, current: { label: 'Thief', state: 'to_request' }, next: [{ label: 'Dune', state: 'to_request' }] });
    expect(posts()).toHaveLength(0);
  });

  it('requests the current entry and the next one when turned on, and nothing twice', async () => {
    const r = await admin.patch(`/api/lists/${listId}`, { autoRequest: true });
    expect(r.status).toBe(200);
    expect(r.data.list.autoRequest).toMatchObject({ enabled: true, paused: false });
    expect(posts().map((b) => b.mediaId)).toEqual([11524, 438631]);
    expect(mocks.state.seerrCalls.filter((c) => c.method === 'POST' && c.path === '/request').every((c) => c.apiUser === '1')).toBe(true);
    const p = await plan();
    expect(p.current).toMatchObject({ label: 'Thief', state: 'requested', byList: true });
    expect(p.next).toMatchObject([{ label: 'Dune', state: 'requested', byList: true }]);
    await run();
    expect(posts()).toHaveLength(2);
    const log = (await admin.get('/api/admin/janitor/log')).data.entries;
    expect(log.filter((e: any) => e.step === 'auto_request').map((e: any) => [e.label, e.stepLabel])).toEqual([
      ['Dune', 'Request from a watchlist'],
      ['Thief', 'Request from a watchlist'],
    ]);
  });

  it('requests the entry after the next one once the current movie is watched', async () => {
    expect((await admin.put(`/api/titles/${ids.thief}/watched`, { watched: true })).status).toBe(200);
    const r = await run();
    expect(r.stats).toMatchObject({ autoRequests: 1 });
    expect(posts().map((b) => b.mediaId)).toEqual([11524, 438631, 666277]);
    const p = await plan();
    expect([p.current.label, ...p.next.map((n: any) => n.label)]).toEqual(['Dune', 'Past Lives']);
  });

  it('only lets the owner see or change it', async () => {
    expect((await bob.get(`/api/lists/${listId}/auto-request`)).status).toBe(404);
    expect((await bob.post(`/api/lists/${listId}/auto-request/pause`, { delete: 'current_and_next' })).status).toBe(404);
    expect((await bob.patch(`/api/lists/${listId}`, { autoRequest: false })).status).toBe(404);
  });

  it('refuses to delete while the Janitor is paused', async () => {
    ctx.settings.update({ 'janitor.paused': true });
    const r = await admin.post(`/api/lists/${listId}/auto-request/pause`, { delete: 'next' });
    expect(r.status).toBe(409);
    expect(r.data.error.code).toBe('janitor_paused');
    expect((await admin.get(`/api/lists/${listId}`)).data.list.autoRequest.paused).toBe(false);
    ctx.settings.update({ 'janitor.paused': false });
  });

  it('pauses and deletes what comes next, keeping what someone else is watching', async () => {
    mocks.state.radarrMovies.push({ id: 8, title: 'Dune', tmdbId: 438631, hasFile: true, sizeOnDisk: 30 * GB }, { id: 9, title: 'Past Lives', tmdbId: 666277, hasFile: true, sizeOnDisk: 5 * GB });
    const r = await admin.post(`/api/lists/${listId}/auto-request/pause`, { delete: 'next' });
    expect(r.status).toBe(200);
    expect(r.data.result).toMatchObject({ deleted: [{ label: 'Past Lives' }], kept: [], freedBytes: 5 * GB });
    expect(r.data.autoRequest).toMatchObject({ enabled: true, paused: true });
    expect(mocks.state.radarrCalls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/movie/9?deleteFiles=true&addImportExclusion=false']);
    // Its request, then the title in Seerr (nobody else asked for it), so it can be requested again.
    const deletes = mocks.state.seerrCalls.filter((c) => c.method === 'DELETE').map((c) => c.path);
    expect(deletes).toHaveLength(2);
    expect(deletes[0]).toMatch(/^\/request\/\d+$/);
    expect(deletes[1]).toMatch(/^\/media\/\d+$/);
    expect(mocks.state.seerrMedia.has('movie:666277')).toBe(false);

    // Paused: nothing is requested, whatever the run finds.
    await run();
    expect(posts()).toHaveLength(3);

    // Bob is in the middle of Dune: deleting the current entry leaves it alone.
    const bobId = (ctx.db.prepare('SELECT id FROM users WHERE jellyfin_user_id = ?').get(BOB_JF) as { id: number }).id;
    ctx.db.prepare("INSERT INTO watch_history (user_id, title_id, state, percent, updated_at) VALUES (?, ?, 'in_progress', 40, ?)").run(bobId, ids.dune, new Date().toISOString());
    const kept = await admin.post(`/api/lists/${listId}/auto-request/pause`, { delete: 'current_and_next' });
    expect(kept.data.result).toMatchObject({ deleted: [], kept: [{ label: 'Dune', reason: 'bob has started watching it.' }] });
    ctx.db.prepare('DELETE FROM watch_history WHERE user_id = ?').run(bobId);

    const both = await admin.post(`/api/lists/${listId}/auto-request/pause`, { delete: 'current_and_next' });
    expect(both.data.result).toMatchObject({ deleted: [{ label: 'Dune' }], freedBytes: 30 * GB });
    expect(mocks.state.radarrMovies.map((m) => m.title)).toEqual(['Heat']);
    const log = (await admin.get('/api/admin/janitor/log')).data.entries.filter((e: any) => e.step === 'list_pause');
    expect(log.map((e: any) => [e.label, e.stepLabel, e.outcome])).toEqual([
      ['Dune', 'Watchlist paused', 'ok'],
      ['Past Lives', 'Watchlist paused', 'ok'],
    ]);
  });

  it('requests the current and next entries again on resume', async () => {
    await syncSeerr(ctx);
    const r = await admin.post(`/api/lists/${listId}/auto-request/resume`);
    expect(r.status).toBe(200);
    expect(r.data.autoRequest).toMatchObject({ paused: false, current: { label: 'Dune', state: 'requested' }, next: [{ label: 'Past Lives', state: 'requested' }] });
    expect(posts().map((b) => b.mediaId)).toEqual([11524, 438631, 666277, 438631, 666277]);
  });

  it('pauses without deleting anything', async () => {
    const before = mocks.state.seerrCalls.filter((c) => c.method === 'DELETE').length;
    const r = await admin.post(`/api/lists/${listId}/auto-request/pause`, { delete: 'none' });
    expect(r.data.result).toEqual({ deleted: [], kept: [], freedBytes: 0 });
    expect(mocks.state.seerrCalls.filter((c) => c.method === 'DELETE')).toHaveLength(before);
    await admin.patch(`/api/lists/${listId}`, { autoRequest: false });
    expect((await admin.get(`/api/lists/${listId}`)).data.list.autoRequest).toMatchObject({ enabled: false, paused: false });
  });

  describe('seasons', () => {
    let showList: number;
    beforeAll(async () => {
      showList = (await admin.post('/api/lists/local', { name: 'Severance, then movies' })).data.list.id;
      await add(showList, { tmdbId: 95396, mediaType: 'tv', title: 'Severance', year: 2022 });
      await add(showList, { tmdbId: 841, mediaType: 'movie', title: 'Dune', year: 1984 });
      await add(showList, { tmdbId: 603, mediaType: 'movie', title: 'The Matrix', year: 1999 });
      await settle(ctx);
      await syncMetadata(ctx);
      await syncJellyfin(ctx);
    });

    it('counts a whole show as its seasons and moves on once a season is nearly watched', async () => {
      // Season 1 is watched, season 2 is in Jellyfin and not started: the movie after it is requested.
      await admin.patch(`/api/lists/${showList}`, { autoRequest: true });
      let p = await plan(showList);
      expect(p.current).toMatchObject({ label: 'Severance · Season 2', season: 2, state: 'in_library', byList: false, left: 10, nearlyDone: false });
      expect(p.next).toMatchObject([{ label: 'Dune', state: 'requested', byList: true }]);
      expect(posts().at(-1)).toMatchObject({ mediaId: 841 });

      // 7 of 10 watched, 3 left: the next entry after Dune is requested too.
      mocks.state.sevEpisodes = [...Array.from({ length: 9 }, (_, i) => sevEpisode(1, i + 1, true)), ...Array.from({ length: 10 }, (_, i) => sevEpisode(2, i + 1, i < 7))];
      mocks.state.sevUserData = { Played: false, UnplayedItemCount: 3, PlayedPercentage: 84, LastPlayedDate: new Date().toISOString() };
      await syncJellyfin(ctx);
      await run();
      p = await plan(showList);
      expect(p.current).toMatchObject({ label: 'Severance · Season 2', left: 3, nearlyDone: true });
      expect(p.next.map((n: any) => n.label)).toEqual(['Dune', 'The Matrix']);
      expect(posts().at(-1)).toMatchObject({ mediaId: 603 });
    });

    it('takes the number of episodes left from the Janitor season rule', async () => {
      const rule = (await admin.post('/api/admin/janitor/templates/tv_season')).data.rule;
      await admin.put(`/api/admin/janitor/rules/${rule.id}`, { ...rule, enabled: true, nextSeason: { ...rule.nextSeason, episodesLeft: 2 } });
      await settle(ctx);
      const p = await plan(showList);
      expect(p).toMatchObject({ episodesLeft: 2, ruleName: 'Watched seasons', current: { left: 3, nearlyDone: false } });
      expect(p.next.map((n: any) => n.label)).toEqual(['Dune']);
    });

    it('never deletes what the list did not request', async () => {
      const r = await admin.post(`/api/lists/${showList}/auto-request/pause`, { delete: 'current_and_next' });
      expect(r.data.result.kept).toEqual([{ label: 'Severance · Season 2', reason: 'This list did not request it (or its request is gone).' }]);
      // Dune and The Matrix were requested by the list (not downloaded yet): only their requests go.
      expect(r.data.result.deleted.map((d: any) => [d.label, d.message])).toEqual([
        ['Dune', 'deleted the request in Seerr.'],
        ['The Matrix', 'deleted the request in Seerr.'],
      ]);
      expect(mocks.state.sonarrCalls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
    });

    it('leaves seasons a list requested to the list, not to the next-season option', async () => {
      mocks.state.seerrMedia.set('tv:95396', { id: 20, tmdbId: 95396, tvdbId: 371980, mediaType: 'tv', status: 4 });
      mocks.state.seerrRequests.push({ id: 900, status: 2, is4k: false, media: { id: 20, tmdbId: 95396, tvdbId: 371980, mediaType: 'tv', status: 4 }, requestedBy: { id: 1, displayName: 'Admin' }, seasons: [{ seasonNumber: 1 }] });
      mocks.state.sonarrSeasonMonitored[2] = false;
      await syncSeerr(ctx);
      const requestId = (ctx.db.prepare('SELECT id FROM requests WHERE seerr_request_id = 900').get() as { id: number }).id;
      const nextSeasonLog = async () => (await admin.get('/api/admin/janitor/log')).data.entries.filter((e: any) => e.step === 'next_season');
      // Season 1 is watched: the option would follow Alice into season 2, but a list made this request.
      ctx.db.prepare("INSERT INTO list_auto_requests (list_id, title_id, season, request_id, created_at) VALUES (?, ?, 1, ?, datetime('now'))").run(showList, titleId(95396), requestId);
      await run();
      expect(await nextSeasonLog()).toHaveLength(0);
      ctx.db.prepare('DELETE FROM list_auto_requests WHERE request_id = ?').run(requestId);
      await run();
      // Without the list, Alice (already into season 2) is caught up: season 2 joins her request.
      const [entry] = await nextSeasonLog();
      expect(entry).toMatchObject({ label: 'Severance · Season 2', outcome: 'ok' });
      expect(entry.message).toMatch(/the show has moved on: season 2 now counts as requested by Alice/);
    });
  });
});
