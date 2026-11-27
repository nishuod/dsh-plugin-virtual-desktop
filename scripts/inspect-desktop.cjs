// Read-only inspection of the installed runtime, never starts its application.
const fs = require('node:fs');
const path = require('node:path');
const root = 'D:/deepseek/resources/app.asar/dsh';
const base = path.join(root, 'node_modules/@deepseek-ai/dsh-desktop-host');
const manifest = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
console.log(JSON.stringify({ version: manifest.version, exports: manifest.exports,
  files: fs.readdirSync(path.join(base, 'lib')),
  runtimeHasComputerUse: fs.existsSync(path.join(root, 'node_modules/@deepseek-ai/dsh-computer-use/package.json')) }, null, 2));
for (const file of fs.readdirSync(path.join(base, 'lib'))) {
  if (!file.endsWith('.js')) continue;
  const text = fs.readFileSync(path.join(base, 'lib', file), 'utf8');
  fs.writeFileSync(path.join(__dirname, '../evidence', `installed-${file}`), text);
}
for (const [pkg, file, output] of [
  ['dsh-app-boot', 'lib/index.js', 'installed-app-boot.js'],
  ['dsh', 'lib/profile-boot.js', 'installed-profile-boot.js'],
]) {
  fs.writeFileSync(path.join(__dirname, '../evidence', output), fs.readFileSync(path.join(root, 'node_modules/@deepseek-ai', pkg, file), 'utf8'));
}
{
  const { loadProfileDirectory, composeEntries } = require(path.join(root, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js'));
  const profile = loadProfileDirectory('dsh', 'C:/Users/Administrator/.dsh/profiles/desktop', path.join(root, 'node_modules/@deepseek-ai/dsh/package.json'));
  console.log(JSON.stringify({ skipped: profile.skippedBundles,
    layers: profile.layers.map(layer => ({name: layer.packageName, patches: layer.patchPaths})) }, null, 2));
  const entries = composeEntries([...profile.layers.map(layer => layer.patches), profile.patches]);
  console.log(JSON.stringify({ virtualEntries: entries.filter(row => /virtual-desktop|computer-use/.test(row.id + ' ' + row.name))
    .map(row => ({ id: row.id, name: row.name, disabled: row.disabled, inject: row.inject })) }, null, 2));
}
