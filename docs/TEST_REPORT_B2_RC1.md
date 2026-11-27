# B2 — readable operational file paths

2026-11-15. This report covers the source fix and real-file regression through the registered Cordis tool projection. It is not a claim that a newly rebuilt candidate has already replaced the user's running installation.

## Before

`frameResult` restored a screenshot's raw `filePath` after general diagnostic redaction, but the text-only `desktop_open_application` route called `textResult`, which redacted every string. The same JPEG therefore produced a working path from the screenshot tool and a nonexistent `C:\Users\[redacted]\...` path from open. Exported ZIP handles took yet another, unredacted text route.

The new regression failed before the production change: the open receipt replaced the actual `ADMINI~1` profile segment with `[redacted]`. [Reproduction log](../evidence/b2-before-filepath-fix.log).

## Change

- A common operational receipt projection retains each `filePath` verbatim, adds `filePathDisplay` using the existing redactor, and preserves the matching `nextToolArgs.file_path` only for its `read_image` fallback. The projection handles nested receipt records and is idempotent.
- Open, screenshots, actions with an after-frame, and diagnostic-export results use that projection. Attachment admission keeps the same real path on both success and failure; nested attachment errors remain scrubbed.
- `redactDiagnostics` remains a separate, unconditional diagnostic-copy path. Journal records and ZIP contents still redact user-profile segments and secrets, including operational handles passed into the logger. Other returned strings (such as executable `path`, messages and error details) keep their existing redaction behavior.
- UIA-only/unchanged modes continue omitting image bytes and image file paths. No input authorization, identity validation, ownership, screenshot masking or cleanup policy changed. A frame handle remains local to its connection and expires when that connection's frame directory is removed on stop/reset/unload; callers must not treat it as a permanent URL. The ZIP handle refers to a ZIP, not a JPEG.

## Verification

Command:

```powershell
node --import tsx --test tests/operational-file-paths.test.ts tests/frame-storage.test.ts tests/audit-regressions.test.ts tests/privacy.test.ts tests/connection-tools.test.ts
```

**71 passed, 0 failed, 0 skipped.** [After log](../evidence/b2-after-filepath-fix.log).

The regression registers the real `registerNativeTools` implementation in a Cordis test host, uses a host-owned `FrameStore` to write an actual JPEG, invokes open/screenshot/click/failed-attachment tool routes, then checks the exact returned `filePath` with `stat` and Sharp decoding. The `read_image` fallback argument decodes the same file. A real `DiagnosticJournal` writes logs and a ZIP; both contain only scrubbed path copies and no fixture secret, while the returned ZIP path is readable and its archive signature is valid. Existing attachment, permission, frame isolation and privacy tests remain unchanged and pass.

The test uses a controlled service fixture for application launch/input, so it sends no desktop input and does not claim a new live application acceptance run. A final installed-package smoke check should use the same returned path immediately, before stop/reset removes its connection directory.

## Live verification and public contract

On 2026-11-16 the built Cordis tools opened VMware after a verified orphan reset. Both chat receipts, `desktop_open_application` and `desktop_get_screenshot`, supplied absolute paths that passed `stat` and decoded as 1280 × 808 JPEGs. The screenshot's attachment fallback supplied the same path as `read_image` input. UIA-only omitted the path. This probe exercised the actual files and arguments through Sharp, without a model call or a Harness `read_image` invocation. See `evidence/b1-b2-live.json`.

[Public API](PUBLIC-API.md) and [response schemas](PUBLIC-API.responses.schema.json) document `filePath`, its scrubbed `filePathDisplay` companion and the corresponding `read_image` argument. Diagnostic logs and exports continue scrubbing the path.
