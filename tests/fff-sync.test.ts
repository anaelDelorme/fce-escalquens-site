import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { browserCollectCompetitionMatches, browserCollectCalendarFallback, browserCollectTeamMonths, fetchCompleteMatches, missingTeamMonthTargets } from '../scripts/fff-match-coverage.mjs';
import { readZenRowsQuota } from '../scripts/fff-zenrows-quota.mjs';
import { acceptsPartialImport, fetchPublicEpreuves, fetchZenRows, zenRowsBudget, zenRowsHttpError, mergeMatchPayloads, normalizeEpreuves, normalizeEpreuvesFal } from '../scripts/sync-matches.mjs';
import worker from '../src/worker';
import { TestDatabase } from './d1';

const date = '2026-11-15T14:00:00+01:00';
const match = {
  maNo: 100, date,
  recevant: { club: { clNo: 101544, nom: 'Escalquens' }, equipe: { id: '2026_101544_U15F_5', eqCod: 1 } },
  visiteur: { club: { clNo: 215, nom: 'Adversaire' } }
};
const collection = (rows: unknown[], total = rows.length) => ({ 'hydra:member': rows, 'hydra:totalItems': total });
const plateau = {
  epreuve: { epNo: 9833, caCod: 'U13', epNom: 'U13F Foot À 8' },
  equipes: [{ club: { clNo: 101544 }, eqNom: 'Escalquens Labege', eqCod: 1, caCod: 'U13' }],
  phNo: 12, poNo: 45609, joNo: 41646, siNo: 3, joDate: date
};

test('ZenRows : le quota disponible tient compte du compte et des limites de sa clé', async () => {
  const account = {credit_limit: 5000, usage_credits: 4980, plan: {name: 'Trial'}};
  const request = async (url: string, options: RequestInit) => {
    assert.equal(url, 'https://api.zenrows.com/v1/subscriptions/self/details');
    assert.equal(new Headers(options.headers).get('X-API-Key'), 'test');
    return Response.json(account);
  };
  assert.deepEqual(await readZenRowsQuota('test', request),
    {free: true, spendable: 20, coversSchedule: true});
  const capped = await readZenRowsQuota('test', async () => Response.json({
    ...account, usage_credits: 0, api_key: {caps: [{window: 'month', credits: 1000, remaining_credits: 5}]}
  }));
  assert.deepEqual(capped, {free: true, spendable: 5, coversSchedule: false});
  await assert.rejects(readZenRowsQuota('test', async () => new Response(null, {status: 402})), /HTTP 402/);
});

test('ZenRows : le diagnostic expose le code du fournisseur sans publier le corps de la réponse', () => {
  assert.equal(zenRowsHttpError(402, '{"code":"AUTH004","detail":"apikey=secret"}'), 'HTTP 402 (AUTH004)');
  assert.equal(zenRowsHttpError(402, '{"code":"AUTH010","detail":"Option proxy_country requires an upgrade: apikey=secret"}'),
    'HTTP 402 (AUTH010) — option ZenRows hors forfait (proxy_country)');
  assert.equal(zenRowsHttpError(402, '{"code":"apikey=secret"}'), 'HTTP 402');
  assert.equal(zenRowsHttpError(502, '<p>apikey=secret</p>'), 'HTTP 502');
});

test('FFF : un calendrier public peut fournir un score lorsque l’API directe est indisponible', async () => {
  const score = {...match, joue: true, recevant: {...match.recevant, buts: 0}, visiteur: {...match.visiteur, buts: 2}};
  const request = async (href: string) => {
    const url = new URL(href);
    assert.equal(url.host, 'epreuves.fff.fr');
    const state = url.pathname.endsWith('/club') ? {} : {
      'analog_GET|/api/data/matches?idEquipe=2026_101544_U15F_5': {status: 200, body: collection([score])}
    };
    return new Response(`<script id="ng-state">${JSON.stringify(state)}</script>`);
  };
  const result = await fetchPublicEpreuves(2026, request);
  const [row] = normalizeEpreuves(result.matches['hydra:member']);
  assert.deepEqual([row.status, row.home_score, row.away_score], ['finished', 0, 2]);
  assert.equal(result.matchMonths, 0);
});

