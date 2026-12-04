// =====================================================================
//  DUELO 3D — SERVIDOR ONLINE (v2.2)   Node.js 18+  +  biblioteca "ws"
//  Uso:   npm install   &&   node servidor_duelo3d_v2_2.js
//  Porta: variável PORT (padrão 8080). Render/Railway/Fly já definem PORT.
//
//  COMPATÍVEL com o protocolo v2.1 (mesmos nomes de mensagens: hello, create_room,
//  join_room, chat, start_match, s, ev, ...). Tudo o que é novo é ADICIONAL:
//
//  NOVO NA v2.2
//   - Reconexão: "welcome" devolve um "token". Ao reconectar, envie {a:'hello', nick, token}
//     e o jogador volta para a mesma sala, com o mesmo id (janela de tolerância configurável).
//     Sem token, o servidor ainda reconhece o MESMO apelido se a conexão antiga já caiu.
//   - PRONTO: {a:'ready', ready:true|false}. O anfitrião só inicia quando todos que usam
//     o botão PRONTO estiverem prontos. Cliente novo declara isso no hello: {a:'hello', nick, v:2}.
//     Clientes antigos (sem v:2 e sem nunca enviar 'ready') não bloqueiam o início.
//   - Mapa: {a:'set_map', map:'id'} / {a:'set_room', mode, map} (só anfitrião, só no lobby).
//   - Expulsar: {a:'kick', id} (só anfitrião, só no lobby).
//   - Estado da sala: roomView traz phase, map, ready, connected, ping e qualidade (q) por jogador.
//   - Ping/qualidade medido pelo servidor (heartbeat) e opcionalmente informado pelo cliente.
//   - Anfitrião caiu: após a tolerância o anfitrião passa para o próximo jogador conectado
//     ("host_changed"). A partida continua; se sobrar 1 só, o servidor encerra com o vencedor.
//   - Fim de partida com placar: {a:'match_end', winner, results:[{id,nick,kills,deaths,score}]}
//     e todos voltam ao lobby (phase 'lobby', PRONTO zerado).
//   - Validação pesada: todo dado de jogo ('s' e 'ev') é saneado (tipos, tamanho, números finitos);
//     excesso de mensagens inválidas derruba a conexão.
//   - Capacidade por variável MAX_PLAYERS (padrão 4, limite 16) — sem mudar o código.
// =====================================================================
'use strict';
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const VERSION = '2.2.0';
const PORT = Number(process.env.PORT) || 8080;
const MAX_PLAYERS = Math.min(16, Math.max(2, Number(process.env.MAX_PLAYERS) || 4));
const MIN_TO_START = Math.max(2, Number(process.env.MIN_TO_START) || 2);
const COUNT_LEAD_MS = 1200;
const COUNT_FROM = Math.max(1, Number(process.env.COUNT_FROM) || 5);
const GO_HOLD_MS = Number(process.env.GO_HOLD_MS) || 1000;
const GRACE_LOBBY_MS = Number(process.env.GRACE_LOBBY_MS) || 20000;   // tolerância de reconexão (lobby / sem sala)
const GRACE_PLAY_MS = Number(process.env.GRACE_PLAY_MS) || 45000;     // tolerância de reconexão (em partida)
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS) || 10000;
const MAX_CLIENTS = Number(process.env.MAX_CLIENTS) || 1000;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const MODES = new Set(['teams', 'battle', 'headshot']);
const EV_KINDS = new Set(['shot', 'hit', 'died', 'pick', 'door', 'chest', 'cdead', 'emote', 'respawn',
  'sync_req', 'sync', 'kill', 'score', 'weapon', 'reload']);
const CHAT_MAX = 120;
const MAP_RE = /^[A-Za-z0-9_\-]{1,24}$/;

const rooms = new Map();      // código -> sala
const players = new Map();    // id -> jogador
const byNick = new Map();     // apelido(minúsculo) -> jogador
const tokens = new Map();     // token -> jogador
let nextId = 1;

