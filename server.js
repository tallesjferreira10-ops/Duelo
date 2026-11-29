// Servidor do Duelo 3D (Node.js + WebSocket)
// Protocolo usado pelo Duelo3D.html:
//   cliente -> servidor: create_room | join_room | leave_room | start_match
//   servidor -> cliente: connected | room_created | room_joined | player_joined |
//                        player_left | left_room | match_started | error
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 4;
const MIN_PLAYERS_TO_START = 2;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Servidor Duelo 3D online');
});
const wss = new WebSocketServer({ server });

// rooms: código -> { code, mode, host: ws, players: Set<ws>, started: boolean }
const rooms = new Map();

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcast(room, obj, except) {
  for (const p of room.players) if (p !== except) send(p, obj);
}
function newCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  } while (rooms.has(code));
  return code;
}

function leaveRoom(ws, notify) {
  const room = ws.room;
  if (!room) return;
  room.players.delete(ws);
  ws.room = null;
  if (room.players.size === 0) {
    rooms.delete(room.code);
    return;
  }
  // se o criador saiu, o próximo jogador assume a sala
  if (room.host === ws) room.host = room.players.values().next().value;
  if (notify) broadcast(room, { type: 'player_left', roomCode: room.code, players: room.players.size });
}

wss.on('connection', (ws) => {
  ws.room = null;
  send(ws, { type: 'connected', message: 'Conectado ao servidor do Duelo 3D.' });

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch (_) { return send(ws, { type: 'error', message: 'Mensagem inválida.' }); }

    switch (m.action) {
      case 'create_room': {
        leaveRoom(ws, true);
        let code = String(m.roomCode || '').trim().toUpperCase();
        if (!code || rooms.has(code)) code = newCode();
        const room = { code, mode: m.mode || 'teams', host: ws, players: new Set([ws]), started: false };
        rooms.set(code, room);
        ws.room = room;
        send(ws, { type: 'room_created', roomCode: code, mode: room.mode, players: 1 });
        break;
      }
      case 'join_room': {
        leaveRoom(ws, true);
        const code = String(m.roomCode || '').trim().toUpperCase();
        const room = rooms.get(code);
        if (!room) return send(ws, { type: 'error', message: 'Sala não encontrada. Confira o código.' });
        if (room.started) return send(ws, { type: 'error', message: 'Essa partida já começou.' });
        if (room.players.size >= MAX_PLAYERS) return send(ws, { type: 'error', message: 'Sala cheia (máximo 4 jogadores).' });
        room.players.add(ws);
        ws.room = room;
        send(ws, { type: 'room_joined', roomCode: code, mode: room.mode, players: room.players.size });
        broadcast(room, { type: 'player_joined', roomCode: code, players: room.players.size }, ws);
        break;
      }
      case 'start_match': {
        const room = ws.room;
        if (!room) return send(ws, { type: 'error', message: 'Você não está em uma sala.' });
        if (room.host !== ws) return send(ws, { type: 'error', message: 'Só o criador da sala pode começar a partida.' });
        if (room.started) return;
        if (room.players.size < MIN_PLAYERS_TO_START)
          return send(ws, { type: 'error', message: 'Aguarde pelo menos mais um jogador entrar na sala.' });
        room.started = true;
        // avisa TODOS os jogadores da sala (inclusive o criador) ao mesmo tempo
        broadcast(room, { type: 'match_started', roomCode: room.code, mode: room.mode, players: room.players.size });
        // libera a sala para uma próxima partida depois de alguns segundos
        setTimeout(() => { room.started = false; }, 15000);
        break;
      }
      case 'leave_room': {
        leaveRoom(ws, true);
        send(ws, { type: 'left_room' });
        break;
      }
      default:
        send(ws, { type: 'error', message: 'Ação desconhecida.' });
    }
  });

  ws.on('close', () => leaveRoom(ws, true));
  ws.on('error', () => {});
});

// mantém conexões vivas (importante em hospedagens como o Render)
setInterval(() => {
  for (const ws of wss.clients) if (ws.readyState === 1) { try { ws.ping(); } catch (_) {} }
}, 30000);

server.listen(PORT, () => console.log('Duelo 3D servidor ouvindo na porta ' + PORT));
      