test('ZenRows : aucun appel sans budget et plafond commun aux appels concurrents', async () => {
  let calls = 0;
  const request = async () => {
    calls++;
    return new Response(null, {status: 200});
  };
  for (const value of [undefined, '0', '31', '2.5']) {
    const budget = zenRowsBudget(value, request);
    await assert.rejects(budget.request('https://api.zenrows.com/v1/'), /Budget ZenRows/);
  }
  assert.equal(calls, 0);
  const budget = zenRowsBudget('2', request);
  const outcomes = await Promise.allSettled(Array.from({length: 4}, () => budget.request('https://api.zenrows.com/v1/')));
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 2);
  assert.equal(calls, 2);
  const limitedByCredits = zenRowsBudget('30', request, 1);
  assert.equal(limitedByCredits.limit, 1);
  await limitedByCredits.request('https://api.zenrows.com/v1/');
  await assert.rejects(limitedByCredits.request('https://api.zenrows.com/v1/'), /Budget ZenRows/);
  assert.equal(zenRowsBudget('1', request, 0).available(), false);
  const refused = zenRowsBudget('2', async () => new Response(null, {status: 429}));
  await refused.request('https://api.zenrows.com/v1/');
  assert.equal(refused.available(), false);
});

test('FFF : pagination intégrale, refus HTTP et pages tronquées', async () => {
  const endpoint = 'https://epreuves.fff.fr/api/data/matches?clNo=101544';
  const complete = await fetchCompleteMatches(endpoint, async url =>
    Response.json(collection([new URL(url).searchParams.has('page') ? { maNo: 101 } : match], 2)));
  assert.deepEqual(complete['hydra:member'].map(row => row.maNo), [100, 101]);
  await assert.rejects(fetchCompleteMatches(endpoint, async () => Response.json(collection([match], 2))), /sans nouveaux identifiants/);
  await assert.rejects(fetchCompleteMatches(endpoint, async () => new Response('', { status: 403 })), /HTTP 403/);
});

test('FFF : le calendrier U15F donne des matchs à importer malgré les refus mensuels', async t => {
  const calendarUrl = '/competition/club/550350-f-c-escalquens/equipe/2026_101544_U15F_5/resultat-calendrier';
  const evaluate = new Function('document', 'location', 'fetch', 'state', `
    return (${browserCollectCalendarFallback.toString()})(state, 2026, '101544', true);
  `);
  const request = t.mock.fn(async url => {
    assert.equal(url, calendarUrl);
    const state = [{
      'analog_GET|/api/data/matches?eqId=2026_101544_U15F_5': { status: 200, body: collection([match]) },
      'analog_GET|/api/data/matches?idEquipe=2026_101544_U15F_5&dateDebut=2026-11-01&dateFin=2026-11-30': { status: 200, body: collection([match]) }
    }];
    return new Response(`<script id="ng-state">${JSON.stringify(state)}</script>`);
  });
  const result = await evaluate({ querySelectorAll: () => [] }, { pathname: '/competition/club/550350-f-c-escalquens/club' }, request, []);
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(result.results[0].coverage[0], {
    window: undefined, rows: 1, total: 1, next: false, filters: ['eqId'],
    first: '2026-11-15', last: '2026-11-15', count: 1, weekendMatches: undefined
  });
  assert.deepEqual(result.results[0].coverage[1].window, { starts_on: '2026-11-01', ends_before: '2026-11-30', ids: ['100'] });
  const [row] = normalizeEpreuves(result.collections.flatMap(payload => payload['hydra:member']));
  assert.equal(row.source_id, '100');
  assert.equal(row.team_fff_id, '2026_101544_U15F_5');
});

