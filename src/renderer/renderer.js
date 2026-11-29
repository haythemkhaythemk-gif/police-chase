const $ = (id) => document.getElementById(id);

const lobby = $('lobby');
const gameScreen = $('game');
const canvas = $('board');
const ctx = canvas.getContext('2d');

// index.html lives in src/renderer, while the audio files are packaged in the
// project-root assets folder. Resolve from the document URL so it works both
// from source and from inside app.asar.
const AUDIO_BASE = new URL('../../assets/audio/', document.baseURI).href;
const audioUrl = (name) => `${AUDIO_BASE}${name}`;

// Two independent music tracks. The same track keeps playing while the player
// moves between the menu, room setup and waiting screens.
const menuMusic = new Audio(audioUrl('menu.mp3'));
const gameplayMusic = new Audio(audioUrl('gameplay.mp3'));
menuMusic.loop = true;
gameplayMusic.loop = true;
let musicMode = null;

// Two completely separate effect libraries. Every entry in a library uses
// only that library's file; no collision entry can select a capture file and
// no capture entry can select a collision file.
const COLLISION_SOUNDS = Object.freeze([
  { file: audioUrl('collision.mp3'), start: 0.12, duration: 0.42, rate: 1 },
  { file: audioUrl('collision.mp3'), start: 0.58, duration: 0.38, rate: 1.08 },
  { file: audioUrl('collision.mp3'), start: 1.05, duration: 0.34, rate: 0.94 },
  { file: audioUrl('collision.mp3'), start: 1.55, duration: 0.36, rate: 1.14 },
]);
const CAPTURE_SOUNDS = Object.freeze([
  { file: audioUrl('capture.mp3'), start: 0.52, duration: 0.85, rate: 1 },
  { file: audioUrl('capture.mp3'), start: 1.60, duration: 0.85, rate: 1.06 },
  { file: audioUrl('capture.mp3'), start: 2.70, duration: 0.85, rate: 0.94 },
  { file: audioUrl('capture.mp3'), start: 4.10, duration: 0.85, rate: 1.12 },
]);
const lastSoundIndex = { collision: -1, capture: -1 };
const activeEffects = new Set();
let lastEffectKey = null;

let playerId = null;
let stats = null;
let socket = null;
let isHost = false;
let baseSocketUrl = null;
let reconnectTimer = null;
let manualDisconnect = false;
let myRole = null;
let roles = {};
let authoritative = new Map();
let localPosition = null;
let timeLeft = 60;
let running = false;
let matchId = null;
const recordedMatches = new Set();

// Room settings come from the server; the lobby controls are host-only.
let roomConfig = {
  roundSeconds: 60,
  ballRadius: 0.028,
  map: { barriers: [] },
  aspect: typeof window.innerWidth === 'number' && window.innerHeight
    ? window.innerWidth / window.innerHeight
    : 1100 / 760,
};
let letters = {};
let desiredLetter = null;
let cachedMaps = [];
let draftMap = null;
let selectedBackground = null;
let backgroundImageElement = null;
let editorBackgroundImageElement = null;

// Map editor state.
const editorCanvas = $('editorCanvas');
const editorCtx = editorCanvas.getContext('2d');
let editorMap = { barriers: [] };
let editorTool = 'freehand';
let editorThickness = 0.006;
let editorUndo = [];
let editorRedo = [];
let editorSelection = -1;
let drawingBarrier = null;
const clone = (value) => JSON.parse(JSON.stringify(value));

function applyConfig(config) {
  if (!config) return;
  roomConfig = {
    roundSeconds: config.roundSeconds || 60,
    ballRadius: config.ballRadius || 0.028,
    map: config.map || { barriers: [] },
    aspect: config.aspect || roomConfig.aspect,
  };
  // The server distributes the host's visual background with the room config,
  // so the guest never has to choose a file.
  loadBackgroundImage(roomConfig.map && roomConfig.map.backgroundImage);
  timeLeft = roomConfig.roundSeconds;
  $('timer').textContent = String(roomConfig.roundSeconds);
}

function renderLetters() {
  const labels = [];
  for (const [id, letter] of Object.entries(letters)) {
    if (letter) labels.push(`${id === playerId ? 'YOU' : 'P2'}: ${letter}`);
  }
  $('letters').textContent = labels.join('   ');
}

function showError(message) {
  $('error').textContent = message || '';
}

function renderStats() {
  if (!stats) return;
  $('stats').textContent =
    `Victories: ${stats.totalVictories}   Captures: ${stats.captures}   ` +
    `Escapes: ${stats.escapes}   Matches: ${stats.totalMatches}`;
  $('score').textContent = `W:${stats.totalVictories} C:${stats.captures} E:${stats.escapes}`;
}

async function refreshStats() {
  stats = await window.gameApi.getStats();
  renderStats();
}

function setScreen(screen) {
  lobby.classList.toggle('hidden', screen !== 'lobby');
  gameScreen.classList.toggle('hidden', screen !== 'game');
  if (screen === 'game') resizeCanvas();
}

// ---------------------------------------------------------------------------
// Audio: two looping music tracks and two independent effect libraries.
// ---------------------------------------------------------------------------
const VOLUME_KEYS = {
  menu: 'pc.menuVolume',
  game: 'pc.gameVolume',
  sfx: 'pc.sfxVolume',
};

