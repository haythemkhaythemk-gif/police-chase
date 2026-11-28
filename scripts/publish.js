// Publish the built Windows installer as a GitHub Release.
// Usage: npm run dist && npm run publish -- "Optional release notes"
// The token is read from GITHUB_TOKEN or from .github-token in the project root.
const fs = require('node:fs');
const path = require('node:path');

const { owner, repo } = require('../src/release-config');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const version = pkg.version;
const tag = `v${version}`;
const installerName = `Police Chase Setup ${version}.exe`;
const installerPath = path.join(root, 'dist', installerName);
const token = (process.env.GITHUB_TOKEN || '')
  || (fs.existsSync(path.join(root, '.github-token'))
    ? fs.readFileSync(path.join(root, '.github-token'), 'utf8').trim()
    : '');

if (!token) {
  console.error('No GitHub token. Set GITHUB_TOKEN or create .github-token in the project root.');
  process.exit(1);
}
if (!fs.existsSync(installerPath)) {
  console.error(`Installer not found: ${installerPath}. Run "npm run dist" first.`);
  process.exit(1);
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

  for (const asset of release.assets || []) {
    if (asset.name === installerName) {
      await request(`https://api.github.com/repos/${owner}/${repo}/releases/assets/${asset.id}`, {
        method: 'DELETE',
      });
    }
  }

  const uploaded = await request(
    `https://uploads.github.com/repos/${owner}/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(installerName)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: fs.readFileSync(installerPath),
    },
  );

  console.log(`Published ${version} (${uploaded.name}).`);
  console.log(release.html_url);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