const now = () => Date.now();
const send = (p, o) => { const ws = p && p.ws; if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(o)); } catch (e) { } } };
const cleanNick = s => String(s == null ? '' : s).replace(/[\u0000-\u001f<>"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 18);
const cleanText = s => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, CHAT_MAX);
const num = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : (d === undefined ? 0 : d); };
const quality = ms => ms <= 0 ? 'unknown' : ms < 90 ? 'good' : ms < 200 ? 'ok' : 'bad';

// ---------- saneamento de dados vindos do cliente ----------
function clean(v, depth) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.min(1e6, Math.max(-1e6, v)) : 0;
  if (typeof v === 'string') return v.replace(/[\u0000-\u001f<>]/g, '').slice(0, 64);
  if (depth >= 3) return undefined;
  if (Array.isArray(v)) return v.slice(0, 16).map(x => clean(x, depth + 1)).filter(x => x !== undefined);
  if (typeof v === 'object') {
    const o = {}; let n = 0;
    for (const k of Object.keys(v)) {
      if (n >= 24) break;
      if (k === '__proto__' || k === 'constructor' || k === 'prototype' || !/^[A-Za-z0-9_]{1,16}$/.test(k)) continue;
      const c = clean(v[k], depth + 1); if (c !== undefined) { o[k] = c; n++; }
    }
    return o;
  }
  return undefined;
}
function cleanResults(arr) {
  if (!Array.isArray(arr)) return undefined;
  return arr.slice(0, MAX_PLAYERS).map(r => (r && typeof r === 'object') ? ({
    id: String(r.id == null ? '' : r.id).slice(0, 12), nick: cleanNick(r.nick),
    kills: num(r.kills, 0, 9999), deaths: num(r.deaths, 0, 9999), score: num(r.score, -99999, 99999),
    team: num(r.team, 0, 15)
  }) : null).filter(Boolean);
}

function newCode() {
  for (let tries = 0; tries < 10000; tries++) {
    const c = String(100000 + Math.floor(Math.random() * 900000));
    if (!rooms.has(c)) return c;
  }
  throw new Error('Não foi possível gerar um código de sala livre.');
}
const slotTeam = i => i % 2;

function newPlayer(ws) {
  const p = { id: 'p' + (nextId++), nick: null, token: null, ws, room: null, ready: false, useReady: false,
    connected: true, ping: 0, graceTimer: null, invites: {}, rl: {}, strikes: 0 };
  players.set(p.id, p); ws.player = p; return p;
}

function roomView(r, reason) {
  return {
    t: 'room', reason: reason || 'update', roomCode: r.code, mode: r.mode, map: r.map, phase: r.phase, max: MAX_PLAYERS,
    host: r.host ? r.host.id : null,
    players: r.members.map((w, i) => ({
      id: w.id, nick: w.nick, team: slotTeam(i), host: w === r.host,
      ready: w === r.host ? true : !!w.ready, connected: w.connected, ping: w.ping, q: quality(w.ping)
    }))
  };
}
function castRoom(r, o, except) { r.members.forEach(w => { if (w !== except) send(w, o); }); }
function pushRoom(r, reason) { const v = roomView(r, reason); r.members.forEach(w => send(w, Object.assign({}, v, { you: w.id }))); }
const connectedCount = r => r.members.filter(w => w.connected).length;

function finishMatch(r, winner, by, results, reason) {
  if (r.ended || r.phase === 'lobby') return;
  clearTimeout(r.timer); r.ended = true; r.phase = 'lobby';
  r.members.forEach(w => { w.ready = false; });
  const o = { t: 'match_end', winner, by, reason: reason || 'host' };
  if (results) o.results = results;
  castRoom(r, o);
  pushRoom(r, 'match_end');
}

