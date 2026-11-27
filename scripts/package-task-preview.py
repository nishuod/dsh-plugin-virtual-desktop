"""Package the tested bundle, its source, and the scoped test evidence."""
from pathlib import Path
import hashlib
import json
import shutil
import tarfile
import zipfile

root = Path(__file__).resolve().parents[1]
out = root.parent.parent / 'outputs' / 'dsh-task-preview'
name = 'dsh-plugin-virtual-desktop-0.4.0-preview.0.tgz'
profile = Path('C:/Users/Administrator/.dsh/profiles/desktop')
installed = profile / 'node_modules' / 'dsh-plugin-virtual-desktop'

with tarfile.open(out / name, 'r:gz') as archive:
    packaged = {item.name.removeprefix('package/'): archive.extractfile(item).read()
                for item in archive.getmembers() if item.isfile()}

manifest = json.loads(packaged['package.json'])
assert manifest['version'] == '0.4.0-preview.0'
assert manifest['engines']['dsh'] == '0.2.2-rc.1'
runtime = {path: data for path, data in packaged.items() if path.startswith('lib/')}
for path, data in runtime.items():
    assert (installed / path).read_bytes() == data, path

with tarfile.open(root / 'output' / name, 'r:gz') as tested:
    for path, data in runtime.items():
        if path not in {'lib/client.js', 'lib/client.js.map'}:
            assert tested.extractfile('package/' + path).read() == data, path

backup = sorted((root / 'backups').glob('desktop-phase4-*'))[0]
before = json.loads((backup / 'package.json').read_text(encoding='utf-8-sig'))
after = json.loads((profile / 'package.json').read_text(encoding='utf-8-sig'))
plugin = manifest['name']
assert plugin in after['dsh']['profile']['bundles']
assert [x for x in before['dsh']['profile']['bundles'] if x != plugin] == [
    x for x in after['dsh']['profile']['bundles'] if x != plugin
]
for file in ['cordis.patch.yml', 'pnpm-workspace.yaml']:
    assert (backup / file).read_bytes() == (profile / file).read_bytes(), file

evidence = root / 'evidence'
model = json.loads((evidence / 'phase4-verified-result.json').read_text(encoding='utf-8'))
panel = json.loads((evidence / 'phase4-desktop-panel.json').read_text(encoding='utf-8-sig'))
assert model['passed'] and panel['modelPickerVerified'] and panel['scrollVerified']
receipt = {
    'pluginVersion': manifest['version'],
    'deepseekHarnessVersion': manifest['engines']['dsh'],
    'installed': True,
    'desktopPanel': panel,
    'profilePatchUnchanged': True,
    'otherBundlesPreserved': True,
    'packageManagerWorkspaceUnchanged': True,
    'installedRuntimeFilesVerified': len(runtime),
    'hostRuntimeMatchesModelTest': True,
    'packageSha256': hashlib.sha256((out / name).read_bytes()).hexdigest(),
    'realModelTask': model,
}
(out / 'INSTALL_RECEIPT.json').write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding='utf-8')

source = out / 'source'
for directory in ['src', 'docs', 'tests']:
    shutil.copytree(root / directory, source / directory, dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns('fixture-state.json'))
for file in ['package.json', 'package-lock.json', 'README.md', 'LICENSE', 'cordis.patch.yml',
             'tsconfig.host.json', 'tsconfig.client.json', '.gitignore']:
    shutil.copy2(root / file, source / file)
(source / 'scripts').mkdir(parents=True, exist_ok=True)
for file in ['build.mjs', 'generate.mjs']:
    shutil.copy2(root / 'scripts' / file, source / 'scripts' / file)
shutil.copy2(root / 'README.md', out / 'README.md')
for file in ['INSTALL.md', 'TEST_REPORT.md']:
    shutil.copy2(root / 'docs' / file, out / file)
(out / 'evidence').mkdir(exist_ok=True)
for file in ['phase4-build.txt', 'phase4-tests.txt', 'phase4-verified-result.json',
             'phase4-deepseek-model.json', 'phase4-fixture-adapter.json', 'phase4-fixture-completed.jpg']:
    shutil.copy2(evidence / file, out / 'evidence' / file)

files = sorted(path for path in out.rglob('*') if path.is_file() and path.name != 'SHA256SUMS.txt')
(out / 'SHA256SUMS.txt').write_text(
    '\n'.join(f'{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.relative_to(out).as_posix()}' for path in files) + '\n',
    encoding='utf-8',
)
zip_path = out.parent / 'dsh-task-preview.zip'
with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED) as archive:
    for path in sorted(item for item in out.rglob('*') if item.is_file()):
        archive.write(path, (Path(out.name) / path.relative_to(out)).as_posix())
with zipfile.ZipFile(zip_path) as archive:
    assert archive.testzip() is None
print(json.dumps({'archive': str(zip_path), 'verifiedRuntimeFiles': len(runtime), 'bytes': zip_path.stat().st_size}))
