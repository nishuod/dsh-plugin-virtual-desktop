"""Deliver explicit Windows preview artifacts; exclude user profiles and private backups."""
from pathlib import Path
import hashlib
import json
import shutil
import tarfile
import zipfile

root = Path(__file__).resolve().parents[1]
out = root.parent.parent / 'outputs/dsh-windows-preview'
out.mkdir(parents=True, exist_ok=True)
name = 'dsh-plugin-virtual-desktop-0.3.0-preview.0.tgz'
installed = Path('C:/Users/Administrator/.dsh/profiles/desktop/node_modules/dsh-plugin-virtual-desktop')
profile = installed.parent.parent
with tarfile.open(root / name, 'r:gz') as archive:
    content = {m.name: archive.extractfile(m).read() for m in archive.getmembers() if m.isfile()}
manifest = json.loads(content['package/package.json'])
assert manifest['version'] == '0.3.0-preview.0'
assert manifest['dependencies']['@deepseek-ai/dsh-computer-use'] == '0.2.1-rc.5'
assert manifest['dependencies']['@trycua/cua-driver'] == '0.28.0'
runtime = {n: b for n, b in content.items() if n.startswith('package/lib/')}
for file, data in runtime.items():
    assert (installed / file.removeprefix('package/')).read_bytes() == data, file
for entry in manifest['exports'].values():
    for path in ([entry] if isinstance(entry, str) else entry.values()):
        assert 'package/' + path.removeprefix('./') in content, path
assert not any('node_modules/' in n or 'backups/' in n for n in content)

backup = sorted((root / 'backups').glob('desktop-phase3-*'))[-1]
old = json.loads((backup / 'package.json').read_text(encoding='utf-8-sig'))
current = json.loads((profile / 'package.json').read_text(encoding='utf-8-sig'))
assert current['dsh']['profile']['bundles'] == old['dsh']['profile']['bundles']
assert (backup / 'cordis.patch.yml').read_bytes() == (profile / 'cordis.patch.yml').read_bytes()
assert (backup / 'pnpm-workspace.yaml').read_bytes() == (profile / 'pnpm-workspace.yaml').read_bytes()
windows = json.loads((root / 'evidence/windows-integration.json').read_text(encoding='utf-8'))
electron = json.loads((root / 'evidence/electron-smoke.json').read_text(encoding='utf-8'))
assert windows['passed'] and electron['passed']

shutil.copy2(root / name, out / name)
source = out / 'source'
for directory in ['src', 'lib', 'docs', 'tests']:
    shutil.copytree(root / directory, source / directory, dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns('fixture-state.json', '__pycache__'))
(source / 'scripts').mkdir(parents=True, exist_ok=True)
for file in ['build.mjs', 'generate.mjs', 'driver-catalog.mjs', 'electron-smoke.mjs', 'package-preview.py']:
    shutil.copy2(root / 'scripts' / file, source / 'scripts' / file)
for file in ['package.json', 'package-lock.json', 'README.md', 'LICENSE', 'cordis.patch.yml', 'tsconfig.host.json', 'tsconfig.client.json', '.gitignore']:
    shutil.copy2(root / file, source / file)
for file in ['INSTALL.md', 'TEST_REPORT.md']:
    shutil.copy2(root / 'docs' / file, out / file)
shutil.copy2(root / 'README.md', out / 'README.md')
(out / 'evidence').mkdir(exist_ok=True)
for file in ['phase3-build.txt', 'phase3-tests.txt', 'windows-integration.json', 'windows-integration-first-refusal.json', 'native-fixture-before.jpg', 'native-fixture-after.jpg', 'electron-smoke.json']:
    shutil.copy2(root / 'evidence' / file, out / 'evidence' / file)

receipt = {
    'pluginVersion': manifest['version'], 'deepseekHarnessVersion': '0.2.1-rc.5',
    'target': 'Windows x64 / existing Electron Desktop profile', 'installed': True,
    'nativePanelObserved': 'disabled; owner has not enabled local observation',
    'nativeRemoteStatusObserved': True, 'nativeInputEnabledAtHandoff': False,
    'userPatchUnchanged': True, 'userPnpmWorkspaceUnchanged': True, 'existingBundlesPreserved': True,
    'dependencyBuildScriptsExecuted': False, 'installFlag': '--ignore-scripts',
    'peerGraph': 'DSH shared-peer warnings remain; not reported as fully passing',
    'hostAndClientBuild': 'passed', 'behaviorTestsPassed': 33,
    'controlledWindowsActionsPassed': len([a for a in windows['actions'] if 'outcome' in a]),
    'electronInstalledPackageReadOnlySmoke': electron,
    'deliveredRuntimeFilesComparedWithInstalledFiles': len(runtime), 'runtimeFilesByteIdentical': True,
    'finalArchiveRepackedAfterInstallation': 'documentation only; all runtime files compared byte-for-byte',
    'realModelAutonomousTaskVerified': False, 'windowsVMConnected': False,
    'packageSha256': hashlib.sha256((out / name).read_bytes()).hexdigest(),
}
(out / 'INSTALL_RECEIPT.json').write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding='utf-8')
files = sorted(p for p in out.rglob('*') if p.is_file() and p.name != 'SHA256SUMS.txt')
for path in files:
    assert not any(p in ['node_modules', 'backups', '.test-dsh-home', '.plugin-manager'] for p in path.relative_to(out).parts)
(out / 'SHA256SUMS.txt').write_text('\n'.join(f'{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.relative_to(out).as_posix()}' for p in files) + '\n', encoding='utf-8')
archive_path = out.parent / 'dsh-windows-preview.zip'
with zipfile.ZipFile(archive_path, 'w', zipfile.ZIP_DEFLATED) as archive:
    for file in sorted(p for p in out.rglob('*') if p.is_file()):
        archive.write(file, (Path(out.name) / file.relative_to(out)).as_posix())
with zipfile.ZipFile(archive_path) as archive:
    assert archive.testzip() is None
print(json.dumps({'output': str(out), 'archive': str(archive_path), 'files': len(files), 'runtimeFilesVerified': len(runtime), 'zipBytes': archive_path.stat().st_size}, ensure_ascii=False))
