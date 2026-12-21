import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import type { KeyEvent, TextareaRenderable } from "@opentui/core"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { SubagentManagerRpc } from "./rpc.ts"
import type { RecheckDescriptor, SaveResult, SnapshotOutput } from "./rpc.ts"
import type { EffectiveAgent, PermissionRule } from "./types.ts"
import {
  canRemoveAgent,
  defaultDraftID,
  draftEquals,
  draftFromAgent,
  emptyDraft,
  issueFor,
  localIssues,
  orderedSources,
  readOnlyBannerPath,
  readOnlyReason,
  reloadShortcutEnabled,
  saveConfirmation,
  type Draft,
  type ManagerFocus,
  type ManagerView,
  type SaveConfirmation,
} from "./tui/draft.ts"
import { availableModelValues, buildModelOptions, modelLabel, type ModelInfoLike } from "./tui/models.ts"
import {
  applyComposer,
  composerFromRule,
  composerIssue,
  cycleEffect,
  emptyComposer,
  moveRule,
  removeRule,
  type RuleComposer,
} from "./tui/permissions.ts"
import { buildRemoveRequest, buildSaveRequest, type OperationRequest } from "./tui/operation.ts"
import {
  beginOperation,
  failureHint as failureHintFor,
  failurePath,
  failureSaveRetryEnabled,
  failureTitle,
  loadRetryOnClose,
  recordFailure,
  type FailedOperation,
} from "./tui/failure.ts"

type Focus = ManagerFocus
type View = ManagerView

const FIELD_ORDER: Focus[] = ["id", "description", "model", "system", "permissions"]
const COMPOSER_HINT = "Tab next · ←/→ effect · Enter next/commit · Esc back"

export default Plugin.define({
  id: "subagents.manager.tui",
  setup(context) {
    let open = false
    const [busy, setBusy] = createSignal(false)
    context.keymap.layer(() => ({
      mode: "global",
      priority: 20,
      commands: [
        {
          id: "subagents.manager.open",
          title: "Subagent Manager",
          description: "Create, edit, reset, and delete global subagent profiles",
          group: "Subagents",
          palette: true,
          slash: { name: "subagents" },
          bind: "ctrl+shift+a",
          enabled: () => !busy(),
          run: () => {
            if (open) {
              context.ui.toast.show({ message: "Subagent Manager is already open.", variant: "info" })
              return
            }
            open = true
            context.ui.dialog.set({ size: "xlarge", centered: true })
            context.ui.dialog.show(
              () => <Manager context={context} busy={busy} setBusy={setBusy} />,
              () => {
                open = false
                setBusy(false)
              },
            )
          },
        },
      ],
    }))
  },
})

