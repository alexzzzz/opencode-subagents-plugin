# Native Windows replacement helper

`replace_file.cc` is a small N-API addon that exposes exactly three operations:

```text
writeTemporary(path, bytes) -> { ok, win32Error, identity }
replaceFile(target, temporary, backup) -> { ok, win32Error }
sameDacl(first, second) -> { ok, matches, win32Error }
```

`replaceFile` calls `ReplaceFileW` with `dwReplaceFlags = 0`. It never uses
`REPLACEFILE_IGNORE_ACL_ERRORS` or `REPLACEFILE_IGNORE_MERGE_ERRORS`.
`writeTemporary` creates the file with `CREATE_NEW`, applies a protected DACL
for System, Administrators, and the file owner, writes every byte, calls
`FlushFileBuffers`, captures the created file's identity
(`volumeSerial:fileIndex`) from the open handle, and closes the handle. If
creation, writing, flushing, identity capture, or closing fails, the call
deletes only the file created by that call and returns the exact Win32 error
code. An existing path is left untouched.

The plugin uses `writeTemporary` for existing targets' same-directory temporary
files, for a unique protected probe file that is immediately removed when
checking a missing target's directory writability, and directly on a missing
global configuration target to create it exclusively with a protected DACL. It
never publishes a configuration with a plain filesystem rename.

The addon is an unsigned private build for `win32-x64`. It is not a general
filesystem API. If it is missing, fails SHA-256 verification, fails to load, or
the platform is not `win32-x64`, the plugin becomes read-only.

## Build

```sh
bun run build:native
```

The script runs `node-gyp rebuild --arch=x64` in this directory, copies
`build/Release/replace_file.node` to `replace-file.win32-x64.node`, and writes
`replace-file.win32-x64.sha256`. It requires Visual Studio C++ Build Tools,
Python, and the Node headers that `node-gyp` downloads. Installation never
compiles the addon or downloads a binary.