test('FFF : une session principale sans calendriers déclenche une collecte isolée', async t => {
  const originalKey = process.env.ZENROWS_API_KEY;
  process.env.ZENROWS_API_KEY = 'local-test';
  const originalBudget = process.env.FCE_ZENROWS_MAX_REQUESTS;
  process.env.FCE_ZENROWS_MAX_REQUESTS = '2';
  t.after(() => {
    if (originalKey === undefined) delete process.env.ZENROWS_API_KEY;
    else process.env.ZENROWS_API_KEY = originalKey;
    if (originalBudget === undefined) delete process.env.FCE_ZENROWS_MAX_REQUESTS;
    else process.env.FCE_ZENROWS_MAX_REQUESTS = originalBudget;
  });
  const script = (id: string, status: number, body: unknown) =>
    `<script id="${id}">${JSON.stringify({ status, body })}</script>`;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    const instructions = JSON.parse(url.searchParams.get('js_instructions')!);
    const ready = instructions[3].wait_for;
    calls.push(ready);
    assert.doesNotThrow(() => new Function(instructions[2].evaluate));
    if (ready.includes('sync-done')) {
      return new Response(Array.from({ length: 12 }, (_, i) =>
        script('fce-matches-' + i, 403, {}) + script('fce-fal-' + i, 200, { sites: [] })
      ).join(''));
    }
    return new Response(script('fce-calendar-fallback', 200, {
      collections: [collection([match])],
      results: [{ id: '2026_101544_U15F_5', status: 200, collections: 1 }]
    }));
  });
  const result = await fetchZenRows({ matches: [], fal: [], seasonYear: 2026 });
  assert.deepEqual(calls, ['html[data-fce-sync-done="1"]', 'html[data-fce-calendars-done="1"]']);
  assert.equal(result.matchMonths, 0);
  assert.equal(result.falMonths, 12);
  assert.equal(result.monthlyMatches['hydra:totalItems'], 0);
  assert.deepEqual(normalizeEpreuves(result.matches['hydra:member']).map(row => row.source_id), ['100']);
});

test('FFF : l’épreuve 9833 garde son identifiant FAL et corrige sa catégorie', () => {
  const [row] = normalizeEpreuvesFal({ sitesWithoutDate: [plateau] },
    [{ payload: { site_key: '9833:41646:3', api_payloads: [] } }]);
  assert.equal(row.category, 'U13F');
  assert.equal(row.team_fff_id, 'FAL:9833:U13:1');
  assert.equal(row.starts_at, date);
  assert.equal(row.time_confirmed, false);
  assert.equal(row.plateau_games, undefined);
  assert.match(row.source_url, /poule\/45609\/journee\/41646\/site\/3/);
});

