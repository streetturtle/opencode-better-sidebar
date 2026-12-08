/** @jsxImportSource @opentui/solid */
import { createMemo, createSignal, Show } from "solid-js"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { SyntaxStyle, TextAttributes } from "@opentui/core"

const PROMPTS_UNTIL_STALE = 3
const RECENT_MESSAGES = 10
const IDLE_TICK_MS = 5_000
const MIN_IDLE_REGEN_SEC = 10

// Module-level signals so the View component reacts to changes
const recapSignals = new Map<string, ReturnType<typeof createSignal<string | null>>>()
const loadingSignals = new Map<string, ReturnType<typeof createSignal<boolean>>>()
// Counts user prompts sent after the last recap was generated
const promptCounters = new Map<string, number>()
// Last time a session's execution changed state (prompt, completion, failure, or interruption)
const lastActivityAt = new Map<string, number>()
// Last automatic recap attempt per session; throttles retries after a failed attempt
const lastAutoRecapAt = new Map<string, number>()
// Sessions with a recap generation in flight; their own execution events are not user prompts
const generatingSessions = new Set<string>()

type RecapOptions = {
  providerID?: string
  modelID?: string
  idleRegenSec?: number
}

type ModelChoice = {
  providerID: string
  id: string
}

function readConfiguredModel(options: RecapOptions | undefined): ModelChoice | undefined {
  const providerID = options?.providerID?.trim()
  const modelID = options?.modelID?.trim()

  const hasProvider = Boolean(providerID)
  const hasModel = Boolean(modelID)

  if (hasProvider !== hasModel) {
    throw new Error("Invalid recap plugin config: set both providerID and modelID, or neither")
  }

  if (!hasProvider || !hasModel) return

  return {
    providerID: providerID!,
    id: modelID!,
  }
}

function readIdleRegenSec(options: RecapOptions | undefined): number | undefined {
  const raw = options?.idleRegenSec

  if (raw === undefined || raw === null) return undefined

  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < MIN_IDLE_REGEN_SEC) {
    throw new Error(`Invalid recap plugin config: idleRegenSec must be a number of seconds >= ${MIN_IDLE_REGEN_SEC}`)
  }

  return raw
}

function inferSessionModel(messages: any[]): ModelChoice | undefined {
  const lastAssistant = [...messages]
    .reverse()
    .find((m: any) => {
      return m?.type === "assistant" && typeof m?.model?.providerID === "string" && typeof m?.model?.id === "string"
    })

  const providerID = lastAssistant?.model?.providerID?.trim?.() ?? ""
  const id = lastAssistant?.model?.id?.trim?.() ?? ""
  if (!providerID || !id) return

  return { providerID, id }
}

function selectedModel(context: Plugin.Context): ModelChoice | undefined {
  const selected = context.ui.model.current()
  if (!selected) return
  return { providerID: selected.providerID, id: selected.modelID }
}

function messageText(message: any): string {
  if (message?.type === "user") return (message.text ?? "").trim()
  if (message?.type === "assistant") {
    return (message.content ?? [])
      .filter((p: any) => p.type === "text")
      .map((p: any) => p.text ?? "")
      .join(" ")
      .trim()
  }
  return ""
}

function getRecapSignal(sessionID: string) {
  if (!recapSignals.has(sessionID)) recapSignals.set(sessionID, createSignal<string | null>(null))
  return recapSignals.get(sessionID)!
}

function getLoadingSignal(sessionID: string) {
  if (!loadingSignals.has(sessionID)) loadingSignals.set(sessionID, createSignal<boolean>(false))
  return loadingSignals.get(sessionID)!
}

function buildSyntaxStyle(context: Plugin.Context): SyntaxStyle {
  const c = context.theme.syntax
  return SyntaxStyle.fromStyles({
    comment:     { fg: c.comment },
    keyword:     { fg: c.keyword },
    function:    { fg: c.function },
    variable:    { fg: c.variable },
    string:      { fg: c.string },
    number:      { fg: c.number },
    type:        { fg: c.type },
    operator:    { fg: c.operator },
    punctuation: { fg: c.punctuation },
  }, context.renderer.nativeScene)
}

