// Publish the built Windows installer as a GitHub Release.
// Usage: npm run dist && npm run publish -- "Optional release notes"
// The token is read from GITHUB_TOKEN or from .github-token in the project root.
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

const { owner, repo } = require('../src/release-config');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const version = pkg.version;
const tag = `v${version}`;
const installerName = `Police Chase Setup ${version}.exe`;
const installerPath = path.join(root, 'dist', installerName);
const asarName = `app-${version}.asar`;
const asarPath = path.join(root, 'dist', 'win-unpacked', 'resources', 'app.asar');
const manifestName = 'update-manifest.json';
const manifestPath = path.join(root, 'dist', manifestName);
const token = (process.env.GITHUB_TOKEN || '')
  || (fs.existsSync(path.join(root, '.github-token'))
    ? fs.readFileSync(path.join(root, '.github-token'), 'utf8').trim()
    : '');

if (!token) {
  console.error('No GitHub token. Set GITHUB_TOKEN or create .github-token in the project root.');
  process.exit(1);
}
for (const file of [installerPath, asarPath, manifestPath]) {
  if (!fs.existsSync(file)) {
    console.error(`Missing ${file}. Run "npm run dist && npm run manifest" first.`);
    process.exit(1);
  }
}

const headers = {
  'User-Agent': 'police-chase-publisher',
  Accept: 'application/vnd.github+json',
  Authorization: `Bearer ${token}`,
};

async function request(url, options = {}, allowNotFound = false) {
  const response = await fetch(url, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (response.status === 404 && allowNotFound) return null;
  if (!response.ok) {
    throw new Error(`${options.method || 'GET'} ${url} failed: ${response.status} ${text.slice(0, 300)}`);
  }
  return data;
}

// Streaming upload: fetch() is unreliable for 100+ MB bodies on Windows.
function uploadAsset(releaseId, filePath, name) {
  return new Promise((resolve, reject) => {
    const url = new URL(
      `https://uploads.github.com/repos/${owner}/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`,
    );
    const request = https.request({
      protocol: url.protocol,
      hostname: url.hostname,
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      headers: {
        'User-Agent': 'police-chase-publisher',
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/octet-stream',
        'Content-Length': fs.statSync(filePath).size,
      },
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        let data;
        try { data = JSON.parse(body); } catch { data = body; }
        if (response.statusCode >= 200 && response.statusCode < 300) resolve(data);
        else reject(new Error(`Asset upload failed: ${response.statusCode} ${String(body).slice(0, 300)}`));
      });
    });
    request.on('error', reject);
    fs.createReadStream(filePath).pipe(request);
  });
}

async function main() {
  const notes = process.argv.slice(2).join(' ').trim() || `Police Chase ${version}`;
  let release = await request(
    `https://api.github.com/repos/${owner}/${repo}/releases/tags/${tag}`,
    {},
    true,
  );

  if (!release) {
    release = await request(`https://api.github.com/repos/${owner}/${repo}/releases`, {
      method: 'POST',
      body: JSON.stringify({
        tag_name: tag,
        name: `Police Chase ${version}`,
        body: notes,
        draft: false,
        prerelease: false,
      }),
    });
  } else if (release.body !== notes) {
    await request(`https://api.github.com/repos/${owner}/${repo}/releases/${release.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: `Police Chase ${version}`, body: notes }),
    });
  }

  // GitHub rewrites spaces in asset names to dots, so match on a normalized
  // name and replace any previous installer for this release.
  const normalized = installerName.replace(/\s+/g, '.');
  const replaceNames = new Set([installerName, normalized, asarName, manifestName]);
  for (const asset of release.assets || []) {
    if (replaceNames.has(asset.name) || /setup.*\.exe$/i.test(asset.name)
      || /^app-.*\.asar$/i.test(asset.name)) {
      await request(`https://api.github.com/repos/${owner}/${repo}/releases/assets/${asset.id}`, {
        method: 'DELETE',
      });
    }
  }

  for (const [filePath, name] of [
    [installerPath, installerName],
    [asarPath, asarName],
    [manifestPath, manifestName],
  ]) {
    const uploaded = await uploadAsset(release.id, filePath, name);
    console.log(`Uploaded ${uploaded.name || name} (${fs.statSync(filePath).size} bytes).`);
  }

  console.log(`Published ${version}.`);
  console.log(release.html_url);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
