'use strict';

// DUELO 3D — SERVIDOR HTTP + WEBSOCKET
// Compatível com os protocolos t e action do HTML.

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 8080;
const MAX_PLAYERS = 4;

const rooms = new Map();
const clients = new Map();
const users = new Map();
const invites = new Map();

const now = () => Date.now();
const norm = s => String(s || '').trim().toLowerCase();

const clean = (s, max = 20) =>
  String(s || '')
    .replace(/[<>\u0000-\u001f]/g, '')
    .trim()
    .slice(0, max);

// SERVIDOR HTTP
const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/healthz') {
    const online = [...clients.values()]
      .filter(c => c.ws.readyState === 1).length;

    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });

    return res.end(JSON.stringify({
      ok: true,
      service: 'Duelo 3D',
      rooms: rooms.size,
      online,
      uptime: Math.floor(process.uptime())
    }));
  }

  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8'
  });

  res.end('Servidor Duelo 3D online');
});

const wss = new WebSocketServer({
  server,
  maxPayload: 16 * 1024
});

// FUNÇÕES PRINCIPAIS
function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function broadcast(room, obj, except = null) {
  for (const ws of room.members) {
    if (ws !== except) send(ws, obj);
  }
}

function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;

  do {
    code = Array.from(
      { length: 6 },
      () => chars[Math.floor(Math.random() * chars.length)]
    ).join('');
  } while (rooms.has(code));

  return code;
}

function dataOf(ws) {
  return clients.get(ws);
}

function roomOf(ws) {
  const c = dataOf(ws);
  return c && c.room ? rooms.get(c.room) : null;
}

function publicPlayers(room) {
  return [...room.members].map(ws => {
    const c = dataOf(ws);

    return {
      id: c.id,
      nick: c.nick,
      host: ws === room.host ? 1 : 0,
      online: ws.readyState === 1
    };
  });
}

function roomPacket(room) {
  return {
    t: 'room',
    code: room.code,
    mode: room.mode,
    map: room.map,
    state: room.state,
    players: publicPlayers(room)
  };
}

function updateRoom(room) {
  if (!room) return;

  broadcast(room, roomPacket(room));

  broadcast(room, {
    type: 'player_update',
    roomCode: room.code,
    players: room.members.size
  });
}

// SAIR DA SALA
function leaveRoom(ws, silent = false) {
  const c = dataOf(ws);
  if (!c || !c.room) return;

  const room = rooms.get(c.room);
  c.room = null;

  if (!room) return;

  room.members.delete(ws);

  if (room.host === ws) {
    room.host = room.members.values().next().value || null;
  }

  if (room.members.size === 0) {
    rooms.delete(room.code);
    return;
  }

  if (
    room.state === 'countdown' &&
    room.members.size < 2
  ) {
    room.state = 'lobby';
    room.startedAt = 0;

    broadcast(room, {
      t: 'cancelled',
      msg: 'Partida cancelada: faltam jogadores.'
    });
  }

  broadcast(room, {
    type: 'player_left',
    roomCode: room.code,
    players: room.members.size
  });

  updateRoom(room);

  if (!silent) {
    send(ws, { t: 'left' });
  }
}

// CRIAR SALA
function createRoom(ws, mode = 0, map = 0, requestedCode = '') {
  leaveRoom(ws, true);

  const codeTry = clean(requestedCode, 6).toUpperCase();

  const code =
    /^[A-Z0-9]{6}$/.test(codeTry) && !rooms.has(codeTry)
      ? codeTry
      : makeCode();

  const room = {
    code,
    mode: Number(mode) || 0,
    map: Number(map) || 0,
    host: ws,
    members: new Set([ws]),
    state: 'lobby',
    startedAt: 0
  };

  rooms.set(code, room);
  dataOf(ws).room = code;

  send(ws, {
    t: 'room_created',
    type: 'room_created',
    roomCode: code,
    mode: room.mode,
    players: 1
  });

  send(ws, roomPacket(room));

  return room;
}

