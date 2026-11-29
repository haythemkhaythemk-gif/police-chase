const assert = require('node:assert/strict');
const WebSocket = require('ws');

const { createGameServer } = require('../src/server');
const { makeLink, parseLink, websocketUrl } = require('../src/link');
const { createStorage } = require('../src/storage');
const {
  normalizeRoundSeconds,
  normalizeBallRadius,
  normalizeMap,
  normalizeRoomConfig,
  pickSoundIndex,
  SOUND_VARIATIONS,
  ROUND_SECONDS,
} = require('../src/settings');
const { ballHitsBarrier } = require('../src/geometry');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

function send(client, payload) {
  client.ws.send(JSON.stringify(payload));
}

function waitFor(messages, predicate, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      const found = messages.find(predicate);
      if (found) return resolve(found);
      if (Date.now() - started > timeout) return reject(new Error('Timed out waiting for message.'));
      setTimeout(check, 20);
    };
    check();
  });
}

function closeServer(server, clients = []) {
  for (const client of clients) client.ws.close();
  server.close();
}

async function main() {
  // Link helpers
  const link = makeLink({ tunnelUrl: 'https://abc.trycloudflare.com', roomId: 'room1', key: 'k' });
  assert.deepEqual(parseLink(link), {
    tunnelUrl: 'https://abc.trycloudflare.com',
    roomId: 'room1',
    key: 'k',
  });
  assert.match(websocketUrl(parseLink(link)), /^wss:\/\/abc\.trycloudflare\.com\/ws\?/);

  // SQLite persistence
  const dbPath = path.join(os.tmpdir(), `pc-test-${Date.now()}.db`);
  const storage = createStorage(dbPath);
  const playerId = storage.getPlayerId();
  const matchId = 'match-' + Date.now();
  assert.equal(storage.recordMatch({
    matchId, playerId, role: 'police', result: 'win', captures: true, escapes: false,
  }), true);
  assert.equal(storage.recordMatch({
    matchId, playerId, role: 'police', result: 'win', captures: true, escapes: false,
  }), false); // duplicate ignored
  assert.equal(storage.getStats().captures, 1);
  storage.close();
  fs.unlinkSync(dbPath);

  // New: map persistence (survives reopening the app's database).
  const mapsPath = path.join(os.tmpdir(), `pc-maps-test-${Date.now()}.db`);
  const mapsStore = createStorage(mapsPath);
  const savedMapId = mapsStore.saveMap({
    name: 'Main map',
    data: { barriers: [{ type: 'rect', x: 0.2, y: 0.2, w: 0.3, h: 0.1, thickness: 0.006 }] },
  });
  assert.ok(savedMapId);
  assert.equal(mapsStore.listMaps()[0].name, 'Main map');
  mapsStore.close();
  const reopenedStore = createStorage(mapsPath);
  const persisted = reopenedStore.listMaps();
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].data.barriers.length, 1);
  assert.equal(reopenedStore.renameMap(savedMapId, 'Renamed map'), true);
  assert.equal(reopenedStore.listMaps()[0].name, 'Renamed map');
  assert.equal(reopenedStore.deleteMap(savedMapId), true);
  assert.equal(reopenedStore.listMaps().length, 0);
  reopenedStore.close();
  fs.unlinkSync(mapsPath);

  // New: settings validation.
  assert.equal(ROUND_SECONDS, 60);
  assert.equal(normalizeRoundSeconds(1), 1);
  assert.equal(normalizeRoundSeconds(3600), 3600);
  assert.equal(normalizeRoundSeconds('45'), 45);
  for (const invalid of [0, -1, 3601, 1.5, 'sixty', null]) {
    assert.throws(() => normalizeRoundSeconds(invalid));
  }
  assert.equal(normalizeBallRadius(0.02), 0.02);
  assert.equal(normalizeBallRadius(), 0.028);
  assert.throws(() => normalizeBallRadius(0));
  assert.throws(() => normalizeBallRadius(1));
  const cleanedMap = normalizeMap({
    barriers: [
      { type: 'rect', x: 0.4, y: 0.4, w: 0.2, h: 0.1, thickness: 0.006 },
      { type: 'freehand', points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }], thickness: 0.008 },
      { type: 'freehand', points: [{ x: 0.1, y: 0.1 }] }, // ignored: not a path
    ],
  });
  assert.equal(cleanedMap.barriers.length, 2);
  assert.equal(cleanedMap.barriers[0].type, 'rect');
  assert.equal(cleanedMap.barriers[1].points.length, 2);
  const background = 'data:image/jpeg;base64,QUJD';
  assert.equal(normalizeMap({ barriers: [], backgroundImage: background }).backgroundImage, background);
  assert.equal(normalizeMap({ barriers: [], backgroundImage: 'https://example.test/a.jpg' }).backgroundImage, undefined);
  for (const kind of Object.keys(SOUND_VARIATIONS)) {
    let previous = -1;
    for (let i = 0; i < 12; i += 1) {
      const index = pickSoundIndex(kind, previous);
      assert.ok(index >= 0 && index < SOUND_VARIATIONS[kind]);
      if (SOUND_VARIATIONS[kind] > 1) assert.notEqual(index, previous);
      previous = index;
    }
  }
  const defaults = normalizeRoomConfig();
  assert.equal(defaults.roundSeconds, 60);
  assert.equal(defaults.ballRadius, 0.028);

  // New: geometry uses the outline, thickness, ball radius and board aspect.
  const rectBarrier = [{ type: 'rect', x: 0.45, y: 0.45, w: 0.1, h: 0.1, thickness: 0.006 }];
  assert.equal(ballHitsBarrier(rectBarrier, 0.5, 0.5, 0.028, 1, 1), false);
  assert.equal(ballHitsBarrier(rectBarrier, 0.45, 0.5, 0.028, 1, 1), true);
  const lineBarrier = [{ type: 'freehand', points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }], thickness: 0.008 }];
  assert.equal(ballHitsBarrier(lineBarrier, 0.5, 0.5, 0.02, 1, 1), true);
  assert.equal(ballHitsBarrier(lineBarrier, 0.5, 0.3, 0.02, 1, 1), false);
  const edgeBarrier = [{ type: 'rect', x: 0.55, y: 0.4, w: 0.2, h: 0.2, thickness: 0.01 }];
  assert.equal(ballHitsBarrier(edgeBarrier, 0.51, 0.5, 0.04, 1, 1), true);
  assert.equal(ballHitsBarrier(edgeBarrier, 0.51, 0.5, 0.04, 1100 / 760, 1), false);

  // Original authoritative server behaviour (defaults preserved).
  const roomId = 'aaaaaaaaaaaa';
  const key = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const server = await createGameServer({ roomId, key });
  const base = `ws://127.0.0.1:${server.port}/ws?room=${roomId}&key=${key}`;
  const first = await connect(`${base}&player=p1`);
  const second = await connect(`${base}&player=p2`);
  const welcome1 = await waitFor(first.messages, (m) => m.type === 'welcome');
  const welcome2 = await waitFor(second.messages, (m) => m.type === 'welcome');
  assert.notEqual(welcome1.role, welcome2.role);
  assert.equal(welcome1.config.roundSeconds, 60);

  // Third player is rejected.
  await new Promise((resolve) => {
    const third = new WebSocket(`${base}&player=p3`);
    third.on('unexpected-response', () => resolve());
    third.on('error', () => resolve());
    third.on('open', () => third.close());
  });

  await waitFor(second.messages, (m) => m.type === 'round_start');
  const police = welcome1.role === 'police' ? first : second;
  const criminal = welcome1.role === 'police' ? second : first;
  const state = await waitFor(police.messages, (m) => m.type === 'state' && m.players.length === 2);

  // A position update moves the ball immediately (no speed-limited stepping).
  const criminalPlayer = state.players.find((p) => p.role === 'criminal');
  const policeId = police === first ? 'p1' : 'p2';
  police.ws.send(JSON.stringify({ type: 'position', x: criminalPlayer.x, y: criminalPlayer.y }));
  const moved = await waitFor(police.messages, (m) => {
    if (m.type !== 'state') return false;
    const self = m.players.find((p) => p.id === policeId);
    return self && self.x === criminalPlayer.x && self.y === criminalPlayer.y;
  }, 2000);
  assert.equal(moved.players.find((p) => p.id === policeId).x, criminalPlayer.x);

  const result = await waitFor(first.messages, (m) => m.type === 'result', 6000);
  assert.equal(result.winner, 'police');
  assert.ok(result.matchId);
  assert.equal(result.sound.kind, 'capture');
  assert.ok(result.sound.index >= 0 && result.sound.index < SOUND_VARIATIONS.capture);

  // Roles alternate deterministically in the next round.
  const nextRound = await waitFor(first.messages, (m) => m.type === 'round_start' && m.round === 2, 6000);
  assert.equal(nextRound.roles.p1, welcome1.role === 'police' ? 'criminal' : 'police');
  assert.equal(nextRound.roles.p2, welcome2.role === 'police' ? 'criminal' : 'police');

  closeServer(server, [first, second]);

  // New: fully custom duration and immutability of settings after creation.
  const shortConfig = normalizeRoomConfig({ roundSeconds: 1, map: { barriers: [] } });
  const shortServer = await createGameServer({
    roomId: 'cccccccccccc',
    key: 'dddddddddddddddddddddddd',
    config: shortConfig,
  });
  const shortBase = `ws://127.0.0.1:${shortServer.port}/ws?room=cccccccccccc&key=dddddddddddddddddddddddd`;
  const shortA = await connect(`${shortBase}&player=s1`);
  const shortB = await connect(`${shortBase}&player=s2`);
  const shortWelcome = await waitFor(shortA.messages, (m) => m.type === 'welcome');
  assert.equal(shortWelcome.config.roundSeconds, 1);
  send(shortB, { type: 'settings', roundSeconds: 3600, ballRadius: 0.06 });
  await waitFor(shortB.messages, (m) => m.type === 'notice');
  const timeoutResult = await waitFor(shortA.messages, (m) => m.type === 'result', 4000);
  assert.equal(timeoutResult.winner, 'criminal');
  assert.equal(timeoutResult.sound, null);
  closeServer(shortServer, [shortA, shortB]);

  // New: combined session - letters, custom ball radius, map synchronization,
  // free movement through a barrier and authoritative barrier elimination.
  const barrier = { type: 'rect', x: 0.55, y: 0.4, w: 0.2, h: 0.2, thickness: 0.01 };
  const sessionConfig = normalizeRoomConfig({
    roundSeconds: 10,
    ballRadius: 0.04,
    map: { barriers: [barrier], backgroundImage: background },
    aspect: 1100 / 760,
  });
  const sessionServer = await createGameServer({
    roomId: 'eeeeeeeeeeee',
    key: 'ffffffffffffffffffffffff',
    config: sessionConfig,
  });
  const sessionBase = `ws://127.0.0.1:${sessionServer.port}/ws?room=eeeeeeeeeeee&key=ffffffffffffffffffffffff`;
  const p1 = await connect(`${sessionBase}&player=q1`);
  const p2 = await connect(`${sessionBase}&player=q2`);
  const welcomeP1 = await waitFor(p1.messages, (m) => m.type === 'welcome');
  const welcomeP2 = await waitFor(p2.messages, (m) => m.type === 'welcome');
  assert.equal(welcomeP1.config.ballRadius, 0.04);
  assert.deepEqual(welcomeP2.config.map.barriers, [barrier]);
  assert.equal(welcomeP2.config.map.backgroundImage, background);

  send(p1, { type: 'letter', letter: '12' });
  await waitFor(p1.messages, (m) => m.type === 'letter_error');
  send(p1, { type: 'letter', letter: 'a' });
  await waitFor(p2.messages, (m) => m.type === 'letters' && m.letters.q1 === 'A');
  send(p2, { type: 'letter', letter: 'A' });
  const duplicate = await waitFor(p2.messages, (m) => m.type === 'letter_error');
  assert.match(duplicate.message, /taken/);
  send(p2, { type: 'letter', letter: 'b' });
  await waitFor(p1.messages, (m) => m.type === 'letters' && m.letters.q2 === 'B');
  await waitFor(p1.messages, (m) => m.type === 'round_start');

  // The inside of the rectangle is not a wall: movement is accepted and the
  // ball is not slowed, bounced or clamped away from the requested position.
  send(p2, { type: 'position', x: 0.65, y: 0.5 });
  const inside = await waitFor(p1.messages, (m) => {
    if (m.type !== 'state') return false;
    const player = m.players.find((candidate) => candidate.id === 'q2');
    return player && player.x === 0.65 && player.y === 0.5;
  }, 2000);
  assert.equal(inside.players.find((candidate) => candidate.id === 'q2').x, 0.65);

  // Touching the outline eliminates that player immediately.
  send(p2, { type: 'position', x: 0.55, y: 0.5 });
  const barrierResult = await waitFor(p1.messages, (m) => m.type === 'result', 3000);
  assert.equal(barrierResult.reason, 'barrier');
  assert.equal(barrierResult.loserId, 'q2');
  assert.equal(barrierResult.winner, welcomeP1.role);
  assert.equal(barrierResult.sound.kind, 'collision');

  // Letters stay with their player identity when roles switch.
  const nextSessionRound = await waitFor(p1.messages, (m) => m.type === 'round_start' && m.round === 2, 6000);
  assert.equal(nextSessionRound.roles.q1, welcomeP1.role === 'police' ? 'criminal' : 'police');
  const letterState = await waitFor(p1.messages, (m) => m.type === 'state' && m.round === 2 && m.letters.q1 === 'A');
  assert.equal(letterState.letters.q2, 'B');
  closeServer(sessionServer, [p1, p2]);

  // RETURN TO MENU must not cancel the round for the player who stays.
  const leaveServer = await createGameServer({
    roomId: 'gggggggggggg',
    key: 'hhhhhhhhhhhhhhhhhhhhhhhh',
    config: normalizeRoomConfig({ roundSeconds: 30, map: { barriers: [] } }),
  });
  const leaveBase = `ws://127.0.0.1:${leaveServer.port}/ws?room=gggggggggggg&key=hhhhhhhhhhhhhhhhhhhhhhhh`;
  const l1 = await connect(`${leaveBase}&player=l1`);
  const l2 = await connect(`${leaveBase}&player=l2`);
  await waitFor(l1.messages, (m) => m.type === 'round_start');
  send(l2, { type: 'leave' });
  await waitFor(l1.messages, (m) => m.type === 'status' && m.total === 1);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(!l1.messages.some((m) => m.type === 'result'), 'leaving must not interrupt the remaining player');
  closeServer(leaveServer, [l1, l2]);

  console.log('All server tests passed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
