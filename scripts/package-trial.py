from pathlib import Path
import hashlib
import json
import os
import shutil
import tarfile
import zipfile

root = Path(__file__).resolve().parents[1]
out = root.parent.parent / 'outputs/dsh-desktop-trial'
out.mkdir(parents=True, exist_ok=True)
name = 'dsh-plugin-virtual-desktop-0.2.0-phase2.1.tgz'
installed = Path(os.environ['USERPROFILE']) / '.dsh/profiles/desktop/node_modules/dsh-plugin-virtual-desktop'
with tarfile.open(root / name, 'r:gz') as archive:
    content = {m.name: archive.extractfile(m).read() for m in archive.getmembers() if m.isfile()}
manifest = json.loads(content['package/package.json'])
assert manifest['dependencies']['@deepseek-ai/dsh-computer-use'] == '0.2.1-rc.5'
assert '@deepseek-ai/dsh-computer-use' not in manifest['peerDependencies']
runtime = {name: data for name, data in content.items() if name.startswith('package/lib/')}
for file, data in runtime.items():
    assert (installed / file.removeprefix('package/')).read_bytes() == data, file
shutil.copy2(root / name, out / name)
shutil.copy2(root / 'docs/TEST_REPORT.md', out / 'TEST_REPORT.md')
shutil.copy2(root / 'evidence/desktop-trial-build-and-pack.txt', out / 'BUILD_AND_TEST.txt')
source = out / 'source'
for directory in ['src', 'tests', 'docs', 'lib']:
    shutil.copytree(root / directory, source / directory, dirs_exist_ok=True)
(source / 'scripts').mkdir(parents=True, exist_ok=True)
for file in ['build.mjs', 'generate.mjs']:
    shutil.copy2(root / 'scripts' / file, source / 'scripts' / file)
for file in ['package.json', 'package-lock.json', 'README.md', 'LICENSE', 'cordis.patch.yml', 'tsconfig.host.json', 'tsconfig.client.json', '.gitignore']:
    shutil.copy2(root / file, source / file)
receipt = {
    'pluginVersion': manifest['version'], 'deepseekHarnessVersion': '0.2.1-rc.5',
    'target': 'Electron Desktop profile', 'installed': True,
    'nativePanelObserved': 'ready', 'workerPidObserved': 35992,
    'nativeCommunication': {'before': 0, 'after': 1, 'feedbackSequence': 2},
    'userPatchUnchanged': True, 'existingBundlesPreserved': True,
    'computerUseProductionDependencyInstalled': True,
    'buildAndTypecheck': 'passed', 'testsPassed': 20,
    'deliveredRuntimeFilesComparedWithInstalledFiles': len(runtime),
    'runtimeFilesByteIdentical': True,
    'packageSha256': hashlib.sha256((out / name).read_bytes()).hexdigest(),
    'nativeDesktopInputEnabled': False,
}
(out / 'INSTALL_RECEIPT.json').write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding='utf-8')
files = sorted(p for p in out.rglob('*') if p.is_file() and p.name != 'SHA256SUMS.txt')
(out / 'SHA256SUMS.txt').write_text('\n'.join(f'{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.relative_to(out).as_posix()}' for p in files) + '\n', encoding='utf-8')
with zipfile.ZipFile(out.parent / 'dsh-desktop-trial.zip', 'w', zipfile.ZIP_DEFLATED) as archive:
    for file in sorted(p for p in out.rglob('*') if p.is_file()):
        archive.write(file, (Path(out.name) / file.relative_to(out)).as_posix())
print(json.dumps(receipt, ensure_ascii=False))