test('D1 : import partiel sans suppression, puis retrait des seuls matchs FFF absents du calendrier complet', async t => {
  const DB = new TestDatabase();
  t.after(() => DB.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    await DB.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  await DB.exec(`
    INSERT INTO teams(slug,name,category,group_name,gender) VALUES ('u13f-test','U12F-U13F (2014-2015)','Football','Féminines','female');
    INSERT INTO teams(slug,name,category,group_name,gender) VALUES ('u15f-test','U14F-U15F','Football','Féminines','female');
    INSERT INTO team_competitions(team_id,season_id,name,fff_team_id)
    SELECT id,1,'U18F n°2','2026_101544_U18F_12' FROM teams WHERE slug='fff-equipes-a-affecter';
    INSERT INTO matches(source,source_id,season_id,starts_at,home_team,away_team,status,home_score,away_score,manually_created,event_type)
    VALUES ('fff','201',1,'2026-11-14','Escalquens','Pyrénées','scheduled',NULL,NULL,0,'match'),
           ('fff','202',1,'2026-11-15','Escalquens','Roques','finished',0,0,0,'match'),
           ('fff','203',1,'2026-11-15','Escalquens','Manuel','scheduled',NULL,NULL,1,'match'),
           ('district_fal','ancien',1,'2026-11-15','Escalquens','Plateau','scheduled',NULL,NULL,0,'plateau'),
           ('fff','204',1,'2026-11-15','Escalquens','Équipe non couverte','scheduled',NULL,NULL,0,'match');
    UPDATE matches SET competition_team_id=(SELECT id FROM team_competitions WHERE fff_team_id='2026_101544_U18F_12')
    WHERE source='fff' AND source_id IN ('201','202','203');
  `);
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: { delete: async () => true } } });
  t.after(() => Reflect.deleteProperty(globalThis, 'caches'));
  const env = { DB, FCE_SYNC_TOKEN: 'test-sync' } as any;
  const ctx = { waitUntil() {} } as any;
  const [row] = normalizeEpreuves([match]);
  const [fal] = normalizeEpreuvesFal({ sites: [plateau] });
  const u18 = { ...row, source_id: '200', team_fff_id: '2026_101544_U18F_12', category: 'U18F',
    official_team: { ...row.official_team, category_code: 'U18F', team_number: '2' } };
  const snapshot = { starts_on: '2026-07-01', ends_before: '2027-07-01', ids: ['100', '200'] };
  const ingest = async (rows: unknown[], status: string, final = true, coverage: object = snapshot) => {
    const response = await worker.fetch(new Request('https://test.example/internal/sync/matches', {
      method: 'POST', headers: { authorization: 'Bearer test-sync', 'content-type': 'application/json' },
      body: JSON.stringify({ rows, sources: [{ source: 'fff', status }], batch: { final, match_snapshot: coverage } })
    }), env, ctx);
    const data = await response.json() as any;
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const score = { source_game_id: '1', home_team: 'Escalquens', away_team: 'Adversaire', home_score: 0, away_score: 2, status: 'finished' };
  const result = await ingest([row, { ...fal, plateau_games: [score] }], 'error');
  assert.equal(result.status, 'partial');
  assert.equal(result.removed_stale_matches, 0);
  assert.equal((await ingest([{ ...fal, plateau_games: [] }], 'ok', false)).removed_stale_matches, 0);
  const teamCoverage = {
    ...snapshot, ids: [], seen_ids: ['100', '200'],
    team_windows: [{ team_fff_id: u18.team_fff_id, starts_on: '2026-11-01', ends_before: '2026-11-30', ids: ['200'] }]
  };
  assert.equal((await ingest([], 'error', true, teamCoverage)).removed_stale_matches, 0);
  assert.equal((await ingest([u18], 'error', false, teamCoverage)).removed_stale_matches, 0);
  const reconciled = await ingest([], 'error', true, teamCoverage);
  assert.equal(reconciled.status, 'partial');
  assert.equal(reconciled.removed_stale_matches, 1);
  assert.equal((await ingest([], 'error', true, teamCoverage)).removed_stale_matches, 0);
  assert.deepEqual(DB.db.prepare('SELECT source_id FROM matches ORDER BY source_id').all().map(item => item.source_id),
    ['100', '200', '202', '203', '204', '9833:12:41646:3', 'ancien']);
  assert.equal(DB.db.prepare(`SELECT t.slug FROM matches m JOIN teams t ON t.id=m.team_id WHERE m.source_id='9833:12:41646:3'`).get()?.slug, 'u13f-test');
  assert.equal(DB.db.prepare(`SELECT t.slug FROM matches m JOIN teams t ON t.id=m.team_id WHERE m.source_id='100'`).get()?.slug, 'u15f-test');
  assert.equal(DB.db.prepare('SELECT home_score FROM plateau_games').get()?.home_score, 0);
  await ingest([
    {...row, source_id: '205', team_fff_id: '2026_101544_U15F_11', starts_at: '2027-05-29T14:30:00+02:00'},
    {...row, source_id: '206', team_fff_id: '', starts_at: '2027-05-22T14:30:00+02:00'}
  ], 'error', false);
  const spring = DB.db.prepare(`SELECT t.slug FROM matches m JOIN teams t ON t.id=m.team_id
    WHERE m.source_id IN ('205','206') ORDER BY m.source_id`).all();
  assert.deepEqual(spring.map(row => row.slug), ['u15f-test', 'u15f-test']);

  const pool = {...u18, competition: 'Féminines U18 à 8 CA Tlse 31 · POULE UNIQUE',
    starts_at: '2026-11-29T13:00:00+01:00', away_team: 'Cazères US', source_id: '301'};
  const otherCup = {...pool, source_id: '303', competition: 'Coupe U18F'};
  await ingest([pool, {...pool, source_id: '302'}, otherCup], 'error', false);
  const poolCoverage = {...snapshot, ids: [], seen_ids: ['301', '302'],
    team_windows: [{team_fff_id: pool.team_fff_id, competition: pool.competition,
      starts_on: '2026-11-23', ends_before: '2026-11-30', ids: ['301']}]};
  assert.equal((await ingest([], 'error', true, poolCoverage)).removed_stale_matches, 1);
  assert.deepEqual(DB.db.prepare("SELECT source_id FROM matches WHERE source_id >= '301' AND source_id <= '303' ORDER BY source_id")
    .all().map(row => row.source_id), ['301', '303']);

  const standing = {source: 'fff', team_fff_id: '2026_101544_U15F_5', team_name: 'Escalquens', position: 1};
  const standingsImport = async (rows: object[]) => worker.fetch(new Request('https://test.example/internal/sync/standings', {
    method: 'POST', headers: {authorization: 'Bearer test-sync'}, body: JSON.stringify({rows})
  }), env, ctx);
  const territory = {...standing, phase_id: '455739-u15-territoire-f:1:6', points: 10};
  const regional = {...standing, phase_id: '461480-u15-fem-r1:1:3', points: 0};
  assert.equal((await standingsImport([territory])).status, 200);
  assert.equal((await standingsImport([regional])).status, 200);
  assert.equal((await standingsImport([{...regional, points: 3}])).status, 200);
  assert.deepEqual(DB.db.prepare('SELECT points FROM standings ORDER BY phase_id').all().map(row => row.points), [10, 3]);
  await ingest([{...row, source_id: '401', status: 'finished', home_score: 0, away_score: 2}], 'error', false);
  await ingest([{...row, source_id: '401', status: 'scheduled', home_score: null, away_score: null}], 'error', false);
  const savedScore = DB.db.prepare("SELECT status,home_score,away_score FROM matches WHERE source_id='401'").get();
  assert.deepEqual(Object.values(savedScore!), ['finished', 0, 2]);

  await ingest([{...row, source_id: '402', competition: 'U15 Territoire F · POULE F', venue: 'Stade municipal'}], 'error', false);
  await ingest([{...row, source_id: '402', team_fff_id: '', category: '', competition: 'U15',
    status: 'finished', home_score: 2, away_score: 0, raw_json: {dofa: {ma_no: 402}}}], 'error', false);
  const updated = DB.db.prepare(`SELECT m.category, m.competition, m.venue, m.home_score, m.away_score, t.fff_team_id
    FROM matches m JOIN team_competitions t ON t.id=m.competition_team_id WHERE m.source_id='402'`).get();
  assert.deepEqual(Object.values(updated!), ['U15F', 'U15 Territoire F · POULE F', 'Stade municipal', 2, 0, row.team_fff_id]);
});