// ENTRAR NA SALA
function joinRoom(ws, code) {
  code = clean(code, 6).toUpperCase();

  const room = rooms.get(code);

  if (!room) {
    return send(ws, {
      t: 'error',
      type: 'error',
      msg: 'Sala não encontrada. Confira o código.',
      message: 'Sala não encontrada. Confira o código.'
    });
  }

  if (room.state !== 'lobby') {
    return send(ws, {
      t: 'error',
      type: 'error',
      msg: 'Essa partida já começou.',
      message: 'Essa partida já começou.'
    });
  }

  if (room.members.size >= MAX_PLAYERS) {
    return send(ws, {
      t: 'error',
      type: 'error',
      msg: 'Sala cheia (máximo 4 jogadores).',
      message: 'Sala cheia (máximo 4 jogadores).'
    });
  }

  leaveRoom(ws, true);

  room.members.add(ws);
  dataOf(ws).room = code;

  send(ws, {
    t: 'room_joined',
    type: 'room_joined',
    roomCode: code,
    mode: room.mode,
    players: room.members.size
  });

  broadcast(room, {
    type: 'player_joined',
    roomCode: code,
    players: room.members.size
  }, ws);

  updateRoom(room);
}

// PRESENÇA DOS JOGADORES
function statusOf(ws) {
  const c = dataOf(ws);
  if (!c) return 'offline';

  const r = roomOf(ws);

  if (r) {
    return r.state === 'match' || r.state === 'countdown'
      ? 'match'
      : 'room';
  }

  return c.busy ? 'busy' : 'idle';
}

function sendPresence(ws, requested = []) {
  const wanted = new Set(
    (Array.isArray(requested) ? requested : []).map(norm)
  );

  const list = [];

  for (const [nick, other] of users) {
    const c = dataOf(other);

    if (!c || other.readyState !== 1) continue;
    if (wanted.size && !wanted.has(nick)) continue;

    list.push({
      nick: c.nick,
      state: statusOf(other)
    });
  }

  send(ws, { t: 'presence', list });
}

function sendOnline(ws) {
  const list = [...clients.entries()]
    .filter(([other]) => other !== ws && other.readyState === 1)
    .map(([, c]) => ({
      nick: c.nick,
      state: statusOf(c.ws)
    }));

  send(ws, { t: 'online', list });
}

// CONVITES
function replyInvite(ws, m) {
  const targetNick = norm(m.to);
  const map = invites.get(ws);
  const inv = map && map.get(targetNick);

  if (
    !inv ||
    inv.expires < now() ||
    inv.from.readyState !== 1
  ) {
    return send(ws, {
      t: 'error',
      msg: 'Esse convite expirou.'
    });
  }

  map.delete(targetNick);

  const from = dataOf(inv.from);

  if (from) {
    send(inv.from, {
      t: 'invite_reply',
      from: dataOf(ws).nick,
      ok: !!m.ok
    });
  }

  if (m.ok) {
    leaveRoom(ws, true);
    joinRoom(ws, inv.code);
  }
}

function invitePlayer(ws, to) {
  const c = dataOf(ws);
  const room = roomOf(ws);
  const target = users.get(norm(to));

  if (!room) {
    return send(ws, {
      t: 'error',
      msg: 'Crie ou entre em uma sala antes de convidar.'
    });
  }

  if (!target || target.readyState !== 1) {
    return send(ws, {
      t: 'error',
      msg: 'Amigo offline.'
    });
  }

  if (target === ws) {
    return send(ws, {
      t: 'error',
      msg: 'Você não pode convidar a si mesmo.'
    });
  }

  if (room.members.has(target)) {
    return send(ws, {
      t: 'error',
      msg: 'Esse jogador já está na sua sala.'
    });
  }

  if (
    statusOf(target) === 'match' ||
    statusOf(target) === 'busy'
  ) {
    return send(ws, {
      t: 'error',
      msg: 'Esse jogador está ocupado.'
    });
  }

  let map = invites.get(target);

  if (!map) {
    map = new Map();
    invites.set(target, map);
  }

  map.set(norm(c.nick), {
    from: ws,
    code: room.code,
    expires: now() + 60000
  });

  send(target, {
    t: 'invite',
    from: c.nick,
    code: room.code,
    ttl: 60000
  });

  send(ws, {
    t: 'invite_sent',
    to: dataOf(target).nick
  });
}

