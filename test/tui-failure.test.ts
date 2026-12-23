import { describe, expect, test } from "bun:test"
import {
  failureHint,
  failurePath,
  failureSaveRetryEnabled,
  failureTitle,
  loadRetryOnClose,
  recordFailure,
  recordResultFailure,
} from "../src/tui/failure.ts"

describe("failure path selection", () => {
  test("uses the structured result path when present", () => {
    expect(failurePath("C:/config/opencode.json", "C:/config/opencode.jsonc")).toBe("C:/config/opencode.json")
  })

  test("falls back to the operation target when the structured path is absent or empty", () => {
    expect(failurePath(null, "C:/config/opencode.jsonc")).toBe("C:/config/opencode.jsonc")
    expect(failurePath(undefined, "C:/config/opencode.jsonc")).toBe("C:/config/opencode.jsonc")
    expect(failurePath("", "C:/config/opencode.jsonc")).toBe("C:/config/opencode.jsonc")
  })

  test("returns no path when neither the structured result nor the fallback has one", () => {
    expect(failurePath(null, null)).toBeNull()
    expect(failurePath(undefined)).toBeNull()
    expect(failurePath("")).toBeNull()
  })
})

describe("failed operation record", () => {
  test("records kind, message, and available target path for save, removal, and initial load", () => {
    expect(recordFailure("save", "write failed", "C:/config/opencode.jsonc")).toEqual({
      kind: "save",
      message: "write failed",
      targetPath: "C:/config/opencode.jsonc",
      recoveryRequired: false,
      backupPath: null,
    })
    expect(recordFailure("remove", "lock busy", "C:/config/opencode.jsonc")).toEqual({
      kind: "remove",
      message: "lock busy",
      targetPath: "C:/config/opencode.jsonc",
      recoveryRequired: false,
      backupPath: null,
    })
    expect(recordFailure("load", "rpc unavailable", null)).toEqual({
      kind: "load",
      message: "rpc unavailable",
      targetPath: null,
      recoveryRequired: false,
      backupPath: null,
    })
  })

  test("keeps the recovery-required flag and backup path from failed save and removal results", () => {
    const failedSave = {
      status: "failed" as const,
      path: "C:/config/opencode.jsonc",
      stage: "recovery",
      message: "ReplaceFileW reported Win32 error 1177.",
      win32Error: 1177,
      backupPath: "C:/config/.subagents-20261125.bak",
      recoveryRequired: true,
    }
    const failedRemove = {
      status: "failed" as const,
      path: "C:/config/opencode.jsonc",
      stage: "replace",
      message: "ReplaceFileW failed.",
      win32Error: 1175,
      backupPath: "C:/config/.subagents-20261125-remove.bak",
      recoveryRequired: true,
    }
    expect(recordResultFailure("save", failedSave, "C:/config/opencode.jsonc")).toEqual({
      kind: "save",
      message: "recovery: ReplaceFileW reported Win32 error 1177.",
      targetPath: "C:/config/opencode.jsonc",
      recoveryRequired: true,
      backupPath: "C:/config/.subagents-20261125.bak",
    })
    expect(recordResultFailure("remove", failedRemove, "C:/config/opencode.jsonc")).toEqual({
      kind: "remove",
      message: "replace: ReplaceFileW failed.",
      targetPath: "C:/config/opencode.jsonc",
      recoveryRequired: true,
      backupPath: "C:/config/.subagents-20261125-remove.bak",
    })
  })
})

describe("failure title", () => {
  test("reads Save failed only for a failed save", () => {
    expect(failureTitle(recordFailure("save", "write failed"))).toBe("Save failed")
  })

  test("uses removal wording for a failed Delete or Reset", () => {
    expect(failureTitle(recordFailure("remove", "lock busy"))).toBe("Removal failed")
  })

  test("uses load wording for a failed initial load", () => {
    expect(failureTitle(recordFailure("load", "rpc unavailable"))).toBe("Load failed")
  })

  test("does not claim a save failed when no operation is recorded", () => {
    expect(failureTitle(null)).toBe("Operation failed")
  })
})