test('FFF : la préproduction accepte uniquement les imports de secours effectivement terminés', () => {
  const state = { enabled: true, hasMatches: true, failures: [{ source: 'fff', error: 'matchs : 0/12 mois valides, 62 matchs exploitables ; plateaux : 0/12 mois valides' }], accepted: 62, expected: 62 };
  assert.equal(acceptsPartialImport(state), true);
  assert.equal(acceptsPartialImport({ ...state, enabled: false }), false);
  assert.equal(acceptsPartialImport({ ...state, hasMatches: false }), false);
  assert.equal(acceptsPartialImport({ ...state, accepted: 61 }), false);
  assert.equal(acceptsPartialImport({ ...state, failures: [...state.failures, { source: 'standings' }] }), false);
});

test('FFF : le calendrier U15F inclut mai et rejette les matchs hors équipe ou hors mois', async () => {
  const team = '2026_101544_U15F_5';
  const makeTarget = (month: string) => ({team, month, url: 'https://epreuves.fff.fr/api/data/matches?idEquipe=' + team + '&dateDebut=' + month + '-01'});
  const evaluate = new Function('document', 'fetch', 'targets', `
    return (${browserCollectTeamMonths.toString()})(targets,${fetchCompleteMatches.toString()});
  `);
  const document = {querySelector: () => ({textContent: JSON.stringify({VLJAXE: 'test'})})};
  const request = async (url: string, options: RequestInit) => {
    assert.equal(new Headers(options.headers).get('X-Competition'), 'test');
    return Response.json(collection([{...match, date: '2027-05-31T14:00:00+02:00'}]));
  };
  const results = await evaluate(document, request, [makeTarget('2027-05'), makeTarget('2027-04')]);
  assert.equal(results.find(result => result.month === '2027-05').payload['hydra:totalItems'], 1);
  assert.equal(results.find(result => result.month === '2027-04').error, 'réponse non vérifiée');
});

