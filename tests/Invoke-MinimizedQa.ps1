param([Parameter(Mandatory=$true)][string]$EvidenceDirectory)
$ErrorActionPreference='Stop'
$project=Split-Path $PSScriptRoot -Parent
$qa=[IO.Path]::GetFullPath($EvidenceDirectory)
if (Test-Path -LiteralPath $qa) { throw 'Choose a fresh evidence directory' }
[IO.Directory]::CreateDirectory($qa) | Out-Null
$env:DSH_HOME=Join-Path $project '.test-dsh-home-phase5-final'
$env:DSH_VD_CHILD_QA=$qa
$fixture=[IO.Directory]::CreateDirectory((Join-Path $qa 'child-fixture')).FullName
$fixtureExe=Join-Path $fixture 'dsh-desktop-fixture.exe'
[IO.File]::Copy((Join-Path $project 'tests/fixtures/dsh-desktop-fixture.exe'),$fixtureExe)
$qaScript=(Join-Path $project 'tests/child-host.minimized.integration.mjs').Replace('\','/')
$patch=Join-Path $qa 'qa.patch.yml'
[IO.File]::WriteAllText($patch,"- insert:`n    - id: desktop-child-session-qa`n      name: '$qaScript'`n")
$startup=[Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
$link=Join-Path $startup ('DSH-PiP-QA-' + [guid]::NewGuid().ToString('N') + '.lnk')
try {
  $shell=New-Object -ComObject 'WScript.Shell'
  $shortcut=$shell.CreateShortcut($link)
  $shortcut.TargetPath=$fixtureExe
  $shortcut.WorkingDirectory=$fixture
  $shortcut.Save()
  & 'D:/deepseek/resources/runtime/cli/bin/dsh.cmd' --profile vd-pip-qa --patch $patch --no-open --host 127.0.0.1 --port 0 2>&1 | ForEach-Object { $_.ToString() -replace 'token=[^\s]+','token=<local>' }
  $code=$LASTEXITCODE
} finally { [IO.File]::Delete($link) }
exit $code