function Manager(props: { context: Context; busy: () => boolean; setBusy: (value: boolean) => void }) {
  const context = props.context
  const busy = props.busy
  const setBusy = props.setBusy
  const rpc = context.client.rpc(SubagentManagerRpc)
  const [snapshot, setSnapshot] = createSignal<SnapshotOutput | null>(null)
  const [models, setModels] = createSignal<ModelInfoLike[]>([])
  const [selectedID, setSelectedID] = createSignal<string | null>(null)
  const [draft, setDraft] = createSignal<Draft>(emptyDraft())
  const [baseline, setBaseline] = createSignal<Draft>(emptyDraft())
  const [mode, setMode] = createSignal<"browse" | "edit">("browse")
  const [focus, setFocus] = createSignal<Focus>("list")
  const [view, setView] = createSignal<View>("main")
  const [status, setStatus] = createSignal<string | null>(null)
  const [listIndex, setListIndex] = createSignal(0)
  const [listOffset, setListOffset] = createSignal(0)
  const [confirmText, setConfirmText] = createSignal("")
  const [conflictMessage, setConflictMessage] = createSignal<string | null>(null)
  const [failure, setFailure] = createSignal<FailedOperation | null>(null)
  const [unconfirmedDescriptor, setUnconfirmedDescriptor] = createSignal<RecheckDescriptor | null>(null)
  const [modelSearch, setModelSearch] = createSignal("")
  const [modelIndex, setModelIndex] = createSignal(0)
  const [permRules, setPermRules] = createSignal<PermissionRule[]>([])
  const [permIndex, setPermIndex] = createSignal(0)
  const [permOffset, setPermOffset] = createSignal(0)
  const [permEditing, setPermEditing] = createSignal<"list" | "compose">("list")
  const [permComposer, setPermComposer] = createSignal<RuleComposer>(emptyComposer())
  const [permComposeIndex, setPermComposeIndex] = createSignal<number | null>(null)
  const [permComposeField, setPermComposeField] = createSignal<"action" | "resource" | "effect">("action")
  const [permError, setPermError] = createSignal<string | null>(null)
  const [width, setWidth] = createSignal(context.renderer.terminalWidth)
  let systemRef: TextareaRenderable | undefined

  const narrow = createMemo(() => width() < 86)
  const listRows = createMemo(() => (narrow() ? 5 : 12))
  const permissionRows = createMemo(() => (narrow() ? 5 : 10))
  const selectedAgent = createMemo(() => {
    const snap = snapshot()
    const id = selectedID()
    if (!snap || id === null) return null
    return snap.agents.find((agent) => agent.id === id) ?? null
  })
  const agents = createMemo(() => snapshot()?.agents ?? [])
  const dirty = createMemo(() => !draftEquals(draft(), baseline()))
  const availableModels = createMemo(() => availableModelValues(models()))
  const issues = createMemo(() => {
    const snap = snapshot()
    if (!snap) return []
    return localIssues(draft(), selectedAgent(), snap, availableModels())
  })
  const readOnly = createMemo(() => {
    const snap = snapshot()
    return snap ? readOnlyReason(snap, selectedAgent()) : null
  })
  const readOnlyPath = createMemo(() => {
    const snap = snapshot()
    return snap ? readOnlyBannerPath(snap, selectedAgent()) : null
  })
  const pendingConfirmation = createMemo(() => saveConfirmation(draft(), selectedAgent()))
  const displayedSources = createMemo(() => {
    const agent = selectedAgent()
    return agent !== null && agent.sources.length > 1 ? orderedSources(agent.sources) : []
  })
  const canSave = createMemo(
    () => snapshot() !== null && mode() === "edit" && !busy() && readOnly() === null && issues().length === 0 && dirty(),
  )
  const canRetryFromFailure = createMemo(() => view() === "failure" && failureSaveRetryEnabled(failure(), canSave()))
  const failureHint = createMemo(() => failureHintFor(failure(), { retrySave: canRetryFromFailure(), busy: busy() }))
  const visibleAgents = createMemo(() => agents().slice(listOffset(), listOffset() + listRows()))
  const visibleRules = createMemo(() => permRules().slice(permOffset(), permOffset() + permissionRows()))
  const modelOptions = createMemo(() => buildModelOptions(models(), modelSearch()))

  const colors = {
    text: context.theme.text.base,
    muted: context.theme.text.muted,
    faint: context.theme.text.faint,
    error: context.theme.text.feedback.error.base,
    warning: context.theme.text.feedback.warning.base,
    success: context.theme.text.feedback.success.base,
    border: context.theme.border.base,
    raised: context.theme.background.raised.base,
    selected: context.theme.background.raised.high,
    input: context.theme.background.formfield.base,
  }

  const onResize = () => setWidth(context.renderer.terminalWidth)
  ;(context.renderer as unknown as { on(event: string, handler: () => void): void }).on("resize", onResize)
  onCleanup(() => {
    ;(context.renderer as unknown as { off(event: string, handler: () => void): void }).off("resize", onResize)
  })

  createEffect(() => {
    context.ui.dialog.set({ size: narrow() ? "large" : "xlarge", centered: true })
  })

  function selectAt(index: number, openEditor = false) {
    const list = agents()
    if (list.length === 0) return
    const clamped = Math.max(0, Math.min(index, list.length - 1))
    const agent = list[clamped]
    if (!agent) return
    setListIndex(clamped)
    setListOffset(clampOffset(clamped, listOffset(), listRows(), list.length))
    setSelectedID(agent.id)
    setDraft(draftFromAgent(agent))
    setBaseline(draftFromAgent(agent))
    setMode(openEditor ? "edit" : "browse")
    setFocus(openEditor ? "id" : "list")
    setStatus(null)
  }

  function moveList(delta: number) {
    if (agents().length === 0) return
    selectAt(listIndex() + delta)
  }

  function openSelected() {
    const agent = selectedAgent()
    if (!agent) return
    if (agent.readOnlyReason !== null) {
      setStatus(agent.readOnlyReason)
      setFocus("list")
      return
    }
    setMode("edit")
    setFocus("id")
  }

  function newAgent() {
    const snap = snapshot()
    if (!snap) return
    const next = { ...emptyDraft(), id: defaultDraftID(snap) }
    setSelectedID(null)
    setDraft(next)
    setBaseline(emptyDraft())
    setMode("edit")
    setFocus("id")
    setStatus(null)
  }

  function cycleFocus(delta: number) {
    if (mode() !== "edit" || readOnly() !== null) return
    const current = FIELD_ORDER.indexOf(focus())
    const next = (current + delta + FIELD_ORDER.length) % FIELD_ORDER.length
    setFocus(FIELD_ORDER[next]!)
  }

  function isTextFocus(): boolean {
    return focus() === "id" || focus() === "description" || focus() === "system"
  }

  function openModelPicker() {
    if (readOnly() !== null) return
    setModelSearch("")
    setModelIndex(0)
    setView("model")
  }

  function chooseModel(value: string | null) {
    setDraft({ ...draft(), model: value })
    setView("main")
    setFocus("model")
  }

  function openPermissionEditor() {
    if (readOnly() !== null) return
    setPermRules(draft().permissions.map((rule) => ({ ...rule })))
    setPermIndex(0)
    setPermOffset(0)
    setPermEditing("list")
    setPermError(null)
    setView("permissions")
  }

  function closePermissionEditor() {
    setDraft({ ...draft(), permissions: permRules().map((rule) => ({ ...rule })) })
    setView("main")
    setFocus("permissions")
  }

  function startComposer(rule?: PermissionRule, index: number | null = null) {
    setPermComposer(rule ? composerFromRule(rule) : emptyComposer())
    setPermComposeIndex(index)
    setPermComposeField("action")
    setPermError(null)
    setPermEditing("compose")
  }

  function composerEffectFocused(): boolean {
    return view() === "permissions" && permEditing() === "compose" && permComposeField() === "effect"
  }

  function cycleComposerEffect(delta: number) {
    if (busy()) return
    setPermComposer({ ...permComposer(), effect: cycleEffect(permComposer().effect, delta) })
    setPermError(null)
  }

  function commitComposer() {
    const problem = composerIssue(permComposer(), permRules(), permComposeIndex())
    if (problem !== null) {
      setPermError(problem)
      return
    }
    const next = applyComposer(permRules(), permComposer(), permComposeIndex())
    setPermRules(next)
    const index = permComposeIndex() ?? next.length - 1
    setPermIndex(index)
    setPermOffset(clampOffset(index, permOffset(), permissionRows(), next.length))
    setPermEditing("list")
    setPermError(null)
  }

  function removeSelectedRule() {
    if (permRules().length === 0) return
    const next = removeRule(permRules(), permIndex())
    setPermRules(next)
    setPermIndex(Math.max(0, Math.min(permIndex(), next.length - 1)))
    setPermOffset(clampOffset(permIndex(), permOffset(), permissionRows(), next.length))
  }

  function moveSelectedRule(delta: number) {
    const next = moveRule(permRules(), permIndex(), delta)
    setPermRules(next)
    const target = permIndex() + delta
    if (target >= 0 && target < next.length) {
      setPermIndex(target)
      setPermOffset(clampOffset(target, permOffset(), permissionRows(), next.length))
    }
  }

  function movePermissionSelection(delta: number) {
    if (permRules().length === 0) return
    const next = Math.max(0, Math.min(permIndex() + delta, permRules().length - 1))
    setPermIndex(next)
    setPermOffset(clampOffset(next, permOffset(), permissionRows(), permRules().length))
  }

  function openConfirm() {
    if (busy()) return
    if (!canRemoveAgent(selectedAgent())) return
    setConfirmText("")
    setView("confirm")
  }

  function confirmKind(): "delete" | "reset" {
    const agent = selectedAgent()
    return agent?.builtIn && agent.sources.length > 0 ? "reset" : "delete"
  }

  async function performRemove() {
    if (busy()) return
    const agent = selectedAgent()
    if (!agent) return
    if (confirmText() !== agent.id) {
      setStatus(`Type ${agent.id} exactly to confirm.`)
      return
    }
    const request = buildRemoveRequest(agent)
    if (request === null) return
    setBusy(true)
    setFailure(beginOperation())
    setStatus("Removing…")
    try {
      const result = await rpc.remove({
        id: request.agentId,
        targetPath: request.targetPath,
        baseHash: request.baseHash,
      })
      handleResult(result, request)
    } catch (error) {
      setFailure(recordFailure("remove", error instanceof Error ? error.message : String(error), request.targetPath))
      setView("failure")
    } finally {
      setBusy(false)
    }
  }

  async function save() {
    if (busy()) return
    const snap = snapshot()
    if (!snap || !canSave()) {
      const first = issues()[0]
      if (first) setStatus(first.message)
      return
    }
    if (saveConfirmation(draft(), selectedAgent()) !== null) {
      setView("save-confirm")
      return
    }
    await performSave()
  }

  async function confirmSave() {
    if (busy() || !canSave()) return
    setView("main")
    await performSave()
  }

  async function performSave() {
    if (busy()) return
    const snap = snapshot()
    if (!snap) return
    const request = buildSaveRequest({ draft: draft(), agent: selectedAgent(), snapshot: snap })
    setBusy(true)
    setFailure(beginOperation())
    setStatus("Saving…")
    try {
      const result = await rpc.save({
        ...request.profile,
        originalId: request.originalId,
        targetPath: request.targetPath,
        baseHash: request.baseHash,
      })
      handleResult(result, request)
    } catch (error) {
      setFailure(recordFailure("save", error instanceof Error ? error.message : String(error), request.targetPath))
      setView("failure")
    } finally {
      setBusy(false)
    }
  }

  function handleResult(result: SaveResult, request: OperationRequest) {
    const savedMessage = request.kind === "save" ? "Saved and reloaded." : "Removed and reloaded."
    if (result.status === "saved") {
      context.ui.toast.show({
        title: "Subagent Manager",
        message: result.warning ?? savedMessage,
        variant: result.warning ? "warning" : "success",
      })
      setStatus(result.warning ?? (request.kind === "save" ? "Saved." : "Removed."))
      setUnconfirmedDescriptor(null)
      void refresh(request.agentId)
      setMode("browse")
      setFocus("list")
      setView("main")
      return
    }
    if (result.status === "conflict") {
      setConflictMessage(result.message)
      setView("conflict")
      return
    }
    if (result.status === "read-only") {
      setFailure(recordFailure(request.kind, result.reason, failurePath(result.path, request.targetPath)))
      setView("failure")
      return
    }
    if (result.status === "reload-unconfirmed") {
      setUnconfirmedDescriptor(result.recheck)
      setStatus("Saved, reload unconfirmed. Press r to retry reload verification.")
      context.ui.toast.show({
        title: "Subagent Manager",
        message: "Saved, reload unconfirmed. The backup was kept.",
        variant: "warning",
      })
      void refresh(request.agentId)
      setView("main")
      return
    }
    setFailure(recordFailure(request.kind, `${result.stage}: ${result.message}`, failurePath(result.path, request.targetPath)))
    setView("failure")
  }

  async function recheck() {
    if (busy()) return
    const descriptor = unconfirmedDescriptor()
    if (descriptor === null) return
    setBusy(true)
    setFailure(beginOperation())
    setStatus("Rechecking reload…")
    const kind = descriptor.kind === "save" ? "save" : "remove"
    try {
      const result = await rpc.recheck({ agentId: descriptor.agentId })
      if (result.status === "saved") {
        setUnconfirmedDescriptor(null)
        const message = result.warning ?? "Reload confirmed."
        setStatus(message)
        context.ui.toast.show({
          title: "Subagent Manager",
          message,
          variant: result.warning ? "warning" : "success",
        })
        void refresh(descriptor.agentId)
      } else if (result.status === "reload-unconfirmed") {
        setStatus(result.message)
        context.ui.toast.show({ title: "Subagent Manager", message: result.message, variant: "warning" })
      } else if (result.status === "conflict") {
        setFailure(recordFailure(kind, result.message, failurePath(result.path, descriptor.path)))
        setView("failure")
      } else if (result.status === "read-only") {
        setFailure(recordFailure(kind, result.reason, failurePath(result.path, descriptor.path)))
        setView("failure")
      } else {
        setFailure(recordFailure(kind, `${result.stage}: ${result.message}`, failurePath(result.path, descriptor.path)))
        setView("failure")
      }
    } catch (error) {
      setFailure(recordFailure(kind, error instanceof Error ? error.message : String(error), descriptor.path))
      setView("failure")
    } finally {
      setBusy(false)
    }
  }

  async function refresh(selectID: string | null = selectedID()) {
    setFailure(beginOperation())
    try {
      const location = context.location ?? context.data.location.default()
      await context.data.location.model.sync(location)
      const modelList = (context.data.location.model.list(location) ?? []) as ModelInfoLike[]
      const snap: SnapshotOutput = await rpc.snapshot({})
      setModels(modelList)
      setSnapshot(snap)
      const target = selectID === null ? null : snap.agents.find((agent) => agent.id.toLowerCase() === selectID.toLowerCase())
      if (target) {
        const index = snap.agents.indexOf(target)
        selectAt(index)
      } else if (snap.agents.length > 0) {
        selectAt(0)
      } else if (snap.agents.length === 0) {
        setSelectedID(null)
        setDraft(emptyDraft())
        setBaseline(emptyDraft())
      }
    } catch (error) {
      setFailure(recordFailure("load", error instanceof Error ? error.message : String(error)))
      setView("failure")
    }
  }

  function cancel() {
    if (busy()) return
    if (view() === "model") {
      setView("main")
      return
    }
    if (view() === "permissions") {
      if (permEditing() === "compose") {
        setPermEditing("list")
        setPermError(null)
        return
      }
      closePermissionEditor()
      return
    }
    if (view() === "confirm" || view() === "save-confirm") {
      setView("main")
      return
    }
    if (view() === "discard") {
      setView("main")
      return
    }
    if (view() === "conflict") {
      setView("main")
      return
    }
    if (view() === "failure") {
      const failed = failure()
      setView("main")
      if (loadRetryOnClose(failed)) {
        void refresh(selectedID())
      } else {
        setFailure(beginOperation())
      }
      return
    }
    if (mode() === "edit" && dirty()) {
      setView("discard")
      return
    }
    if (mode() === "edit") {
      const agent = selectedAgent()
      if (agent) {
        setDraft(draftFromAgent(agent))
        setBaseline(draftFromAgent(agent))
      }
      setMode("browse")
      setFocus("list")
      setStatus(null)
      return
    }
    context.ui.dialog.clear()
  }

  function discardDraft() {
    const agent = selectedAgent()
    if (agent) {
      setDraft(draftFromAgent(agent))
      setBaseline(draftFromAgent(agent))
      setMode("browse")
      setFocus("list")
    } else {
      setDraft(emptyDraft())
      setBaseline(emptyDraft())
      setMode("browse")
      setFocus("list")
      if (agents().length > 0) selectAt(0)
    }
    setView("main")
    setStatus("Draft discarded.")
  }

  function reloadAfterConflict() {
    setConflictMessage(null)
    setView("main")
    void refresh(selectedID()).then(() => {
      if (view() === "failure") return
      const agent = selectedAgent()
      if (agent) {
        setDraft(draftFromAgent(agent))
        setBaseline(draftFromAgent(agent))
      } else {
        setDraft(emptyDraft())
        setBaseline(emptyDraft())
      }
      setMode("browse")
      setFocus("list")
      setStatus("Draft discarded; loaded the current configuration.")
    })
  }

  function onComposerKey(key: KeyEvent) {
    if (busy()) {
      key.preventDefault()
      return
    }
    if (key.name === "escape") {
      key.preventDefault()
      setPermEditing("list")
      setPermError(null)
      return
    }
    if (key.name === "tab") {
      key.preventDefault()
      const order: Array<"action" | "resource" | "effect"> = ["action", "resource", "effect"]
      const index = order.indexOf(permComposeField())
      setPermComposeField(order[(index + (key.shift ? -1 : 1) + order.length) % order.length]!)
      return
    }
    if (key.name === "return" || key.name === "enter") {
      key.preventDefault()
      if (permComposeField() === "action") setPermComposeField("resource")
      else if (permComposeField() === "resource") setPermComposeField("effect")
    }
  }

  function onFieldKey(key: KeyEvent) {
    if (busy()) {
      key.preventDefault()
      return
    }
    if (key.name === "tab") {
      key.preventDefault()
      cycleFocus(key.shift ? -1 : 1)
    }
  }

  function onModelKey(key: KeyEvent) {
    if (busy()) {
      key.preventDefault()
      return
    }
    if (key.name === "escape") {
      key.preventDefault()
      setView("main")
      return
    }
    if (key.name === "up") {
      key.preventDefault()
      setModelIndex(Math.max(0, modelIndex() - 1))
      return
    }
    if (key.name === "down") {
      key.preventDefault()
      setModelIndex(Math.min(modelOptions().length - 1, modelIndex() + 1))
      return
    }
    if (key.name === "return" || key.name === "enter") {
      key.preventDefault()
      const option = modelOptions()[modelIndex()]
      if (option) chooseModel(option.value)
    }
  }

  function onConfirmKey(key: KeyEvent) {
    if (busy()) {
      key.preventDefault()
      return
    }
    if (key.name === "escape") {
      key.preventDefault()
      setView("main")
      return
    }
    if (key.name === "return" || key.name === "enter") {
      key.preventDefault()
      void performRemove()
    }
  }

  context.keymap.layer(() => ({
    mode: "global",
    priority: 30,
    commands: [
      {
        id: "subagents.manager.up",
        bind: "up",
        enabled: () =>
          !busy() && ((view() === "main" && focus() === "list") || (view() === "permissions" && permEditing() === "list")),
        run: () => {
          if (view() === "permissions") movePermissionSelection(-1)
          else moveList(-1)
        },
      },
      {
        id: "subagents.manager.down",
        bind: "down",
        enabled: () =>
          !busy() && ((view() === "main" && focus() === "list") || (view() === "permissions" && permEditing() === "list")),
        run: () => {
          if (view() === "permissions") movePermissionSelection(1)
          else moveList(1)
        },
      },
      {
        id: "subagents.manager.enter",
        bind: "return",
        enabled: () =>
          !busy() &&
          ((view() === "main" && focus() === "list") ||
            (view() === "permissions" && (permEditing() === "list" || composerEffectFocused())) ||
            view() === "save-confirm" ||
            view() === "discard"),
        run: () => {
          if (view() === "save-confirm") {
            void confirmSave()
            return
          }
          if (view() === "discard") {
            discardDraft()
            return
          }
          if (view() === "permissions") {
            if (permEditing() === "compose") {
              commitComposer()
              return
            }
            const rule = permRules()[permIndex()]
            if (rule) startComposer(rule, permIndex())
            return
          }
          openSelected()
        },
      },
      {
        id: "subagents.manager.new",
        bind: "n",
        enabled: () => view() === "main" && focus() === "list" && !busy(),
        run: newAgent,
      },
      {
        id: "subagents.manager.escape",
        bind: "escape",
        enabled: () =>
          !busy() &&
          view() !== "model" &&
          view() !== "confirm" &&
          !(view() === "permissions" && permEditing() === "compose" && !composerEffectFocused()),
        run: cancel,
      },
      {
        id: "subagents.manager.tab",
        bind: "tab",
        enabled: () => !busy() && ((view() === "main" && mode() === "edit" && !isTextFocus()) || composerEffectFocused()),
        run: () => {
          if (composerEffectFocused()) {
            setPermComposeField("action")
            return
          }
          cycleFocus(1)
        },
      },
      {
        id: "subagents.manager.shift-tab",
        bind: "shift+tab",
        enabled: () => !busy() && ((view() === "main" && mode() === "edit" && !isTextFocus()) || composerEffectFocused()),
        run: () => {
          if (composerEffectFocused()) {
            setPermComposeField("resource")
            return
          }
          cycleFocus(-1)
        },
      },
      {
        id: "subagents.manager.composer-effect-prev",
        bind: "left",
        enabled: () => !busy() && composerEffectFocused(),
        run: () => cycleComposerEffect(-1),
      },
      {
        id: "subagents.manager.composer-effect-next",
        bind: "right",
        enabled: () => !busy() && composerEffectFocused(),
        run: () => cycleComposerEffect(1),
      },
      {
        id: "subagents.manager.model",
        bind: "m",
        enabled: () => !busy() && view() === "main" && mode() === "edit" && !isTextFocus(),
        run: openModelPicker,
      },
      {
        id: "subagents.manager.permissions",
        bind: "p",
        enabled: () => !busy() && view() === "main" && mode() === "edit" && !isTextFocus(),
        run: openPermissionEditor,
      },
      {
        id: "subagents.manager.save",
        bind: "ctrl+s",
        enabled: () => (view() === "main" && canSave()) || canRetryFromFailure(),
        run: () => void save(),
      },
      {
        id: "subagents.manager.delete",
        bind: "ctrl+d",
        enabled: () => view() === "main" && mode() === "edit" && canRemoveAgent(selectedAgent()) && !busy(),
        run: openConfirm,
      },
      {
        id: "subagents.manager.add-rule",
        bind: "a",
        enabled: () => !busy() && view() === "permissions" && permEditing() === "list",
        run: () => startComposer(),
      },
      {
        id: "subagents.manager.remove-rule",
        bind: "x",
        enabled: () => !busy() && view() === "permissions" && permEditing() === "list",
        run: removeSelectedRule,
      },
      {
        id: "subagents.manager.rule-up",
        bind: "shift+up",
        enabled: () => !busy() && view() === "permissions" && permEditing() === "list",
        run: () => moveSelectedRule(-1),
      },
      {
        id: "subagents.manager.rule-down",
        bind: "shift+down",
        enabled: () => !busy() && view() === "permissions" && permEditing() === "list",
        run: () => moveSelectedRule(1),
      },
      {
        id: "subagents.manager.reload",
        bind: "r",
        enabled: () =>
          reloadShortcutEnabled({
            view: view(),
            focus: focus(),
            busy: busy(),
            hasUnconfirmedReload: unconfirmedDescriptor() !== null,
          }),
        run: () => {
          if (view() === "conflict") reloadAfterConflict()
          else void recheck()
        },
      },
    ],
  }))

  createEffect(() => {
    if (snapshot() === null) void refresh(null)
  })

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={colors.raised} border borderStyle="rounded" borderColor={colors.border} padding={1} gap={1}>
      <Header snapshot={snapshot()} width={width()} colors={colors} />
      <Show when={view() === "main"} fallback={<Overlay />}>
        <Show when={snapshot()} fallback={<text fg={colors.muted}>Loading global configuration…</text>}>
          <box flexDirection={narrow() ? "column" : "row"} flexGrow={1} gap={1}>
            <box
              flexDirection="column"
              width={narrow() ? "100%" : 40}
              height={narrow() ? listRows() + 3 : "100%"}
              border
              borderStyle="single"
              borderColor={colors.border}
              padding={1}
              gap={0}
            >
              <text fg={colors.muted}>Agents ({agents().length})</text>
              <For each={visibleAgents()}>
                {(agent) => (
                  <box
                    flexDirection="column"
                    backgroundColor={agent.id === selectedID() ? colors.selected : undefined}
                    onMouseDown={() => {
                      if (busy() || mode() !== "browse") return
                      selectAt(agents().indexOf(agent))
                    }}
                  >
                    <text fg={colors.text} wrapMode="none">
                      {agent.id} [{agent.kind}]{agent.readOnlyReason ? " RO" : ""}
                    </text>
                    <text fg={colors.muted} wrapMode="none">
                      {truncate(agent.description || "(no description)", narrow() ? 30 : 34)}
                    </text>
                    <text fg={colors.faint} wrapMode="none">
                      {agent.model ?? "inherit"} · {agent.permissions.length} rules
                    </text>
                  </box>
                )}
              </For>
              <Show when={agents().length === 0}>
                <text fg={colors.muted}>No agents. Press n to create one.</text>
              </Show>
            </box>
            <box flexDirection="column" flexGrow={1} border borderStyle="single" borderColor={colors.border} padding={1} gap={1}>
              <Editor />
            </box>
          </box>
        </Show>
      </Show>
      <StatusBar />
    </box>
  )

  function Header(props: { snapshot: SnapshotOutput | null; width: number; colors: typeof colors }) {
    return (
      <box flexDirection="column" gap={0}>
        <text fg={colors.text}>Subagent Manager</text>
        <Show when={props.snapshot}>
          {(snap: () => SnapshotOutput) => (
            <>
              <text fg={colors.muted} wrapMode="none">
                Server v{snap().server.version} · {snap().server.platform}/{snap().server.arch} · Save is explicit
              </text>
              <text fg={colors.muted} wrapMode="none">
                Global: {truncate(snap().config.primaryPath, Math.max(20, props.width - 10))}
              </text>
              <Show when={snap().config.readOnlyReason}>
                <text fg={colors.warning} wrapMode="word">
                  Read-only: {snap().config.readOnlyReason}
                </text>
              </Show>
            </>
          )}
        </Show>
      </box>
    )
  }

  function StatusBar() {
    const hints = createMemo(() => {
      if (busy()) return "Please wait…"
      if (view() === "save-confirm") return "Enter confirm save · Esc return to editing"
      if (view() === "model") return "Type to filter · ↑↓ select · Enter choose · Esc close"
      if (view() === "permissions") {
        return permEditing() === "compose"
          ? COMPOSER_HINT
          : "↑↓ select · Enter edit · a add · x remove · Shift+↑↓ reorder · Esc close"
      }
      if (view() === "confirm") return "Type the agent ID, then Enter · Esc cancel"
      if (view() === "discard") return "Enter discard draft · Esc keep editing"
      if (view() === "conflict") return "r reload and discard draft · Esc keep draft"
      if (view() === "failure") {
        const keys: string[] = []
        if (canRetryFromFailure()) keys.push("Ctrl+S retry save")
        keys.push(failure()?.kind === "load" ? "Esc retry load" : "Esc close message")
        return keys.join(" · ")
      }
      if (focus() === "list") return narrow() ? "↑↓ · Enter · n · Esc" : "↑↓ move · Enter open · n new · Esc close"
      return narrow() ? "Tab · ^S save · Esc" : "Tab next · m model · p permissions · Ctrl+S save · Esc cancel"
    })
    return (
      <box flexDirection="column" gap={0}>
        <Show when={status()}>
          <text fg={colors.warning} wrapMode="word">
            {status()}
          </text>
        </Show>
        <text fg={colors.faint} wrapMode="none">
          {hints()}
        </text>
      </box>
    )
  }

  function Editor() {
    const agent = selectedAgent()
    const readonly = readOnly()
    const issue = (field: "id" | "description" | "model" | "permissions" | "document") => issueFor(issues(), field)
    return (
      <box flexDirection="column" flexGrow={1} gap={1}>
        <Show when={readonly !== null && (mode() === "edit" || agent !== null)}>
          <box flexDirection="column" gap={0}>
            <text fg={colors.warning} wrapMode="word">
              Read-only: {readonly}
            </text>
            <Show when={readOnlyPath()}>
              {(path: () => string) => (
                <text fg={colors.muted} wrapMode="word">
                  Path: {path()}
                </text>
              )}
            </Show>
          </box>
        </Show>
        <Show when={displayedSources().length > 0}>
          <Field label="Sources (precedence order, lowest to highest)">
            <For each={displayedSources()}>
              {(source, index) => (
                <text fg={source.highest ? colors.warning : colors.text} wrapMode="word">
                  {index() + 1}. {source.path}
                  {source.highest ? " (highest precedence)" : ""}
                </text>
              )}
            </For>
          </Field>
        </Show>
        <Show when={mode() === "browse" && agent === null}>
          <text fg={colors.muted}>Select an agent, or press n to create one.</text>
        </Show>
        <Show when={mode() === "edit" || agent !== null}>
          <Field label="Agent ID">
            <Show
              when={mode() === "edit" && readonly === null && focus() === "id"}
              fallback={<text fg={colors.text}>{draft().id || "(required)"}</text>}
            >
              <input
                value={draft().id}
                focused={!busy()}
                maxLength={64}
                placeholder="lower-case-kebab-case"
                onInput={(value) => {
                  if (!busy()) setDraft({ ...draft(), id: value })
                }}
                onKeyDown={onFieldKey}
                onSubmit={() => {
                  if (!busy()) setFocus("description")
                }}
                backgroundColor={colors.input}
                focusedBackgroundColor={colors.selected}
              />
            </Show>
            <Show when={issue("id")}>
              {(message: () => string) => <text fg={colors.error}>{message()}</text>}
            </Show>
          </Field>

          <Field label="Description">
            <Show
              when={mode() === "edit" && readonly === null && focus() === "description"}
              fallback={<text fg={colors.text}>{draft().description || "(required)"}</text>}
            >
              <input
                value={draft().description}
                focused={!busy()}
                placeholder="What this subagent does"
                onInput={(value) => {
                  if (!busy()) setDraft({ ...draft(), description: value })
                }}
                onKeyDown={onFieldKey}
                onSubmit={() => {
                  if (!busy()) setFocus("model")
                }}
                backgroundColor={colors.input}
                focusedBackgroundColor={colors.selected}
              />
            </Show>
            <Show when={issue("description")}>
              {(message: () => string) => <text fg={colors.error}>{message()}</text>}
            </Show>
          </Field>

          <Field label="Model">
            <box
              flexDirection="row"
              gap={1}
              backgroundColor={focus() === "model" && mode() === "edit" ? colors.selected : undefined}
              onMouseDown={() => {
                if (!busy() && mode() === "edit") setFocus("model")
              }}
            >
              <text fg={colors.text}>{modelLabel(draft().model, models())}</text>
              <Show when={mode() === "edit" && readonly === null}>
                <text fg={colors.muted}>[m choose]</text>
              </Show>
            </box>
            <Show when={draft().model !== null && !availableModels().has(draft().model!)}>
              <text fg={colors.warning}>Stored model is unavailable; it is kept until you choose another or inherit.</text>
            </Show>
            <Show when={issue("model")}>
              {(message: () => string) => <text fg={colors.error}>{message()}</text>}
            </Show>
          </Field>

          <Field label="System prompt">
            <Show
              when={mode() === "edit" && readonly === null && focus() === "system"}
              fallback={
                <text fg={draft().system ? colors.text : colors.faint} wrapMode="word">
                  {draft().system || "(empty)"}
                </text>
              }
            >
              <textarea
                ref={(element) => {
                  systemRef = element
                }}
                initialValue={draft().system}
                focused={!busy()}
                height={6}
                placeholder="Optional system instructions"
                onContentChange={() => {
                  if (!busy()) setDraft({ ...draft(), system: systemRef?.plainText ?? "" })
                }}
                onKeyDown={onFieldKey}
                backgroundColor={colors.input}
                focusedBackgroundColor={colors.selected}
              />
            </Show>
            <Show when={draft().system === "" && selectedAgent()?.inheritedSystem}>
              {(hint: () => string) => (
                <text fg={colors.faint} wrapMode="word">
                  Inherited prompt: {hint()}
                </text>
              )}
            </Show>
          </Field>

          <Field label={`Permissions (${draft().permissions.length})`}>
            <box
              flexDirection="row"
              gap={1}
              backgroundColor={focus() === "permissions" && mode() === "edit" ? colors.selected : undefined}
              onMouseDown={() => {
                if (!busy() && mode() === "edit") setFocus("permissions")
              }}
            >
              <text fg={colors.text}>{permissionSummary(draft().permissions)}</text>
              <Show when={mode() === "edit" && readonly === null}>
                <text fg={colors.muted}>[p edit]</text>
              </Show>
            </box>
            <Show when={issue("permissions")}>
              {(message: () => string) => <text fg={colors.error}>{message()}</text>}
            </Show>
          </Field>

          <Show when={issue("document")}>
            {(message: () => string) => <text fg={colors.warning}>{message()}</text>}
          </Show>

          <Show when={mode() === "edit"}>
            <box flexDirection="row" gap={2}>
              <text
                fg={canSave() ? colors.success : colors.faint}
                onMouseDown={() => {
                  if (!busy() && canSave()) void save()
                }}
              >
                [Save Ctrl+S]
              </text>
              <text
                fg={colors.muted}
                onMouseDown={() => {
                  if (!busy()) cancel()
                }}
              >
                [Cancel Esc]
              </text>
              <Show when={canRemoveAgent(selectedAgent())}>
                <text
                  fg={colors.error}
                  onMouseDown={() => {
                    if (!busy()) openConfirm()
                  }}
                >
                  [{confirmKind() === "reset" ? "Reset override" : "Delete"} Ctrl+D]
                </text>
              </Show>
            </box>
          </Show>

          <Show when={mode() === "browse" && agent !== null && agent.effective !== null}>
            <EffectiveSummary effective={agent!.effective!} />
          </Show>
        </Show>
      </box>
    )
  }

  function Field(props: { label: string; children: unknown }) {
    return (
      <box flexDirection="column" gap={0}>
        <text fg={colors.muted}>{props.label}</text>
        {props.children as never}
      </box>
    )
  }

  function EffectiveSummary(props: { effective: EffectiveAgent }) {
    return (
      <box flexDirection="column" gap={0}>
        <text fg={colors.muted}>Configured rules reported for {props.effective.id} (approximation)</text>
        <text fg={colors.faint} wrapMode="word">
          Session rules, saved approvals, plugin hooks, and organization policy can change the result.
        </text>
        <For each={props.effective.permissions.slice(0, 8)}>
          {(rule) => (
            <text fg={colors.faint} wrapMode="none">
              {rule.effect} {rule.action} {rule.resource}
            </text>
          )}
        </For>
      </box>
    )
  }

  function Overlay() {
    return (
      <box flexDirection="column" flexGrow={1} border borderStyle="single" borderColor={colors.border} padding={1} gap={1}>
        <Show when={view() === "model"}>
          <text fg={colors.text}>Choose model</text>
          <input
            value={modelSearch()}
            focused={!busy()}
            placeholder="Search models"
            onInput={(value) => {
              if (busy()) return
              setModelSearch(value)
              setModelIndex(0)
            }}
            onKeyDown={onModelKey}
            backgroundColor={colors.input}
            focusedBackgroundColor={colors.selected}
          />
          <For each={modelOptions().slice(Math.max(0, modelIndex() - 6), Math.max(0, modelIndex() - 6) + 12)}>
            {(option, index) => {
              const absolute = () => Math.max(0, modelIndex() - 6) + index()
              return (
                <box
                  flexDirection="column"
                  backgroundColor={absolute() === modelIndex() ? colors.selected : undefined}
                  onMouseDown={() => {
                    if (!busy()) chooseModel(option.value)
                  }}
                >
                  <text fg={colors.text} wrapMode="none">
                    {option.title}
                  </text>
                  <text fg={colors.faint} wrapMode="none">
                    {option.description}
                  </text>
                </box>
              )
            }}
          </For>
          <Show when={modelOptions().length === 0}>
            <text fg={colors.muted}>No models match.</text>
          </Show>
        </Show>

        <Show when={view() === "permissions"}>
          <text fg={colors.text}>Permission rules</text>
          <box flexDirection={narrow() ? "column" : "row"} flexGrow={1} gap={1}>
            <box flexDirection="column" flexGrow={1} gap={0}>
              <For each={visibleRules()}>
                {(rule, index) => {
                  const absolute = () => permOffset() + index()
                  return (
                    <box
                      flexDirection="column"
                      backgroundColor={absolute() === permIndex() ? colors.selected : undefined}
                      onMouseDown={() => {
                        if (!busy()) setPermIndex(absolute())
                      }}
                    >
                      <text fg={colors.text} wrapMode="none">
                        {absolute() + 1}. {rule.effect} {rule.action} {truncate(rule.resource, narrow() ? 28 : 48)}
                      </text>
                    </box>
                  )
                }}
              </For>
              <Show when={permRules().length === 0}>
                <text fg={colors.muted}>No rules. Press a to add one.</text>
              </Show>
              <Show when={permEditing() === "compose"}>
                <box flexDirection="column" gap={0} border borderStyle="single" borderColor={colors.border} padding={1}>
                  <text fg={colors.muted}>{permComposeIndex() === null ? "New rule" : "Edit rule"}</text>
                  <input
                    value={permComposer().action}
                    focused={permComposeField() === "action" && !busy()}
                    placeholder="action, free-form, e.g. edit, shell, subagent, *"
                    onInput={(value) => {
                      if (!busy()) setPermComposer({ ...permComposer(), action: value })
                    }}
                    onKeyDown={onComposerKey}
                    backgroundColor={colors.input}
                    focusedBackgroundColor={colors.selected}
                  />
                  <text
                    fg={colors.muted}
                    onMouseDown={() => {
                      if (busy()) return
                      setPermComposer({ ...permComposer(), action: "*" })
                      setPermComposeField("resource")
                      setPermError(null)
                    }}
                  >
                    [*] use wildcard action
                  </text>
                  <input
                    value={permComposer().resource}
                    focused={permComposeField() === "resource" && !busy()}
                    placeholder="resource, free-form, accepts * and ? wildcards"
                    onInput={(value) => {
                      if (!busy()) setPermComposer({ ...permComposer(), resource: value })
                    }}
                    onKeyDown={onComposerKey}
                    backgroundColor={colors.input}
                    focusedBackgroundColor={colors.selected}
                  />
                  <box
                    flexDirection="row"
                    gap={1}
                    backgroundColor={permComposeField() === "effect" && !busy() ? colors.selected : undefined}
                    onMouseDown={() => {
                      if (busy()) return
                      setPermComposeField("effect")
                      cycleComposerEffect(1)
                    }}
                  >
                    <text fg={colors.muted}>Effect</text>
                    <text fg={colors.text}>◀ {permComposer().effect} ▶</text>
                    <text fg={colors.faint}>←/→ cycle</text>
                  </box>
                  <Show when={permError()}>
                    {(message: () => string) => <text fg={colors.error}>{message()}</text>}
                  </Show>
                  <text fg={colors.faint}>{COMPOSER_HINT}</text>
                </box>
              </Show>
            </box>
            <box flexDirection="column" width={narrow() ? "100%" : 44} gap={0}>
              <text fg={colors.muted}>Effective preview (approximation)</text>
              <text fg={colors.faint} wrapMode="word">
                Merged configured rules reported by the host. Base, global, and lower-source rules remain because permission arrays append and the last matching rule wins.
              </text>
              <For each={(selectedAgent()?.effective?.permissions ?? []).slice(0, permissionRows())}>
                {(rule) => (
                  <text fg={colors.faint} wrapMode="none">
                    {rule.effect} {rule.action} {truncate(rule.resource, narrow() ? 24 : 40)}
                  </text>
                )}
              </For>
            </box>
          </box>
        </Show>

        <Show when={view() === "confirm"}>
          <text fg={colors.text}>{confirmKind() === "reset" ? "Reset built-in override" : "Delete agent"}</text>
          <text fg={colors.warning} wrapMode="word">
            Type {selectedAgent()?.id ?? ""} to confirm. This cannot be undone from the dialog; a protected backup is kept.
          </text>
          <input
            value={confirmText()}
            focused={!busy()}
            placeholder={selectedAgent()?.id ?? ""}
            onInput={(value) => {
              if (!busy()) setConfirmText(value)
            }}
            onKeyDown={onConfirmKey}
            backgroundColor={colors.input}
            focusedBackgroundColor={colors.selected}
          />
          <Show when={status()}>
            {(message: () => string) => <text fg={colors.error}>{message()}</text>}
          </Show>
        </Show>

        <Show when={view() === "save-confirm"}>
          <text fg={colors.text}>{confirmSaveTitle(pendingConfirmation())}</text>
          <Show when={pendingConfirmation()?.builtInTarget}>
            <text fg={colors.warning} wrapMode="word">
              Saving writes a global override for the visible built-in agent "{draft().id}". The built-in definition stays bundled; this entry overrides it and can be reset later.
            </text>
          </Show>
          <Show when={pendingConfirmation()?.rename}>
            <text fg={colors.warning} wrapMode="word">
              Renaming "{selectedAgent()?.id ?? ""}" to "{draft().id}" updates only exact same-config action: "subagent" references in the same global configuration. Project, system, command, and other external references are not scanned or updated.
            </text>
          </Show>
          <text fg={colors.muted} wrapMode="word">
            Press Enter to save, or Esc to return to editing. The draft is kept.
          </text>
        </Show>

        <Show when={view() === "discard"}>
          <text fg={colors.text}>Discard unsaved changes?</text>
          <text fg={colors.warning}>The draft will be discarded. Press Enter to discard or Esc to keep editing.</text>
        </Show>

        <Show when={view() === "conflict"}>
          <text fg={colors.warning}>Config changed on disk</text>
          <text fg={colors.text} wrapMode="word">
            {conflictMessage() ?? "The configuration changed after this edit session started."}
          </text>
          <text fg={colors.muted} wrapMode="word">
            The draft is kept in memory. Press r to reload and discard the draft, or Esc to keep editing. The manager never merges automatically.
          </text>
        </Show>

        <Show when={view() === "failure"}>
          <text fg={colors.error}>{failureTitle(failure())}</text>
          <text fg={colors.text} wrapMode="word">
            {failure()?.message ?? ""}
          </text>
          <Show when={failure()?.targetPath}>
            {(path: () => string) => (
              <text fg={colors.muted} wrapMode="word">
                Target: {path()}
              </text>
            )}
          </Show>
          <text fg={colors.muted} wrapMode="word">
            {failureHint()}
          </text>
        </Show>
      </box>
    )
  }
}

function truncate(value: string, width: number): string {
  if (width <= 1) return value.slice(0, Math.max(0, width))
  return value.length <= width ? value : `${value.slice(0, width - 1)}…`
}

function clampOffset(index: number, offset: number, rows: number, total: number): number {
  if (total <= rows) return 0
  if (index < offset) return index
  if (index >= offset + rows) return Math.min(index - rows + 1, total - rows)
  return offset
}

function confirmSaveTitle(confirmation: SaveConfirmation | null): string {
  if (confirmation?.builtInTarget && confirmation.rename) return "Confirm rename to built-in agent"
  if (confirmation?.builtInTarget) return "Confirm built-in override"
  if (confirmation?.rename) return "Confirm rename"
  return "Confirm save"
}

function permissionSummary(rules: readonly PermissionRule[]): string {
  if (rules.length === 0) return "No owned rules"
  return rules
    .slice(0, 4)
    .map((rule) => `${rule.effect} ${rule.action} ${truncate(rule.resource, 20)}`)
    .join(" · ")
}