test('FFF : une collection mensuelle vide et un refus restent sans couverture', async () => {
  const team = '2026_101544_U15F_5';
  const targets = ['2026-11', '2027-03', '2027-05'].map(month => ({
    team, month, url: 'https://epreuves.fff.fr/api/data/matches?idEquipe=' + team + '&dateDebut=' + month + '-01'
  }));
  const evaluate = new Function('document', 'fetch', 'targets', `
    return (${browserCollectTeamMonths.toString()})(targets,${fetchCompleteMatches.toString()});
  `);
  const document = {querySelector: () => ({textContent: JSON.stringify({VLJAXE: 'test'})})};
  const request = async (url: string) => {
    const month = new URL(url).searchParams.get('dateDebut')?.slice(0, 7);
    if (month === '2027-05') return new Response('', {status: 403});
    return Response.json(collection(month === '2026-11' ? [match] : []));
  };
  const results = await evaluate(document, request, targets);
  assert.equal(results.find(result => result.month === '2026-11').payload['hydra:totalItems'], 1);
  assert.deepEqual(results.find(result => result.month === '2027-03'), {team, month: '2027-03', error: 'collection FFF vide'});
  assert.deepEqual(results.find(result => result.month === '2027-05'), {team, month: '2027-05', error: 'Pagination FFF HTTP 403'});
});

test('FFF : planifie les mois manquants pour toutes les équipes de la saison', () => {
  const u15 = '2026_101544_U15F_5';
  const senior = '2026_101544_SEM_1';
  const periods = [
    {start: new Date('2027-04-01'), end: new Date('2027-04-30T23:59:59Z')},
    {start: new Date('2027-05-01'), end: new Date('2027-05-31T23:59:59Z')}
  ];
  const covered = [{id: u15, coverage: [{window: {starts_on: '2027-04-01', ends_before: '2027-04-30'}}]}];
  const targets = missingTeamMonthTargets([u15, senior, senior, '2025_101544_SEM_1', '2026_101545_SEM_1'], periods, covered, 2026, '101544');
  assert.deepEqual(targets.map(({team, month}) => [team, month]), [[senior, '2027-04'], [senior, '2027-05'], [u15, '2027-05']]);
  assert.equal(new URL(targets.at(-1)!.url).searchParams.get('dateFin'), '2027-05-31T23:59:59.000Z');
});

