# Windows-safe atomic replacement for global JSONC configuration

Research for [`alexzzzz/opencode-subagents-plugin#10`](https://github.com/alexzzzz/opencode-subagents-plugin/issues/10), read with [#1](https://github.com/alexzzzz/opencode-subagents-plugin/issues/1) and [#2](https://github.com/alexzzzz/opencode-subagents-plugin/issues/2) for scope.

## Decision

The plugin can replace an existing global JSONC file on Windows with a single filesystem replacement operation while preserving its discretionary access control list (DACL). Plain Node.js or Bun `fs.rename` is not enough, because the replacement file brings its own ACL. Use a same-directory temporary file, flush it, and call Windows `ReplaceFileW` through a small native helper. Pass a unique backup path and use `dwReplaceFlags = 0`.

Keep the JSONC-first server RPC design from issue #2. The RPC must own the lock, content hash check, validation, backup, replacement, cleanup, and reload verification. The native helper supplies secure temporary-file creation, Windows replacement, DACL comparison, and the exact Win32 error code.

Use five replacement attempts with delays of 50, 100, 200, and 400 ms between attempts, plus a small bounded random jitter if more than one save races. Retry sharing and lock violations only while the target still matches the saved content hash. Inspect errors 1175 and 1176 before retrying, and route error 1177 to recovery. Keep the last three plugin backups per configuration file. Never use the `REPLACEFILE_IGNORE_ACL_ERRORS` or `REPLACEFILE_IGNORE_MERGE_ERRORS` flags, because they allow a successful result without preserving ACLs.

## Scope and tested environment

The test asked whether an existing file can be replaced atomically while preserving ACLs and how locks, antivirus scanners, backups, flushing, and cleanup affect the operation. The broader source precedence and JSONC editing decisions are already recorded in [safe-config-write.md](https://github.com/alexzzzz/opencode-subagents-plugin/blob/research/safe-config-write/research/safe-config-write.md).

The spike ran on 2026-11-25 against isolated fixtures under the ignored `temp/` directory of this worktree. It did not read or modify the real global OpenCode configuration.

| Component | Tested version |
| --- | --- |
| Windows | Windows 10 Pro 25H2, build 26200.9974, x64 |
| Filesystem | Local NTFS volume `G:` |
| Node.js | `v26.12.1`, x64, `C:/Program Files/nodejs/node.exe` |
| Bun | `1.3.14`, Windows x64, `C:/Users/alexz/.bun/bin/bun.exe` |
| ACL reader | .NET `FileSecurity.GetSecurityDescriptorSddlForm` through Windows PowerShell 5.1 |
| Native replacement probe | A throwaway .NET Framework console executable calling `ReplaceFileW` |

The reported results come from a compiled .NET probe and the final clean runs for both runtimes. The final runs left no untracked files outside `temp/`.

## Source-backed behavior

### Node.js and Bun rename

Node.js documents `fs.rename` as renaming a file, but the portable API does not promise Windows ACL preservation. Node's Windows implementation uses libuv. Libuv's Windows rename path calls `MoveFileExW` with `MOVEFILE_REPLACE_EXISTING`. Bun exposes a compatible `fs.rename` API. Neither portable API exposes `ReplaceFileW` or a Windows security-descriptor parameter.

Sources:

- [Node.js `fs.rename`](https://nodejs.org/api/fs.html#fsrenameoldpath-newpath-callback)
- [libuv Windows filesystem source bundled with Node.js v26.12.1](https://github.com/nodejs/node/blob/v26.12.1/deps/uv/src/win/fs.c)
- [Bun 1.3.14 file I/O](https://bun.com/docs/api/file-io)
- [Bun 1.3.14 native binding source](https://github.com/oven-sh/bun/blob/0d9b296af33f2b851fcbf4df3e9ec89751734ba4/src/runtime/node/node_fs.zig#L3844-L3862)
- [Bun 1.3.14 `writeFile` flush path](https://github.com/oven-sh/bun/blob/0d9b296af33f2b851fcbf4df3e9ec89751734ba4/src/runtime/node/node_fs.zig#L5538-L5545)
- [Bun 1.3.14 Windows libuv polyfill](https://github.com/oven-sh/bun/blob/0d9b296af33f2b851fcbf4df3e9ec89751734ba4/src/sys/sys_uv.zig#L169-L181)
- [Bun 1.3.14 Node-API documentation](https://github.com/oven-sh/bun/blob/0d9b296af33f2b851fcbf4df3e9ec89751734ba4/docs/runtime/node-api.mdx)
- [Bun 1.3.14 FFI warning and Windows notes](https://github.com/oven-sh/bun/blob/0d9b296af33f2b851fcbf4df3e9ec89751734ba4/docs/runtime/ffi.mdx#L5-L10)
- [Bun 1.3.14 Windows sharing source](https://github.com/oven-sh/bun/blob/0d9b296af33f2b851fcbf4df3e9ec89751734ba4/src/sys/sys.zig#L4236)

`MoveFileExW` documents replacement, same-volume requirements, and `MOVEFILE_WRITE_THROUGH`. It does not document the target DACL preservation that `ReplaceFileW` documents.

Source: [Microsoft `MoveFileExW`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw).

### Windows `ReplaceFileW`

`ReplaceFileW` replaces one file with another and can create a backup in the same call. Microsoft documents that it preserves the original file's creation time, short name, object identifier, DACL, security resource attributes, encryption, compression, and named streams that are absent from the replacement. The replaced file, replacement file, and backup must be on the same volume.

The function opens the target with read, delete, and synchronize access and share mode `FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE`. The caller needs write access to the target. The replacement is opened with access that includes `WRITE_DAC`, so ACL preservation can fail when the caller lacks permission.

`dwReplaceFlags = 0` is the correct value for the recommended path. Microsoft marks `REPLACEFILE_WRITE_THROUGH` (`0x1`) as unsupported. The ignore flags can produce success without preserving ACLs and must not be used.

Source: [Microsoft `ReplaceFileW`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew).

### ACL inheritance and temporary files

A new temporary file inherits ACL entries from its parent directory unless the creator supplies a security descriptor or changes the ACL. Directory inheritance can therefore give the temporary file a different ACL from the existing configuration file. The file can contain prompts, provider settings, or references to secrets before replacement, so the temporary file needs protection before its contents are written.

`ReplaceFileW` protects the final target's DACL, but it does not protect the temporary file while the temporary file is being written. The implementation must create the temporary file with a restricted DACL or copy the target DACL to the empty temporary file before writing content. A POSIX mode such as `0o600` is not a Windows ACL.

Sources:

- [Microsoft access control inheritance](https://learn.microsoft.com/en-us/windows/win32/secauthz/access-control-inheritance)
- [Microsoft file security and access rights](https://learn.microsoft.com/en-us/windows/win32/fileio/file-security-and-access-rights)
- [Node.js `fs.writeFile` mode](https://nodejs.org/api/fs.html#fswritefilefile-data-options-callback)

The documentation explicitly lists DACL preservation. It does not make the same explicit guarantee for a system access control list (SACL), which controls auditing. SACL preservation was not tested and would need separate handling and privileges.

### Locks, sharing violations, and antivirus scanners

Windows sharing modes determine whether another open handle blocks delete or rename operations. `CreateFileW` documents the share flags, and `ReplaceFileW` documents the share mode it requests. An existing handle that does not allow delete sharing can block replacement. Antivirus products and filesystem filter drivers can also hold handles or scan a new file, so they can produce the same user-visible symptoms as a lock.

The spike did not run with a specific antivirus product. The conclusion about scanners is an inference from Windows sharing semantics, not a measured antivirus result.

Sources:

- [Microsoft `CreateFileW`](https://learn.microsoft.com/en-us/windows/win32/fileapi/nf-fileapi-createfilew)
- [Microsoft `ReplaceFileW` sharing requirements](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew)
- [Microsoft system error codes 0 to 499](https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--0-499-)

### Flushing and durability

`fs.fsync` flushes file data to storage. The spike confirmed that both runtimes can flush a temporary file before replacement. Both runtimes returned `EPERM` when asked to fsync the directory handle on this Windows filesystem. The implementation should skip directory fsync on Windows rather than treat it as a save failure.

Bun 1.3.14's `writeFile({ flush: true })` option discards the return value of `FlushFileBuffers` on Windows, so the implementation must not treat that option as proof of a completed flush. Call `fs.fsync` explicitly and check its error.

`ReplaceFileW` does not provide a supported write-through flag. File flush plus a same-volume replacement avoids truncating the target, but the spike did not test power loss or concurrent reader visibility. Do not claim a full power-loss durability guarantee for the directory entry.

Sources:

- [Node.js `fs.fsync`](https://nodejs.org/api/fs.html#fsfsyncfd-callback)
- [Microsoft `FlushFileBuffers`](https://learn.microsoft.com/en-us/windows/win32/fileio/nf-fileapi-flushfilebuffers)
- [Microsoft `ReplaceFileW` flags](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew)

## Measured behavior

Each ACL fixture had an explicit read ACE for the built-in Users group. The test compared the complete SDDL string before and after the operation, including owner, group, DACL, and inheritance flags. No machine SID is reproduced here.

| Pattern | Node.js `v26.12.1` | Bun `1.3.14` | Decision |
| --- | --- | --- | --- |
| `fs.rename(temp, target)` over an existing target | Succeeded. Target ACL changed to the temporary file's ACL. | Same. | Reject when ACL preservation is required. |
| `fs.copyFile(target, temp)` | The explicit target ACE was absent from the copy. | Same. | Reject as an ACL cloning method. |
| `ReplaceFileW`, flags `0` | Succeeded. Target SDDL matched the original exactly. | Same. | Use for existing targets. |
| `ReplaceFileW` with a unique backup path | New target and old backup were correct. Both SDDL strings matched the original. | Same. | Preferred backup and replacement pattern. |
| Hard link backup plus `fs.rename` | Backup kept old bytes and ACL. Target ACL became the temp ACL. | Same. | Useful backup technique, but not a complete solution. |
| Hard link backup plus `ReplaceFileW` | Target and backup ACLs were preserved. Temp path was removed. | Same. | Works, but adds an operation before the native replacement. |
| `fs.rename` with a target handle from `fs.open(target, "r+")` | `EPERM`. Target stayed unchanged. | Same. | Open handles can block portable rename. |
| `ReplaceFileW` with the same `fs.open` handle | Succeeded. | Same. | Compatible with this sharing handle. |
| `ReplaceFileW` with a handle opened using share mode `0` | Win32 error `32`, `ERROR_SHARING_VIOLATION`. Target stayed old and temp remained. | Same. | Retry this class, then fail safely. |
| File `fsync` before replacement | Succeeded. | Same. | Required before commit. |
| Directory `fsync` | `EPERM`. | Same. | Skip on Windows. |
| Five `fs.rename` attempts under an exclusive lock | All returned `EPERM`. Target stayed old. Temp cleanup succeeded. A rename after lock release succeeded. | Same. | A bounded retry policy preserves the target. |

The measured results establish behavior on this Windows build and NTFS volume. They do not establish behavior on ReFS, SMB shares, encrypted folders, or another antivirus configuration.

Node maps Win32 sharing violation 32 and lock violation 33 to `EBUSY`, while access denial 5 becomes `EPERM`. A native helper should still return the raw Win32 code so the RPC can distinguish transient sharing and lock states from policy denials. This mapping comes from Node's bundled libuv error source and is not needed when `ReplaceFileW` itself is used.

## Options considered

| Option | Atomic replacement | ACL result | Assessment |
| --- | --- | --- | --- |
| Direct whole-file write | No. Readers can see partial content. | Existing ACL usually remains, but a failed write can corrupt the file. | Reject. |
| Temp file plus `fs.rename` | Yes for a successful same-volume replacement. | Temp ACL replaces target ACL unless separately restored. | Reject as the only Windows pattern. |
| Copy target to temp, edit temp, then rename | Final rename is atomic. | `fs.copyFile` did not preserve the explicit ACL in the spike. | Reject as an ACL solution. |
| Rename target to backup, then rename temp to target | No. There is a window with no target, and failure after the first rename needs recovery. | Depends on both files. | Reject. |
| Temp file plus `ReplaceFileW` | Yes for a successful same-volume replacement. | Windows preserves the target DACL. | Recommended. |
| Hard link backup plus `ReplaceFileW` | Yes. | Preserved in the spike. | Valid fallback when a separate backup link is required. |
| `ReplaceFileW` with its backup parameter | Yes. | Target and backup DACLs were preserved in the spike. | Recommended because backup and replacement use one native call. |

## Recommended implementation pattern

### Native boundary

Expose a small Windows file module from a native helper:

```text
writeTemporary(temporary, bytes) -> { ok, win32Error }
replaceFile(target, temporary, backup) -> { ok, win32Error }
sameDacl(first, second) -> { ok, matches, win32Error }
```

`writeTemporary` must create the file with `CREATE_NEW`, apply a protected DACL for the current user, System, and Administrators, write all bytes, and call `FlushFileBuffers` before closing. A protected DACL prevents broad parent-directory entries from leaking into the temporary file. `sameDacl` lets the RPC compare the committed target with the original backup without handling raw security descriptors in JavaScript.

Use one Node-API (N-API) addon for both runtimes. Bun documents that it can load `.node` Node-API modules directly. Bun labels `bun:ffi` experimental and warns against relying on it in production, so do not make it the primary implementation. Do not spawn PowerShell, `cmd`, or `icacls` for a normal save. The spike used .NET only to measure Win32 semantics. Packaging and loading this addon in the exact server build remains an implementation check.

The helper must return the exact Win32 error. A generic `EPERM` loses the difference between a sharing violation, an ACL denial, and a move failure.

### Save protocol

1. Resolve the configuration path on the server that owns the loaded configuration. Reject an unexpected symbolic link or reparse point instead of replacing the link itself.
2. Take the plugin's cross-process advisory lock in a stable lock file that is never replaced. Read the original bytes and record a content hash and file identity.
3. Parse and edit the JSONC, then validate the result. Confirm that only the intended semantic paths changed.
4. Choose a random temporary path in the same directory, such as `opencode.jsonc.subagents-<random>.tmp`.
5. On Windows, call `writeTemporary` with the complete new bytes. The helper performs exclusive creation, applies the restricted DACL, writes, flushes, and closes. On POSIX, create with mode `0o600`, write, and call `fs.fsync`.
6. Confirm that the temporary handle is closed before replacement.
7. Re-read the target under the lock. Abort with a conflict if its bytes or identity changed.
8. On Windows, call `ReplaceFileW(target, temporary, uniqueBackup, 0)`. Use a name such as `opencode.jsonc.subagents-<UTC timestamp>-<random>.bak`. On POSIX, restore the target mode on the temporary file and use `fs.rename`.
9. Read the target back and compare its hash with the new content. Verify the backup hash against the original content. Use `sameDacl(target, backup)` and fail the operation if ACL preservation cannot be confirmed.
10. Wait for OpenCode's configuration reload and verify the effective agent through the server RPC. Report save success only after this check. Keep the backup if reload verification fails.
11. Remove the temporary file in a `finally` block only when the native result and target hash prove that it was not committed. Never delete a backup as part of temporary cleanup.

For a new `opencode.jsonc`, `ReplaceFileW` cannot be used because no replaced file exists. Create a secure temporary file with an explicit restricted DACL, flush it, and rename it to the new path. No backup is needed. The rename publishes either no file or the complete file.

## Failure handling and retry policy

Use five total replacement attempts. Wait 50, 100, 200, and 400 ms before attempts two through five. The maximum retry delay is 750 ms, excluding filesystem operation time. Honor RPC cancellation between attempts. Libuv once added fixed rename retries for antivirus interference and then removed them because retry policy belongs in the application. The plugin should therefore own this bounded policy and expose a persistent failure with the raw error.

| Failure | Required behavior |
| --- | --- |
| Parse, validation, or content hash conflict | Stop before replacement. Remove the temporary file. |
| Temporary create, write, flush, or ACL failure | Stop. The target is unchanged. Remove the temporary file if possible. |
| Win32 `32`, `ERROR_SHARING_VIOLATION` | Recheck the target hash and retry within the limit. |
| Win32 `33`, `ERROR_LOCK_VIOLATION` | Recheck the target hash and retry within the limit. |
| Win32 `5`, `ERROR_ACCESS_DENIED` | Fail with a permission or external-blocker error. Do not loop on a likely permanent ACL denial. |
| Win32 `225` or `226`, virus infected or virus deleted | Stop. Do not retry and do not overwrite the target. Surface the security product's action. |
| Win32 `1175`, `ERROR_UNABLE_TO_REMOVE_REPLACED` | Inspect target, temp, and backup state before retry or cleanup. |
| Win32 `1176`, `ERROR_UNABLE_TO_MOVE_REPLACEMENT` | With a backup requested, both original names should remain. Verify that state before retry. |
| Win32 `1177`, `ERROR_UNABLE_TO_MOVE_REPLACEMENT_2` | Treat the state as ambiguous. The original may be at the backup path and the replacement may have inherited metadata. Recover only after checking hashes and the lock. Otherwise require manual recovery. |
| Disk full or invalid path | Stop without retry. Remove the temporary file if possible. |
| Error after the target hash already equals the new hash | Treat the commit as complete. Verify the backup and reload instead of retrying. |
| Cancellation during retry | Stop before another attempt. Inspect the target before deleting the temporary file. |

A retry must never overwrite a newer external edit. Recheck the original hash before every attempt. If the target has changed, return a conflict and leave the newer file alone.

## Backup retention and cleanup

Keep at most three plugin backups for each configuration file. Use unique names so a save never overwrites an earlier backup. Prune the oldest matching plugin backup only after the new target hash, backup hash, final DACL, and OpenCode reload have been verified.

Backups can contain the same sensitive values as the configuration. Keep them in the configuration directory with equivalent ACLs. Do not copy them to the repository, logs, telemetry, or issue comments.

Remove the temporary file after every failed save when its path still exists and the target was not committed. If antivirus or another process blocks cleanup, leave the file restricted and report the cleanup warning. On a later locked save, remove stale plugin temporary files older than 24 hours. Never delete files outside the plugin's reserved prefix.

## Security requirements

- Protect the temporary file before writing content. Final ACL preservation alone does not protect the temp file.
- Do not use `REPLACEFILE_IGNORE_ACL_ERRORS` or `REPLACEFILE_IGNORE_MERGE_ERRORS`.
- Verify the final DACL after replacement. Stop the save if the check is unavailable.
- Treat a SACL as a separate requirement. The documented guarantee and the spike cover the DACL.
- Use long random names and exclusive creation for temporary files.
- Keep backup and temporary paths inside the resolved configuration directory.
- Reject unexpected reparse points and cross-volume paths.
- Do not add antivirus exclusions as a workaround. A blocked save must remain safe and retryable by the user.
- Do not log configuration bytes, prompts, provider values, or backup contents.

## Minimal tests and live checks

The implementation needs tests at the persistence boundary and Windows integration checks with real files. UI tests are not needed for this decision.

### Deterministic tests

- A successful Windows save preserves the target SDDL and creates a backup with the original hash and SDDL.
- A plain rename is not used on the Windows existing-target path.
- Sharing violation and lock violation use the five-attempt schedule and stop after 750 ms of retry delay.
- A target hash change before or between attempts returns a conflict and does not overwrite the new edit.
- Access denied, disk full, invalid path, parse failure, and validation failure are not retried.
- Error `1177` enters recovery instead of blind cleanup or rollback.
- An error after commit does not create a second backup or delete the committed target.
- Temporary cleanup runs after failure and is skipped after commit.
- Backup pruning keeps exactly the newest three plugin backups and leaves unrelated files alone.
- RPC cancellation stops further attempts.
- The native helper loads and returns exact Win32 errors in every supported Node.js and Bun version.

### Windows live checks

- Repeat the explicit ACE and inheritance flag comparison on local NTFS.
- Hold a target handle with share mode `0` and confirm error `32`, unchanged target bytes, bounded retry, and temp cleanup.
- Hold a normal `fs.open` handle and confirm the chosen native operation's behavior.
- Check a read-only target, missing delete permission, missing `WRITE_DAC`, long Unicode paths, and an unexpected reparse point.
- Confirm that a new configuration file receives a restricted explicit DACL.
- Confirm that OpenCode ignores the `.bak` file, reloads after replacement, and exposes the edited agent.
- Run one manual check with the user's normal antivirus enabled. Record transient error codes and timings without copying configuration values.
- Test interruption and stale temp recovery. Power-loss behavior remains a separate durability test.

## Limitations

- The spike covered local NTFS on Windows 10 Pro 25H2. ReFS, SMB, encrypted folders, and other filesystem drivers were not tested.
- No specific antivirus product was exercised. Scanner behavior is inferred from sharing and filter-driver semantics.
- The DACL was compared exactly. SACL auditing behavior was not tested.
- Directory fsync was unavailable on this Windows filesystem, and `ReplaceFileW` has no supported write-through flag. Power-loss durability and concurrent reader visibility were not measured.
- The native helper was a throwaway .NET probe. Packaging a Node-API addon for both Node.js and Bun remains an implementation task.
- Atomic replacement does not serialize external editors. The advisory lock and content hash check reduce races but cannot eliminate a final check-to-replace race with software that ignores the lock.
- A successful file replacement is not a successful feature save until OpenCode reloads and the effective agent is verified.

## Sources

- [Node.js `fs.rename`](https://nodejs.org/api/fs.html#fsrenameoldpath-newpath-callback)
- [Node.js `fs.fsync`](https://nodejs.org/api/fs.html#fsfsyncfd-callback)
- [Node.js `fs.writeFile`](https://nodejs.org/api/fs.html#fswritefilefile-data-options-callback)
- [Node.js common system errors](https://nodejs.org/api/errors.html#common-system-errors)
- [Node.js v26.12.1 native rename binding](https://github.com/nodejs/node/blob/v26.12.1/src/node_file.cc#L1535-L1585)
- [Node.js v26.12.1 bundled libuv source](https://github.com/nodejs/node/blob/v26.12.1/deps/uv/src/win/fs.c#L2333-L2352)
- [Node.js v26.12.1 Windows error mapping](https://github.com/nodejs/node/blob/v26.12.1/deps/uv/src/win/error.c#L84-L87)
- [Bun file I/O](https://bun.com/docs/api/file-io)
- [Bun 1.3.14 native binding source](https://github.com/oven-sh/bun/blob/0d9b296af33f2b851fcbf4df3e9ec89751734ba4/src/runtime/node/node_fs.zig#L3844-L3862)
- [Bun 1.3.14 `writeFile` flush path](https://github.com/oven-sh/bun/blob/0d9b296af33f2b851fcbf4df3e9ec89751734ba4/src/runtime/node/node_fs.zig#L5538-L5545)
- [Bun 1.3.14 Windows libuv polyfill](https://github.com/oven-sh/bun/blob/0d9b296af33f2b851fcbf4df3e9ec89751734ba4/src/sys/sys_uv.zig#L169-L181)
- [Bun 1.3.14 Windows sharing source](https://github.com/oven-sh/bun/blob/0d9b296af33f2b851fcbf4df3e9ec89751734ba4/src/sys/sys.zig#L4236)
- [Bun 1.3.14 Node-API documentation](https://github.com/oven-sh/bun/blob/0d9b296af33f2b851fcbf4df3e9ec89751734ba4/docs/runtime/node-api.mdx)
- [Bun 1.3.14 FFI warning](https://github.com/oven-sh/bun/blob/0d9b296af33f2b851fcbf4df3e9ec89751734ba4/docs/runtime/ffi.mdx#L5-L10)
- [Microsoft `ReplaceFileW`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew)
- [Microsoft `MoveFileExW`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw)
- [Microsoft `CreateFileW`](https://learn.microsoft.com/en-us/windows/win32/fileapi/nf-fileapi-createfilew)
- [Microsoft `FlushFileBuffers`](https://learn.microsoft.com/en-us/windows/win32/fileio/nf-fileapi-flushfilebuffers)
- [Microsoft file security and access rights](https://learn.microsoft.com/en-us/windows/win32/fileio/file-security-and-access-rights)
- [Microsoft access control inheritance](https://learn.microsoft.com/en-us/windows/win32/secauthz/access-control-inheritance)
- [Microsoft system error codes 0 to 499](https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--0-499-)
- [Microsoft file system filter drivers](https://learn.microsoft.com/en-us/windows-hardware/drivers/ifs/about-file-system-filter-drivers)
- [libuv antivirus retry revert](https://github.com/libuv/libuv/commit/3233ccf169f4297fca2528c8a40b1ad526460978)
- [libuv retry policy discussion](https://github.com/libuv/libuv/issues/2098)
- [OpenCode V2 plugin RPC](https://opencode.ai/docs/build/plugins/rpc)
- [OpenCode V2 configuration](https://opencode.ai/docs/config)
- [Issue #2 safe-config-write research](https://github.com/alexzzzz/opencode-subagents-plugin/blob/research/safe-config-write/research/safe-config-write.md)