function storedVolume(key, fallback) {
  const raw = localStorage.getItem(key);
  const value = Number(raw);
  return raw === null || !Number.isFinite(value) ? fallback : Math.min(100, Math.max(0, value));
}

function applyVolumes() {
  const menu = storedVolume(VOLUME_KEYS.menu, 60);
  const game = storedVolume(VOLUME_KEYS.game, 70);
  const sfx = storedVolume(VOLUME_KEYS.sfx, 85);
  menuMusic.volume = menu / 100;
  gameplayMusic.volume = game / 100;
  for (const effect of activeEffects) effect.volume = sfx / 100;
  $('menuVolume').value = String(menu);
  $('gameVolume').value = String(game);
  $('sfxVolume').value = String(sfx);
  $('menuVolumeValue').textContent = `${menu}%`;
  $('gameVolumeValue').textContent = `${game}%`;
  $('sfxVolumeValue').textContent = `${sfx}%`;
}

for (const key of ['menuVolume', 'gameVolume', 'sfxVolume']) {
  $(key).addEventListener('input', () => {
    const storageKey = VOLUME_KEYS[key === 'menuVolume' ? 'menu' : key === 'gameVolume' ? 'game' : 'sfx'];
    localStorage.setItem(storageKey, $(key).value);
    applyVolumes();
  });
}

function startMusic(audio) {
  const promise = audio.play();
  if (promise && promise.catch) promise.catch(() => {});
  return promise;
}

function setMusicMode(mode) {
  const next = mode === 'game' ? gameplayMusic : menuMusic;
  const previous = musicMode === 'game' ? gameplayMusic : menuMusic;
  // Keep the current position when switching back; only pause the other track.
  if (musicMode !== null && previous !== next) previous.pause();
  musicMode = mode;
  startMusic(next);
}

// Chromium requires a user gesture before audio can start. Keep these
// listeners until playback actually succeeds; a failed first attempt must not
// leave the game silent forever.
function removeUnlockListeners() {
  document.removeEventListener('pointerdown', unlockMusic);
  document.removeEventListener('keydown', unlockMusic);
}
function unlockMusic() {
  if (!musicMode) return;
  const audio = musicMode === 'game' ? gameplayMusic : menuMusic;
  const promise = audio.play();
  if (!promise || !promise.then) {
    removeUnlockListeners();
    return;
  }
  promise.then(removeUnlockListeners).catch(() => {});
}
document.addEventListener('pointerdown', unlockMusic);
document.addEventListener('keydown', unlockMusic);

function pickVariationIndex(library, category, forcedIndex) {
  if (library.length === 0) return -1;
  if (library.length === 1) return 0;
  if (Number.isInteger(forcedIndex) && forcedIndex >= 0 && forcedIndex < library.length) return forcedIndex;
  let index = lastSoundIndex[category];
  while (index === lastSoundIndex[category]) index = Math.floor(Math.random() * library.length);
  return index;
}

function playSoundEffect(category, forcedIndex) {
  const library = category === 'collision' ? COLLISION_SOUNDS : CAPTURE_SOUNDS;
  const index = pickVariationIndex(library, category, forcedIndex);
  if (index < 0) return;
  lastSoundIndex[category] = index;
  const variation = library[index];
  const audio = new Audio(variation.file);
  audio.preload = 'auto';
  audio.volume = storedVolume(VOLUME_KEYS.sfx, 85) / 100;
  audio.playbackRate = variation.rate;
  const seekToVariation = () => {
    try { audio.currentTime = variation.start; } catch { /* metadata not ready yet */ }
  };
  seekToVariation();
  audio.addEventListener('loadedmetadata', seekToVariation, { once: true });
  activeEffects.add(audio);
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    activeEffects.delete(audio);
    try { audio.pause(); audio.src = ''; } catch { /* ignore */ }
  };
  audio.addEventListener('ended', finish);
  audio.addEventListener('error', finish);
  setTimeout(finish, (variation.duration / variation.rate) * 1000 + 120);
  const promise = audio.play();
  if (promise && promise.catch) promise.catch(finish);
}

function playResultSound(message) {
  const key = `${message.matchId || ''}:${message.reason || ''}:${message.loserId || ''}`;
  // One result message is one sound event, even though both clients receive it.
  if (lastEffectKey === key) return;
  lastEffectKey = key;
  const kind = message.sound && message.sound.kind;
  if (kind !== 'collision' && kind !== 'capture') return;
  playSoundEffect(kind, message.sound.index);
}

function resizeCanvas() {
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  localPosition = null;
}

function clampToBoard(px, py) {
  // Same normalized bounds (and ball radius) used by the authoritative server.
  const radius = roomConfig.ballRadius;
  const x = Math.min(1 - radius, Math.max(radius, px / canvas.width));
  const y = Math.min(1 - radius, Math.max(radius, py / canvas.height));
  return { x: x * canvas.width, y: y * canvas.height };
}

window.addEventListener('resize', resizeCanvas);
resizeCanvas();

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  } else {
    fallbackCopy(text);
  }
}

function fallbackCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  document.execCommand('copy');
  document.body.removeChild(area);
}