function leaveRoom(p, why) {
  const r = rooms.get(p.room);
  p.room = null; p.ready = false;
  if (!r) return;
  const i = r.members.indexOf(p);
  if (i >= 0) r.members.splice(i, 1);
  if (!r.members.length) { clearTimeout(r.timer); rooms.delete(r.code); return; }
  let hostChanged = false;
  if (r.host === p) { r.host = r.members.find(w => w.connected) || r.members[0]; hostChanged = true; }
  if (r.phase === 'countdown' && connectedCount(r) < MIN_TO_START) {
    clearTimeout(r.timer); r.phase = 'lobby';
    castRoom(r, { t: 'countdown_cancel', reason: 'Jogadores insuficientes' });
  }
  castRoom(r, { t: 'player_left', id: p.id, nick: p.nick, reason: why || 'left' });
  if (hostChanged) castRoom(r, { t: 'host_changed', id: r.host.id, nick: r.host.nick });
  if (r.phase === 'playing' && r.members.length < 2) {
    finishMatch(r, r.members[0].id, 'servidor', undefined, 'players_left');
  } else pushRoom(r, 'player_left');
}

function dropPlayer(p) {
  clearTimeout(p.graceTimer);
  leaveRoom(p, 'disconnect');
  players.delete(p.id);
  if (p.token && tokens.get(p.token) === p) tokens.delete(p.token);
  if (p.nick && byNick.get(p.nick.toLowerCase()) === p) byNick.delete(p.nick.toLowerCase());
}

// Conexão caiu: mantém o jogador "reservado" por um tempo para ele poder reconectar.
function markDisconnected(p) {
  if (!p.connected) return;
  p.connected = false; p.ws = null; p.ping = 0;
  const r = rooms.get(p.room);
  const grace = r && r.phase !== 'lobby' ? GRACE_PLAY_MS : GRACE_LOBBY_MS;
  if (r) { castRoom(r, { t: 'player_disconnected', id: p.id, nick: p.nick, graceMs: grace }); pushRoom(r, 'disconnect'); }
  clearTimeout(p.graceTimer);
  p.graceTimer = setTimeout(() => { if (!p.connected) dropPlayer(p); }, grace);
}

function allow(p, key, max, perMs) {
  const t = now(), b = p.rl[key] || (p.rl[key] = []);
  while (b.length && t - b[0] > perMs) b.shift();
  if (b.length >= max) return false;
  b.push(t); return true;
}
function strike(ws, p, n) {
  p.strikes += n || 1;
  if (p.strikes > 40) { try { ws.close(1008, 'abuso'); } catch (e) { } }
}

