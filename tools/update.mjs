// Adds new MSU Moorhead games to data.json from the box scores on msumdragons.com.
// Run by .github/workflows/site.yml. It loads index.html's own code (the same import the Admin tab
// uses), so a game added here is exactly what Admin would add from the saved box score page.
//
// Environment:
//   WOWY_PASS   the site passcode (a GitHub secret; never written anywhere)
//   CHECK_ONLY  "true": re-read the newest game already in the data, compare it with its box
//               score and with the rows on the site, and save nothing
//   MSUM_BASE   site to read from (default https://www.msumdragons.com; tests point it elsewhere)
//   TODAY       YYYY-MM-DD override for tests (default: today in Moorhead)
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASE = (process.env.MSUM_BASE || 'https://www.msumdragons.com').replace(/\/$/, '');
const SPORT = '/sports/mens-basketball';
const PASS = process.env.WOWY_PASS || '';
const CHECK_ONLY = /^(true|1|yes)$/i.test(process.env.CHECK_ONLY || '');
const TODAY = process.env.TODAY || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
const REPO = process.env.GITHUB_REPOSITORY ? `https://github.com/${process.env.GITHUB_REPOSITORY}` : 'local';
const UA = `MSUM-WOWY-updater/1.0 (+${REPO})`;

const lines = [];
const say = (s = '') => { console.log(s); lines.push(s); };
const problems = [];
const problem = (s) => { problems.push(s); say(`**Problem:** ${s}`); };
function finish(code) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  process.exit(code);
}

// ---- the page's own code ----------------------------------------------------------------
function loadCore() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const a = html.indexOf('<script>'), b = html.lastIndexOf('</script>');
  if (a < 0 || b < a) throw new Error('index.html has no inline script');
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const noop = () => {};
  const ctx = {
    console, TextEncoder, TextDecoder, crypto: globalThis.crypto, btoa, atob, setTimeout, clearTimeout,
    setInterval, clearInterval, requestAnimationFrame: (f) => setTimeout(f, 0),
    document: dom.window.document, DOMParser: dom.window.DOMParser,
    navigator: { userAgent: 'node' }, location: { search: '', hash: '', href: '' },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    addEventListener: noop, removeEventListener: noop, matchMedia: () => ({ matches: false, addEventListener: noop }),
    fetch: () => Promise.reject(new Error('no fetch inside the page code')),
    __WOWY_NO_START: true,
  };
  ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(html.slice(a + 8, b), ctx, { filename: 'index.html' });
  if (!ctx.__wowyCore) throw new Error('this index.html has no update hook (__wowyCore); upload the index.html that came with this tool');
  return ctx.__wowyCore;
}

// ---- reading msumdragons.com -------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html' }, redirect: 'follow' });
      if (r.ok) return await r.text();
      last = `answered ${r.status}`;
      if (r.status === 403 || r.status === 429) break;
    } catch (e) { last = e.message; }
    await sleep(4000 * (i + 1));
  }
  throw new Error(`${url} ${last}${/40[13]|429/.test(last) ? ' - the site may be refusing requests from GitHub\'s servers' : ''}`);
}