function showLetterPrompt({ title = 'CHOOSE YOUR LETTER', message = '', initial = '', onConfirm }) {
  $('letterTitle').textContent = title;
  $('letterMessage').textContent = message;
  $('letterInput').value = initial || '';
  $('letterError').textContent = '';
  $('letterModal').classList.remove('hidden');
  $('letterInput').focus();
  $('letterOk').onclick = () => {
    const letter = $('letterInput').value.trim().toUpperCase();
    if (!/^[A-Z]$/.test(letter)) {
      $('letterError').textContent = 'Enter exactly one letter from A to Z.';
      return;
    }
    $('letterModal').classList.add('hidden');
    desiredLetter = letter;
    drawBallPreview();
    onConfirm(letter);
  };
  $('letterCancel').onclick = () => $('letterModal').classList.add('hidden');
}

$('letterInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('letterOk').click();
});

$('createBtn').addEventListener('click', () => {
  showError('');
  showLetterPrompt({
    message: 'Your ball will display this letter. It stays with you when roles switch.',
    initial: desiredLetter,
    onConfirm: () => {
      // First step only: reveal the host controls. The room is not created
      // until START ROOM is pressed, so the drawn map is included in it.
      manualDisconnect = false;
      isHost = true;
      $('hostSetup').classList.remove('hidden');
      $('joinPanel').classList.add('hidden');
      $('hostPanel').classList.add('hidden');
      updateSetupStatus();
      $('startRoomBtn').focus();
    },
  });
});

$('startRoomBtn').addEventListener('click', createRoomWithSettings);

async function createRoomWithSettings() {
  const roundSeconds = Number($('duration').value);
  if (!Number.isInteger(roundSeconds) || roundSeconds < 1 || roundSeconds > 3600) {
    showError('Duration must be a whole number from 1 to 3600 seconds.');
    return;
  }
  const settings = {
    roundSeconds,
    ballRadius: radiusFromControls(),
    map: roomMapData(),
    aspect: canvas.width / canvas.height,
  };
  manualDisconnect = false;
  isHost = true;
  $('hostSetup').classList.remove('hidden');
  $('hostPanel').classList.remove('hidden');
  $('joinPanel').classList.add('hidden');
  $('hostStatus').textContent = 'Starting server and Cloudflare tunnel...';
  $('setupStatus').textContent =
    `Starting room: ${roundSeconds}s, ${settings.ballRadius.toFixed(3)} radius, `
    + `${settings.map.barriers.length} barrier(s).`;
  $('startRoomBtn').disabled = true;
  try {
    const result = await window.gameApi.createRoom(settings);
    $('inviteLink').value = result.link;
    $('hostStatus').textContent = `Room ${result.roomId} ready. Waiting for Player 2...`;
    baseSocketUrl = result.localWebsocketUrl || result.websocketUrl;
    await openSocket(baseSocketUrl);
  } catch (error) {
    $('hostStatus').textContent = '';
    showError(`Could not create room: ${error.message || error}`);
  } finally {
    $('startRoomBtn').disabled = false;
  }
}

$('copyBtn').addEventListener('click', () => {
  const link = $('inviteLink').value;
  if (!link) return;
  copyText(link);
  $('copyBtn').textContent = 'COPIED!';
  setTimeout(() => { $('copyBtn').textContent = 'COPY'; }, 1500);
});

$('joinBtn').addEventListener('click', () => {
  showError('');
  showLetterPrompt({
    message: 'Your ball will display this letter. It stays with you when roles switch.',
    initial: desiredLetter,
    onConfirm: () => {
      manualDisconnect = false;
      isHost = false;
      $('hostSetup').classList.add('hidden');
      $('joinPanel').classList.remove('hidden');
      $('hostPanel').classList.add('hidden');
      $('inviteInput').focus();
    },
  });
});

async function connect(link) {
  showError('');
  $('joinStatus').textContent = 'Connecting...';
  try {
    if (!playerId) playerId = await window.gameApi.getPlayerId();
    const details = await window.gameApi.parseInvite(link);
    baseSocketUrl = details.websocketUrl;
    await openSocket(baseSocketUrl);
  } catch (error) {
    $('joinStatus').textContent = '';
    showError(`Invalid invitation: ${error.message || error}`);
  }
}

$('connectBtn').addEventListener('click', () => connect($('inviteInput').value));
window.gameApi.onDeepLink((link) => {
  $('inviteInput').value = link;
  showLetterPrompt({
    message: 'Choose the letter for your ball before joining this room.',
    initial: desiredLetter,
    onConfirm: () => {
      isHost = false;
      $('hostSetup').classList.add('hidden');
      $('joinPanel').classList.remove('hidden');
      $('hostPanel').classList.add('hidden');
      connect(link);
    },
  });
});
window.gameApi.onLog((text) => {
  if (!$('hostPanel').classList.contains('hidden')) $('hostStatus').textContent = text;
});

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    if (!manualDisconnect && baseSocketUrl) openSocket(baseSocketUrl);
  }, 2000);
}

