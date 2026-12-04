# Duelo 3D — Servidor v2.2

> **Status:** só o SERVIDOR foi atualizado (Parte 1 e 7 do pedido). O HTML do jogo v49 **não estava no ZIP enviado** (só havia `servidor_duelo3d.js` + `package.json`), então o lobby 3D, a integração na partida e a tela de resultado (Partes 2, 3 e 4) **ainda não foram feitos**. Envie o `Duelo3D v49.html` e eu faço em cima dele, sem recomeçar.

## Instalar e rodar
```
npm install
npm start          # ou: node servidor_duelo3d_v2_2.js
npm test           # roda os 52 testes automáticos
```
Abra `http://localhost:8080/health` para conferir (mostra a versão 2.2.0).

## Publicar (Render, que você já usa)
1. Suba estes arquivos no repositório (substitua o `server.js` antigo ou ajuste o *Start Command* para `node servidor_duelo3d_v2_2.js`).
2. Build Command: `npm install` — Start Command: `npm start`.
3. O jogo conecta em `wss://SEU-APP.onrender.com`.
4. Plano grátis do Render dorme depois de inatatividade: a 1ª conexão pode demorar ~30–50 s. O jogo deve mostrar "Conectando…" nesse tempo.

Variáveis opcionais: `PORT`, `MAX_PLAYERS` (padrão 4, máx. 16), `MIN_TO_START` (2), `GRACE_LOBBY_MS` (20000), `GRACE_PLAY_MS` (45000), `ALLOWED_ORIGINS` (ex.: `https://seujogo.netlify.app`), `MAX_CLIENTS`.

## Protocolo (compatível com v2.1 — tudo novo é adicional)
Cliente → servidor (`a`):
| Mensagem | Detalhe |
|---|---|
| `hello {nick, token?, v:2}` | `v:2` = cliente com botão PRONTO. Guarde o `token` do `welcome` e reenvie ao reconectar. |
| `create_room {mode, map}` / `join_room {roomCode}` / `leave_room` | código de 6 números |
| `set_room {mode, map}`, `set_mode`, `set_map` | só anfitrião, só no lobby (zera os PRONTO) |
| `ready {ready:true/false}` | |
| `kick {id}` | só anfitrião |
| `invite {to}` / `invite_reply {fromId, inviteId, ok}` | depois do aceite, o cliente envia `join_room` |
| `presence {nicks:[...]}` / `online` | amigos online/offline |
| `chat {text}` | |
| `start_match` | só anfitrião; exige todos conectados e PRONTOS |
| `s {d:{...}}` | estado (posição, rotação, vida…), até 30/s |
| `ev {k, d, to?}` | `shot hit died pick door chest cdead emote respawn sync_req sync kill score weapon reload` |
| `match_end {winner, results:[{id,nick,kills,deaths,score,team}]}` | só anfitrião |
| `ping {c, rtt?}` | resposta `pong {s, ping, q}` |

Servidor → cliente (`t`): `connected`, `welcome {id, token, resumed}`, `room` (phase, map, mode, host, players[{id,nick,team,host,ready,connected,ping,q}], `you`), `player_joined/left/disconnected/reconnected`, `host_changed`, `kicked`, `left_room`, `chat`, `invite…`, `countdown {startAt, goAt, beginAt, seed, map, mode, players}`, `countdown_cancel`, `match_begin`, `resync` (quem reconecta em partida), `s`, `ev`, `match_end {winner, results, reason}`, `error {code, message}`.

## O que mudou da v2.1 para a v2.2
- Reconexão por token (ou pelo mesmo apelido se a conexão antiga já caiu); mantém id e sala; janela de tolerância; `resync` em partida.
- Jogadores presos/duplicados: quem não volta no prazo é removido; sala vazia é apagada; entrar duas vezes não duplica.
- PRONTO por jogador, mapa e modo escolhidos pelo anfitrião, expulsar jogador.
- Anfitrião caiu → após a tolerância o cargo passa ao próximo conectado (`host_changed`); se sobrar 1 jogador em partida, o servidor encerra com `reason:'players_left'`.
- Fim de partida com placar; todos voltam ao lobby com PRONTO zerado.
- Ping/qualidade (`good/ok/bad`) por jogador, medido pelo servidor.
- Validação: tipos, tamanho, profundidade, números finitos, `__proto__`, dano limitado a 250, limite de mensagens, desconexão de quem manda lixo em excesso, limite de trocas de sala.
- Capacidade configurável (`MAX_PLAYERS`) para aumentar jogadores no futuro.

## Testado (automático, `npm test`, 52 verificações, 3 execuções seguidas sem falha)
Criar sala · códigos inválidos/inexistentes · 4 jogadores e 5º recusado · entrada duplicada · só anfitrião inicia/muda mapa · chat e filtro · PRONTO · convite (aceite, recusa, sala cheia) · presença · contagem e mesma seed/mapa para todos · bloqueio de entrada em partida · sincronização de posição, tiro, dano só ao alvo, eliminação · saneamento de dados · lixo/flood · queda e reconexão (com e sem token) em partida e no lobby · token falso · anfitrião caindo · resultado e volta ao lobby · fantasmas removidos · `/health`.

## NÃO testado / depende de você
- **Nenhum teste com o HTML do jogo** (não recebi o arquivo). Lobby 3D, botões, tela de resultado, câmera/interpolação dos jogadores remotos: pendentes.
- Teste em celulares reais, rede móvel e Render real (latência, sono do plano grátis).
- **Dano e vida são confiados ao cliente** (quem atira informa o acerto). O servidor limita e valida os dados, mas não impede trapaça. Servidor autoritativo exigiria mover a lógica de combate para ele.
- Lista de amigos fica no aparelho (apelidos); não há contas nem banco de dados. Amigos persistentes entre aparelhos exigiriam banco + login.
- Estado das salas fica em memória: reiniciar o servidor derruba todas as salas.