// ---------- cadastro / reconexão ----------
function handleHello(ws, prov, m) {
  const wantNick = cleanNick(m.nick) || 'JOGADOR';
  const tok = typeof m.token === 'string' ? m.token.slice(0, 64) : '';
  let target = null;
  const byTok = tok && tokens.get(tok);
  if (byTok && byTok !== prov) target = byTok;
  else {
    const same = byNick.get(wantNick.toLowerCase());
    if (same && same !== prov && !same.connected) target = same;     // reconexão sem token (cliente antigo)
  }
  const newClient = Number(m.v) >= 2;                                 // cliente com lobby v2.2 (usa PRONTO)
  if (target) {                                                       // ---- retomada ----
    players.delete(prov.id); ws.player = target; if (newClient) target.useReady = true;
    const oldWs = target.ws;
    if (oldWs && oldWs !== ws) { oldWs.player = null; try { oldWs.close(4000, 'substituída'); } catch (e) { } }
    clearTimeout(target.graceTimer); target.graceTimer = null;
    target.ws = ws; target.connected = true; target.strikes = 0;
    send(target, { t: 'welcome', id: target.id, nick: target.nick, token: target.token, resumed: true, now: now(), version: VERSION });
    const r = rooms.get(target.room);
    if (r) {
      castRoom(r, { t: 'player_reconnected', id: target.id, nick: target.nick }, target);
      pushRoom(r, 'reconnected');
      if (r.phase === 'playing' || r.phase === 'countdown')
        send(target, { t: 'resync', roomCode: r.code, phase: r.phase, mode: r.mode, map: r.map, seed: r.seed, you: target.id, players: roomView(r).players });
    } else target.room = null;
    return;
  }
  let nick = wantNick;                                                // ---- cadastro novo ----
  if (byNick.has(nick.toLowerCase()) && byNick.get(nick.toLowerCase()) !== prov) {
    let n = 2, cand; do { cand = nick.slice(0, 15) + ' ' + n++; } while (byNick.has(cand.toLowerCase())); nick = cand;
  }
  if (prov.nick && byNick.get(prov.nick.toLowerCase()) === prov) byNick.delete(prov.nick.toLowerCase());
  if (prov.token) tokens.delete(prov.token);
  prov.useReady = newClient;
  prov.nick = nick; byNick.set(nick.toLowerCase(), prov);
  prov.token = crypto.randomBytes(16).toString('hex'); tokens.set(prov.token, prov);
  send(prov, { t: 'welcome', id: prov.id, nick, token: prov.token, resumed: false, now: now(), version: VERSION, max: MAX_PLAYERS });
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health' || url === '/') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({ ok: true, game: 'Duelo 3D', version: VERSION, online: [...players.values()].filter(p => p.connected).length, rooms: rooms.size, max: MAX_PLAYERS, now: now() }));
  } else { res.writeHead(404); res.end('not found'); }
});
const wss = new WebSocketServer({
  server, maxPayload: 16 * 1024, perMessageDeflate: false,
  verifyClient: info => !ALLOWED_ORIGINS.length || !info.origin || ALLOWED_ORIGINS.includes(info.origin)
});

