// Estatísticas de comps do CoachHex, calculadas só com a API oficial da Riot.
// Pega os jogadores de Mestre pra cima, baixa as partidas ranqueadas recentes deles e calcula,
// por comp: colocação média, taxa de top 4, taxa de vitória, popularidade, unidades e itens mais usados.
// O resultado é um JSON público só com números agregados (sem nomes nem ids de jogadores).
//
// Uso:  RIOT_API_KEY=RGAPI-... node aggregator/meta.mjs
// Variáveis opcionais: PLATFORM=br1  MAX_PLAYERS=200  MATCHES_PER_PLAYER=10  MAX_MATCHES=800
//                      RATE=0.8 (pedidos por segundo; chave de desenvolvimento ~0.8, produção ~40)  OUT=meta
import fs from 'node:fs';
import path from 'node:path';

const KEY = process.env.RIOT_API_KEY;
if (!KEY) { console.error('Falta RIOT_API_KEY'); process.exit(1); }
const PLATFORM = (process.env.PLATFORM || 'br1').toLowerCase();
const REGION = { br1: 'americas', na1: 'americas', la1: 'americas', la2: 'americas', euw1: 'europe', eun1: 'europe', tr1: 'europe', ru: 'europe', me1: 'europe', kr: 'asia', jp1: 'asia', oc1: 'sea', ph2: 'sea', sg2: 'sea', th2: 'sea', tw2: 'sea', vn2: 'sea' }[PLATFORM];
if (!REGION) { console.error('PLATFORM inválida'); process.exit(1); }
const MAX_PLAYERS = +process.env.MAX_PLAYERS || 200;
const PER_PLAYER = +process.env.MATCHES_PER_PLAYER || 10;
const MAX_MATCHES = +process.env.MAX_MATCHES || 800;
const RATE = +process.env.RATE || 0.8;
const OUT = process.env.OUT || 'meta';
const RANKED = 1100;
const MIN_GAMES = +process.env.MIN_GAMES || 20;

// ---------- chamadas à Riot com ritmo controlado ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let next = 0, calls = 0;
async function riot(host, p, tries = 0) {
  const now = Date.now(); const wait = Math.max(0, next - now); next = Math.max(now, next) + 1000 / RATE; if (wait) await sleep(wait);
  calls++;
  const r = await fetch(`https://${host}.api.riotgames.com${p}`, { headers: { 'X-Riot-Token': KEY } });
  if (r.status === 429 || r.status >= 500) {
    if (tries >= 4) throw new Error(`Riot ${r.status} em ${p}`);
    const ra = +(r.headers.get('Retry-After') || 0); await sleep((ra || 2 ** tries * 5) * 1000);
    return riot(host, p, tries + 1);
  }
  if (r.status === 403 || r.status === 401) throw new Error('Chave da Riot inválida ou expirada');
  if (!r.ok) throw new Error(`Riot ${r.status} em ${p}`);
  return r.json();
}

// ---------- coleta ----------
async function players() {
  const out = [];
  for (const tier of ['challenger', 'grandmaster', 'master']) {
    if (out.length >= MAX_PLAYERS) break;
    try {
      const l = await riot(PLATFORM, `/tft/league/v1/${tier}?queue=RANKED_TFT`);
      const es = (l.entries || []).filter((e) => e.puuid).sort((a, b) => b.leaguePoints - a.leaguePoints);
      for (const e of es) { if (out.length >= MAX_PLAYERS) break; out.push(e.puuid); }
      console.log(`${tier}: ${es.length} jogadores`);
    } catch (e) { console.warn(`${tier}: ${e.message}`); if (/Chave/.test(e.message)) throw e; }
  }
  return out;
}

async function collect() {
  const ps = await players();
  const ids = new Set();
  for (const p of ps) {
    if (ids.size >= MAX_MATCHES * 1.3) break;
    try { for (const id of await riot(REGION, `/tft/match/v1/matches/by-puuid/${p}/ids?count=${PER_PLAYER}`)) ids.add(id); } catch (e) { console.warn(e.message); }
  }
  console.log(`${ids.size} partidas encontradas`);
  const matches = [];
  for (const id of [...ids].sort().reverse()) {
    if (matches.length >= MAX_MATCHES) break;
    try { const m = await riot(REGION, `/tft/match/v1/matches/${id}`); if ((m.info || {}).queue_id === RANKED) matches.push(m); } catch (e) { console.warn(e.message); }
    if (matches.length % 50 === 0 && matches.length) console.log(`  ${matches.length} partidas ranqueadas baixadas`);
  }
  return { matches, players: ps.length };
}

// ---------- cálculo ----------
// game_version costuma vir como "Version 15.24.xxx ... <Releases/15.24>"; se não vier, usa o set
const patchOf = (v, info) => { const s = String(v || ''); const m = s.match(/Releases\/(\d+\.\d+)/) || s.match(/(\d+)\.(\d+)/);
  return m ? (m[2] ? `${m[1]}.${m[2]}` : m[1]) : (info && info.tft_set_number ? `Set ${info.tft_set_number}` : '?'); };

// As 2 sinergias principais do time: maior nível relativo, depois mais unidades. Sinergias únicas (1 unidade) ficam de fora.
function top2(traits) {
  return (traits || []).filter((t) => t.tier_current > 0 && !(t.tier_total === 1 && t.num_units <= 1))
    .sort((a, b) => (b.tier_current / b.tier_total) - (a.tier_current / a.tier_total) || b.num_units - a.num_units || b.style - a.style)
    .slice(0, 2).map((t) => t.name);
}

