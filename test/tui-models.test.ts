import { describe, expect, test } from "bun:test"
import {
  availableModelValues,
  buildModelOptions,
  isModelAvailable,
  modelLabel,
  type ModelInfoLike,
} from "../src/tui/models.ts"

const sonnet: ModelInfoLike = {
  id: "sonnet",
  providerID: "alpha",
  name: "Sonnet",
  variants: [{ id: "high" }, { id: "low" }],
}
const gpt: ModelInfoLike = { id: "gpt", providerID: "zeta", name: "GPT" }
const disabled: ModelInfoLike = {
  id: "disabled",
  providerID: "alpha",
  name: "Disabled",
  enabled: false,
  variants: [{ id: "fast" }],
}
const deprecated: ModelInfoLike = {
  id: "old",
  providerID: "alpha",
  name: "Old",
  status: "deprecated",
  variants: [{ id: "legacy" }],
}
const models = [sonnet, disabled, gpt, deprecated]

describe("model availability", () => {
  test("excludes disabled and deprecated models", () => {
    expect(isModelAvailable(sonnet)).toBe(true)
    expect(isModelAvailable({ ...sonnet, enabled: true })).toBe(true)
    expect(isModelAvailable(disabled)).toBe(false)
    expect(isModelAvailable(deprecated)).toBe(false)
  })

  test("collects base values and variants for available models only", () => {
    expect(availableModelValues(models)).toEqual(
      new Set(["alpha/sonnet", "alpha/sonnet#high", "alpha/sonnet#low", "zeta/gpt"]),
    )
  })
})

describe("model picker options", () => {
  test("lists the inherit option first and expands available variants", () => {
    expect(
      buildModelOptions(models, "").map(({ value, title, description }) => ({ value, title, description })),
    ).toEqual([
      {
        value: null,
        title: "Inherit parent model",
        description: "Use the parent session model; no model is written to the profile.",
      },
      { value: "alpha/sonnet", title: "Sonnet", description: "alpha/sonnet" },
      { value: "alpha/sonnet#high", title: "Sonnet #high", description: "alpha/sonnet#high" },
      { value: "alpha/sonnet#low", title: "Sonnet #low", description: "alpha/sonnet#low" },
      { value: "zeta/gpt", title: "GPT", description: "zeta/gpt" },
    ])
  })

  test("filters options by name, provider, ID, variant, and the inherit option", () => {
    const values = (search: string) => buildModelOptions(models, search).map((option) => option.value)

    expect(values("inherit")).toEqual([null])
    expect(values("parent")).toEqual([null])
    expect(values("  INHERIT  ")).toEqual([null])
    expect(values("sonnet")).toEqual(["alpha/sonnet", "alpha/sonnet#high", "alpha/sonnet#low"])
    expect(values("high")).toEqual(["alpha/sonnet#high"])
    expect(values("variant")).toEqual(["alpha/sonnet#high", "alpha/sonnet#low"])
    expect(values("zeta")).toEqual(["zeta/gpt"])
    expect(values("fast")).toEqual([])
    expect(values("legacy")).toEqual([])
    expect(values("missing")).toEqual([])
  })

  test("does not let search text match unavailable models or variants", () => {
    expect(buildModelOptions([disabled, deprecated], "").map((option) => option.value)).toEqual([null])
    expect(buildModelOptions([disabled, deprecated], "disabled")).toEqual([])
    expect(buildModelOptions([disabled, deprecated], "old")).toEqual([])
  })
})

describe("model label", () => {
  test("labels inherit, available base models, and available variants", () => {
    expect(modelLabel(null, models)).toBe("Inherit parent model")
    expect(modelLabel("alpha/sonnet", models)).toBe("Sonnet · alpha/sonnet")
    expect(modelLabel("alpha/sonnet#high", models)).toBe("Sonnet #high · alpha/sonnet#high")
    expect(modelLabel("zeta/gpt", models)).toBe("GPT · zeta/gpt")
  })

  test("marks unknown, disabled, deprecated, and unknown-variant values unavailable", () => {
    expect(modelLabel("alpha/disabled", models)).toBe("alpha/disabled (unavailable)")
    expect(modelLabel("alpha/old", models)).toBe("alpha/old (unavailable)")
    expect(modelLabel("alpha/sonnet#turbo", models)).toBe("alpha/sonnet#turbo (unavailable)")
    expect(modelLabel("missing/model", [])).toBe("missing/model (unavailable)")
  })
})