describe("failure retry availability", () => {
  test("enables Ctrl+S retry only for a failed save that can be saved", () => {
    expect(failureSaveRetryEnabled(recordFailure("save", "write failed"), true)).toBe(true)
    expect(failureSaveRetryEnabled(recordFailure("save", "write failed"), false)).toBe(false)
    expect(failureSaveRetryEnabled(recordFailure("remove", "lock busy"), true)).toBe(false)
    expect(failureSaveRetryEnabled(recordFailure("load", "rpc unavailable"), true)).toBe(false)
    expect(failureSaveRetryEnabled(null, true)).toBe(false)
  })
})

describe("failure hint selection", () => {
  test("keeps the existing Ctrl+S retry hint for a failed save that can retry", () => {
    expect(failureHint(recordFailure("save", "write failed"), { retrySave: true, busy: false })).toBe(
      "The target was left unchanged or is recoverable from its protected backup. Press Ctrl+S to retry after fixing the cause, or Esc to close this message.",
    )
  })

  test("offers only closing for a removal failure even when the draft is dirty and saveable", () => {
    const hint = failureHint(recordFailure("remove", "lock busy"), { retrySave: false, busy: false })
    expect(hint).toBe(
      "The agent was not removed. The target was left unchanged or is recoverable from its protected backup. Press Esc to close this message.",
    )
    expect(hint).not.toContain("Ctrl+S")
  })

  test("warns that the target may have changed and names the backup for a recovery-required save", () => {
    const hint = failureHint(
      recordFailure(
        "save",
        "recovery: ReplaceFileW reported Win32 error 1177.",
        "C:/config/opencode.jsonc",
        true,
        "C:/config/.subagents-20261125.bak",
      ),
      { retrySave: true, busy: false },
    )
    expect(hint).toContain("The target may have changed.")
    expect(hint).toContain("C:/config/.subagents-20261125.bak")
    expect(hint).toContain("Ctrl+S")
    expect(hint).not.toContain("left unchanged")
    expect(hint).not.toContain("recoverable from its protected backup")
  })

  test("warns that the target may have changed and names the backup for a recovery-required removal", () => {
    const hint = failureHint(
      recordFailure(
        "remove",
        "recovery: ReplaceFileW reported Win32 error 1177.",
        "C:/config/opencode.jsonc",
        true,
        "C:/config/.subagents-20261125-remove.bak",
      ),
      { retrySave: false, busy: false },
    )
    expect(hint).toContain("The target may have changed.")
    expect(hint).toContain("C:/config/.subagents-20261125-remove.bak")
    expect(hint).not.toContain("left unchanged")
    expect(hint).not.toContain("recoverable from its protected backup")
    expect(hint).not.toContain("The agent was not removed.")
  })

  test("offers retry for a failed initial load without save-failure wording", () => {
    const hint = failureHint(recordFailure("load", "rpc unavailable"), { retrySave: false, busy: false })
    expect(hint).toBe("The configuration could not be loaded. Press Esc to try loading again.")
    expect(hint).not.toContain("unchanged")
    expect(hint).not.toContain("protected backup")
    expect(hint).not.toContain("Ctrl+S")
  })

  test("offers only closing when no failure is recorded", () => {
    expect(failureHint(null, { retrySave: false, busy: false })).toBe("Press Esc to close this message.")
  })
})

describe("closing a failure message", () => {
  test("starts a fresh load only when the failed operation was a load", () => {
    expect(loadRetryOnClose(recordFailure("load", "rpc unavailable"))).toBe(true)
    expect(loadRetryOnClose(recordFailure("save", "write failed"))).toBe(false)
    expect(loadRetryOnClose(recordFailure("remove", "lock busy"))).toBe(false)
    expect(loadRetryOnClose(null)).toBe(false)
  })
})