async function openSocket(url) {
  manualDisconnect = false;
  clearTimeout(reconnectTimer);
  if (!playerId) playerId = await window.gameApi.getPlayerId();
  if (socket) {
    try {
      socket.onclose = null;
      socket.close();
    } catch { /* ignore */ }
  }
  const target = new URL(url);
  target.searchParams.set('player', playerId);
  socket = new WebSocket(target.toString());
  $('connection').textContent = 'Connecting';

  socket.onopen = () => {
    $('connection').textContent = 'Connected';
    if (isHost) {
      $('hostStatus').textContent = 'Connected. Waiting for Player 2...';
    } else {
      $('joinStatus').textContent = 'Connected. Waiting for the other player...';
      setScreen('game');
    }
  };

  socket.onmessage = (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    handleMessage(message);
  };

  socket.onclose = () => {
    $('connection').textContent = 'Disconnected';
    if (isHost) $('hostStatus').textContent = 'Connection lost. Reconnecting...';
    if (!manualDisconnect) scheduleReconnect();
  };

  socket.onerror = () => {
    $('connection').textContent = 'Connection error';
  };
}

function leaveRoom() {
  const leaving = socket;
  manualDisconnect = true;
  clearTimeout(reconnectTimer);
  if (leaving) {
    leaving.onclose = null;
    if (leaving.readyState === WebSocket.OPEN) {
      // The server marks this player as deliberately gone instead of ending
      // the round for the person who remains in the room.
      leaving.send(JSON.stringify({ type: 'leave' }));
      setTimeout(() => { try { leaving.close(); } catch { /* ignore */ } }, 20);
    } else {
      try { leaving.close(); } catch { /* ignore */ }
    }
  }
  socket = null;
  baseSocketUrl = null;
  running = false;
  localPosition = null;
  authoritative = new Map();
  roles = {};
  letters = {};
  myRole = null;
  matchId = null;
  lastEffectKey = null;
  $('winner').classList.add('hidden');
  $('connection').textContent = 'Disconnected';
  $('hostStatus').textContent = '';
  $('joinStatus').textContent = '';
  setMusicMode('menu');
  setScreen('lobby');
  showError('');
}

$('leaveBtn').addEventListener('click', leaveRoom);

function handleMessage(message) {
  // Messages already queued when RETURN TO MENU closes the socket must not
  // put the app back into game state.
  if (!socket) return;
  switch (message.type) {
    case 'welcome':
      playerId = message.playerId;
      myRole = message.role;
      applyConfig(message.config);
      letters = message.letters || letters;
      renderLetters();
      $('role').textContent = myRole === 'police' ? 'POLICE (blue)' : 'CRIMINAL (red)';
      // The letter is chosen before joining and confirmed by the server here.
      if (desiredLetter && socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'letter', letter: desiredLetter }));
      }
      break;
    case 'room_config':
      applyConfig(message.config);
      break;
    case 'letters':
      letters = message.letters || {};
      renderLetters();
      break;
    case 'letter_error': {
      showError(message.message || 'That letter was not accepted.');
      showLetterPrompt({
        title: 'LETTER NOT ACCEPTED',
        message: message.message || 'Choose another letter.',
        initial: desiredLetter,
        onConfirm: () => {
          showError('');
          if (socket && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'letter', letter: desiredLetter }));
          }
        },
      });
      break;
    }
    case 'notice':
      showError(message.message || '');
      break;
    case 'round_start':
      setScreen('game');
      setMusicMode('game');
      localPosition = null;
      lastEffectKey = null;
      roles = message.roles || {};
      myRole = roles[playerId] || myRole;
      $('role').textContent = myRole === 'police' ? 'POLICE (blue)' : 'CRIMINAL (red)';
      matchId = message.matchId;
      $('winner').classList.add('hidden');
      break;
    case 'state':
      timeLeft = message.timeLeft;
      running = message.running;
      matchId = message.matchId || matchId;
      if (message.roundSeconds) roomConfig.roundSeconds = message.roundSeconds;
      if (message.ballRadius) roomConfig.ballRadius = message.ballRadius;
      letters = message.letters || letters;
      renderLetters();
      // Rebuild from the authoritative list so a player who leaves is not
      // drawn as a stale ball on the remaining player's screen.
      roles = {};
      authoritative = new Map();
      for (const player of message.players) {
        roles[player.id] = player.role;
        authoritative.set(player.id, { x: player.x, y: player.y });
      }
      if (message.players.find((player) => player.id === playerId)) {
        myRole = roles[playerId];
        $('role').textContent = myRole === 'police' ? 'POLICE (blue)' : 'CRIMINAL (red)';
      }
      break;
    case 'status':
      $('connection').textContent = `${message.connected}/${message.total} connected`;
      if (isHost && message.connected < 2) {
        $('hostStatus').textContent = 'Connected. Waiting for Player 2...';
      }
      break;
    case 'result': {
      playResultSound(message);
      setMusicMode('menu');
      const myCurrentRole = (message.roles && message.roles[playerId]) || myRole;
      $('winner').textContent =
        (message.winner === myCurrentRole ? 'YOU WIN' : 'YOU LOSE') +
        ` - ${message.winner.toUpperCase()}`;
      $('winner').classList.remove('hidden');
      if (message.matchId && !recordedMatches.has(message.matchId)) {
        recordedMatches.add(message.matchId);
        window.gameApi.recordResult({
          matchId: message.matchId,
          winnerId: message.winnerId,
          role: myCurrentRole,
          roomId: message.roomId,
          playedAt: message.playedAt,
        }).then(refreshStats);
      }
      break;
    }
    default:
      break;
  }
}