const norm = (s) => String(s).toLowerCase().replace(/[.'’,]/g, '').replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim();
const txt = (c) => (c ? c.textContent.replace(/\s+/g, ' ').trim() : '');

// Box score tables from the page: [{ team, points, players: [{ name, gs, fgm, ... }] }] in page order (away, home)
function readBox(C, html) {
  const doc = new JSDOM(html).window.document;
  return [...doc.querySelectorAll('table')].filter((t) => /\s\d+$/.test(txt(t.querySelector('caption'))) && t.rows.length && /player/i.test(txt(t.rows[0])))
    .map((t) => {
      const cap = txt(t.querySelector('caption'));
      const h = [...t.rows[0].cells].map((c) => txt(c).toUpperCase());
      const col = (n) => h.indexOf(n);
      const pair = (s) => (s || '0-0').split('-').map((x) => +x || 0);
      const players = [...t.rows].slice(1).map((r) => [...r.cells].map(txt)).filter((c) => c[col('PLAYER')] && !/^(TM\s+)?TEAM$|^TOTALS$/i.test(c[col('PLAYER')].replace(/^\S+\s+(?=TEAM)/i, '')))
        .map((c) => {
          const [fgm, fga] = pair(c[col('FG')]), [tpm, tpa] = pair(c[col('3PT')]), [ftm, fta] = pair(c[col('FT')]), [orb, drb] = pair(c[col('ORB-DRB')]);
          return { name: C.scName(c[col('PLAYER')].replace(/^\d+\s+/, '')), gs: c[col('GS')] === '*', fgm, fga, tpm, tpa, ftm, fta, orb, drb,
            pf: +c[col('PF')] || 0, ast: +c[col('A')] || 0, to: +c[col('TO')] || 0, blk: +c[col('BLK')] || 0, stl: +c[col('STL')] || 0, pts: +c[col('PTS')] || 0 };
        });
      return { team: cap.replace(/\s+\d+$/, ''), points: +/(\d+)$/.exec(cap)[1], players };
    });
}

// Each player's counting stats from the rows of one session (our side is "White Team" in game imports)
function tally(rows, sid) {
  const by = {};
  for (const [team, player, tags, , , , , s] of rows) {
    if (s !== sid || team !== 'White Team' || !player || player === 'Team') continue;
    const t = (by[norm(player)] ||= { fgm: 0, fga: 0, tpm: 0, tpa: 0, ftm: 0, fta: 0, orb: 0, drb: 0, ast: 0, to: 0, stl: 0, blk: 0, pf: 0, pts: 0 });
    const m = /^(ATR|MIDRANGE|3 POINT) (MAKE|MISS)/.exec(tags);
    if (m) { t.fga++; if (m[1] === '3 POINT') t.tpa++; if (m[2] === 'MAKE') { t.fgm++; if (m[1] === '3 POINT') t.tpm++; t.pts += m[1] === '3 POINT' ? 3 : 2; } }
    if (tags === 'Free Throw Make') { t.fta++; t.ftm++; t.pts++; }
    if (tags === 'Free Throw Miss') t.fta++;
    if (tags === 'Assist') t.ast++;
    if (tags === 'Steal') t.stl++;
    if (tags === 'Block') t.blk++;
    if (tags === 'Defensive Rebound') t.drb++;
    if (tags === 'Offensive Rebound') t.orb++;
    if (/Turnover/.test(tags)) t.to++;
    if (/Foul/.test(tags)) t.pf++;
  }
  return by;
}

// Compares an imported game with its box score. Returns a list of differences (empty = matches).
function compare(C, st, html, roster) {
  const box = readBox(C, html);
  if (box.length !== 2) return ['could not find both box score tables on the page'];
  const ro = new Set(roster.map(norm));
  const hits = box.map((b) => b.players.filter((p) => ro.has(norm(p.name))).length);
  const ours = hits[0] >= hits[1] ? 0 : 1;
  const diffs = [];
  const sc = st.pbp.info.score;
  if (sc.ours !== box[ours].points || sc.theirs !== box[1 - ours].points)
    diffs.push(`score from the play-by-play ${sc.ours}-${sc.theirs}, box score ${box[ours].points}-${box[1 - ours].points}`);
  const got = tally(C.Eo(st.trial).rows, st.sid);
  const zero = { fgm: 0, fga: 0, tpm: 0, tpa: 0, ftm: 0, fta: 0, orb: 0, drb: 0, ast: 0, to: 0, stl: 0, blk: 0, pf: 0, pts: 0 };
  for (const p of box[ours].players) {
    const g = got[norm(p.name)] || zero;
    const d = Object.keys(zero).filter((k) => g[k] !== p[k]).map((k) => `${k} ${g[k]} vs ${p[k]}`);
    if (d.length) diffs.push(`${p.name}: ${d.join(', ')}`);
  }
  return diffs;
}

// ---- main --------------------------------------------------------------------------------
async function main() {
  const C = loadCore();
  const file = JSON.parse(fs.readFileSync(path.join(ROOT, 'data.json'), 'utf8'));
  if (file.enc && !PASS) throw new Error('the WOWY_PASS secret is not set (Settings > Secrets and variables > Actions)');
  let plain;
  try { plain = file.enc ? await C.Sn(file, PASS) : file; } catch { throw new Error('data.json would not open with the WOWY_PASS secret - check that the secret matches the site passcode'); }
  let ds = C.No(plain);
  const season = ds.meta.season || '2026-27';
  const roster = ds.config.roster || [];

  const sched = await get(`${BASE}${SPORT}/schedule/${season}`);
  const re = new RegExp(`${SPORT}/stats/${season}/([a-z0-9-]+)/boxscore/(\\d+)`, 'g');
  const games = [...new Map([...sched.matchAll(re)].map((m) => [m[2], { slug: m[1], id: +m[2] }])).values()]
    .filter((g) => !/(^|-)exh(ibition)?(-|$)/.test(g.slug))
    .sort((a, b) => a.id - b.id);
  const done = new Set((ds.meta.batches || []).map((b) => (/box score (\d+)/i.exec(b.label || '') || [])[1]).filter(Boolean).map(Number));
  say(`### MSUM games on ${TODAY}`);
  say(`${games.length} box scores on the schedule page, ${ds.meta.sessions.length} sessions in data.json.`);

  if (CHECK_ONLY) {
    const g = games.filter((x) => done.has(x.id)).pop();
    if (!g) { problem('no game in the data matches a box score on the schedule page'); return; }
    const html = await get(`${BASE}${SPORT}/stats/${season}/${g.slug}/boxscore/${g.id}`);
    const h = C.scHtml(html);
    if (!h) { problem(`box score ${g.id}: no play-by-play found on the page`); return; }
    const empty = C.No({ meta: { ...C.Eo(ds).meta, sessions: [], batches: [], edits: [] }, config: C.Eo(ds).config, rows: [] });
    const res = C.Es(empty, 'check', h.grid, { ...C.scOpts(h.html, roster), type: 'game' });
    if (res.problems) { problem(`box score ${g.id}: ${res.problems.join(' ')}`); return; }
    const diffs = compare(C, res.stage, html, roster);
    const sid = ds.meta.sessions.findIndex((s) => s.date === h.html.date && s.kind === 'game');
    const strip = (rows, s) => rows.filter((r) => r[7] === s).map((r) => JSON.stringify([r[0], r[1], r[2], r[3], r[4], r[6]]));
    const a = strip(C.Eo(ds).rows, sid), b = strip(C.Eo(res.stage.trial).rows, 0);
    const same = a.length === b.length && a.every((x, i) => x === b[i]);
    say(`Test read of ${res.stage.label} (${h.html.date}, box score ${g.id}): ${res.stage.added} rows, ${res.stage.pbp.info.score.ours}-${res.stage.pbp.info.score.theirs}.`);
    say(diffs.length ? '' : 'Matches the box score: final score and every player\'s counting stats.');
    for (const d of diffs) problem(`box score ${g.id}: ${d}`);
    say(same ? 'Same rows as the game already on the site.' : `Rows differ from the game on the site (${a.length} on the site, ${b.length} read now).`);
    return;
  }

  let added = 0;
  for (const g of games.filter((x) => !done.has(x.id))) {
    let html;
    try { html = await get(`${BASE}${SPORT}/stats/${season}/${g.slug}/boxscore/${g.id}`); } catch (e) { problem(e.message); continue; }
    await sleep(1500);
    const h = C.scHtml(html);
    if (!h) { say(`Box score ${g.id} (${g.slug}): no play-by-play on the page yet, skipped.`); continue; }
    const date = h.html.date;
    if (!date || date >= TODAY) { say(`Box score ${g.id} (${g.slug}, ${date || 'no date'}): played today or later, it goes in tomorrow.`); continue; }
    if (ds.meta.sessions.some((s) => s.kind === 'game' && s.date === date)) { say(`Box score ${g.id}: a game on ${date} is already in the data, skipped.`); continue; }
    const name = `msumdragons.com box score ${g.id} (${date}).html`;
    const res = C.Es(ds, name, h.grid, { ...C.scOpts(h.html, roster), type: 'game' });
    if (res.problems) { problem(`box score ${g.id}: ${res.problems.join(' ')}`); continue; }
    const st = res.stage;
    const diffs = compare(C, st, html, roster);
    if (diffs.length) { problem(`${st.label} (${date}) left out - it doesn't match its box score: ${diffs.join('; ')}`); continue; }
    const trial = st.trial;
    trial.meta.sessions.push({ label: st.label, date: st.date, kind: 'game', note: '' });
    trial.meta.batches = [...(trial.meta.batches || []), { label: name, count: trial.rows.length - ds.rows.length, at: new Date().toISOString() }];
    ds = trial;
    added++;
    const sc = st.pbp.info.score;
    say(`Added **${st.label}** (${date}): ${sc.ours}-${sc.theirs}, ${st.added} rows, starters ${st.pbp.info.starters.join(', ')}. Matches the box score.`);
    for (const n of st.pbp.notes.filter((n) => n.severity !== 'info')) say(`- ${n.title}: ${String(n.detail).slice(0, 300)}`);
  }

  if (!added) { say('No new games.'); return; }
  const out = C.Eo(ds);
  out.meta.updated = new Date().toISOString();
  const env = await C.Tn(out, PASS);
  const back = await C.Sn(env, PASS);
  if (JSON.stringify(back) !== JSON.stringify(out)) throw new Error('the encrypted file did not open again - nothing saved');
  fs.writeFileSync(path.join(ROOT, 'data.json'), JSON.stringify(env));
  say(`Saved data.json: ${out.meta.sessions.length} games, ${out.rows.length} rows.`);
}

main().then(() => finish(problems.length ? 1 : 0), (e) => { problem(e.message); finish(1); });
