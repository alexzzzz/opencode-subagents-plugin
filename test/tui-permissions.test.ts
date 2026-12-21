import { describe, expect, test } from "bun:test"
import {
  composerEffectIssue,
  composerFromRule,
  composerIssue,
  cycleEffect,
  emptyComposer,
  moveRule,
  removeRule,
} from "../src/tui/permissions.ts"
import type { PermissionRule } from "../src/types.ts"

const allowEdit: PermissionRule = { action: "edit", resource: "*.ts", effect: "allow" }

describe("permission composer effect cycling", () => {
  test("cycles allow, ask, and deny forward", () => {
    expect(cycleEffect("allow", 1)).toBe("ask")
    expect(cycleEffect("ask", 1)).toBe("deny")
    expect(cycleEffect("deny", 1)).toBe("allow")
  })

  test("cycles backward and wraps", () => {
    expect(cycleEffect("allow", -1)).toBe("deny")
    expect(cycleEffect("deny", -1)).toBe("ask")
    expect(cycleEffect("ask", -1)).toBe("allow")
  })

  test("a new composer starts with the allow effect and blank free-form fields", () => {
    expect(emptyComposer()).toEqual({ action: "", resource: "", effect: "allow" })
  })

  test("a composer copied from a rule keeps its effect", () => {
    expect(composerFromRule(allowEdit)).toEqual({ action: "edit", resource: "*.ts", effect: "allow" })
  })
})

describe("permission composer validation", () => {
  test("rejects empty action and resource with inline messages", () => {
    expect(composerIssue({ action: "  ", resource: "*", effect: "allow" }, [], null)).toBe("Action is required.")
    expect(composerIssue({ action: "edit", resource: " ", effect: "allow" }, [], null)).toBe("Resource is required.")
  })

  test("rejects effect values outside allow, ask, and deny", () => {
    expect(composerEffectIssue("permit")).toBe("Effect must be allow, ask, or deny.")
    expect(composerEffectIssue("")).toBe("Effect must be allow, ask, or deny.")
    expect(composerEffectIssue("allow")).toBeNull()
    expect(composerEffectIssue("ask")).toBeNull()
    expect(composerEffectIssue("deny")).toBeNull()
  })

  test("rejects an exact duplicate rule unless editing that rule", () => {
    expect(composerIssue({ action: "edit", resource: "*.ts", effect: "allow" }, [allowEdit], null)).toBe(
      "An identical permission rule already exists.",
    )
    expect(composerIssue({ action: "edit", resource: "*.ts", effect: "allow" }, [allowEdit], 0)).toBeNull()
  })

  test("allows the same action and resource with a different effect", () => {
    expect(composerIssue({ action: "edit", resource: "*.ts", effect: "deny" }, [allowEdit], null)).toBeNull()
  })

  test("accepts free-form actions, the wildcard action, and resource wildcards", () => {
    expect(composerIssue({ action: "*", resource: "*", effect: "allow" }, [], null)).toBeNull()
    expect(composerIssue({ action: "mcp__github_search", resource: "issues/*", effect: "ask" }, [], null)).toBeNull()
    expect(composerIssue({ action: "shell", resource: "git status ?*", effect: "deny" }, [], null)).toBeNull()
  })
})

describe("permission rule ordering and removal", () => {
  const denyShell: PermissionRule = { action: "shell", resource: "git *", effect: "deny" }
  const askRead: PermissionRule = { action: "read", resource: "*", effect: "ask" }
  const rules = (): PermissionRule[] => [allowEdit, denyShell, askRead]

  test("moves rules up and down within bounds", () => {
    expect(moveRule(rules(), 0, 1)).toEqual([denyShell, allowEdit, askRead])
    expect(moveRule(rules(), 2, -1)).toEqual([allowEdit, askRead, denyShell])
    expect(moveRule(rules(), 0, 2)).toEqual([denyShell, askRead, allowEdit])
    expect(moveRule(rules(), 1, 0)).toEqual(rules())
  })

  test("leaves the order unchanged when a move would leave bounds", () => {
    for (const [index, delta] of [
      [-1, 1],
      [0, -1],
      [1, 2],
      [2, 1],
      [3, 0],
      [99, -1],
    ] as const) {
      expect(moveRule(rules(), index, delta)).toEqual(rules())
    }
    expect(moveRule([], 0, 1)).toEqual([])
  })

  test("returns copied rules and never mutates its input", () => {
    const input = rules()
    const moved = moveRule(input, 0, 1)
    expect(moved).not.toBe(input)
    expect(moved[0]).not.toBe(input[1])
    moved[0]!.effect = "allow"
    moved.push({ action: "edit", resource: "other", effect: "deny" })
    expect(input).toEqual([allowEdit, denyShell, askRead])
  })

  test("removes a rule by index and copies the remaining rules", () => {
    const input = rules()
    const remaining = removeRule(input, 1)
    expect(remaining).toEqual([allowEdit, askRead])
    expect(remaining).not.toBe(input)
    remaining[0]!.effect = "deny"
    expect(input).toEqual([allowEdit, denyShell, askRead])
    expect(removeRule(input, -1)).toEqual(input)
    expect(removeRule(input, 3)).toEqual(input)
    expect(removeRule([], 0)).toEqual([])
  })
})
