"use client"

import type { ConversationFolderPickerOverride } from "@/components/chat/conversation-context-bar"
import { memo } from "react"
import { RotateCcw } from "lucide-react"
import { useTranslations } from "next-intl"
import type {
  AgentType,
  ConnectionStatus,
  ContinuationWaitingProjection,
  PromptCapabilitiesInfo,
  PromptDraft,
  PromptHandle,
  PromptInputBlock,
  SessionConfigOptionInfo,
  SessionModeInfo,
  AvailableCommandInfo,
} from "@/lib/types"
import type { QueuedMessage } from "@/hooks/use-message-queue"
import type { SharedQueuedPrompt } from "@/lib/snapshot-denormalize"
import {
  MessageInput,
  type ComposerInjectContent,
  type PromptDraftRestore,
} from "@/components/chat/message-input"
import { MessageQueueDisplay } from "@/components/chat/message-queue-display"
import { SharedMessageQueueDisplay } from "@/components/chat/shared-message-queue-display"
import { cn } from "@/lib/utils"

interface ChatInputProps {
  status: ConnectionStatus | null
  promptCapabilities: PromptCapabilitiesInfo
  defaultPath?: string
  /** Authoritative folder scope for mention search (not the `0` command fallback). */
  folderId?: number | null
  agentName?: string
  onFocus?: () => void
  onSend: (
    draft: PromptDraft,
    modeId?: string | null
  ) => void | Promise<unknown>
  sendClearMode?: "immediate" | "after-admission"
  onCancel: () => void
  /** Pass-through: see `MessageInput.isAdmitting`. */
  admitting?: boolean
  modes?: SessionModeInfo[]
  configOptions?: SessionConfigOptionInfo[]
  modeLoading?: boolean
  configOptionsLoading?: boolean
  selectorsLoading?: boolean
  selectedModeId?: string | null
  onModeChange?: (modeId: string) => void
  onConfigOptionChange?: (configId: string, valueId: string) => void
  agentType?: AgentType | null
  availableCommands?: AvailableCommandInfo[] | null
  /** Pass-through: see `MessageInput.promptSuggestion`. */
  promptSuggestion?: string | null
  attachmentTabId?: string | null
  /** Pass-through: see `MessageInput`. */
  folderPickerOverride?: ConversationFolderPickerOverride
  draftStorageKey?: string | null
  /** Pass-through: see `MessageInput.getSentHistory`. */
  getSentHistory?: () => string[]
  isActive?: boolean
  /** Show the composer's flowing active-session border. Set only for the active
   *  tab when tiled across multiple sessions; passed through to MessageInput. */
  showActiveFlow?: boolean
  queue?: QueuedMessage[]
  sharedQueue?: SharedQueuedPrompt[]
  onSharedQueueCancel?: (queueItemId: string) => Promise<void>
  onSharedQueueFailedDismiss?: (queueItemId: string) => void
  /** Pass-through: see `MessageInput.onEnqueue` (the third argument carries
   *  the handle of a prompt the backend holds). */
  onEnqueue?: (
    draft: PromptDraft,
    modeId: string | null,
    opts?: { promptHandle?: PromptHandle | null }
  ) => void
  onQueueReorder?: (items: QueuedMessage[]) => void
  onQueueEdit?: (id: string) => void
  onQueueDelete?: (id: string) => void
  /** Insert one queued item into the RUNNING turn over the session's
   *  live-feedback channel (see `MessageQueueDisplayProps.onSteerItem`).
   *  Threaded straight through; present only while a turn is in flight and
   *  the session has a working channel. */
  onQueueSteer?: (id: string) => Promise<void> | void
  editingItemId?: string | null
  editingDraftText?: string | null
  editingDraftBlocks?: PromptInputBlock[] | null
  isEditingQueueItem?: boolean
  onSaveQueueEdit?: (draft: PromptDraft) => void
  onCancelQueueEdit?: () => void
  onForkSend?: (draft: PromptDraft, modeId?: string | null) => void
  /** Send the draft into the RUNNING turn over the session's live-feedback
   *  channel. Present only when the session has a working delivery channel
   *  (`useSessionFeedback().steerAvailable`); resolves once recorded, rejects
   *  on any failure (incl. the turn-end race) so MessageInput can run its own
   *  enqueue fallback / draft preservation. `blocks` carries the full draft
   *  when it holds more than plain text (image attachments, file badges);
   *  `text` stays the recorded/display form. Must stay in sync with
   *  `MessageInputProps.onSteer` — the optional second parameter makes a
   *  stale one-arg declaration here assignable, so tsc would NOT catch a
   *  wrapper that silently drops the blocks. */
  onSteer?: (text: string, blocks?: PromptInputBlock[]) => Promise<void>
  /** Which channel `onSteer` rides (`useSessionFeedback().channel`); picks
   *  the composer's honest copy. See `MessageInput`. */
  steerChannel?: "native" | "pull"
  onAddFeedback?: () => void
  feedbackAddDisabled?: boolean
  /**
   * Keep the composer usable even while disconnected. Set for a folderless chat
   * draft: it has no working dir yet (so it never auto-connects), and the FIRST
   * send is precisely what lazily creates its conversation + scratch dir and
   * triggers the connection. Without this the composer would be permanently
   * disabled and the chat could never be started.
   */
  allowOfflineCompose?: boolean
  /**
   * Durable continuation waiting projection for this conversation. Independent
   * of connection status / turn_in_flight. Disables send and shows Stop while
   * set; does not set isPrompting (would enqueue the draft).
   */
  waitingForSubagents?: ContinuationWaitingProjection | null
  /** Strictly newer revisions rehydrate the composer after a rejected direct send. */
  draftRestore?: PromptDraftRestore | null
  injectContent?: ComposerInjectContent | null
  onInjectConsumed?: () => void
  /** Pass-through: see `MessageInput.conversationId`. */
  conversationId?: number | null
  /** Drop the input's own horizontal padding when an ancestor already supplies
   *  the gutter (the welcome column wraps this in its own `px-4`). */
  flush?: boolean
  /** Use a taller minimum height for the composer. Set for the welcome
   *  (new-conversation) composer, which sits in a roomy empty state; active and
   *  historical conversations keep the compact default. */
  tall?: boolean
  /** Terminal-disconnect reconnect affordance (Task 5 wires the latch). */
  showReconnect?: boolean
  onReconnect?: () => void
  /** Queue paused by terminal disconnect — shown on the queue display. */
  queuePaused?: boolean
  onResumeQueue?: () => void
  /**
   * Independent access capability lock (delegated child viewer-only). Blocks
   * send/enqueue/cancel without relying solely on connection status.
   */
  interactionLocked?: boolean
  /**
   * Shared sessions queue follow-ups on the server. The composer still shows
   * Stop, and Enter calls `onSend` instead of holding the draft.
   */
  deliverWhilePrompting?: boolean
}

