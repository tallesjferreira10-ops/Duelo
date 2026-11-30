      if (r.host !== ws || r.state !== 'lobby') {
        return send(ws, {
          t: 'error',
          msg: 'Somente o anfitrião pode alterar o modo.'
        });
      }

      r.mode = Number(m.mode || 0);
      r.map = Number(m.map || 0);
      broadcastRoom(r);
      break;
    }

    case 'chat': {
      const r = getRoom(ws);

      if (!r) {
        return send(ws, {
          t: 'error',
          msg: 'Entre em uma sala para conversar.'
        });
      }

      const text = String(m.text || '').trim().slice(0, 120);

      if (text) {
        broadcast(r, {
          t: 'chat',
          from: c.nick,
          text
        });
      }

      break;
    }

    case 'invite': {
      const target = users.get(norm(m.to));
      const r = getRoom(ws);

      if (!r) {
        return send(ws, {
          t: 'error',
          msg: 'Crie ou entre em uma sala antes de convidar.'
        });
      }

      if (!target || !alive(target)) {
        return send(ws, { t: 'error', msg: 'Amigo offline.' });
      }

      if (target === ws) {
        return send(ws, {
          t: 'error',
          msg: 'Você não pode convidar a si mesmo.'
        });
      }

      if (statusOf(target) === 'match' || clients.get(target).busy) {
        return send(ws, {
          t: 'error',
          msg: 'Esse jogador está ocupado.'
        });
      }

      if (r.members.has(target)) {
        return send(ws, {
          t: 'error',
          msg: 'Esse jogador já está na sua sala.'
        });
      }

      let map = invites.get(target);

      if (!map) {
        map = new Map();
        invites.set(target, map);
      }

      map.set(norm(c.nick), {
        from: ws,
        code: r.code,
        expires: now() + 60000
      });

      send(target, {
        t: 'invite',
        from: c.nick,
        code: r.code,
        ttl: 60000
      });

      send(ws, {
        t: 'invite_sent',
        to: clients.get(target).nick
      });

      break;
    }

    case 'invite_reply':
      replyInvite(ws, m);
      break;

    case 'start_match': {
      const r = getRoom(ws);

      if (!r) {
        return send(ws, {
          t: 'error',
          msg: 'Você não está em uma sala.'
        });
      }

      if (r.host !== ws) {
        return send(ws, {
          t: 'error',
          msg: 'Somente o anfitrião pode iniciar.'
        });
      }

      if (r.members.size < 2) {
        return send(ws, {
          t: 'error',
          msg: 'São necessários pelo menos 2 jogadores online.'
        });
      }

      if (r.state !== 'lobby') {
        return send(ws, {
          t: 'error',
          msg: 'A partida já foi iniciada.'
        });
      }

      r.state = 'countdown';
      r.startedAt = now() + 5500;

      broadcast(r, {
        t: 'start',
        at: r.startedAt,
        mode: r.mode,
        map: r.map,
        players: publicPlayers(r)
      });

      setTimeout(() => {
        if (rooms.get(r.code) === r && r.state === 'countdown') {
          r.state = 'match';
          broadcastRoom(r);
        }
      }, 5600);

      break;
    }

    case 's': {
      const r = getRoom(ws);

      if (!r || r.state !== 'match') return;

      const data = {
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
      };

      broadcast(r, data, ws);
      break;
    }

    case 'ev': {
      const r = getRoom(ws);

      if (!r || r.state !== 'match') return;

      const safe = {
        t: 'ev',
        id: c.id,
        k: String(m.k || '').slice(0, 20),
        to: String(m.to || ''),
        d: Math.max(0, Math.min(500, Number(m.d) || 0)),
        h: m.h ? 1 : 0,
        i: Number.isInteger(m.i) ? m.i : undefined,
        x: +m.x || 0,
        y: +m.y || 0,
        z: +m.z || 0,
        dx: +m.dx || 0,
        dy: +m.dy || 0,
        dz: +m.dz || 0
      };

      broadcast(r, safe, ws);
      break;
    }

    case 'match_end': {
      const r = getRoom(ws);

      if (r) {
        r.state = 'ended';
        broadcast(r, {
          t: 'match_end',
          winner: m.winner
        });
      }

      break;
    }

    case 'state': {
      const r = getRoom(ws);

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
        msg: `Comando não reconhecido: ${String(t || 'vazio')}`
      });
  }
}

wss.on('connection', ws => {
  const id =
    Math.random().toString(36).slice(2, 10) +
    now().toString(36).slice(-4);

  clients.set(ws, {
    id,
    nick: 'JOGADOR',
    room: null,
    busy: false,
    token: ''
  });

  ws.on('message', raw => onMessage(ws, raw));

  ws.on('close', () => {
    const c = clients.get(ws);
    if (!c) return;

    leave(ws, true);

    if (users.get(norm(c.nick)) === ws) {
      users.delete(norm(c.nick));
    }

    clients.delete(ws);
    invites.delete(ws);

    for (const [target, map] of invites) {
      for (const [key, inv] of map) {
        if (inv.from === ws) map.delete(key);
      }
    }
  });

  ws.on('error', () => {});
});

const cleanup = setInterval(() => {
  for (const [target, map] of invites) {
    for (const [key, inv] of map) {
      if (inv.expires < now()) map.delete(key);
    }
  }
}, 15000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`BATTLE 3D server ouvindo na porta ${PORT}`);
});

process.on('SIGTERM', () => {
  clearInterval(cleanup);

  for (const ws of wss.clients) {
    ws.close();
  }

  server.close(() => process.exit(0));
});