function aggregate(matches) {
  // só o patch mais jogado (o atual)
  const byPatch = {};
  for (const m of matches) { const pv = patchOf(m.info.game_version, m.info); byPatch[pv] = (byPatch[pv] || 0) + 1; }
  console.log('versões vistas:', JSON.stringify(byPatch), 'exemplo:', JSON.stringify(matches[0] && matches[0].info.game_version));
  const patch = Object.entries(byPatch).sort((a, b) => b[1] - a[1])[0]?.[0] || '?';
  const ms = matches.filter((m) => patchOf(m.info.game_version, m.info) === patch);
  const set = ms[0]?.info.tft_set_number || null;
  const comps = {}, units = {}, augments = {};
  let boards = 0;
  for (const m of ms) for (const p of m.info.participants) {
    boards++;
    const t2 = top2(p.traits);
    const key = [...t2].sort().join('|');
    if (!key) continue;
    const c = (comps[key] ||= { traits: t2, games: 0, sum: 0, top4: 0, wins: 0, units: {}, levels: 0 });
    c.games++; c.sum += p.placement; c.top4 += p.placement <= 4; c.wins += p.placement === 1; c.levels += p.level || 0;
    for (const u of p.units || []) {
      const cu = (c.units[u.character_id] ||= { n: 0, stars: 0, items: {} });
      cu.n++; cu.stars += u.tier || 1;
      for (const it of u.itemNames || []) cu.items[it] = (cu.items[it] || 0) + 1;
      const gu = (units[u.character_id] ||= { games: 0, sum: 0, items: {} });
      gu.games++; gu.sum += p.placement;
      for (const it of u.itemNames || []) { const gi = (gu.items[it] ||= { n: 0, sum: 0 }); gi.n++; gi.sum += p.placement; }
    }
    for (const a of p.augments || []) { const ga = (augments[a] ||= { n: 0, sum: 0 }); ga.n++; ga.sum += p.placement; }
  }
  const lobbies = ms.length;
  const r2 = (x) => Math.round(x * 100) / 100;
  const compRows = Object.values(comps).filter((c) => c.games >= MIN_GAMES).map((c) => {
    const core = Object.entries(c.units).map(([id, u]) => ({ id, freq: u.n / c.games, stars: r2(u.stars / u.n),
      items: Object.entries(u.items).sort((a, b) => b[1] - a[1]).filter(([, n]) => n / u.n >= 0.15).slice(0, 3).map(([i]) => i) }))
      .filter((u) => u.freq >= 0.5).sort((a, b) => b.freq - a.freq).slice(0, 9);
    return { traits: c.traits, games: c.games, avg_place: r2(c.sum / c.games), top4_rate: Math.round((1000 * c.top4) / c.games) / 10,
      win_rate: Math.round((1000 * c.wins) / c.games) / 10, pick_rate: r2(c.games / boards), avg_level: r2(c.levels / c.games),
      units: core.map((u) => ({ id: u.id, freq: r2(u.freq), stars: u.stars, items: u.items })) };
  }).filter((c) => c.units.length >= 4).sort((a, b) => a.avg_place - b.avg_place);
  const unitRows = Object.fromEntries(Object.entries(units).filter(([, u]) => u.games >= MIN_GAMES).map(([id, u]) => [id, {
    games: u.games, avg_place: r2(u.sum / u.games),
    items: Object.entries(u.items).filter(([, i]) => i.n >= 8).map(([it, i]) => ({ id: it, games: i.n, avg_place: r2(i.sum / i.n) })).sort((a, b) => b.games - a.games).slice(0, 8) }]));
  const augRows = Object.entries(augments).filter(([, a]) => a.n >= MIN_GAMES).map(([id, a]) => ({ id, games: a.n, avg_place: r2(a.sum / a.n) })).sort((a, b) => a.avg_place - b.avg_place);
  return { patch, set, lobbies, boards, comps: compRows, units: unitRows, augments: augRows };
}

// nomes oficiais das sinergias (Data Dragon), pra mostrar "Sinergia A + Sinergia B"
async function traitNames() {
  try {
    const v = (await (await fetch('https://ddragon.leagueoflegends.com/api/versions.json')).json())[0];
    const j = await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${v}/data/en_US/tft-trait.json`)).json();
    return Object.fromEntries(Object.values(j.data || {}).map((t) => [t.id, t.name]));
  } catch (e) { return {}; }
}

export async function run() {
  const t0 = Date.now();
  const { matches, players: np } = await collect();
  if (matches.length < 20) throw new Error(`Poucas partidas (${matches.length}). Nada foi salvo.`);
  const agg = aggregate(matches);
  const names = await traitNames();
  const nm = (id) => names[id] || String(id).replace(/^TFT\d*_/, '').replace(/([a-z])([A-Z])/g, '$1 $2');
  for (const c of agg.comps) c.name = c.traits.map(nm).join(' + ');
  const out = { source: 'Riot Games API (TFT-LEAGUE-V1, TFT-MATCH-V1)', platform: PLATFORM, rank: 'Mestre+', generatedAt: new Date().toISOString(),
    players: np, matches: agg.lobbies, patch: agg.patch, set: agg.set, comps: agg.comps, units: agg.units, augments: agg.augments };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, `${PLATFORM}.json`), JSON.stringify(out));
  console.log(`OK: ${agg.lobbies} partidas do patch ${agg.patch}, ${agg.comps.length} comps, ${calls} pedidos, ${Math.round((Date.now() - t0) / 1000)} s -> ${OUT}/${PLATFORM}.json`);
  return out;
}

export { top2, aggregate };
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('meta.mjs')) run().catch((e) => { console.error('Falhou:', e.message); process.exit(1); });
