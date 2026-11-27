# RC.1 distribution and release preparation

This is the retained intermediate distribution report. Current integrated results and remaining gates are in [2026-11-14 acceptance](TEST_REPORT_RC1_20261114.md); later real recovery/privacy/benchmark results supersede the pending entries below.

Date: 2026-11-12. Source version: `1.0.0-rc.1`; baseline: `0.5.0-preview.14`. This is a source snapshot without Git metadata. No Git tag, remote workflow run or npm publication was performed.

## Before and after

The old package configuration published a root compatibility script and bundle patch and generated JavaScript source maps. Local test profiles used machine-specific tarballs. The supported profile example now uses `^1.0.0-rc.1`; historical test profiles remain evidence and are excluded. Runtime assets are under `lib`, declarations under `lib/types`, and public documentation under `docs`. npm still includes its mandatory root package/readme/license metadata. `.d.ts` declarations are permitted; executable `.ts`, `.tsx`, C# source, debug symbols, maps and private directories are rejected.

The first integration build failed with `TypertAnalysisError: ... package files must include lib/typert.host.js`. The generator requires explicit entries even though the parent `lib` directory is included. Adding the four generated JS/declaration entries under `lib` fixed this without changing dependency code. The first package-validator test also found an undefined-dependencies lookup, which is now handled for partial manifests. The CLI originally skipped verification through this machine's C:/D: directory junction; physical-path comparison now makes the check run through either alias.

## Verified in this checkout

| Check | Result |
| --- | --- |
| Release/package/platform/catalog focused tests | 4 passed, 0 failed |
| Actual `npm pack --ignore-scripts` archive | 93 files at initial integration checkpoint; no executable TypeScript/C# source or source maps; all exported entries resolve |
| `npm run verify:package` | Passed against npm pack's dry-run file list |
| Public registry lookup | E404: this package is not published yet |
| `npm run eval` | Catalog validates; 20 skipped, 0 executed, coverage 0, passRate null |
| `npm run bench` | 20 measured local encoding samples after two warmups per profile; report below |

The final package is expected to change as API/test reports are added. Use the final `artifacts/releases/<version>/SHA256SUMS` produced by `npm run release:prepare`, not an intermediate hash. Build and complete regression results are recorded in the integration report. The initial pack manifest is retained at `evidence/rc1-pack.json` and package under `artifacts/`; both are excluded from the published package.

## Encoding benchmark

Windows x64; Node v24.22.1; Intel Core i7-13650HX. Input is reproducible 1600x900 RGB noise, not a screen. JPEG quality is 75 in both profiles; the economy profile reduces the maximum dimension only.

| Profile | Steps | Max dimension | Mean encoding ms | Mean bytes | Illustrative image tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| baseline | 20 | 1280 | 14.59 | 451795 | 1105 |
| economy | 20 | 640 | 5.21 | 69261 | 425 |

The token calculation is an explicitly illustrative tile heuristic (`85 + 170 * ceil(width/512) * ceil(height/512)`); it is not a provider's measured token count. These results omit capture, privacy scan, UIA, input, model requests and application readback. They do **not** satisfy the live 20-step action-latency gate. Full samples: `artifacts/bench/latest.json`; readable output: `artifacts/bench/latest.md`.

## Release automation and remaining gates

Windows CI builds, tests and inspects a real archive. The separate tag workflow builds/tests/packs, retains SHA256 and the previous registry package, uploads artifacts, then publishes the verified tarball through the configured `npm-publication` environment. RC versions use the `next` dist-tag and stable versions use `latest`. For the first public package, the manifest explicitly records that no prior registry rollback package exists. No publishing credentials or private maintainer contact are invented.

Still required before declaring release acceptance:

- Create/connect the actual source repository and configure package ownership, npm credentials and the protected publication environment.
- Publish the candidate, then perform the README three-step install on a clean supported Windows machine and retain ready diagnostics.
- Record live Windows 10 acceptance separately; this checkout only contains historical Windows 11 evidence.
- Complete live orphan-reset/reopen, 20 real stop/open cycles, password fixture masking, generic application readiness/named input, and diagnostic-export acceptance.
- Implement/review the opt-in live evaluation driver and execute all 20 scenarios; skipped cases never count as passes.
- Measure complete live 20-step action latency and image/token behavior. UIA-only observation and unchanged-frame image suppression require their own runtime acceptance; suppression is not changed-region encoding.

The English README, quickstart, support matrices, contribution guide, code of conduct and GitHub issue/PR templates are prepared. The package remains an unpublished RC, not a verified v1.0 release.
