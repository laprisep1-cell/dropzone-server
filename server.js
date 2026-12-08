// Dropzone game server
// - parties with 6-letter invite codes (max 2 players = duo)
// - solo / duo matchmaking; matches hold up to 40, bots fill the rest (run by the match "host" client)
// - relays player state, shots, hits, deaths and world events between players in a match
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MATCH_SIZE = 100;
const LOBBY_WAIT = +(process.env.LOBBY_WAIT || 15); // seconds a match waits for more players before starting
const MAX_NAME = 16;

const clients = new Map();   // id -> client
const parties = new Map();   // code -> party
const matches = new Map();   // id -> match
const pending = { solo: null, duo: null };
const lobbies = new Map(); // 6-digit code -> private lobby
/* ---------- accounts & leaderboard (saved to data.json; free hosts may wipe it on redeploy) ---------- */
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
let accounts = {}; try { accounts = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')).accounts || {}; } catch (e) {}
let saveT = null; function save() { if (saveT) return; saveT = setTimeout(() => { saveT = null; try { fs.writeFileSync(DATA_FILE, JSON.stringify({ accounts })); } catch (e) { console.log('save failed', e.message); } }, 3000); }
const cleanId = s => String(s || '').replace(/[^a-z0-9-]/gi, '').slice(0, 40);
function pub(a) { if (!a) return a; const { save, ...r } = a; return r; }
function newUid() { const used = new Set(Object.values(accounts).map(a => a.uid)); let u; do { u = String(100000 + Math.floor(Math.random() * 900000)); } while (used.has(u)); return u; }
for (const a of Object.values(accounts)) if (!a.uid) { a.uid = newUid(); save(); }
function account(c) { if (!c.acct) return null; let a = accounts[c.acct]; if (!a) { a = accounts[c.acct] = { uid: newUid(), name: c.name, wins: 0, kills: 0, matches: 0, xp: 0, best: 0, created: Date.now() }; save(); } else if (!a.uid) { a.uid = newUid(); save(); } return a; }
function leaderboard() { const all = Object.entries(accounts).map(([id, a]) => ({ uid: a.uid || '', name: a.name, wins: a.wins, kills: a.kills, matches: a.matches, xp: a.xp || 0 }));
  return { t: 'lb', wins: [...all].sort((a, b) => b.wins - a.wins || b.kills - a.kills).slice(0, 20), kills: [...all].sort((a, b) => b.kills - a.kills).slice(0, 20) }; }
/* ---------- anti-cheat: sanity checks on what clients report ---------- */
const MAX_HIT = 220;           // biggest legit single hit (sniper headshot, legendary)
const MAX_HITS_PER_SEC = 25;   // across all targets
const MAX_SPEED = 80;          // m/s (jump pads/shockwaves included)
const LOBBY_MAX = 16;
let nextId = 1;

const rid = () => (nextId++).toString(36) + Math.random().toString(36).slice(2, 6);
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() { let c; do { c = Array.from({ length: 6 }, () => CODE_CHARS[Math.random() * CODE_CHARS.length | 0]).join(''); } while (parties.has(c)); return c; }
function send(c, msg) { if (c && c.ws.readyState === 1) c.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)); }
const clean = s => String(s || '').replace(/[^\w \-.!?']/g, '').trim().slice(0, MAX_NAME) || 'Player';

/* ---------- parties ---------- */
function partyState(p) {
  return { t: 'party', code: p.code, leader: p.leader, mode: p.mode, queued: !!p.queued,
    members: p.members.map(id => { const c = clients.get(id); return { id, name: c ? c.name : '?', outfit: c ? c.outfit : 0, inMatch: !!(c && c.match) }; }).concat((p.off || []).map(o => ({ id: 'off:' + o.acct, name: o.name, outfit: o.outfit, offline: true }))) };
}
function broadcastParty(p) { const s = JSON.stringify(partyState(p)); for (const id of p.members) send(clients.get(id), s); }
function createParty(c) {
  leaveParty(c);
  const p = { code: newCode(), leader: c.id, members: [c.id], mode: 'duo', queued: false };
  parties.set(p.code, p); c.party = p.code; broadcastParty(p);
}
function joinParty(c, code) {
  code = String(code || '').toUpperCase().trim();
  const p = parties.get(code);
  if (!p) return send(c, { t: 'err', msg: 'No party with that code.' });
  if (p.members.includes(c.id)) return broadcastParty(p);
  if (c.acct && p.off && p.off.some(o => o.acct === c.acct)) return rejoinParty(c, p);
  if (p.members.length + (p.off ? p.off.length : 0) >= 2) return send(c, { t: 'err', msg: 'That party is full (duos are 2 players).' });
  if (p.queued) unqueue(p);
  leaveParty(c);
  p.members.push(c.id); c.party = p.code; p.mode = 'duo'; broadcastParty(p);
}
function leaveParty(c) {
  const p = parties.get(c.party); c.party = null;
  if (!p) return;
  send(c, { t: 'party', none: true });
  if (p.queued) unqueue(p);
  p.members = p.members.filter(id => id !== c.id);
  if (!p.members.length) { parties.delete(p.code); return; }
  if (p.leader === c.id) p.leader = p.members[0];
  broadcastParty(p);
}
/* a dropped connection keeps its party seat for 10 minutes, tied to the account */
const SEAT_MS = 10 * 60 * 1000;
function holdSeat(c) {
  const p = parties.get(c.party);
  if (!p || !c.acct) return leaveParty(c);
  if (p.queued) unqueue(p);
  p.members = p.members.filter(id => id !== c.id); c.party = null;
  p.off = (p.off || []).filter(o => o.acct !== c.acct); p.off.push({ acct: c.acct, name: c.name, outfit: c.outfit, at: Date.now() });
  if (!p.members.length && !p.off.length) { parties.delete(p.code); return; }
  if (p.leader === c.id) p.leader = p.members[0] || 'off:' + c.acct;
  broadcastParty(p);
  setTimeout(() => { if (!p.off) return; const before = p.off.length; p.off = p.off.filter(o => Date.now() - o.at < SEAT_MS); if (p.off.length !== before) { if (!p.members.length && !p.off.length) parties.delete(p.code); else { if (String(p.leader).startsWith('off:') && p.members[0]) p.leader = p.members[0]; broadcastParty(p); } } }, SEAT_MS + 1000);
}
function rejoinParty(c, p) {
  if (c.party && c.party !== p.code) leaveParty(c);
  p.off = (p.off || []).filter(o => o.acct !== c.acct);
  if (!p.members.includes(c.id)) p.members.push(c.id);
  c.party = p.code; if (!p.leader || String(p.leader).startsWith('off:')) p.leader = p.leader === 'off:' + c.acct ? c.id : (p.members[0]);
  broadcastParty(p);
  // if a mate is still in a match, offer to spectate it
  const mate = p.members.map(id => clients.get(id)).find(x => x && x !== c && x.match && matches.get(x.match));
  if (mate) send(c, { t: 'mateMatch', id: mate.match, name: mate.name });
}
function findSeat(c) { if (!c.acct) return null; for (const p of parties.values()) if (p.off && p.off.some(o => o.acct === c.acct)) return p; return null; }
function soloParty(c, mode) { // a player queueing without a party gets a private one
  if (!parties.get(c.party)) createParty(c);
  const p = parties.get(c.party); p.mode = mode || p.mode; return p;
}

/* ---------- private lobbies (6-digit code, owner starts, optional bots) ---------- */
function newLobbyCode() { let c; do { c = String(100000 + Math.floor(Math.random() * 900000)); } while (lobbies.has(c)); return c; }
function lobbyState(l) { return { t: 'lobby', code: l.code, owner: l.owner, bots: l.bots, mode: l.mode,
  members: l.members.map(id => { const c = clients.get(id); return { id, name: c ? c.name : '?', outfit: c ? c.outfit : 0 }; }) }; }
function broadcastLobby(l) { const s = JSON.stringify(lobbyState(l)); for (const id of l.members) send(clients.get(id), s); }
function createLobby(c) { leaveLobby(c); const l = { code: newLobbyCode(), owner: c.id, members: [c.id], bots: false, mode: 'solo' }; lobbies.set(l.code, l); c.lobby = l.code; broadcastLobby(l); }
function joinLobby(c, code) {
  code = String(code || '').replace(/\D/g, '');
  const l = lobbies.get(code);
  if (!l) return send(c, { t: 'err', msg: 'No private lobby with that code.' });
  if (l.members.includes(c.id)) return broadcastLobby(l);
  if (l.members.length >= LOBBY_MAX) return send(c, { t: 'err', msg: 'That lobby is full.' });
  leaveLobby(c); l.members.push(c.id); c.lobby = l.code; broadcastLobby(l);
}
function leaveLobby(c) {
  const l = lobbies.get(c.lobby); c.lobby = null; if (!l) return;
  send(c, { t: 'lobby', none: true });
  l.members = l.members.filter(id => id !== c.id);
  if (!l.members.length) { lobbies.delete(l.code); return; }
  if (l.owner === c.id) l.owner = l.members[0];
  broadcastLobby(l);
}
function startLobby(c) {
  const l = lobbies.get(c.lobby);
  if (!l) return; if (l.owner !== c.id) return send(c, { t: 'err', msg: 'Only the lobby owner can start.' });
  const ids = l.members.filter(id => clients.get(id));
  if (ids.length < 2 && !l.bots) return send(c, { t: 'err', msg: 'Need at least 2 players (or turn bots on).' });
  for (const id of ids) { const x = clients.get(id); if (x.match) leaveMatch(x); const p = parties.get(x.party); if (p && p.queued) { unqueue(p); broadcastParty(p); } }
  // every player is their own team in solo; in duo, players are paired in join order
  const teams = l.mode === 'duo'
    ? ids.reduce((a, id, i) => { if (i % 2 === 0) a.push({ members: [id] }); else a[a.length - 1].members.push(id); return a; }, [])
    : ids.map(id => ({ members: [id] }));
  startMatch({ id: rid(), mode: l.mode, parties: teams, private: true, noBots: !l.bots });
}

/* ---------- matchmaking ---------- */
function humans(m) { return m.parties.reduce((a, p) => a + p.members.length, 0); }
function queue(p) {
  if (p.queued) return;
  const mode = p.mode === 'solo' ? 'solo' : 'duo';
  if (mode === 'solo' && p.members.length > 1) p.mode = 'duo';
  const md = p.mode;
  let m = pending[md];
  if (!m || humans(m) + p.members.length > MATCH_SIZE) {
    m = pending[md] = { id: rid(), mode: md, parties: [], startAt: Date.now() + LOBBY_WAIT * 1000 };
    m.timer = setTimeout(() => startMatch(m), LOBBY_WAIT * 1000);
  }
  m.parties.push(p); p.queued = m.id;
  broadcastParty(p); queueStatus(m);
  if (humans(m) >= MATCH_SIZE) startMatch(m);
}
function unqueue(p) {
  const m = Object.values(pending).find(x => x && x.id === p.queued);
  p.queued = false;
  if (m) { m.parties = m.parties.filter(x => x !== p); if (!m.parties.length) { clearTimeout(m.timer); pending[m.mode] = null; } else queueStatus(m); }
  broadcastParty(p);
}
function queueStatus(m) {
  const msg = { t: 'qstat', players: humans(m), startIn: Math.max(0, Math.round((m.startAt - Date.now()) / 1000)) };
  for (const p of m.parties) for (const id of p.members) send(clients.get(id), msg);
}
function startMatch(m) {
  clearTimeout(m.timer); if (!m.private && pending[m.mode] === m) pending[m.mode] = null;
  m.parties = m.parties.filter(p => p.members.some(id => clients.get(id)));
  if (!m.parties.length) return;
  // teams: solo = one per player; duo = one per party, lone duo players are paired together, any leftover gets a bot partner
  const players = []; let team = 0;
  if (m.mode === 'solo') { for (const p of m.parties) for (const id of p.members) players.push({ id, team: team++ }); }
  else {
    const singles = [];
    for (const p of m.parties) { if (p.members.length === 2) { for (const id of p.members) players.push({ id, team }); team++; } else singles.push(p.members[0]); }
    for (let i = 0; i < singles.length; i += 2) { players.push({ id: singles[i], team }); if (singles[i + 1]) players.push({ id: singles[i + 1], team }); else players.push(null); team++; }
  }
  const leftovers = players.filter(x => !x).length; // slots in a team that a bot should take
  const list = players.filter(Boolean).map(x => { const c = clients.get(x.id); return { id: x.id, team: x.team, name: c.name, outfit: c.outfit }; });
  const nBots = m.noBots ? 0 : Math.max(0, MATCH_SIZE - list.length);
  const botTeams = [];
  // bot partners for lone duo players first
  if (m.mode === 'duo') { const counts = {}; for (const pl of list) counts[pl.team] = (counts[pl.team] || 0) + 1; for (const t in counts) if (counts[t] === 1 && botTeams.length < nBots) botTeams.push(+t); }
  while (botTeams.length < nBots) { botTeams.push(team); if (m.mode === 'solo' || botTeams.filter(t => t === team).length === 2) team++; }
  const match = { id: m.id, mode: m.mode, seed: Math.random() * 2 ** 31 | 0, players: list, botTeams, host: list[0].id, ids: new Set(list.map(x => x.id)), started: Date.now() };
  matches.set(match.id, match);
  for (const p of m.parties) { p.queued = false; }
  if (m.private) { for (const pl of list) { const x = clients.get(pl.id); x.match = match.id; x.lastMatch = match.id; x.mkills = 0; x.died = false; x.lp = null; } for (const id of match.ids) send(clients.get(id), JSON.stringify({ t: 'match', id: match.id, mode: match.mode, seed: match.seed, players: list, botTeams, host: match.host, private: true })); console.log(`private match ${match.id}: ${list.length} players + ${nBots} bots`); return; }
  for (const pl of list) { const c = clients.get(pl.id); c.match = match.id; c.lastMatch = match.id; c.mkills = 0; c.died = false; c.lp = null; }
  const msg = JSON.stringify({ t: 'match', id: match.id, mode: match.mode, seed: match.seed, players: list, botTeams, host: match.host });
  for (const id of match.ids) send(clients.get(id), msg);
  for (const p of m.parties) broadcastParty(p);
  console.log(`match ${match.id} ${match.mode}: ${list.length} players + ${nBots} bots`);
}
function leaveMatch(c) {
  const m = matches.get(c.match); c.match = null; c.spec = false;
  { const p = parties.get(c.party); if (p && m) setTimeout(() => broadcastParty(p), 50); }
  if (m) setTimeout(() => { if (!m.ids.size) matches.delete(m.id); }, 60000);
  if (!m) return;
  m.ids.delete(c.id);
  const left = JSON.stringify({ t: 'left', id: c.id });
  for (const id of m.ids) send(clients.get(id), left);
  if (!m.ids.size) return;
  if (m.host === c.id) { m.host = [...m.ids].find(id => { const x = clients.get(id); return x && !x.spec; }) || [...m.ids][0]; const h = JSON.stringify({ t: 'host', id: m.host }); for (const id of m.ids) send(clients.get(id), h); }
}

/* ---------- connections ---------- */
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
  res.end(`Dropzone server: ${clients.size} online, ${matches.size} matches\n`);
});
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
wss.on('connection', ws => {
  const c = { id: rid(), ws, name: 'Player', outfit: 0, party: null, lobby: null, match: null, alive: true };
  clients.set(c.id, c);
  send(c, { t: 'welcome', id: c.id });if(process.env.DEBUG)console.log('open',c.id);
  ws.on('pong', () => { c.alive = true; });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    switch (m.t) {
      case 'hello': c.name = clean(m.name); c.outfit = m.outfit | 0; if (m.acct) { c.acct = cleanId(m.acct); const a = account(c); if (a) { a.name = c.name; save(); } send(c, { t: 'acct', stats: pub(a), save: a && a.save || null }); if (!c.party) { const seat = findSeat(c); if (seat) rejoinParty(c, seat); } } { const p = parties.get(c.party); if (p) broadcastParty(p); const l = lobbies.get(c.lobby); if (l) broadcastLobby(l); } break;
      case 'pcreate': createParty(c); break;
      case 'pjoin': joinParty(c, m.code); break;
      case 'pleave': leaveParty(c); break;
      case 'spectate': { const mt = matches.get(m.id); const p = parties.get(c.party); if (!mt || !p || !p.members.some(id => { const x = clients.get(id); return x && x.match === mt.id; })) return send(c, { t: 'err', msg: 'That match has ended.' });
        if (c.match) leaveMatch(c); c.match = mt.id; c.spec = true; mt.ids.add(c.id);
        send(c, { t: 'match', id: mt.id, mode: mt.mode, seed: mt.seed, players: mt.players, botTeams: mt.botTeams, host: mt.host, spectate: true, elapsed: (Date.now() - mt.started) / 1000 }); break; }
      case 'mode': { const p = parties.get(c.party); if (p && p.leader === c.id && !p.queued) { p.mode = m.mode === 'solo' && p.members.length < 2 ? 'solo' : 'duo'; broadcastParty(p); } break; }
      case 'queue': { if (c.match) leaveMatch(c); const p = parties.get(c.party) || soloParty(c, m.mode); if (String(p.leader).startsWith('off:')) p.leader = c.id; if (p.leader !== c.id) return send(c, { t: 'err', msg: 'Only the party leader can start.' }); if (m.mode && p.members.length < 2) p.mode = m.mode; queue(p); break; }
      case 'unqueue': { const p = parties.get(c.party); if (p && p.queued) unqueue(p); break; }
      case 'leave': leaveMatch(c); break;
      case 'lb': send(c, leaderboard()); break;
      case 'chat': { const now = Date.now(); if (now - (c.chatT || 0) < 600) break; c.chatT = now;
        const msg = String(m.msg || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 140); if (!msg) break;
        const to = new Set(); const p = parties.get(c.party); if (p) p.members.forEach(id => to.add(id)); const l = lobbies.get(c.lobby); if (l) l.members.forEach(id => to.add(id));
        if (!to.size) to.add(c.id); const a = c.acct && accounts[c.acct];
        const out = { t: 'chat', name: c.name, uid: a && a.uid || '', msg, from: c.id };
        for (const id of to) { const x = clients.get(id); if (x) send(x, out); } break; }
      case 'save': { const a = account(c); if (!a || !m.data || typeof m.data !== 'object') break; const d = {}; let n = 0;
        for (const k of Object.keys(m.data).slice(0, 40)) { if (!/^dz-[a-z0-9-]{1,20}$/.test(k)) continue; const v = String(m.data[k]).slice(0, 8000); n += v.length; if (n > 30000) break; d[k] = v; }
        a.save = { ts: Math.min(Date.now() + 6e4, +m.ts || Date.now()), data: d }; save(); break; }
      case 'result': { if (c.spec) break; // end-of-match report, checked against what the server saw
        const a = account(c); const mt = c.lastMatch && matches.get(c.lastMatch) || null; if (!a || c.reported === c.lastMatch) break; c.reported = c.lastMatch;
        const kills = Math.min(m.kills | 0, c.mkills || 0); const win = !!m.win && !c.died;
        a.matches++; a.kills += kills; if (win) a.wins++; a.best = Math.max(a.best || 0, kills); a.xp = Math.max(a.xp || 0, Math.min(5e7, m.xp | 0)); save();
        send(c, { t: 'acct', stats: pub(a) }); break; }
      case 'lcreate': createLobby(c); break;
      case 'ljoin': joinLobby(c, m.code); break;
      case 'lleave': leaveLobby(c); break;
      case 'lset': { const l = lobbies.get(c.lobby); if (l && l.owner === c.id) { if (typeof m.bots === 'boolean') l.bots = m.bots; if (m.mode === 'solo' || m.mode === 'duo') l.mode = m.mode; broadcastLobby(l); } break; }
      case 'lstart': startLobby(c); break;
      default: { // in-match relay: st (player state), bs (bot snapshot, host only), ev (events; optional 'to')
        const mt = matches.get(c.match); if (!mt) return;
        if (m.t === 'bs' && mt.host !== c.id) return;
        if (m.t === 'st' && Array.isArray(m.p)) { const now = Date.now(); if (c.lp && !c.lpBus) { const dt = (now - c.lpT) / 1000, d = Math.hypot(m.p[0] - c.lp[0], m.p[2] - c.lp[2]); if (dt > 0.05 && d / dt > MAX_SPEED && !m.b) { c.flags = (c.flags || 0) + 1; return; } } c.lp = m.p; c.lpT = now; c.lpBus = !!m.b; }
        if (m.t === 'ev' && m.e === 'hit') { const now = Date.now(); c.hitWin = (c.hitWin || []).filter(t => now - t < 1000); c.hitWin.push(now);
          if (!(m.d > 0) || m.d > MAX_HIT || c.hitWin.length > MAX_HITS_PER_SEC || c.died) { c.flags = (c.flags || 0) + 1; return; }
          const v = clients.get(m.v); if (v && v.lp && c.lp && Math.hypot(v.lp[0] - c.lp[0], v.lp[2] - c.lp[2]) > 450) { c.flags = (c.flags || 0) + 1; return; } }
        if (m.t === 'ev' && m.e === 'dead') { if (m.v === c.id) c.died = true; const k = clients.get(m.k); if (k && mt.ids.has(k.id) && m.v !== k.id) k.mkills = (k.mkills || 0) + 1; }
        m.f = c.id; const out = JSON.stringify(m);
        if (m.to) { if (mt.ids.has(m.to)) send(clients.get(m.to), out); }
        else for (const id of mt.ids) if (id !== c.id) send(clients.get(id), out);
      }
    }
  });
  ws.on('close', (code) => { if(process.env.DEBUG)console.log('close',c.id,code); leaveMatch(c); holdSeat(c); leaveLobby(c); clients.delete(c.id); });
});
setInterval(() => { for (const c of clients.values()) { if (!c.alive) { c.missed = (c.missed || 0) + 1; if (c.missed >= 3) { if(process.env.DEBUG)console.log('ping timeout',c.id); c.ws.terminate(); continue; } } else c.missed = 0; c.alive = false; try { c.ws.ping(); } catch (e) {} } }, 15000);
setInterval(() => { for (const m of Object.values(pending)) if (m) queueStatus(m); }, 1000);
server.listen(PORT, () => console.log(`Dropzone server listening on :${PORT}`));
