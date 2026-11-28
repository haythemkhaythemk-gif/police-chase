// Creates dist/update-manifest.json after a build. The manifest lists only the
// packaged application files that an updater may replace; unchanged Electron
// runtime files, native modules and cloudflared are never downloaded.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const version = pkg.version;
const asarPath = path.join(root, 'dist', 'win-unpacked', 'resources', 'app.asar');

if (!fs.existsSync(asarPath)) {
  console.error(`Missing ${asarPath}. Run "npm run dist" first.`);
  process.exit(1);
}

const hash = crypto.createHash('sha256').update(fs.readFileSync(asarPath)).digest('hex');
const forceFull = process.argv.includes('--force-full') || process.env.FORCE_FULL_UPDATE === '1';
const manifest = {
  version,
  forceFull,
  files: [
    {
      path: 'resources/app.asar',
      asset: `app-${version}.asar`,
      sha256: hash,
      size: fs.statSync(asarPath).size,
    },
  ],
  fullInstaller: `Police Chase Setup ${version}.exe`,
};

const output = path.join(root, 'dist', 'update-manifest.json');
fs.writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote ${output} (${version}, ${forceFull ? 'full' : 'partial'}).`);