function reportPointer(event) {
  if (!socket || socket.readyState !== WebSocket.OPEN || !myRole) return;
  const rect = canvas.getBoundingClientRect();
  const point = clampToBoard(event.clientX - rect.left, event.clientY - rect.top);
  // clampToBoard returns pixels; draw() expects normalized coordinates, so keep
  // the local prediction and the network message in the same normalized units.
  const normalized = { x: point.x / canvas.width, y: point.y / canvas.height };
  localPosition = normalized;
  socket.send(JSON.stringify({
    type: 'position',
    x: normalized.x,
    y: normalized.y,
  }));
}

canvas.addEventListener('pointermove', reportPointer);

// ---------------------------------------------------------------------------
// Host-only room settings: ball size, map selection and the map editor.
// ---------------------------------------------------------------------------
const RADIUS_PRESETS = { small: 0.02, medium: 0.028, large: 0.038 };

function radiusFromControls() {
  const size = $('ballSize').value;
  if (size === 'custom') return Number($('customSize').value) / 1000;
  return RADIUS_PRESETS[size] || 0.028;
}

function drawBallPreview() {
  const preview = $('ballPreview');
  const previewCtx = preview.getContext('2d');
  previewCtx.fillStyle = '#000';
  previewCtx.fillRect(0, 0, preview.width, preview.height);
  const radiusPx = Math.max(3, radiusFromControls() * preview.height * 2.2);
  drawBall(previewCtx, preview.width / 2, preview.height / 2, radiusPx, '#1565ff', desiredLetter);
}

function loadBackgroundImage(dataUrl) {
  if (!dataUrl) {
    backgroundImageElement = null;
    return;
  }
  const image = new Image();
  image.onload = () => { backgroundImageElement = image; };
  image.onerror = () => { backgroundImageElement = null; };
  image.src = dataUrl;
}

function loadEditorBackgroundImage(dataUrl) {
  if (!dataUrl) {
    editorBackgroundImageElement = null;
    return;
  }
  const image = new Image();
  image.onload = () => { editorBackgroundImageElement = image; };
  image.onerror = () => { editorBackgroundImageElement = null; };
  image.src = dataUrl;
}

function drawBackgroundImage(target, image, width, height) {
  target.fillStyle = '#000';
  target.fillRect(0, 0, width, height);
  if (!image || !image.complete || !image.naturalWidth) return;
  // Contain: keep the image proportions and letterbox any extra space.
  const imageRatio = image.naturalWidth / image.naturalHeight;
  const boardRatio = width / height;
  let drawWidth = width;
  let drawHeight = height;
  if (imageRatio > boardRatio) drawHeight = width / imageRatio;
  else drawWidth = height * imageRatio;
  target.drawImage(image, (width - drawWidth) / 2, (height - drawHeight) / 2, drawWidth, drawHeight);
}

async function compressBackgroundFile(file) {
  if (!file || !/^image\/(png|jpeg)$/.test(file.type)) {
    throw new Error('Choose a PNG or JPG image.');
  }
  const bitmap = await createImageBitmap(file);
  const sourceWidth = bitmap.width;
  const sourceHeight = bitmap.height;
  let scale = Math.min(1, 1600 / sourceWidth, 900 / sourceHeight);
  let dataUrl = '';
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(sourceWidth * scale));
    c.height = Math.max(1, Math.round(sourceHeight * scale));
    const cctx = c.getContext('2d');
    cctx.fillStyle = '#000';
    cctx.fillRect(0, 0, c.width, c.height);
    cctx.drawImage(bitmap, 0, 0, c.width, c.height);
    const quality = 0.82 - attempt * 0.1;
    dataUrl = c.toDataURL('image/jpeg', quality);
    if (dataUrl.length <= 700000) break;
    scale *= 0.8;
  }
  bitmap.close();
  if (dataUrl.length > 700000) throw new Error('The image is still too large after compression.');
  return dataUrl;
}

function updateBackgroundPreview() {
  const preview = $('backgroundPreview');
  const remove = $('removeBackgroundBtn');
  const status = $('backgroundStatus');
  if (selectedBackground) {
    preview.src = selectedBackground;
    preview.classList.remove('hidden');
    remove.classList.remove('hidden');
    status.textContent = 'Custom background selected. It is shared with the other player.';
  } else {
    preview.removeAttribute('src');
    preview.classList.add('hidden');
    remove.classList.add('hidden');
    status.textContent = '';
  }
}

function updateEditorBackgroundPreview() {
  const preview = $('editorBackgroundPreview');
  const remove = $('removeEditorBackgroundBtn');
  if (editorMap.backgroundImage) {
    preview.src = editorMap.backgroundImage;
    preview.classList.remove('hidden');
    remove.classList.remove('hidden');
  } else {
    preview.removeAttribute('src');
    preview.classList.add('hidden');
    remove.classList.add('hidden');
  }
  loadEditorBackgroundImage(editorMap.backgroundImage);
}

function selectBackgroundFromMap() {
  const data = currentMapData();
  selectedBackground = data.backgroundImage || null;
  loadBackgroundImage(selectedBackground);
  updateBackgroundPreview();
}

function roomMapData() {
  const data = currentMapData();
  if (selectedBackground) data.backgroundImage = selectedBackground;
  else delete data.backgroundImage;
  return data;
}