function View(props: { session_id: string; onRecap: () => void }) {
  const context = usePlugin()
  const theme = () => context.theme
  const recap = () => getRecapSignal(props.session_id)[0]()
  const loading = () => getLoadingSignal(props.session_id)[0]()
  const syntaxStyle = createMemo(() => buildSyntaxStyle(context))
  const [view, setView] = context.storage.store("view", { initial: { open: true } })
  const hasRecap = () => recap() !== null && !loading()

  const setOpen = (update: (open: boolean) => boolean) => {
    setView((draft) => {
      draft.open = update(draft.open)
    }).catch((error) => console.error("Failed to persist recap sidebar state", error))
  }

  return (
    <box>
      <box flexDirection="row" gap={1}>
        <box flexDirection="row" gap={1} onMouseDown={() => { if (hasRecap()) setOpen((open) => !open) }}>
          <Show when={hasRecap()}>
            <text selectable={false} fg={theme().text.base}>{view.open ? "▼" : "▶"}</text>
          </Show>
          <text selectable={false} fg={theme().text.base} attributes={TextAttributes.BOLD}>Recap</text>
        </box>
        <text
          selectable={false}
          fg={loading() ? theme().text.muted : theme().text.action.primary.base}
          attributes={TextAttributes.BOLD}
          onMouseDown={() => {
            if (loading()) return
            setOpen(() => true)
            props.onRecap()
          }}
        >
          {loading() ? "Generating..." : "[Generate]"}
        </text>
      </box>
      <Show when={hasRecap() && view.open}>
        <markdown
          content={recap()!}
          syntaxStyle={syntaxStyle()}
          fg={theme().text.muted}
        />
      </Show>
    </box>
  )
}