// INICIAR PARTIDA
function startMatch(ws) {
  const room = roomOf(ws);

  if (!room) {
    return send(ws, {
      t: 'error',
      msg: 'Você não está em uma sala.'
    });
  }

  if (room.host !== ws) {
    return send(ws, {
      t: 'error',
      msg: 'Somente o anfitrião pode iniciar.'
    });
  }

  if (room.members.size < 2) {
    return send(ws, {
      t: 'error',
      msg: 'São necessários pelo menos 2 jogadores online.'
    });
  }

  if (room.state !== 'lobby') {
    return send(ws, {
      t: 'error',
      msg: 'A partida já foi iniciada.'
    });
  }

  room.state = 'countdown';
  room.startedAt = now() + 5500;

  broadcast(room, {
    t: 'start',
    at: room.startedAt,
    mode: room.mode,
    map: room.map,
    players: publicPlayers(room)
  });

  setTimeout(() => {
    if (
      rooms.get(room.code) !== room ||
      room.state !== 'countdown'
    ) return;

    room.state = 'match';
    updateRoom(room);
  }, 5600);
}

// PROTOCOLO MODERNO: t
function onModernMessage(ws, m) {
  const c = dataOf(ws);
  const t = m.t;

  switch (t) {
    case 'hello': {
      let nick = clean(m.nick, 14) || 'JOGADOR';
      const base = nick;
      let n = 2;

      while (
        users.has(norm(nick)) &&
        users.get(norm(nick)) !== ws
      ) {
        nick = (base.slice(0, 11) + n++).slice(0, 14);
      }

      if (users.get(norm(c.nick)) === ws) {
        users.delete(norm(c.nick));
      }

      c.nick = nick;
      users.set(norm(nick), ws);

      send(ws, {
        t: 'hello_ok',
        id: c.id,
        nick,
        st: now(),
        renamed: nick !== base
      });

      if (
        m.room &&
        rooms.has(String(m.room).toUpperCase())
      ) {
        joinRoom(ws, m.room);
      }

      break;
    }

    case 'ping':
      send(ws, { t: 'pong', c: m.c, st: now() });
      break;

    case 'presence':
      sendPresence(ws, m.nicks);
      break;

    case 'online':
      sendOnline(ws);
      break;

    case 'busy':
      c.busy = !!m.busy;
      sendPresence(ws);
      break;

    case 'create_room':
      createRoom(ws, m.mode, m.map, m.code);
      break;

    case 'join_room':
      joinRoom(ws, m.code);
      break;

    case 'leave_room':
      leaveRoom(ws);
      break;

    case 'set_mode': {
      const r = roomOf(ws);

      if (!r || r.host !== ws || r.state !== 'lobby') {
        return send(ws, {
          t: 'error',
          msg: 'Somente o anfitrião pode alterar o modo.'
        });
      }

      r.mode = Number(m.mode) || 0;
      r.map = Number(m.map) || 0;
      updateRoom(r);
      break;
    }

    case 'chat': {
      const r = roomOf(ws);
      const message = clean(m.text, 120);

      if (!r) {
        return send(ws, {
          t: 'error',
          msg: 'Entre em uma sala para conversar.'
        });
      }

      if (message) {
        broadcast(r, {
          t: 'chat',
          from: c.nick,
          text: message
        });
      }

      break;
    }

    case 'invite':
      invitePlayer(ws, m.to);
      break;

    case 'invite_reply':
      replyInvite(ws, m);
      break;

    case 'start_match':
      startMatch(ws);
      break;

    case 's': {
      const r = roomOf(ws);

      if (!r || r.state !== 'match') return;

      broadcast(r, {
        t: 's',
        id: c.id,
        x: +m.x || 0,
        y: +m.y || 0,
        z: +m.z || 0,
        yaw: +m.yaw || 0,
        p: +m.p || 0,
        hp: +m.hp || 0,
        al: m.al ? 1 : 0,
        r: m.r ? 1 : 0,
        c: m.c ? 1 : 0,
        pr: m.pr ? 1 : 0,
        ch: m.ch ? 1 : 0,
        w: +m.w || 0
      }, ws);

      break;
    }

    case 'ev': {
      const r = roomOf(ws);

      if (!r || r.state !== 'match') return;

      broadcast(r, {
        t: 'ev',
        id: c.id,
        k: clean(m.k, 20),
        to: clean(m.to, 40),
        d: Math.max(0, Math.min(500, Number(m.d) || 0)),
        h: m.h ? 1 : 0,
        i: Number.isInteger(m.i) ? m.i : undefined,
        x: +m.x || 0,
        y: +m.y || 0,
        z: +m.z || 0,
        dx: +m.dx || 0,
        dy: +m.dy || 0,
        dz: +m.dz || 0
      }, ws);

      break;
    }

    case 'match_end': {
      const r = roomOf(ws);

      if (r) {
        r.state = 'ended';

        broadcast(r, {
          t: 'match_end',
          winner: clean(m.winner, 40)
        });
      }

      break;
    }

    case 'state': {
      const r = roomOf(ws);

      if (r) {
        broadcast(r, {
          t: 'state',
          from: c.nick,
          data: m.data
        }, ws);
      }

      break;
    }

    default:
      send(ws, {
        t: 'error',
        msg: 'Comando não reconhecido: ' + clean(t || 'vazio', 30)
      });
  }
}