$('backgroundFile').addEventListener('change', async (event) => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  try {
    selectedBackground = await compressBackgroundFile(file);
    showError('');
    loadBackgroundImage(selectedBackground);
    updateBackgroundPreview();
    updateSetupStatus();
    if ($('mapSelect').value === '__draft__' && draftMap) {
      draftMap.backgroundImage = selectedBackground;
    }
  } catch (error) {
    showError(`Could not use that image: ${error.message || error}`);
    event.target.value = '';
  }
});

$('removeBackgroundBtn').addEventListener('click', () => {
  selectedBackground = null;
  loadBackgroundImage(null);
  updateBackgroundPreview();
  if ($('mapSelect').value === '__draft__' && draftMap) delete draftMap.backgroundImage;
});

$('editorBackgroundFile').addEventListener('change', async (event) => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  try {
    editorMap.backgroundImage = await compressBackgroundFile(file);
    updateEditorBackgroundPreview();
    drawEditor();
  } catch (error) {
    $('editorStatus').textContent = `Could not use that image: ${error.message || error}`;
    event.target.value = '';
  }
});

$('removeEditorBackgroundBtn').addEventListener('click', () => {
  delete editorMap.backgroundImage;
  updateEditorBackgroundPreview();
  drawEditor();
});

function updateSizeControls() {
  const custom = $('ballSize').value === 'custom';
  $('customSizeRow').classList.toggle('hidden', !custom);
  $('customSizeValue').textContent = $('customSize').value;
  drawBallPreview();
}

$('ballSize').addEventListener('change', updateSizeControls);
$('customSize').addEventListener('input', updateSizeControls);
$('duration').addEventListener('input', updateSetupStatus);

function updateSetupStatus() {
  const element = $('setupStatus');
  if (!element) return;
  const data = currentMapData();
  const count = (data.barriers || []).length;
  element.textContent = `Current selection: ${$('duration').value}s, `
    + `${count} danger barrier(s). Press START ROOM to fix these settings.`;
}

async function refreshMapSelect(selected) {
  cachedMaps = await window.gameApi.listMaps();
  const select = $('mapSelect');
  const previous = selected || select.value || '__none__';
  select.textContent = '';
  const addOption = (value, label) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  };
  addOption('__none__', 'No barriers (empty map)');
  if (draftMap) addOption('__draft__', 'Current draft');
  for (const map of cachedMaps) addOption(map.id, map.name);
  const stillExists = previous === '__none__'
    || (previous === '__draft__' && draftMap)
    || cachedMaps.some((map) => map.id === previous);
  select.value = stillExists ? previous : '__none__';
  updateSetupStatus();
}

$('mapSelect').addEventListener('change', () => {
  selectBackgroundFromMap();
  updateSetupStatus();
});

function currentMapData() {
  const selected = $('mapSelect').value;
  if (selected === '__draft__' && draftMap) return clone(draftMap);
  if (selected === '__none__') return { barriers: [] };
  const map = cachedMaps.find((candidate) => candidate.id === selected);
  return map ? clone(map.data) : { barriers: [] };
}

function segmentDistanceSquared(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const lengthSquared = abx * abx + aby * aby;
  let t = 0;
  if (lengthSquared > 0) {
    t = Math.min(1, Math.max(0, ((px - ax) * abx + (py - ay) * aby) / lengthSquared));
  }
  return (px - ax - t * abx) ** 2 + (py - ay - t * aby) ** 2;
}

function barrierHit(barrier, point) {
  const limitSquared = (editorThickness / 2 + 0.008) ** 2;
  const px = point.x * editorCanvas.width;
  const py = point.y * editorCanvas.height;
  const hits = (ax, ay, bx, by) => segmentDistanceSquared(
    px, py,
    ax * editorCanvas.width, ay * editorCanvas.height,
    bx * editorCanvas.width, by * editorCanvas.height,
  ) <= limitSquared;
  if (barrier.type === 'freehand' && Array.isArray(barrier.points)) {
    for (let i = 1; i < barrier.points.length; i += 1) {
      if (hits(barrier.points[i - 1].x, barrier.points[i - 1].y, barrier.points[i].x, barrier.points[i].y)) return true;
    }
  } else if (barrier.type === 'rect') {
    const x1 = barrier.x;
    const y1 = barrier.y;
    const x2 = barrier.x + barrier.w;
    const y2 = barrier.y + barrier.h;
    return hits(x1, y1, x2, y1) || hits(x2, y1, x2, y2)
      || hits(x2, y2, x1, y2) || hits(x1, y2, x1, y1);
  }
  return false;
}

function editorPoint(event) {
  const rect = editorCanvas.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
  };
}

function drawEditor() {
  drawBackgroundImage(editorCtx, editorBackgroundImageElement, editorCanvas.width, editorCanvas.height);
  const barriers = drawingBarrier
    ? [...editorMap.barriers, drawingBarrier]
    : editorMap.barriers;
  drawBarriers(editorCtx, barriers, editorCanvas.width, editorCanvas.height, editorSelection);
}

function pushEditorUndo() {
  editorUndo.push(clone(editorMap.barriers));
  if (editorUndo.length > 100) editorUndo.shift();
  editorRedo = [];
}

function setEditorTool(tool) {
  editorTool = tool;
  document.querySelectorAll('#mapEditor .tool').forEach((button) => {
    button.classList.toggle('active', button.dataset.tool === tool);
  });
}