function setup(context: Plugin.Context) {
  const { client } = context
  const recapOptions = context.options as RecapOptions | undefined
  let configuredRecapModel: ModelChoice | undefined
  let idleRegenSec: number | undefined
  let optionsError: string | undefined

  try {
    configuredRecapModel = readConfiguredModel(recapOptions)
    idleRegenSec = readIdleRegenSec(recapOptions)
  } catch (err: any) {
    optionsError = err?.message ?? String(err)
  }

  // Track user prompts per session, clear stale recaps, and record execution
  // activity for the idle auto-recap
  const stopListeners: (() => void)[] = []

  stopListeners.push(
    context.data.on("session.execution.started", (e) => {
      const sessionID = e.data.sessionID
      if (!sessionID) return
      lastActivityAt.set(sessionID, Date.now())
      // The recap's own generation is not a new user prompt
      if (generatingSessions.has(sessionID)) return

      const count = (promptCounters.get(sessionID) ?? 0) + 1
      promptCounters.set(sessionID, count)
      const [recap] = getRecapSignal(sessionID)
      // With idle auto-recap enabled the recap refreshes in place instead of clearing
      if (idleRegenSec === undefined && recap() !== null && count >= PROMPTS_UNTIL_STALE) {
        const [, setRecap] = getRecapSignal(sessionID)
        setRecap(null)
        promptCounters.set(sessionID, 0)
      }
    }),
  )

  for (const type of ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] as const) {
    stopListeners.push(
      context.data.on(type, (e) => {
        const sessionID = e.data.sessionID
        if (sessionID) lastActivityAt.set(sessionID, Date.now())
      }),
    )
  }

  async function generateRecap(sessionID: string) {
    const [, setRecap] = getRecapSignal(sessionID)
    const [, setLoading] = getLoadingSignal(sessionID)
    const abort = new AbortController()
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined

    setLoading(true)
    generatingSessions.add(sessionID)

    const [currentRecap] = getRecapSignal(sessionID)
    const previousRecap = currentRecap()
    let modelLabel = "default"

    try {
      if (optionsError) {
        throw new Error(optionsError)
      }

      // Use only the most recent user and assistant messages
      await context.data.session.message.sync(sessionID)
      const allMessages = context.data.session.message.list(sessionID) as any[]
      const messages = allMessages
        .filter((m) => m?.type === "user" || m?.type === "assistant")
        .slice(-RECENT_MESSAGES)

      const transcript = messages
        .map((m: any) => {
          const text = messageText(m)
          return text ? `${m.type}: ${text}` : null
        })
        .filter(Boolean)
        .join("\n\n")

      if (!transcript) {
        setRecap("*Nothing to summarize yet.*")
        return
      }

      const modelToUse = configuredRecapModel ?? inferSessionModel(allMessages) ?? selectedModel(context)
      if (modelToUse) modelLabel = `${modelToUse.providerID}/${modelToUse.id}`

      const prompt = `You are a summarization assistant. Output only Markdown - no tools, no files, no questions.
Do not use Markdown tables.

Summarize this coding session in ~40 words across these sections:

**Working on:** one sentence - what is being built or explored
**Done:** max 2 bullets, <=6 words each (skip if nothing yet)
**Next:** max 1 bullet - the immediate next step (skip if none)

No intro, no outro, no extra sections. Output only the Markdown.
Never use table syntax (no pipes or table separators).
${previousRecap ? `\nPREVIOUS RECAP (context for earlier history):\n${previousRecap}\n` : ""}
RECENT TRANSCRIPT (last ${RECENT_MESSAGES} messages):
${transcript}`

      timeoutHandle = setTimeout(() => abort.abort(new Error("Recap timed out")), 30_000)

      // Without a configured model, generate from the session itself so the request matches chat
      const result = configuredRecapModel
        ? await client.generate.text({ prompt, model: configuredRecapModel }, { signal: abort.signal })
        : await client.session.generate({ sessionID, prompt }, { signal: abort.signal })

      const recapText = (result?.text ?? "").trim()

      setRecap(recapText || "*No summary generated.*")
      promptCounters.set(sessionID, 0)

    } catch (err: any) {
      const reason = abort.signal.aborted ? abort.signal.reason : err
      setRecap(`*Error (${modelLabel}): ${reason?.message ?? String(reason)}*`)
    } finally {
      generatingSessions.delete(sessionID)
      if (timeoutHandle) {
        clearTimeout(timeoutHandle)
      }
      setLoading(false)
    }
  }

  context.ui.slot({
    append: "sidebar.content",
    render: (input) => (
      <View
        session_id={input.sessionID}
        onRecap={() => generateRecap(input.sessionID)}
      />
    ),
  })

  // Idle auto-recap: after the session has been idle for idleRegenSec seconds,
  // refresh the recap when the session has new content since the last recap
  // (or never had one). Nothing new means nothing to regenerate.
  let idleTimer: ReturnType<typeof setInterval> | undefined
  if (idleRegenSec !== undefined && !optionsError) {
    const idleMs = idleRegenSec * 1000
    idleTimer = setInterval(() => {
      const now = Date.now()
      for (const [sessionID, lastAt] of lastActivityAt) {
        if (now - lastAt < idleMs) continue
        // Throttle retries: at most one automatic attempt per idle window
        const lastAuto = lastAutoRecapAt.get(sessionID) ?? 0
        if (now - lastAuto < idleMs) continue
        if ((promptCounters.get(sessionID) ?? 0) <= 0) continue
        if (context.data.session.status(sessionID) === "running") continue
        const [loading] = getLoadingSignal(sessionID)
        if (loading()) continue
        lastAutoRecapAt.set(sessionID, now)
        void generateRecap(sessionID)
      }
    }, IDLE_TICK_MS)
  }

  return () => {
    for (const stop of stopListeners) stop()
    if (idleTimer) clearInterval(idleTimer)
  }
}

export default Plugin.define({
  id: "streetturtle.recap",
  setup,
})
