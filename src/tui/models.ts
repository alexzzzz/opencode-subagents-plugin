import { formatModelRef } from "../identity.ts"

export type ModelInfoLike = {
  id: string
  modelID?: string
  providerID: string
  name: string
  variants?: readonly { id: string }[]
  enabled?: boolean
  status?: string
}

export type ModelOption = {
  value: string | null
  title: string
  description: string
  searchText: string
}

export function isModelAvailable(model: ModelInfoLike): boolean {
  return model.enabled !== false && model.status !== "deprecated"
}

export function availableModelValues(models: readonly ModelInfoLike[]): Set<string> {
  const values = new Set<string>()
  for (const model of models) {
    if (!isModelAvailable(model)) continue
    values.add(formatModelRef({ providerID: model.providerID, modelID: model.id }))
    for (const variant of model.variants ?? []) {
      values.add(formatModelRef({ providerID: model.providerID, modelID: model.id, variant: variant.id }))
    }
  }
  return values
}

export function buildModelOptions(models: readonly ModelInfoLike[], search: string): ModelOption[] {
  const query = search.trim().toLowerCase()
  const options: ModelOption[] = [
    {
      value: null,
      title: "Inherit parent model",
      description: "Use the parent session model; no model is written to the profile.",
      searchText: "inherit parent model",
    },
  ]
  for (const model of [...models].sort((left, right) => {
    const provider = left.providerID.localeCompare(right.providerID)
    return provider !== 0 ? provider : left.name.localeCompare(right.name)
  })) {
    if (!isModelAvailable(model)) continue
    const baseValue = formatModelRef({ providerID: model.providerID, modelID: model.id })
    options.push({
      value: baseValue,
      title: model.name,
      description: baseValue,
      searchText: `${model.name} ${model.providerID} ${model.id} ${model.modelID ?? ""}`.toLowerCase(),
    })
    for (const variant of model.variants ?? []) {
      const value = formatModelRef({ providerID: model.providerID, modelID: model.id, variant: variant.id })
      options.push({
        value,
        title: `${model.name} #${variant.id}`,
        description: value,
        searchText: `${model.name} ${model.providerID} ${model.id} ${variant.id} variant`.toLowerCase(),
      })
    }
  }
  if (query === "") return options
  return options.filter((option) => option.searchText.includes(query))
}

export function modelLabel(value: string | null, models: readonly ModelInfoLike[]): string {
  if (value === null) return "Inherit parent model"
  const option = buildModelOptions(models, "").find((candidate) => candidate.value === value)
  if (option) return `${option.title} · ${option.description}`
  return `${value} (unavailable)`
}