wss.on('connection', ws => {
  if (players.size >= MAX_CLIENTS) { try { ws.close(1013, 'lotado'); } catch (e) { } return; }
  ws.alive = true; ws.pingAt = 0;
  let p = newPlayer(ws);
  ws.on('pong', () => { ws.alive = true; const pl = ws.player; if (pl && ws.pingAt) pl.ping = Math.min(5000, now() - ws.pingAt); });
  send(p, { t: 'connected', id: p.id, now: now(), version: VERSION, message: 'Conectado ao servidor do Duelo 3D.' });

  ws.on('message', (raw, isBinary) => {
    p = ws.player; if (!p) return;
    if (isBinary) return strike(ws, p, 5);
    if (!allow(p, 'all', 90, 1000)) return strike(ws, p, 2);
    let m; try { m = JSON.parse(raw); } catch (e) { return strike(ws, p, 3); }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return strike(ws, p, 3);
    const a = typeof (m.a || m.action) === 'string' ? (m.a || m.action).slice(0, 24) : '';
    if (!a) return strike(ws, p, 2);

    if (a === 'hello') { if (!allow(p, 'hello', 8, 10000)) return strike(ws, p, 3); handleHello(ws, p, m); return; }
    if (a === 'ping') {
      if (m.rtt !== undefined) { const v = num(m.rtt, 0, 5000, 0); if (v > 0) p.ping = v; }
      send(p, { t: 'pong', c: typeof m.c === 'number' ? m.c : undefined, s: now(), ping: p.ping, q: quality(p.ping) }); return;
    }
    if (!p.nick) { send(p, { t: 'error', code: 'no_hello', message: 'Cadastro pendente. Reconecte.' }); return; }

    // ---- presença / online / amigos ----
    if (a === 'presence') {
      const list = Array.isArray(m.nicks) ? m.nicks.slice(0, 60) : [];
      send(p, { t: 'presence', online: list.filter(n => { const w = byNick.get(String(n).toLowerCase()); return w && w.connected; }) });
      return;
    }
    if (a === 'online') {
      const list = []; byNick.forEach(w => { if (w !== p && w.connected && list.length < 40) list.push({ nick: w.nick, inRoom: !!w.room }); });
      send(p, { t: 'online', list }); return;
    }

    // ---- convites ----
    if (a === 'invite') {
      if (!allow(p, 'inv', 6, 10000)) return send(p, { t: 'error', message: 'Muitos convites seguidos. Aguarde um pouco.' });
      const r = rooms.get(p.room);
      if (!r) return send(p, { t: 'error', message: 'Crie uma sala antes de convidar.' });
      const tgt = byNick.get(String(m.to || '').toLowerCase());
      if (!tgt || !tgt.connected) return send(p, { t: 'invite_fail', to: m.to, message: 'Amigo offline.' });
      if (tgt === p) return send(p, { t: 'invite_fail', to: m.to, message: 'Você não pode convidar a si mesmo.' });
      if (r.members.length >= MAX_PLAYERS) return send(p, { t: 'invite_fail', to: m.to, message: 'Sua sala está cheia.' });
      if (r.phase !== 'lobby') return send(p, { t: 'invite_fail', to: m.to, message: 'A partida já começou.' });
      const iid = 'i' + (nextId++);
      p.invites[iid] = { to: tgt.id, code: r.code, at: now() };
      send(tgt, { t: 'invite', inviteId: iid, from: p.nick, fromId: p.id, roomCode: r.code, mode: r.mode, map: r.map });
      send(p, { t: 'invite_sent', to: tgt.nick });
      return;
    }
    if (a === 'invite_reply') {
      const from = players.get(m.fromId) || byNick.get(String(m.from || '').toLowerCase());
      if (!from) return;
      const inv = from.invites[m.inviteId];
      if (!inv || inv.to !== p.id || now() - inv.at > 70000) return send(p, { t: 'error', message: 'Convite expirado.' });
      delete from.invites[m.inviteId];
      send(from, { t: 'invite_reply', from: p.nick, ok: !!m.ok, reason: m.ok ? '' : String(m.reason || 'recusou').slice(0, 30) });
      if (m.ok === true) {
        const r = rooms.get(inv.code);
        if (!r || r.phase !== 'lobby' || r.members.length >= MAX_PLAYERS) {
          const reason = !r ? 'A sala do convite não existe mais.' : (r.phase !== 'lobby' ? 'A partida já começou.' : 'A sala ficou cheia.');
          send(p, { t: 'error', code: 'invite_unavailable', message: reason });
          send(from, { t: 'invite_join_fail', to: p.nick, roomCode: inv.code, message: reason });
          return;
        }
        send(p, { t: 'invite_accept_ok', roomCode: inv.code });
      }
      return;
    }

    // ---- salas ----
    if (a === 'create_room') {
      if (!allow(p, 'room', 6, 10000)) return send(p, { t: 'error', message: 'Muitas trocas de sala. Aguarde um pouco.' });
      leaveRoom(p);
      const code = newCode();
      const r = { code, mode: MODES.has(m.mode) ? m.mode : 'teams', map: MAP_RE.test(String(m.map || '')) ? String(m.map) : 'random',
        phase: 'lobby', host: p, members: [p], seed: 0, timer: null, ended: false };
      rooms.set(code, r); p.room = code; p.ready = false; pushRoom(r, 'created'); return;
    }
    if (a === 'join_room') {
      if (!allow(p, 'room', 6, 10000)) return send(p, { t: 'error', message: 'Muitas trocas de sala. Aguarde um pouco.' });
      const code = String(m.roomCode == null ? '' : m.roomCode).trim();
      if (!/^\d{6}$/.test(code)) return send(p, { t: 'error', code: 'bad_code', message: 'O código da sala tem exatamente 6 números.' });
      const r = rooms.get(code);
      if (!r) return send(p, { t: 'error', code: 'no_room', message: 'Sala não encontrada.' });
      if (r.members.includes(p)) { pushRoom(r, 'joined'); return; }
      if (r.phase !== 'lobby') return send(p, { t: 'error', code: 'started', message: 'A partida desta sala já começou.' });
      if (r.members.length >= MAX_PLAYERS) return send(p, { t: 'error', code: 'full', message: 'Sala cheia (' + MAX_PLAYERS + '/' + MAX_PLAYERS + ').' });
      leaveRoom(p); r.members.push(p); p.room = code; p.ready = false;
      pushRoom(r, 'joined'); castRoom(r, { t: 'player_joined', id: p.id, nick: p.nick }, p); return;
    }
    if (a === 'leave_room') { leaveRoom(p); send(p, { t: 'left_room' }); return; }
    if (a === 'set_mode' || a === 'set_map' || a === 'set_room') {
      const r = rooms.get(p.room);
      if (!r || r.host !== p || r.phase !== 'lobby') return send(p, { t: 'error', message: 'Só o anfitrião pode mudar mapa e modo no lobby.' });
      let changed = false;
      if (m.mode !== undefined && MODES.has(m.mode)) { r.mode = m.mode; changed = true; }
      if (m.map !== undefined && MAP_RE.test(String(m.map))) { r.map = String(m.map); changed = true; }
      if (changed) { r.members.forEach(w => { w.ready = false; }); pushRoom(r, 'mode'); }
      return;
    }
    if (a === 'ready') {
      const r = rooms.get(p.room); if (!r || r.phase !== 'lobby') return;
      p.useReady = true; p.ready = m.ready !== false; pushRoom(r, 'ready'); return;
    }
    if (a === 'kick') {
      const r = rooms.get(p.room); if (!r || r.host !== p || r.phase !== 'lobby') return send(p, { t: 'error', message: 'Só o anfitrião pode expulsar no lobby.' });
      const t = players.get(String(m.id || ''));
      if (!t || t === p || t.room !== r.code) return;
      send(t, { t: 'kicked', roomCode: r.code }); leaveRoom(t, 'kicked'); send(t, { t: 'left_room' }); return;
    }

    // ---- chat ----
    if (a === 'chat') {
      const r = rooms.get(p.room); if (!r) return send(p, { t: 'error', message: 'Entre em uma sala para conversar.' });
      if (!allow(p, 'chat', 5, 4000)) return send(p, { t: 'error', message: 'Devagar! Você está enviando mensagens rápido demais.' });
      const text = cleanText(m.text); if (!text) return;
      const o = { t: 'chat', id: p.id, from: p.nick, text, ts: now() };
      r.members.forEach(w => send(w, o)); return;
    }

    // ---- início sincronizado ----
    if (a === 'start_match') {
      const r = rooms.get(p.room);
      if (!r || r.host !== p) return send(p, { t: 'error', code: 'host_only', message: 'Só o anfitrião pode iniciar a partida.' });
      if (r.phase !== 'lobby') return;
      if (r.members.length < MIN_TO_START) return send(p, { t: 'error', message: 'Precisa de pelo menos ' + MIN_TO_START + ' jogadores para iniciar.' });
      if (r.members.some(w => !w.connected)) return send(p, { t: 'error', code: 'reconnecting', message: 'Aguarde: um jogador está reconectando.' });
      const waiting = r.members.filter(w => w !== p && w.useReady && !w.ready);
      if (waiting.length) return send(p, { t: 'error', code: 'not_ready', message: 'Aguardando PRONTO de: ' + waiting.map(w => w.nick).join(', ') });
      r.phase = 'countdown'; r.ended = false; r.seed = 1 + Math.floor(Math.random() * 2147483000);
      const startAt = now() + COUNT_LEAD_MS;
      const goAt = startAt + COUNT_FROM * 1000;
      const beginAt = goAt + GO_HOLD_MS;
      const view = roomView(r);
      r.members.forEach(w => send(w, { t: 'countdown', roomCode: r.code, startAt, goAt, beginAt, from: COUNT_FROM, seed: r.seed, mode: r.mode, map: r.map, players: view.players, serverNow: now(), you: w.id }));
      clearTimeout(r.timer);
      r.timer = setTimeout(() => { if (rooms.get(r.code) === r && r.phase === 'countdown') { r.phase = 'playing'; r.members.forEach(w => send(w, { t: 'match_begin', beginAt, serverNow: now() })); pushRoom(r, 'playing'); } }, Math.max(0, beginAt - now()));
      return;
    }
    if (a === 'match_end') {
      const r = rooms.get(p.room); if (!r || r.phase === 'lobby') return;
      if (r.host !== p) return send(p, { t: 'error', code: 'host_only', message: 'Só o anfitrião pode encerrar a partida.' });
      if (r.phase === 'countdown') return;
      const w = m.winner;
      finishMatch(r, (typeof w === 'string' || typeof w === 'number') ? (typeof w === 'string' ? w.slice(0, 24) : num(w, -1, 99)) : null, p.nick, cleanResults(m.results), 'host');
      return;
    }

    // ---- sincronização durante a partida ----
    if (a === 's') {
      const r = rooms.get(p.room); if (!r || r.phase !== 'playing') return;
      if (!allow(p, 's', 30, 1000)) return;
      const d = (m.d && typeof m.d === 'object' && !Array.isArray(m.d)) ? clean(m.d, 0) : null;
      if (!d) return strike(ws, p);
      castRoom(r, { t: 's', id: p.id, d, st: now() }, p); return;
    }
    if (a === 'ev') {
      const r = rooms.get(p.room); if (!r || r.phase !== 'playing') return;
      if (!EV_KINDS.has(m.k)) return strike(ws, p);
      if (!allow(p, 'ev', 60, 1000)) return;
      const d = m.d === undefined ? undefined : clean(m.d, 0);
      if (d && typeof d === 'object' && !Array.isArray(d) && 'dmg' in d) d.dmg = num(d.dmg, 0, 250);
      const o = { t: 'ev', k: m.k, id: p.id, d, st: now() };
      if (m.to) { const tgt = players.get(String(m.to)); if (tgt && tgt.room === p.room) send(tgt, o); }
      else castRoom(r, o, p);
      return;
    }
    strike(ws, p);                                    // ação desconhecida
  });

  ws.on('close', () => { const pl = ws.player; if (pl && pl.ws === ws) markDisconnected(pl); });
  ws.on('error', () => { });
});