test('FFF : les calendriers de poule complètent les calendriers club avec les seuls matchs d’Escalquens', async () => {
  const played = {...match, maNo: 102, joue: true,
    recevant: {...match.recevant, buts: 0}, visiteur: {...match.visiteur, buts: 2}};
  const otherClub = {...match, maNo: 999, recevant: {club: {clNo: 23}}};
  const evaluate = new Function('document', 'fetch', 'known', `
    return (${browserCollectCompetitionMatches.toString()})('101544', known);
  `);
  const response = (rows: unknown[]) => new Response(
    `<script id="ng-state">${JSON.stringify({
      'analog_GET|/api/data/matches?phase=1': {status: 200, body: collection(rows)}
    })}</script>`
  );
  const requests: string[] = [];
  const result = await evaluate({
    querySelectorAll: () => [{getAttribute: () => '/competition/engagement/10-u15/phase/1/2/classement'}],
    querySelector: () => ({textContent: '"/competition/engagement/20-u18/phase/1/3/accueil"'})
  }, async (path: string) => {
    requests.push(path);
    if (path.includes('/10-u15/')) return response([played, otherClub]);
    if (path.includes('/20-u18/')) return response([{...match, maNo: 103}]);
    return new Response('', {status: 403});
  }, [
    '/competition/engagement/10-u15/phase/1/2/classement',
    '/competition/engagement/30-seniors/phase/1/5/classement'
  ]);
  assert.ok(requests.every(path => path.endsWith('/resultats-et-calendrier')));
  assert.equal(result.targeted, 3);
  assert.equal(result.answered, 2);
  const merged = mergeMatchPayloads([collection([match]), ...result.collections,
    collection([{...played, joue: '0', terrain: {nom: 'Stade'}}])]);
  const rows = normalizeEpreuves(merged['hydra:member']);
  assert.deepEqual(rows.map(row => row.source_id).sort(), ['100', '102', '103']);
  const finalScore = rows.find(row => row.source_id === '102');
  assert.deepEqual([finalScore?.status, finalScore?.home_score, finalScore?.away_score], ['finished', 0, 2]);
});

test('FFF : le classement d’une poule reste disponible lorsque celui d’une autre poule échoue', async () => {
  const { Window } = await import('happy-dom');
  const { browserCollectStandings } = await import('../scripts/standings-integrated.mjs');
  const origin = 'https://epreuves.fff.fr';
  const window = new Window({url: origin + '/competition/club/550350-f-c-escalquens/club'});
  try {
    const paths = ['/competition/engagement/10-u15/phase/1/2/classement',
      '/competition/engagement/20-u18/phase/1/3/classement'];
    window.document.body.innerHTML = paths.map(path => `<a href="${path}">Compétition</a>`).join('');
    const standings = `<table><thead><tr><th>Pos</th><th>Équipe</th><th>Pts</th><th>J</th></tr></thead>
      <tbody><tr><td>1</td><td><a href="/equipe/2026_101544_U15F_5">FC Escalquens</a></td><td>9</td><td>3</td></tr>
      <tr><td>2</td><td>Adversaire</td><td>3</td><td>3</td></tr></tbody></table>`;
    const evaluate = new Function('document', 'location', 'DOMParser', 'fetch', 'paths', `
      return (${browserCollectStandings.toString()})([], '101544', '550350', 2026, paths);
    `);
    await evaluate(window.document, window.location, window.DOMParser, async (url: string) => {
      if (url === window.location.href) return new Response(window.document.documentElement.outerHTML);
      if (url.endsWith(paths[0])) return new Response(standings);
      return new Response('', {status: 503});
    }, paths);
    const read = (id: string) => JSON.parse(window.document.getElementById(id)?.textContent || '{}').body;
    assert.deepEqual(read('fce-standings').map((row: {points: number}) => row.points), [9, 3]);
    const meta = read('fce-standings-meta');
    assert.equal(meta.detected, 2);
    assert.equal(meta.parsed, 1);
    assert.ok(meta.results.some((row: {status: number}) => row.status === 503));
  } finally {
    await window.close();
  }
});
