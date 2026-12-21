import { describe, expect, test } from "bun:test"
import { composerEffectIssue, composerFromRule, composerIssue, cycleEffect, emptyComposer } from "../src/tui/permissions.ts"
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
