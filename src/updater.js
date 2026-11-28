const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { spawn } = require('node:child_process');

const { owner, repo } = require('./release-config');

const API_ROOT = `https://api.github.com/repos/${owner}/${repo}`;
const HEADERS = {
  'User-Agent': 'police-chase-updater',
  Accept: 'application/vnd.github+json',
};

function parseVersion(value) {
  return String(value || '')
    .replace(/^v/i, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
}

function isNewer(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i] || 0;
    const right = b[i] || 0;
    if (left > right) return true;
    if (left < right) return false;
  }
  return false;
}

async function checkForUpdates(currentVersion) {
  const response = await fetch(`${API_ROOT}/releases/latest`, { headers: HEADERS });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
  const release = await response.json();
  const version = String(release.tag_name || '').replace(/^v/i, '');
  if (!version || !isNewer(version, currentVersion)) return null;

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const asset = assets.find((item) => /setup/i.test(item.name) && /\.exe$/i.test(item.name))
    || assets.find((item) => /\.exe$/i.test(item.name));
  if (!asset) return null;

  return {
    version,
    name: asset.name,
    size: asset.size || 0,
    downloadUrl: asset.browser_download_url,
    pageUrl: release.html_url,
    notes: release.body || '',
  };
}

async function downloadRelease(update, onProgress) {
  const target = path.join(os.tmpdir(), `police-chase-${update.version}-${path.basename(update.downloadUrl)}`);
  const response = await fetch(update.downloadUrl, { headers: HEADERS });
  if (!response.ok) throw new Error(`Download failed with HTTP ${response.status}`);

  const total = Number(response.headers.get('content-length')) || update.size || 0;
  let received = 0;
  let lastPercent = -1;
  const source = Readable.fromWeb(response.body);
  source.on('data', (chunk) => {
    received += chunk.length;
    if (total) {
      const percent = Math.min(100, Math.floor((received / total) * 100));
      if (percent !== lastPercent && percent % 10 === 0) {
        lastPercent = percent;
        if (onProgress) onProgress(percent);
      }
    }
  });
  await pipeline(source, fs.createWriteStream(target));
  return target;
}

function quote(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function installAndRestart(installerPath) {
  const { app } = require('electron');
  // The NSIS installer is built per-user; /S runs it silently. A tiny batch
  // script waits for this process to exit, installs, then relaunches the game.
  const restartArgs = app.isPackaged ? [] : [app.getAppPath()];
  const restartCommand = [process.execPath, ...restartArgs].map(quote).join(' ');
  const batchPath = path.join(os.tmpdir(), `police-chase-update-${Date.now()}.bat`);
  const lines = [
    '@echo off',
    'ping 127.0.0.1 -n 3 >nul',
    `${quote(installerPath)} /S`,
    `start "" ${restartCommand}`,
    `del ${quote(batchPath)}`,
  ];
  fs.writeFileSync(batchPath, `${lines.join('\r\n')}\r\n`, 'utf8');
  const child = spawn('cmd.exe', ['/c', batchPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, PC_SKIP_UPDATE: '1' },
  });
  child.unref();
  app.exit(0);
}

async function checkInstallAndRestart({ currentVersion, onLog } = {}) {
  if (process.env.PC_SKIP_UPDATE === '1') return;
  const { app } = require('electron');
  const log = onLog || (() => {});
  const update = await checkForUpdates(currentVersion || app.getVersion());
  if (!update) return;
  log(`A new version (${update.version}) is available. Downloading...`);
  const installer = await downloadRelease(update, (percent) => log(`Downloading update: ${percent}%`));
  log('Installing the update and restarting the game...');
  installAndRestart(installer);
}

module.exports = {
  checkForUpdates,
  downloadRelease,
  checkInstallAndRestart,
  isNewer,
  parseVersion,
};
