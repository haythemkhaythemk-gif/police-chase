const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

const { normalizeRoomConfig, pickSoundIndex, ROUND_SECONDS } = require('./settings');
const { ballHitsBarrier } = require('./geometry');

const TICK_MS = 16;

function createGameServer({ roomId, key, onLog = () => {}, config = {} }) {
  // Room settings are supplied once by the trusted host process and never
  // change during the room, even if a client sends its own "settings" message.
  const settings = normalizeRoomConfig(config);
  const { roundSeconds, ballRadius, map } = settings;
  const catchDistance = ballRadius * 2;
  // Convert normalized x/y into board units where one unit is the smaller
  // canvas side, matching the radius and barrier thickness on both screens.
  const scaleX = settings.aspect >= 1 ? settings.aspect : 1;
  const scaleY = settings.aspect >= 1 ? 1 : 1 / settings.aspect;

  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/plain' });
    response.end('Police Chase room server\n');
  });
  const wss = new WebSocketServer({ noServer: true });

  const players = new Map();
  let hostId = null;
  let roles = [];
  let timeLeft = roundSeconds;
  let round = 0;
  let running = false;
  let matchId = null;
  let nextRoundTimer = null;
  let tickTimer = null;
  let ended = false;
  // Each sound library remembers its own previous variation so it never
  // repeats itself immediately. The chosen index is sent with the result so
  // both players hear the same sound for the same event.
  const lastSoundIndex = { collision: -1, capture: -1 };

  const log = (text) => onLog(text);

  function activePlayers() {
    return Array.from(players.values()).filter((player) => !player.left);
  }

  function connectedActivePlayers() {
    return activePlayers().filter((player) => player.socket && player.socket.readyState === 1);
  }

  function soundFor(reason) {
    const kind = reason === 'barrier' ? 'collision' : reason === 'catch' ? 'capture' : null;
    if (!kind) return null;
    const index = pickSoundIndex(kind, lastSoundIndex[kind]);
    lastSoundIndex[kind] = index;
    return { kind, index };
  }

  function broadcast(payload) {
    const message = JSON.stringify(payload);
    for (const player of players.values()) {
      if (player.socket && player.socket.readyState === 1) {
        player.socket.send(message);
      }
    }
  }

  function send(socket, payload) {
    if (socket && socket.readyState === 1) socket.send(JSON.stringify(payload));
  }

  function letterMap() {
    const mapping = {};
    for (const player of activePlayers()) mapping[player.id] = player.letter || null;
    return mapping;
  }

  function snapshot() {
    return {
      type: 'state',
      roomId,
      round,
      roundSeconds,
      ballRadius,
      timeLeft: Math.max(0, Math.round(timeLeft * 10) / 10),
      running,
      ended,
      matchId,
      letters: letterMap(),
      players: activePlayers().map((player) => ({
        id: player.id,
        role: player.role,
        x: Math.round(player.x * 10000) / 10000,
        y: Math.round(player.y * 10000) / 10000,
        connected: player.socket && player.socket.readyState === 1,
      })),
    };
  }

  function resetPositions() {
    const spots = [
      { x: 0.12, y: 0.5 },
      { x: 0.88, y: 0.5 },
    ];
    let index = 0;
    for (const player of activePlayers()) {
      const spot = spots[index++ % spots.length];
      player.x = spot.x;
      player.y = spot.y;
    }
  }

  function startRound() {
    if (activePlayers().length < 2) return;
    round += 1;
    timeLeft = roundSeconds;
    ended = false;
    matchId = crypto.randomUUID();
    running = true;
    resetPositions();
    log(`Round ${round} started.`);
    broadcast({ type: 'round_start', round, matchId, roles: roleMap() });
    broadcast(snapshot());
  }

  function roleMap() {
    const mapping = {};
    for (const player of activePlayers()) mapping[player.id] = player.role;
    return mapping;
  }

  function endRound(winnerRole, reason = 'catch', loserId = null) {
    if (ended) return;
    ended = true;
    running = false;
    const playedAt = new Date().toISOString();
    const sound = soundFor(reason);
    log(`Round ${round} won by ${winnerRole}${reason === 'barrier' ? ' (danger barrier)' : ''}.`);
    broadcast({
      type: 'result',
      winner: winnerRole,
      reason,
      loserId,
      winnerId: activePlayers().find((player) => player.role === winnerRole)?.id,
      matchId,
      roomId,
      round,
      playedAt,
      roles: roleMap(),
      sound,
    });
    broadcast(snapshot());

    // Roles alternate deterministically for the next round. A player who used
    // RETURN TO MENU is released once the round is over, so a replacement can
    // join without the remaining player being disconnected or penalised.
    for (const player of activePlayers()) {
      player.role = player.role === 'police' ? 'criminal' : 'police';
    }
    for (const player of Array.from(players.values())) {
      if (player.left) players.delete(player.id);
    }
    nextRoundTimer = setTimeout(startRound, 3000);
  }

  function bothConnected() {
    // A player who deliberately left is not counted. The remaining player can
    // keep controlling their ball instead of the round being cancelled.
    const active = activePlayers();
    return active.length >= 1 && active.every((player) => player.socket && player.socket.readyState === 1);
  }

  function checkOutcome() {
    if (!running || ended || !bothConnected()) return;
    const list = activePlayers();
    // Danger barriers are checked first: touching one loses the round
    // immediately, regardless of roles, movement speed or the catch distance.
    for (const player of list) {
      if (ballHitsBarrier(map.barriers, player.x, player.y, ballRadius, scaleX, scaleY)) {
        const opponent = list.find((candidate) => candidate !== player);
        const winnerRole = opponent ? opponent.role : (player.role === 'police' ? 'criminal' : 'police');
        endRound(winnerRole, 'barrier', player.id);
        return;
      }
    }
    const police = list.find((player) => player.role === 'police');
    const criminal = list.find((player) => player.role === 'criminal');
    if (!police || !criminal) return;
    const distance = Math.hypot(police.x - criminal.x, police.y - criminal.y);
    if (distance <= catchDistance) {
      endRound('police');
    } else if (timeLeft <= 0) {
      timeLeft = 0;
      // With two players the criminal wins on time, as before. If the other
      // player left deliberately, the remaining player wins the finished round.
      endRound(criminal ? 'criminal' : police ? 'police' : (list[0] && list[0].role) || 'criminal', 'timeout');
    }
  }

  function tick() {
    if (running && bothConnected()) {
      timeLeft -= TICK_MS / 1000;
      checkOutcome();
    }
    broadcast(snapshot());
  }

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    if (url.searchParams.get('room') !== roomId || url.searchParams.get('key') !== key) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const playerId = url.searchParams.get('player') || crypto.randomUUID();
    if (!players.has(playerId) && activePlayers().length >= 2) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      log('Rejected a third player.');
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, { playerId });
    });
  });

  wss.on('connection', (socket, context) => {
    const playerId = context.playerId;
    let player = players.get(playerId);
    const otherActive = activePlayers();
    if (!player) {
      player = { id: playerId, socket: null, x: 0.5, y: 0.5, role: 'police', letter: null, left: false };
      players.set(playerId, player);
      if (!hostId) hostId = playerId;
      if (otherActive.length === 0) {
        roles = Math.random() < 0.5 ? ['police', 'criminal'] : ['criminal', 'police'];
        player.role = roles[0];
      } else if (otherActive.length === 1) {
        // A replacement takes the role opposite the remaining player.
        player.role = otherActive[0].role === 'police' ? 'criminal' : 'police';
      } else {
        player.role = 'police';
      }
    } else if (player.left) {
      // The same person returning from the menu resumes their place.
      player.left = false;
      player.socket = null;
    }
    if (player.socket && player.socket !== socket) player.socket.close();
    player.socket = socket;

    send(socket, {
      type: 'welcome',
      playerId,
      role: player.role,
      roomId,
      config: settings,
      letters: letterMap(),
      letter: player.letter,
      isHost: player.id === hostId,
    });
    broadcast({ type: 'status', connected: connectedActivePlayers().length, total: activePlayers().length });
    log(`Player connected: ${playerId} (${player.role}).`);

    if (activePlayers().length === 2 && !running && !nextRoundTimer) startRound();
    else broadcast(snapshot());

    socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      // RETURN TO MENU: mark this player as deliberately gone so their socket
      // closing does not cancel the round for the player who stays.
      if (message.type === 'leave') {
        if (player.left) return;
        player.left = true;
        player.letter = null;
        if (!running) players.delete(playerId);
        broadcast({ type: 'status', connected: connectedActivePlayers().length, total: activePlayers().length });
        broadcast(snapshot());
        log(`Player left the room: ${playerId}.`);
        return;
      }

      // Player identity: exactly one uppercase letter, unique in this room.
      // Clients may ask again after a rejection, but never bypass validation.
      if (message.type === 'letter') {
        const value = typeof message.letter === 'string'
          ? message.letter.trim().toUpperCase()
          : '';
        if (!/^[A-Z]$/.test(value)) {
          send(socket, { type: 'letter_error', message: 'Choose exactly one letter from A to Z.' });
          return;
        }
        const taken = activePlayers().find(
          (candidate) => candidate !== player && candidate.letter === value,
        );
        if (taken) {
          send(socket, { type: 'letter_error', message: `Letter ${value} is already taken. Choose another.` });
          return;
        }
        player.letter = value;
        log(`Player ${playerId} chose letter ${value}.`);
        broadcast({ type: 'letters', letters: letterMap() });
        return;
      }

      // Any attempt to change room settings after creation is ignored.
      if (message.type === 'config' || message.type === 'settings') {
        send(socket, { type: 'notice', message: 'Room settings are fixed for this room.' });
        return;
      }

      // The ball follows the cursor exactly; the server stays authoritative for
      // clamping, collisions, timer and results. Barriers never alter movement.
      if ((message.type === 'position' || message.type === 'target') && !ended) {
        const x = Number(message.x);
        const y = Number(message.y);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          player.x = Math.min(1 - ballRadius, Math.max(ballRadius, x));
          player.y = Math.min(1 - ballRadius, Math.max(ballRadius, y));
          checkOutcome();
        }
      }
    });

    socket.on('close', () => {
      if (player.socket === socket) player.socket = null;
      broadcast({ type: 'status', connected: connectedActivePlayers().length, total: activePlayers().length });
      if (player.left) return;
      log(`Player disconnected: ${playerId}.`);
      if (!running) return;
      // Give the player a short window to reconnect before cancelling the round.
      setTimeout(() => {
        if (running && !player.socket && !player.left && activePlayers().length >= 2) {
          endRound('criminal', 'timeout');
        }
      }, 10000);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      tickTimer = setInterval(tick, TICK_MS);
      resolve({
        port: server.address().port,
        close: () => {
          clearInterval(tickTimer);
          clearTimeout(nextRoundTimer);
          for (const player of players.values()) {
            if (player.socket) player.socket.close();
          }
          wss.close();
          server.close();
        },
      });
    });
  });
}

module.exports = { createGameServer, ROUND_SECONDS };
