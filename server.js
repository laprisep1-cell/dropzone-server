// Dropzone game server
// - parties with 6-letter invite codes (max 2 players = duo)
// - solo / duo matchmaking; matches hold up to 40, bots fill the rest (run by the match "host" client)
// - relays player state, shots, hits, deaths and world events between players in a match
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MATCH_SIZE = 80;
const LOBBY_WAIT = +(process.env.LOBBY_WAIT || 15); // seconds a match waits for more players before starting
const MAX_NAME = 16;

const clients = new Map();   // id -> client
const parties = new Map();   // code -> party
const matches = new Map();   // id -> match
const pending = { solo: null, duo: null };
const lobbies = new Map(); // 6-digit code -> private lobby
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
    members: p.members.map(id => { const c = clients.get(id); return { id, name: c ? c.name : '?' }; }) };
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
  if (p.members.length >= 2) return send(c, { t: 'err', msg: 'That party is full (duos are 2 players).' });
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
function soloParty(c, mode) { // a player queueing without a party gets a private one
  if (!parties.get(c.party)) createParty(c);
  const p = parties.get(c.party); p.mode = mode || p.mode; return p;
}

/* ---------- private lobbies (6-digit code, owner starts, optional bots) ---------- */
function newLobbyCode() { let c; do { c = String(100000 + Math.floor(Math.random() * 900000)); } while (lobbies.has(c)); return c; }
function lobbyState(l) { return { t: 'lobby', code: l.code, owner: l.owner, bots: l.bots, mode: l.mode,
  members: l.members.map(id => { const c = clients.get(id); return { id, name: c ? c.name : '?' }; }) }; }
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
  for (const id of ids) { const x = clients.get(id); if (x.match) leaveMatch(x); }
  // every player is their own team in solo; in duo, players are paired in join order
  const parties = l.mode === 'duo'
    ? ids.reduce((a, id, i) => { if (i % 2 === 0) a.push({ members: [id] }); else a[a.length - 1].members.push(id); return a; }, [])
    : ids.map(id => ({ members: [id] }));
  startMatch({ id: rid(), mode: l.mode, parties, private: true, noBots: !l.bots });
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
  if (m.private) { for (const pl of list) clients.get(pl.id).match = match.id; for (const id of match.ids) send(clients.get(id), JSON.stringify({ t: 'match', id: match.id, mode: match.mode, seed: match.seed, players: list, botTeams, host: match.host, private: true })); console.log(`private match ${match.id}: ${list.length} players + ${nBots} bots`); return; }
  for (const pl of list) { const c = clients.get(pl.id); c.match = match.id; }
  const msg = JSON.stringify({ t: 'match', id: match.id, mode: match.mode, seed: match.seed, players: list, botTeams, host: match.host });
  for (const id of match.ids) send(clients.get(id), msg);
  for (const p of m.parties) broadcastParty(p);
  console.log(`match ${match.id} ${match.mode}: ${list.length} players + ${nBots} bots`);
}
function leaveMatch(c) {
  const m = matches.get(c.match); c.match = null;
  if (!m) return;
  m.ids.delete(c.id);
  const left = JSON.stringify({ t: 'left', id: c.id });
  for (const id of m.ids) send(clients.get(id), left);
  if (!m.ids.size) { matches.delete(m.id); return; }
  if (m.host === c.id) { m.host = [...m.ids][0]; const h = JSON.stringify({ t: 'host', id: m.host }); for (const id of m.ids) send(clients.get(id), h); }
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
      case 'hello': c.name = clean(m.name); c.outfit = m.outfit | 0; { const p = parties.get(c.party); if (p) broadcastParty(p); } break;
      case 'pcreate': createParty(c); break;
      case 'pjoin': joinParty(c, m.code); break;
      case 'pleave': leaveParty(c); break;
      case 'mode': { const p = parties.get(c.party); if (p && p.leader === c.id && !p.queued) { p.mode = m.mode === 'solo' && p.members.length < 2 ? 'solo' : 'duo'; broadcastParty(p); } break; }
      case 'queue': { if (c.match) leaveMatch(c); const p = parties.get(c.party) || soloParty(c, m.mode); if (p.leader !== c.id) return send(c, { t: 'err', msg: 'Only the party leader can start.' }); if (m.mode && p.members.length < 2) p.mode = m.mode; queue(p); break; }
      case 'unqueue': { const p = parties.get(c.party); if (p && p.queued) unqueue(p); break; }
      case 'leave': leaveMatch(c); break;
      case 'lcreate': createLobby(c); break;
      case 'ljoin': joinLobby(c, m.code); break;
      case 'lleave': leaveLobby(c); break;
      case 'lset': { const l = lobbies.get(c.lobby); if (l && l.owner === c.id) { if (typeof m.bots === 'boolean') l.bots = m.bots; if (m.mode === 'solo' || m.mode === 'duo') l.mode = m.mode; broadcastLobby(l); } break; }
      case 'lstart': startLobby(c); break;
      default: { // in-match relay: st (player state), bs (bot snapshot, host only), ev (events; optional 'to')
        const mt = matches.get(c.match); if (!mt) return;
        if (m.t === 'bs' && mt.host !== c.id) return;
        m.f = c.id; const out = JSON.stringify(m);
        if (m.to) { if (mt.ids.has(m.to)) send(clients.get(m.to), out); }
        else for (const id of mt.ids) if (id !== c.id) send(clients.get(id), out);
      }
    }
  });
  ws.on('close', (code) => { if(process.env.DEBUG)console.log('close',c.id,code); leaveMatch(c); leaveParty(c); leaveLobby(c); clients.delete(c.id); });
});
setInterval(() => { for (const c of clients.values()) { if (!c.alive) { c.missed = (c.missed || 0) + 1; if (c.missed >= 3) { if(process.env.DEBUG)console.log('ping timeout',c.id); c.ws.terminate(); continue; } } else c.missed = 0; c.alive = false; try { c.ws.ping(); } catch (e) {} } }, 15000);
setInterval(() => { for (const m of Object.values(pending)) if (m) queueStatus(m); }, 1000);
server.listen(PORT, () => console.log(`Dropzone server listening on :${PORT}`));