// batimento: derruba conexões mortas, mede ping e atualiza qualidade nos lobbies
const hb = setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.alive) { try { ws.terminate(); } catch (e) { } return; }
    ws.alive = false; ws.pingAt = now(); try { ws.ping(); } catch (e) { }
    if (ws.player && ws.player.strikes > 0) ws.player.strikes = Math.max(0, ws.player.strikes - 5);
  });
  const t = now();
  players.forEach(w => { for (const k in w.invites) if (t - w.invites[k].at > 70000) delete w.invites[k]; });
  rooms.forEach(r => {
    const sig = r.members.map(w => Math.round(w.ping / 25)).join(',');
    if (sig !== r.pingSig) { r.pingSig = sig; pushRoom(r, 'ping'); }
  });
}, HEARTBEAT_MS);
hb.unref && hb.unref();

if (require.main === module) {
  server.listen(PORT, () => console.log('Duelo 3D server v' + VERSION + ' ouvindo na porta', PORT));
  process.on('uncaughtException', e => console.error('erro:', e && e.message));
  process.on('SIGTERM', () => { try { wss.clients.forEach(w => w.close(1001, 'reiniciando')); server.close(); } catch (e) { } setTimeout(() => process.exit(0), 500); });
}
module.exports = { server, wss, rooms, players };