async function refreshSavedMapList(selected) {
  cachedMaps = await window.gameApi.listMaps();
  const select = $('savedMaps');
  const previous = selected || select.value;
  select.textContent = '';
  for (const map of cachedMaps) {
    const option = document.createElement('option');
    option.value = map.id;
    option.textContent = map.name;
    select.appendChild(option);
  }
  if (previous && cachedMaps.some((map) => map.id === previous)) select.value = previous;
}

editorCanvas.addEventListener('pointerdown', (event) => {
  const point = editorPoint(event);
  if (editorTool === 'select') {
    editorSelection = -1;
    for (let i = editorMap.barriers.length - 1; i >= 0; i -= 1) {
      if (barrierHit(editorMap.barriers[i], point)) {
        editorSelection = i;
        break;
      }
    }
    drawEditor();
    return;
  }
  pushEditorUndo();
  if (editorTool === 'freehand') {
    drawingBarrier = { type: 'freehand', points: [point], thickness: editorThickness };
  } else {
    drawingBarrier = {
      type: 'rect', x: point.x, y: point.y, w: 0, h: 0,
      startX: point.x, startY: point.y, thickness: editorThickness,
    };
  }
  editorCanvas.setPointerCapture(event.pointerId);
});

editorCanvas.addEventListener('pointermove', (event) => {
  if (!drawingBarrier) return;
  const point = editorPoint(event);
  if (drawingBarrier.type === 'freehand') {
    const points = drawingBarrier.points;
    const last = points[points.length - 1];
    if (Math.hypot(point.x - last.x, point.y - last.y) >= 0.002) points.push(point);
  } else {
    drawingBarrier.x = Math.min(drawingBarrier.startX, point.x);
    drawingBarrier.y = Math.min(drawingBarrier.startY, point.y);
    drawingBarrier.w = Math.abs(point.x - drawingBarrier.startX);
    drawingBarrier.h = Math.abs(point.y - drawingBarrier.startY);
  }
  drawEditor();
});

editorCanvas.addEventListener('pointerup', () => {
  if (!drawingBarrier) return;
  const valid = drawingBarrier.type === 'freehand'
    ? drawingBarrier.points.length >= 2
    : drawingBarrier.w >= 0.002 && drawingBarrier.h >= 0.002;
  if (valid) {
    if (drawingBarrier.type === 'rect') {
      delete drawingBarrier.startX;
      delete drawingBarrier.startY;
    }
    editorMap.barriers.push(drawingBarrier);
    editorSelection = editorMap.barriers.length - 1;
    $('editorStatus').textContent = `Barrier ${editorSelection + 1} added.`;
  } else {
    editorUndo.pop();
  }
  drawingBarrier = null;
  drawEditor();
});

document.querySelectorAll('#mapEditor .tool').forEach((button) => {
  button.addEventListener('click', () => setEditorTool(button.dataset.tool));
});

$('thickness').addEventListener('input', () => {
  editorThickness = Number($('thickness').value) / 1000;
  $('thicknessValue').textContent = $('thickness').value;
});

$('undoBtn').addEventListener('click', () => {
  if (!editorUndo.length) return;
  editorRedo.push(clone(editorMap.barriers));
  editorMap.barriers = editorUndo.pop();
  editorSelection = -1;
  drawEditor();
});

$('redoBtn').addEventListener('click', () => {
  if (!editorRedo.length) return;
  editorUndo.push(clone(editorMap.barriers));
  editorMap.barriers = editorRedo.pop();
  editorSelection = -1;
  drawEditor();
});

$('deleteBarrierBtn').addEventListener('click', () => {
  if (editorSelection < 0 || !editorMap.barriers[editorSelection]) {
    $('editorStatus').textContent = 'Use SELECT and click a barrier first.';
    return;
  }
  pushEditorUndo();
  editorMap.barriers.splice(editorSelection, 1);
  editorSelection = -1;
  drawEditor();
});

$('clearMapBtn').addEventListener('click', () => {
  if (!editorMap.barriers.length) return;
  pushEditorUndo();
  editorMap.barriers = [];
  editorSelection = -1;
  drawEditor();
});

$('openEditorBtn').addEventListener('click', async () => {
  const data = roomMapData();
  editorMap = clone({ barriers: data.barriers || [], backgroundImage: data.backgroundImage || null });
  editorUndo = [];
  editorRedo = [];
  editorSelection = -1;
  const selected = $('mapSelect').value;
  const saved = cachedMaps.find((map) => map.id === selected);
  $('mapName').value = saved ? saved.name : '';
  await refreshSavedMapList();
  setEditorTool('freehand');
  updateEditorBackgroundPreview();
  $('mapEditor').classList.remove('hidden');
  drawEditor();
  $('editorStatus').textContent = editorMap.barriers.length
    ? `Loaded ${editorMap.barriers.length} barrier(s).`
    : 'Drag on the canvas to draw a danger barrier.';
});

$('saveMapBtn').addEventListener('click', async () => {
  const name = $('mapName').value.trim();
  if (!name) {
    $('editorStatus').textContent = 'Enter a map name before saving.';
    return;
  }
  const id = await window.gameApi.saveMap({ name, data: clone(editorMap) });
  await refreshMapSelect(id);
  await refreshSavedMapList(id);
  $('mapSelect').value = id;
  selectBackgroundFromMap();
  $('editorStatus').textContent = `Saved "${name}".`;
});

