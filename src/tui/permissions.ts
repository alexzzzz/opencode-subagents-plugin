import { permissionKey } from "../identity.ts"
import type { PermissionEffect, PermissionRule } from "../types.ts"
import { copyRule } from "./draft.ts"

export type RuleComposer = {
  action: string
  resource: string
  effect: PermissionEffect
}

export function emptyComposer(): RuleComposer {
  return { action: "", resource: "", effect: "allow" }
}

export function composerFromRule(rule: PermissionRule): RuleComposer {
  return { action: rule.action, resource: rule.resource, effect: rule.effect }
}

export function composerRule(composer: RuleComposer): PermissionRule {
  return { action: composer.action, resource: composer.resource, effect: composer.effect }
}

export function composerEffectIssue(effect: string): string | null {
  return effect === "allow" || effect === "ask" || effect === "deny" ? null : "Effect must be allow, ask, or deny."
}

export function composerIssue(
  composer: RuleComposer,
  rules: readonly PermissionRule[],
  editingIndex: number | null,
): string | null {
  if (composer.action.trim() === "") return "Action is required."
  if (composer.resource.trim() === "") return "Resource is required."
  const effectIssue = composerEffectIssue(composer.effect)
  if (effectIssue !== null) return effectIssue
  const candidate = composerRule(composer)
  const key = permissionKey(candidate)
  const duplicate = rules.some((rule, index) => index !== editingIndex && permissionKey(rule) === key)
  if (duplicate) return "An identical permission rule already exists."
  return null
}

export function moveRule(rules: readonly PermissionRule[], index: number, delta: number): PermissionRule[] {
  const next = rules.map(copyRule)
  const target = index + delta
  if (index < 0 || index >= next.length || target < 0 || target >= next.length) return next
  const [rule] = next.splice(index, 1)
  if (rule === undefined) return next
  next.splice(target, 0, rule)
  return next
}

export function removeRule(rules: readonly PermissionRule[], index: number): PermissionRule[] {
  return rules.filter((_, current) => current !== index).map(copyRule)
}

export function applyComposer(
  rules: readonly PermissionRule[],
  composer: RuleComposer,
  editingIndex: number | null,
): PermissionRule[] {
  const next = rules.map(copyRule)
  const rule = composerRule(composer)
  if (editingIndex === null) next.push(rule)
  else next[editingIndex] = rule
  return next
}

export function cycleEffect(effect: PermissionEffect, delta: number): PermissionEffect {
  const order: PermissionEffect[] = ["allow", "ask", "deny"]
  const index = order.indexOf(effect)
  return order[(index + delta + order.length) % order.length]!
}
