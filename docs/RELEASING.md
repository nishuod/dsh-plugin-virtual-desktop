# Releasing

The `1.0.0-rc.6` candidate requires package version, tarball filename (`dsh-plugin-virtual-desktop-1.0.0-rc.6.tgz`), and release tag (`v1.0.0-rc.6`) to stay strictly 1:1. Before npm publication succeeds, use the tarball procedure in [Installation](INSTALL.md).

1. In a GitHub repository, configure npm package ownership, the protected `npm-publication` environment and its `NPM_TOKEN` secret. Enable private vulnerability reporting and set a private maintainer contact. Do not commit credentials.
2. Update package and lockfile versions together, `CHANGELOG.md`, `docs/PUBLIC-API.md`, acceptance reports and support matrices. RC tags use `v1.0.0-rc.N`; stable uses `v1.0.0` only after all gates pass.
3. Run `npm run release:prepare` on Windows x64. It builds, tests, checks that the tarball filename and embedded manifest agree, and writes SHA256SUMS. It retains the previous registry package under `rollback/`. When npm has no history, preparation checks the prior local RC against its recorded SHA256 and retains it if present. The local preview.14 baseline is the fallback if there is no prior RC. That older baseline may contain source maps.
4. Tagging triggers the same prepare process in the release workflow. The verified package, checksum, release manifest and rollback package are uploaded before the protected publication job. Release candidates publish under `rc`. Stable versions use `latest`. The publish job verifies SHA256 and publishes the prepared tarball without re-running build scripts.
5. **Manual npm publication checklist (record actual execution status honestly in the release report):**
   - [ ] Check npm login identity: `npm whoami --registry=https://registry.npmjs.org/`
   - [ ] Verify package/tarball SHA256 matches `SHA256SUMS`
   - [ ] Publish RC tarball without lifecycle scripts: `npm publish <tarball> --access public --tag rc --ignore-scripts --registry=https://registry.npmjs.org/`
   - [ ] Verify dist-tag resolves on npm: `npm view dsh-plugin-virtual-desktop dist-tags --registry=https://registry.npmjs.org/` (expected `rc: '1.0.0-rc.6'`)
   - [ ] Record in the release report (`docs/TEST_REPORT_PREVIEW_RC3.md` or corresponding RC report) whether publication was executed or blocked by missing npm credentials.
6. On a clean supported Windows machine, follow README and record package version, dependencies, diagnostics (`plugin.version` and `plugin.buildHash` matching the archive), child-session readiness, preview `mounted:true`, password masking and reset/open behavior. Promote stable only after P0/P1/P2 release gates are backed by real evidence.

To roll back, download the retained artifact, verify its SHA256, exit Harness and use `dsh plugin --profile desktop add <verified-rollback.tgz> --ignore-scripts`. Reopen Harness and authorize the window again. The semver profile becomes usable after registry publication and smoke testing.

The package allowlist is `lib`, `types`, `docs` plus npm's root metadata/readme/license. `.d.ts` files are intentional public declarations; executable TypeScript source, C# source, evidence, debug symbols and source maps are prohibited. The bundle patch and optional compatibility script live under `lib`. `scripts/verify-package.mjs` validates the actual gzip/tar payload and resolves every exported entry point.

Preparation and Windows CI also run `npm run verify:install -- <candidate.tgz>`. It creates a fresh OS temporary dependency tree, installs the actual tarball and host test dependencies from npm with lifecycle scripts disabled, verifies native dependency loading, registers 27 public tools and executes `desktop_get_diagnostics`. The diagnostic channel must be ready while desktop input stays disabled. It does not launch an application or modify an existing Harness profile. Results are retained in `artifacts/install-smoke/`; the temporary install is retained for inspection and may be removed manually. This same-machine check does not replace clean-machine or registry-package acceptance.