export const ChatInput = memo(function ChatInput({
  status,
  promptCapabilities,
  defaultPath,
  folderId = null,
  agentName,
  onFocus,
  onSend,
  sendClearMode = "immediate",
  onCancel,
  admitting = false,
  modes,
  configOptions,
  modeLoading = false,
  configOptionsLoading = false,
  selectorsLoading = false,
  selectedModeId,
  onModeChange,
  onConfigOptionChange,
  agentType,
  availableCommands,
  promptSuggestion,
  attachmentTabId,
  folderPickerOverride,
  draftStorageKey,
  getSentHistory,
  isActive,
  showActiveFlow,
  queue,
  sharedQueue,
  onSharedQueueCancel,
  onSharedQueueFailedDismiss,
  onEnqueue,
  onQueueReorder,
  onQueueEdit,
  onQueueDelete,
  onQueueSteer,
  editingItemId,
  editingDraftText,
  editingDraftBlocks,
  isEditingQueueItem,
  onSaveQueueEdit,
  onCancelQueueEdit,
  onForkSend,
  onSteer,
  steerChannel,
  onAddFeedback,
  feedbackAddDisabled,
  allowOfflineCompose = false,
  waitingForSubagents = null,
  draftRestore = null,
  injectContent,
  onInjectConsumed,
  conversationId,
  flush = false,
  tall = false,
  showReconnect = false,
  onReconnect,
  queuePaused = false,
  onResumeQueue,
  interactionLocked = false,
  deliverWhilePrompting = false,
}: ChatInputProps) {
  const t = useTranslations("Folder.chat.chatInput")
  const isConnected = status === "connected"
  const isPrompting = status === "prompting"
  const isConnecting = status === "connecting"
  const isWaitingForSubagents = waitingForSubagents != null
  // Waiting lock is independent of connection status and cannot be bypassed by
  // allowOfflineCompose (that flag only relaxes the disconnected gate).
  // interactionLocked is a separate access capability (viewer-only delegate).
  const sendDisabled =
    interactionLocked ||
    isWaitingForSubagents ||
    (!allowOfflineCompose &&
      ((!isConnected && !isPrompting) || selectorsLoading))
  // showCancel drives Stop visibility only — it must NOT set isPrompting, which
  // would enqueue the draft instead of blocking send. Cancel is disabled while
  // the access lock is active (permission responses stay on PermissionDialog).
  const showCancel =
    !interactionLocked && (isPrompting || isWaitingForSubagents)
  // The agent names its slash commands as part of coming up, so until it has
  // the composer's `/` panel shows a loading row rather than refusing to open.
  //
  // `connecting` alone is not the whole wait: the backend emits `connected`
  // EARLY — before session resume/load/new — and only forwards the agent's
  // buffered command list once `selectors_ready` has fired and the conversation
  // loop is running (see `emit_selectors_ready` in acp/connection.rs). Ending
  // the loading state at `connected` would blank the panel again for the whole
  // (often slow) session-init leg. `selectorsLoading` closes exactly that gap
  // and is bounded: `selectors_ready` fires on every establishment path whether
  // or not the agent has any commands, so this can never hang on a spinner.
  const commandsLoading = isConnecting || selectorsLoading

  // Active/historical conversations dock the composer at the very bottom of the
  // message list. The attached folder/branch selector row now sits at the
  // composer's bottom edge, so the docked composer keeps only a tight bottom gap
  // (pb-1) — matching the row's own `pt-1` top gap, so the selectors read as
  // evenly spaced above and below rather than floating over a wide margin. The
  // welcome/draft composer (`flush`) uses the same pb-1 but supplies its own
  // px-4 gutter.
  return (
    <div
      className={cn("pt-0", flush ? "pb-1" : "px-4 pb-1")}
      onContextMenu={(event) => event.stopPropagation()}
      // Touch and pen open a context menu from a LONG PRESS, which Radix arms on
      // pointerdown — and the whole conversation panel (composer included) sits
      // inside its own context-menu trigger. Without this, a slow tap on any
      // composer control (the agent icon, the send button, …) pops the
      // conversation menu. Mouse presses keep bubbling, so the panel's
      // selection bookkeeping is untouched; the composer's OWN context menu
      // still arms, since its trigger is nested below this wrapper.
      onPointerDown={(event) => {
        if (event.pointerType !== "mouse") event.stopPropagation()
      }}
    >
      {sharedQueue && onSharedQueueCancel && onSharedQueueFailedDismiss ? (
        <SharedMessageQueueDisplay
          queue={sharedQueue}
          onCancel={onSharedQueueCancel}
          onDismissFailed={onSharedQueueFailedDismiss}
        />
      ) : null}
      {queue &&
        queue.length > 0 &&
        onQueueReorder &&
        onQueueEdit &&
        onQueueDelete && (
          <MessageQueueDisplay
            queue={queue}
            onReorder={onQueueReorder}
            onEdit={onQueueEdit}
            onDelete={onQueueDelete}
            editingItemId={editingItemId ?? null}
            paused={queuePaused}
            onResumeQueue={onResumeQueue}
            onSteerItem={onQueueSteer}
            steerChannel={steerChannel}
          />
        )}
      {showReconnect && onReconnect ? (
        <div className="mb-1 flex justify-start">
          <button
            type="button"
            onClick={onReconnect}
            title={t("reconnect")}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <RotateCcw className="h-3 w-3" aria-hidden />
            {t("reconnect")}
          </button>
        </div>
      ) : null}
      <MessageInput
        onSend={onSend}
        sendClearMode={sendClearMode}
        promptCapabilities={promptCapabilities}
        onFocus={onFocus}
        defaultPath={defaultPath}
        folderId={folderId}
        disabled={sendDisabled}
        interactionLocked={interactionLocked}
        // Waiting is not ordinary turn-busy: suppress isPrompting so MessageInput
        // does not take the disabled+prompting enqueue bypass. Stop still comes
        // from showCancel (isPrompting || isWaitingForSubagents).
        isPrompting={isPrompting && !isWaitingForSubagents}
        deliverWhilePrompting={deliverWhilePrompting}
        showCancel={showCancel}
        isAdmitting={admitting}
        onCancel={onCancel}
        modes={modes}
        configOptions={configOptions}
        modeLoading={modeLoading}
        configOptionsLoading={configOptionsLoading}
        selectedModeId={selectedModeId}
        onModeChange={onModeChange}
        onConfigOptionChange={onConfigOptionChange}
        agentType={agentType}
        availableCommands={availableCommands}
        promptSuggestion={promptSuggestion}
        commandsLoading={commandsLoading}
        attachmentTabId={attachmentTabId}
        folderPickerOverride={folderPickerOverride}
        draftStorageKey={draftStorageKey}
        getSentHistory={getSentHistory}
        isActive={isActive}
        showActiveFlow={showActiveFlow}
        onEnqueue={onEnqueue}
        editingItemId={editingItemId}
        editingDraftText={editingDraftText}
        editingDraftBlocks={editingDraftBlocks}
        isEditingQueueItem={isEditingQueueItem}
        onSaveQueueEdit={onSaveQueueEdit}
        onCancelQueueEdit={onCancelQueueEdit}
        onForkSend={
          isWaitingForSubagents || interactionLocked ? undefined : onForkSend
        }
        onSteer={
          isWaitingForSubagents || interactionLocked ? undefined : onSteer
        }
        steerChannel={steerChannel}
        onAddFeedback={onAddFeedback}
        feedbackAddDisabled={feedbackAddDisabled || interactionLocked}
        draftRestore={draftRestore}
        injectContent={injectContent}
        onInjectConsumed={onInjectConsumed}
        conversationId={conversationId}
        placeholder={
          isWaitingForSubagents
            ? t("waitingForSubagents")
            : isConnecting
              ? t("connecting")
              : isPrompting
                ? t("agentResponding", { agent: agentName ?? "Agent" })
                : t("sendMessage")
        }
        // The floor goes through `tall`, not through a `min-h-*` here: the box
        // and its editable area carry two halves of the same number, and only
        // MessageInput knows the action row that divides them.
        tall={tall}
        className="max-h-60"
      />
      {isWaitingForSubagents ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {t("waitingForSubagentsHint")}
        </p>
      ) : null}
    </div>
  )
})

ChatInput.displayName = "ChatInput"
