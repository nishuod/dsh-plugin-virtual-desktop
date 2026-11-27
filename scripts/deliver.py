"""Package only explicit deliverables; never copy runtime homes or auth state."""
from pathlib import Path
import hashlib
import json
import re
import shutil
import tarfile
import zipfile

root = Path(__file__).resolve().parents[1]
workspace = root.parent.parent
out = workspace / 'outputs' / 'dsh-virtual-desktop-phase2'
assert out.resolve().is_relative_to((workspace / 'outputs').resolve())
out.mkdir(parents=True, exist_ok=True)

def digest(data):
    return hashlib.sha256(data).hexdigest()

def contents(path):
    with tarfile.open(path, 'r:gz') as archive:
        return {m.name: archive.extractfile(m).read() for m in archive.getmembers() if m.isfile()}

package_name = 'dsh-plugin-virtual-desktop-0.2.0-phase2.0.tgz'
installed = contents(root / 'evidence/tested-package.tgz')
final = contents(root / package_name)
runtime_files = {name for name in final if name.startswith('package/lib/')}
assert runtime_files == {name for name in installed if name.startswith('package/lib/')}
assert all(final[name] == installed[name] for name in runtime_files)
manifest = json.loads(final['package/package.json'])
for entry in manifest['exports'].values():
    for target in ([entry] if isinstance(entry, str) else entry.values()):
        assert 'package/' + target.removeprefix('./') in final, target
assert manifest['engines']['dsh'] == '0.2.1-rc.5'
assert not any('.test-dsh-home' in name or 'node_modules/' in name for name in final)

source = out / 'source'
source.mkdir(exist_ok=True)
for name in ['src', 'scripts', 'tests', 'docs', 'lib']:
    shutil.copytree(root / name, source / name, dirs_exist_ok=True)
for name in ['package.json', 'package-lock.json', 'tsconfig.host.json', 'tsconfig.client.json', 'cordis.patch.yml', 'README.md', 'LICENSE', '.gitignore']:
    shutil.copy2(root / name, source / name)
shutil.copy2(root / package_name, out / package_name)
shutil.copy2(root / 'docs/TEST_REPORT.md', out / 'TEST_REPORT.md')
shutil.copy2(root / 'docs/INSTALL.md', out / 'INSTALL.md')

evidence = out / 'evidence'
evidence.mkdir(exist_ok=True)
for name in ['unit-tests.txt', 'native-disable.json', 'packed-disable.json', 'native-uninstall.json', 'native-uninstall.txt', 'packed-peer-check.txt', 'pack.json']:
    shutil.copy2(root / 'evidence' / name, evidence / name)
for name in ['native-host.log', 'native-packed.log']:
    text = (root / 'evidence' / name).read_text(encoding='utf-8-sig')
    text = re.sub(r'(token=)\S+', r'\1[redacted]', text)
    (evidence / name).write_text(text, encoding='utf-8')
snapshots = {
    'page-2026-10-31T11-34-43-554Z.yml': 'linked-probe.yml',
    'page-2026-10-31T11-36-22-471Z.yml': 'linked-disabled.yml',
    'page-2026-10-31T11-42-05-992Z.yml': 'packed-probe.yml',
    'page-2026-10-31T11-42-55-386Z.yml': 'packed-disabled.yml',
    'page-2026-10-31T11-43-26-125Z.yml': 'packed-reenabled.yml',
}
for name, target in snapshots.items():
    text = (root / '.playwright-cli' / name).read_text(encoding='utf-8-sig')
    assert 'token=' not in text
    (evidence / target).write_text(text, encoding='utf-8')
shutil.copy2(root / 'output/playwright/phase2-packed-panel.png', out / 'phase2-native-panel.png')
checks = {
    'stage': 2, 'diagnosticOnly': True, 'dshRuntime': '0.2.1-rc.5',
    'hostAndClientTypecheck': 'passed', 'behaviorTests': {'passed': 20, 'failed': 0, 'skipped': 0},
    'nativeIntegration': {'linkedPackage': True, 'packedPackage': True, 'remoteProbe': True,
                          'disableAndProcessExit': True, 'reenableFreshProcess': True, 'uninstall': True},
    'peerCheck': 'failed: peers supplied by DSH runtime, absent in profile-local pnpm graph',
    'testedPackageSha256': digest((root / 'evidence/tested-package.tgz').read_bytes()),
    'deliveredPackageSha256': digest((out / package_name).read_bytes()),
    'runtimeFilesComparedWithInstalledPackage': len(runtime_files),
    'runtimeFilesByteIdentical': True,
    'notTested': ['native Windows input/capture', 'real model task loop', 'VM isolation', 'existing Desktop profile'],
}
(out / 'CHECKS.json').write_text(json.dumps(checks, ensure_ascii=False, indent=2), encoding='utf-8')
(out / 'README.md').write_text('''# DSH Virtual Desktop 第二阶段交付

本阶段为诊断版：原生插件、面板、Remote、独立 worker 与循环契约。真实桌面操作在后续阶段接入。

- `dsh-plugin-virtual-desktop-0.2.0-phase2.0.tgz`：预构建安装包，只适配 DSH 0.2.1-rc.5。
- `INSTALL.md`：独立测试 profile 安装步骤。
- `source/`：完整源码、锁文件、生成产物与 20 项测试。进入此目录执行 npm ci、npm run build、npm test。
- `TEST_REPORT.md` 和 `CHECKS.json`：实际验证结果与边界。
- `phase2-native-panel.png`：安装包在真实 DSH Runtime 的面板截图。
- `evidence/`：脱敏集成记录。

预构建包的 lib 文件与实际安装并验证的包逐字节一致；验证后只更新了文档。pnpm peers check 的失败提示也保留在报告中，未改成通过。
''', encoding='utf-8')
files = sorted(p for p in out.rglob('*') if p.is_file() and p.name != 'SHA256SUMS.txt')
for path in files:
    assert not any(part in ['node_modules', '.test-dsh-home', '.playwright-cli', '.typert-workspace'] for part in path.relative_to(out).parts)
    if path.suffix in ['.md', '.json', '.txt', '.log', '.yml', '.ts', '.tsx', '.mjs', '.py']:
        text = path.read_text(encoding='utf-8-sig')
        assert not re.search(r'https?://[^\s\"<>]+[?&]token=[A-Za-z0-9_-]{20,}', text), path
(out / 'SHA256SUMS.txt').write_text('\n'.join(f'{digest(p.read_bytes())}  {p.relative_to(out).as_posix()}' for p in files) + '\n', encoding='utf-8')
archive_path = out.parent / 'dsh-virtual-desktop-phase2.zip'
with zipfile.ZipFile(archive_path, 'w', zipfile.ZIP_DEFLATED) as archive:
    for path in sorted(p for p in out.rglob('*') if p.is_file()):
        archive.write(path, (Path(out.name) / path.relative_to(out)).as_posix())
with zipfile.ZipFile(archive_path) as archive:
    assert archive.testzip() is None
print(json.dumps({'output': str(out), 'archive': str(archive_path), 'runtimeFilesChecked': len(runtime_files), 'files': len(files), 'zipBytes': archive_path.stat().st_size}, ensure_ascii=False))