$('loadMapBtn').addEventListener('click', () => {
  const id = $('savedMaps').value;
  const map = cachedMaps.find((candidate) => candidate.id === id);
  if (!map) {
    $('editorStatus').textContent = 'No saved map selected.';
    return;
  }
  pushEditorUndo();
  editorMap = clone({
    barriers: (map.data && map.data.barriers) || [],
    backgroundImage: (map.data && map.data.backgroundImage) || null,
  });
  editorSelection = -1;
  $('mapName').value = map.name;
  updateEditorBackgroundPreview();
  drawEditor();
  $('editorStatus').textContent = `Loaded "${map.name}".`;
});

$('renameMapBtn').addEventListener('click', async () => {
  const id = $('savedMaps').value;
  const name = $('mapName').value.trim();
  if (!id || !name) {
    $('editorStatus').textContent = 'Choose a saved map and enter its new name.';
    return;
  }
  const renamed = await window.gameApi.renameMap(id, name);
  await refreshMapSelect();
  await refreshSavedMapList(id);
  selectBackgroundFromMap();
  $('editorStatus').textContent = renamed ? 'Map renamed.' : 'Could not rename map.';
});

$('deleteMapBtn').addEventListener('click', async () => {
  const id = $('savedMaps').value;
  if (!id) {
    $('editorStatus').textContent = 'No saved map selected.';
    return;
  }
  await window.gameApi.deleteMap(id);
  if ($('mapSelect').value === id) {
    await refreshMapSelect();
    selectBackgroundFromMap();
  }
  await refreshSavedMapList();
  $('editorStatus').textContent = 'Saved map deleted.';
});

$('closeEditorBtn').addEventListener('click', async () => {
  const selected = $('mapSelect').value;
  const saved = cachedMaps.find((map) => map.id === selected);
  const unchanged = saved
    && JSON.stringify(saved.data && saved.data.barriers) === JSON.stringify(editorMap.barriers)
    && (saved.data && saved.data.backgroundImage || null) === (editorMap.backgroundImage || null);
  if (!unchanged) {
    draftMap = clone(editorMap);
    selectedBackground = editorMap.backgroundImage || null;
    await refreshMapSelect('__draft__');
    loadBackgroundImage(selectedBackground);
    updateBackgroundPreview();
  }
  $('mapEditor').classList.add('hidden');
});

$('backupBtn').addEventListener('click', async () => {
  if (await window.gameApi.backupStats()) showError('Statistics backed up.');
});
$('restoreBtn').addEventListener('click', async () => {
  if (await window.gameApi.restoreStats()) {
    await refreshStats();
    showError('Statistics restored.');
  }
});

function drawBarriers(target, barriers, width, height, highlight = -1) {
  if (!Array.isArray(barriers)) return;
  for (let index = 0; index < barriers.length; index += 1) {
    const barrier = barriers[index];
    if (!barrier) continue;
    const thickness = Number(barrier.thickness) || 0.006;
    target.lineWidth = Math.max(1, thickness * Math.min(width, height));
    target.lineJoin = 'round';
    target.lineCap = 'round';
    target.strokeStyle = highlight === index ? '#ffffff' : '#ffb000';
    target.beginPath();
    if (barrier.type === 'freehand' && Array.isArray(barrier.points)) {
      barrier.points.forEach((point, pointIndex) => {
        const px = point.x * width;
        const py = point.y * height;
        if (pointIndex === 0) target.moveTo(px, py);
        else target.lineTo(px, py);
      });
    } else if (barrier.type === 'rect') {
      const x = barrier.x * width;
      const y = barrier.y * height;
      const w = barrier.w * width;
      const h = barrier.h * height;
      target.rect(x, y, w, h);
    }
    target.stroke();
  }
}

function drawBall(target, px, py, radiusPx, color, letter) {
  target.beginPath();
  target.arc(px, py, radiusPx, 0, Math.PI * 2);
  target.fillStyle = color;
  target.fill();
  if (letter) {
    // The letter scales with the ball; there is no separate letter setting.
    target.font = `bold ${Math.max(9, radiusPx * 0.95)}px Consolas, monospace`;
    target.fillStyle = '#fff';
    target.textAlign = 'center';
    target.textBaseline = 'middle';
    target.fillText(letter, px, py + 1);
  }
}

function draw() {
  const width = canvas.width;
  const height = canvas.height;
  drawBackgroundImage(ctx, backgroundImageElement, width, height);

  drawBarriers(ctx, roomConfig.map && roomConfig.map.barriers, width, height);
  const radius = Math.min(width, height) * roomConfig.ballRadius;
  for (const [id, position] of authoritative) {
    // Our own ball is drawn from the latest local pointer event, so it never
    // trails behind the mouse. Other players are drawn at their exact
    // authoritative positions with no step-by-step interpolation.
    const current = id === playerId && localPosition ? localPosition : position;
    const px = current.x * width;
    const py = current.y * height;
    drawBall(
      ctx, px, py, radius,
      roles[id] === 'police' ? '#1565ff' : '#ff2222',
      letters[id],
    );
  }

  $('timer').textContent = String(Math.ceil(timeLeft));
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

(async () => {
  applyVolumes();
  setMusicMode('menu');
  playerId = await window.gameApi.getPlayerId();
  await refreshStats();
  updateSizeControls();
  await refreshMapSelect();
  selectBackgroundFromMap();
})();