// PROTOCOLO ANTIGO: action
function onLegacyMessage(ws, m) {
  switch (m.action) {
    case 'create_room':
      createRoom(ws, m.mode, 0, m.roomCode);
      break;

    case 'join_room':
      joinRoom(ws, m.roomCode);
      break;

    case 'leave_room':
      leaveRoom(ws);
      send(ws, { type: 'left_room' });
      break;

    case 'start_match': {
      const r = roomOf(ws);

      if (!r) {
        return send(ws, {
          type: 'error',
          message: 'Você não está em uma sala.'
        });
      }

      if (r.host !== ws) {
        return send(ws, {
          type: 'error',
          message: 'Só o criador da sala pode começar a partida.'
        });
      }

      if (r.members.size < 2) {
        return send(ws, {
          type: 'error',
          message: 'Aguarde pelo menos mais um jogador entrar na sala.'
        });
      }

      if (r.state !== 'lobby') return;

      r.state = 'countdown';
      r.startedAt = now() + 5500;

      broadcast(r, {
        type: 'match_started',
        roomCode: r.code,
        mode: r.mode,
        players: r.members.size
      });

      broadcast(r, {
        t: 'start',
        at: r.startedAt,
        mode: r.mode,
        map: r.map,
        players: publicPlayers(r)
      });

      setTimeout(() => {
        if (
          rooms.get(r.code) === r &&
          r.state === 'countdown'
        ) {
          r.state = 'match';
          updateRoom(r);
        }
      }, 5600);

      break;
    }

    default:
      send(ws, {
        type: 'error',
        message: 'Ação desconhecida.'
      });
  }
}

// CONEXÕES
wss.on('connection', ws => {
  const id =
    Math.random().toString(36).slice(2, 10) +
    now().toString(36).slice(-4);

  const c = {
    ws,
    id,
    nick: 'JOGADOR',
    room: null,
    busy: false
  };

  clients.set(ws, c);

  send(ws, {
    type: 'connected',
    message: 'Conectado ao servidor do Duelo 3D.'
  });

  ws.on('message', raw => {
    let m;

    try {
      m = JSON.parse(raw.toString());
    } catch (_) {
      return send(ws, {
        t: 'error',
        msg: 'Mensagem inválida.'
      });
    }

    if (!m || typeof m !== 'object') return;

    if (typeof m.t === 'string') {
      onModernMessage(ws, m);
    } else if (typeof m.action === 'string') {
      onLegacyMessage(ws, m);
    }
  });

  ws.on('close', () => {
    const current = dataOf(ws);
    if (!current) return;

    leaveRoom(ws, true);

    if (users.get(norm(current.nick)) === ws) {
      users.delete(norm(current.nick));
    }

    clients.delete(ws);
    invites.delete(ws);

    for (const map of invites.values()) {
      for (const [key, inv] of map) {
        if (inv.from === ws) map.delete(key);
      }
    }
  });

  ws.on('error', () => {});
});

// MANUTENÇÃO DAS CONEXÕES
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.readyState === 1) {
      try {
        ws.ping();
      } catch (_) {}
    }
  }
}, 30000);

const cleanup = setInterval(() => {
  for (const map of invites.values()) {
    for (const [key, inv] of map) {
      if (inv.expires < now()) map.delete(key);
    }
  }
}, 15000);

// INICIAR SERVIDOR
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Duelo 3D ouvindo na porta ${PORT}`);
});

// ENCERRAMENTO SEGURO
function shutdown() {
  clearInterval(heartbeat);
  clearInterval(cleanup);

  for (const ws of wss.clients) {
    try {
      ws.close();
    } catch (_) {}
  }

  server.close(() => process.exit(0));

  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
