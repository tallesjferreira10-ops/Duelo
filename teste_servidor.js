// Teste automatizado do servidor v2.2 (sobe o servidor numa porta local e simula jogadores).
process.env.PORT = '0'; process.env.COUNT_FROM = '1'; process.env.GO_HOLD_MS = '200';
process.env.GRACE_LOBBY_MS = '700'; process.env.GRACE_PLAY_MS = '900'; process.env.HEARTBEAT_MS = '500';
const WebSocket = require('ws');
const { server, rooms } = require('./servidor_duelo3d_v2_2.js');
let pass = 0, fail = 0;
const ok = (c, name) => { c ? pass++ : fail++; console.log((c ? '  OK   ' : '  FALHA') + ' ' + name); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function client(port) {
  return new Promise(res => {
    const ws = new WebSocket('ws://127.0.0.1:' + port); const c = { ws, log: [], me: null };
    ws.on('message', d => { const m = JSON.parse(d); c.log.push(m); if (m.t === 'welcome') { c.me = m.id; c.token = m.token; c.nick = m.nick; } });
    ws.on('open', () => res(c));
    c.send = o => ws.send(typeof o === 'string' ? o : JSON.stringify(o));
    c.last = t => [...c.log].reverse().find(m => m.t === t);
    c.has = (t, f) => c.log.some(m => m.t === t && (!f || f(m)));
    c.clear = () => { c.log.length = 0; };
  });
}
(async () => {
  await new Promise(r => server.listen(0, r)); const port = server.address().port;
  console.log('Servidor de teste na porta', port);
  const [A, B, C, D, E] = await Promise.all([1, 2, 3, 4, 5].map(() => client(port)));
  const names = ['Ana', 'Bia', 'Caio', 'Davi', 'Eva'];
  [A, B, C, D, E].forEach((c, i) => c.send({ a: 'hello', nick: names[i], v: i < 4 ? 2 : undefined })); await sleep(150);
  ok([A, B, C, D, E].every(c => c.token && c.me), 'hello: todos recebem id e token');

  console.log('# Salas');
  A.send({ a: 'create_room', mode: 'teams', map: 'deserto' }); await sleep(100);
  const code = A.last('room').roomCode;
  ok(/^\d{6}$/.test(code) && A.last('room').host === A.me, 'criar sala: código de 6 números, A é anfitrião');
  ok(A.last('room').map === 'deserto', 'mapa inicial guardado');
  B.send({ a: 'join_room', roomCode: '12' }); await sleep(80);
  ok(B.has('error', m => m.code === 'bad_code'), 'código inválido rejeitado');
  B.send({ a: 'join_room', roomCode: '999999' }); await sleep(80);
  ok(B.has('error', m => m.code === 'no_room'), 'sala inexistente rejeitada');
  B.send({ a: 'join_room', roomCode: code }); C.send({ a: 'join_room', roomCode: code }); D.send({ a: 'join_room', roomCode: code }); await sleep(150);
  ok(A.last('room').players.length === 4, '4 jogadores na sala');
  E.send({ a: 'join_room', roomCode: code }); await sleep(100);
  ok(E.has('error', m => m.code === 'full'), '5º jogador rejeitado (sala cheia)');
  B.send({ a: 'join_room', roomCode: code }); await sleep(80);
  ok(A.last('room').players.length === 4, 'entrar duas vezes não duplica o jogador');

  console.log('# Permissões e lobby');
  B.clear(); B.send({ a: 'start_match' }); await sleep(80);
  ok(B.has('error', m => m.code === 'host_only') , 'só anfitrião inicia (não-anfitrião recusado)');
  B.send({ a: 'set_map', map: 'neve' }); await sleep(80);
  ok(A.last('room').map === 'deserto', 'não-anfitrião não troca o mapa');
  A.send({ a: 'set_room', mode: 'battle', map: 'neve' }); await sleep(80);
  ok(A.last('room').map === 'neve' && A.last('room').mode === 'battle', 'anfitrião troca mapa e modo');
  A.send({ a: 'set_map', map: '../../etc' }); await sleep(60);
  ok(A.last('room').map === 'neve', 'mapa inválido ignorado');
  A.clear(); B.send({ a: 'chat', text: 'oi <b>galera</b>' }); await sleep(80);
  ok(A.has('chat', m => m.text === 'oi bgalera/b' && m.from === 'Bia') && B.has('chat'), 'chat chega a todos (inclusive autor) e é filtrado');
  B.send({ a: 'ready', ready: true }); C.send({ a: 'ready', ready: true }); await sleep(100);
  ok(A.last('room').players.find(p => p.id === B.me).ready === true, 'PRONTO aparece para todos');
  A.clear(); A.send({ a: 'start_match' }); await sleep(100);
  ok(A.has('error', m => m.code === 'not_ready'), 'não inicia enquanto alguém que usa PRONTO não está pronto');
  A.send({ a: 'invite', to: 'Eva' }); await sleep(100);
  ok(A.has('invite_fail', m => /cheia/.test(m.message)), 'convite com sala cheia é recusado');
  D.send({ a: 'leave_room' }); await sleep(100);
  ok(A.last('room').players.length === 3 && D.has('left_room'), 'sair da sala atualiza os outros');
  A.send({ a: 'invite', to: 'Eva' }); await sleep(100);
  ok(E.has('invite', m => m.roomCode === code), 'convite chega ao amigo online');
  const inv = E.last('invite'); E.send({ a: 'invite_reply', fromId: inv.fromId, inviteId: inv.inviteId, ok: false }); await sleep(80);
  ok(A.has('invite_reply', m => m.ok === false), 'recusa de convite volta ao autor');
  D.send({ a: 'join_room', roomCode: code }); await sleep(100); D.send({ a: 'ready', ready: true }); await sleep(80);
  C.send({ a: 'presence', nicks: ['Eva', 'Fantasma'] }); await sleep(80);
  ok(JSON.stringify(C.last('presence').online) === '["Eva"]', 'presença: online/offline correto');

  console.log('# Início da partida');
  A.clear(); B.clear(); A.send({ a: 'start_match' }); await sleep(2800);
  ok([A, B, C, D].every(c => c.has('countdown')), 'countdown chega a todos');
  ok([A, B, C, D].every(c => c.has('match_begin')), 'match_begin chega a todos');
  const seeds = new Set([A, B, C, D].map(c => c.last('countdown').seed)); ok(seeds.size === 1, 'mesma seed para todos (mesmo mapa/partida)');
  ok(A.last('countdown').map === 'neve', 'mapa escolhido vai junto no countdown');
  E.send({ a: 'join_room', roomCode: code }); await sleep(80);
  ok(E.has('error', m => m.code === 'started'), 'ninguém entra com a partida em andamento');

  console.log('# Sincronização');
  B.clear(); C.clear(); A.send({ a: 's', d: { x: 1.5, y: 0, z: -3, ry: 0.7, hp: 100 } }); await sleep(100);
  ok(B.has('s', m => m.id === A.me && m.d.x === 1.5) && C.has('s'), 'posição/rotação chegam aos outros');
  ok(!A.has('s'), 'jogador não recebe o próprio estado de volta');
  B.send({ a: 's', d: { x: 'NaN', evil: { a: { b: { c: 1 } } }, '__proto__': { p: 1 }, big: 'x'.repeat(500) } }); await sleep(80);
  const sv = A.last('s'); ok(sv && sv.d.big.length === 64 && !('evil' in sv.d && sv.d.evil.a && sv.d.evil.a.b) && !Object.prototype.hasOwnProperty.call(sv.d, '__proto__'), 'dados do jogo são saneados (tamanho, profundidade, __proto__)');
  A.clear(); B.send({ a: 'ev', k: 'shot', d: { x: 0, y: 1, z: 2 } }); await sleep(80);
  ok(A.has('ev', m => m.k === 'shot' && m.id === B.me), 'tiro chega aos outros');
  C.clear(); A.send({ a: 'ev', k: 'hit', to: C.me, d: { dmg: 99999, hp: 20 } }); await sleep(80);
  ok(C.has('ev', m => m.k === 'hit' && m.d.dmg === 250) && !B.has('ev', m => m.k === 'hit'), 'dano vai só ao alvo e é limitado');
  A.clear(); C.send({ a: 'ev', k: 'died', d: { by: A.me } }); await sleep(80);
  ok(A.has('ev', m => m.k === 'died'), 'eliminação chega a todos');
  A.clear(); C.send({ a: 'ev', k: 'hackear' }); await sleep(80);
  ok(!A.has('ev'), 'tipo de evento desconhecido é ignorado');

  console.log('# Proteção contra mensagens inválidas');
  const X = await client(port); X.send({ a: 'hello', nick: 'Troll' }); await sleep(80);
  ['lixo', '[]', 'null', '123', '{"a":5}', '{"a":"zzz"}', '{"a":"ev","k":{}}'].forEach(s => X.send(s)); await sleep(100);
  ok(server.listening && rooms.size === 1, 'lixo/JSON inválido não derruba o servidor');
  for (let i = 0; i < 60; i++) X.send('lixo'); await sleep(300);
  ok(X.ws.readyState >= 2, 'quem manda lixo em excesso é desconectado');

  console.log('# Reconexão em partida');
  B.ws.terminate(); await sleep(150);
  ok(A.last('room').players.find(p => p.id === B.me).connected === false, 'queda aparece como "reconectando" para os outros');
  const B2 = await client(port); B2.send({ a: 'hello', nick: 'Bia', token: B.token }); await sleep(150);
  ok(B2.last('welcome').resumed === true && B2.me === B.me, 'reconexão com token mantém o mesmo id');
  ok(B2.has('resync', m => m.roomCode === code && m.seed) , 'jogador recebe resync (sala, seed, mapa)');
  ok(A.last('room').players.length === 4 && A.last('room').players.find(p => p.id === B.me).connected, 'sem jogador duplicado; volta a ficar conectado');
  ok(A.has('player_reconnected', m => m.id === B.me), 'outros são avisados da volta');
  const fake = await client(port); fake.send({ a: 'hello', nick: 'Outro', token: 'tokenfalso' }); await sleep(100);
  ok(fake.last('welcome').resumed === false, 'token falso não sequestra sessão');

  console.log('# Anfitrião cai durante a partida');
  A.ws.terminate(); await sleep(1300);
  const rv = B2.last('room'); ok(rv.players.length === 3 && rv.host !== A.me, 'após a tolerância, o anfitrião é removido e o cargo passa adiante');
  ok(B2.has('host_changed'), 'host_changed enviado');
  const newHost = [B2, C, D].find(c => c.me === rv.host);
  newHost.send({ a: 'match_end', winner: 1, results: [{ id: C.me, nick: 'Caio', kills: 3, deaths: 1, score: 300 }, { evil: 1 }, 'x'] }); await sleep(120);
  ok([B2, C, D].every(c => c.has('match_end')) , 'resultado chega a todos');
  const me = B2.last('match_end'); ok(me.results && me.results.length === 2 && me.results[0].kills === 3, 'placar saneado e entregue');
  ok(B2.last('room').phase === 'lobby', 'todos voltam ao lobby');
  ok(B2.last('room').players.every(p => p.ready === (p.id === rv.host)), 'PRONTO zerado ao voltar ao lobby');

  console.log('# Reconexão no lobby / sem token / fantasmas');
  D.ws.terminate(); await sleep(150);
  const D2 = await client(port); D2.send({ a: 'hello', nick: 'Davi' }); await sleep(120);
  ok(D2.last('welcome').resumed === true && D2.me === D.me, 'cliente antigo (sem token) retoma pelo mesmo apelido');
  ok(B2.last('room').players.length === 3, 'sem duplicado na sala');
  C.ws.terminate(); await sleep(1100);
  ok(B2.last('room').players.length === 2 && !rooms.get(code).members.some(m => m.id === C.me), 'jogador que não volta é removido (sem fantasma)');
  const dup = await client(port); dup.send({ a: 'hello', nick: 'Bia' }); await sleep(100);
  ok(dup.last('welcome').nick === 'Bia 2' && !dup.last('welcome').resumed, 'apelido igual de jogador online recebe sufixo');
  B2.send({ a: 'leave_room' }); D2.send({ a: 'leave_room' }); await sleep(100);
  ok(rooms.size === 0, 'sala vazia é apagada');
  const h = await fetch('http://127.0.0.1:' + port + '/health').then(r => r.json()); ok(h.ok && h.version === '2.2.0', '/health responde com versão');

  console.log('\nResultado: ' + pass + ' ok, ' + fail + ' falha(s)');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
