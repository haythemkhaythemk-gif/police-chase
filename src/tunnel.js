const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { spawn } = require('node:child_process');

const DOWNLOAD_URL =
  'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';

function downloadFile(url, destination, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('Too many redirects downloading cloudflared.'));
    https.get(url, { headers: { 'User-Agent': 'PoliceChase/1.0' } }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        return downloadFile(response.headers.location, destination, redirects + 1).then(resolve, reject);
      }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`Download failed with HTTP ${response.statusCode}.`));
      }
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const file = fs.createWriteStream(destination);
      response.pipe(file);
      file.on('finish', () => file.close(() => resolve(destination)));
      file.on('error', reject);
    }).on('error', reject);
  });
}

async function ensureCloudflared(binaryDir) {
  const binary = path.join(binaryDir, 'cloudflared.exe');
  if (fs.existsSync(binary)) return binary;
  await downloadFile(DOWNLOAD_URL, binary);
  return binary;
}

async function startTunnel({ port, binaryDir, onLog = () => {} }) {
  const binary = await ensureCloudflared(binaryDir);
  const process = spawn(binary, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
    windowsHide: true,
  });

  let resolved = false;
  let buffer = '';

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (!resolved) {
        process.kill();
        reject(new Error('Cloudflare tunnel did not start within 60 seconds.'));
      }
    }, 60000);

    const handleOutput = (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        const text = line.trim();
        if (!text) continue;
        onLog(text);
        const match = text.match(/https:\/\/[^\s]+\.trycloudflare\.com/);
        if (match && !resolved) {
          resolved = true;
          clearTimeout(timeout);
          resolve({
            url: match[0],
            stop: () => process.kill(),
          });
        }
      }
    };

    process.stdout.on('data', handleOutput);
    process.stderr.on('data', handleOutput);
    process.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    process.on('exit', (code) => {
      clearTimeout(timeout);
      if (!resolved) reject(new Error(`cloudflared exited with code ${code}.`));
    });
  });
}

module.exports = { ensureCloudflared, startTunnel, DOWNLOAD_URL };
