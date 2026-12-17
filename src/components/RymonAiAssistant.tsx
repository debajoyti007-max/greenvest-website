import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  requestRymonAiAssistant,
  type AiActionProposal,
  type AiChatHistoryTurn,
  type AiContextSummary,
  type AiProviderSource,
} from '../lib/rymonAiAssistant'

interface SpeechRecognitionAlternativeLike {
  transcript?: string
}

interface SpeechRecognitionResultLike {
  0?: SpeechRecognitionAlternativeLike
}

interface SpeechRecognitionEventLike {
  results?: ArrayLike<SpeechRecognitionResultLike>
}

interface SpeechRecognitionInstanceLike {
  lang: string
  interimResults: boolean
  maxAlternatives: number
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null
  onerror: (() => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
}

type SpeechRecognitionCtorLike = new () => SpeechRecognitionInstanceLike

interface ChatMessageItem {
  id: string
  role: 'user' | 'assistant'
  text: string
  provider?: AiProviderSource
  model?: string
  note?: string
  proposal?: AiActionProposal | null
  executionState?: 'idle' | 'running' | 'done' | 'failed' | 'cancelled'
  executionNote?: string
}

export interface RymonAiAssistantProps {
  isOpen: boolean
  onClose: () => void
  context: AiContextSummary
  sessionToken: string
  onExecuteProposal: (proposal: AiActionProposal) => Promise<{ success: boolean; message: string }>
}

function getSpeechRecognitionCtor(): SpeechRecognitionCtorLike | null {
  if (typeof window === 'undefined') return null
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtorLike
    webkitSpeechRecognition?: SpeechRecognitionCtorLike
  }
  return win.SpeechRecognition || win.webkitSpeechRecognition || null
}

function renderFormattedLine(line: string, lineIdx: number): React.ReactNode {
  const parts = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return (
    <span key={lineIdx} style={{ display: 'block', minHeight: line === '' ? '8px' : undefined }}>
      {parts.map((part, idx) => {
        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
          return (
            <strong key={idx} style={{ color: '#f8fafc', fontWeight: 800 }}>
              {part.slice(2, -2)}
            </strong>
          )
        }
        if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
          return (
            <code
              key={idx}
              style={{
                fontFamily: '"JetBrains Mono", ui-monospace, monospace',
                fontSize: '0.9em',
                padding: '1px 5px',
                borderRadius: '5px',
                background: 'rgba(255,255,255,0.09)',
                border: '1px solid rgba(255,255,255,0.14)',
                color: '#e2e8f0',
              }}
            >
              {part.slice(1, -1)}
            </code>
          )
        }
        return <React.Fragment key={idx}>{part}</React.Fragment>
      })}
    </span>
  )
}

function getProviderBadgeLabel(provider?: AiProviderSource): string {
  if (provider === 'gemini') return 'Gemini AI'
  if (provider === 'cloudflare-ai') return 'Cloudflare AI'
  return 'Local Engine'
}

export default function RymonAiAssistant({
  isOpen,
  onClose,
  context,
  sessionToken,
  onExecuteProposal,
}: RymonAiAssistantProps) {
  const [messages, setMessages] = useState<ChatMessageItem[]>(() => [
    {
      id: 'welcome',
      role: 'assistant',
      text:
        `Hi **@${context.actorUsername}** — ask anything in English or Hinglish.\n` +
        `I inspect your live RYMON keys, balances, and app policies safely and always ask for confirmation before running changes.`,
      provider: 'local-engine',
    },
  ])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [listening, setListening] = useState(false)
  const [lastProvider, setLastProvider] = useState<AiProviderSource | null>(null)

  const inputRef = useRef<HTMLTextAreaElement>(null)
  const feedEndRef = useRef<HTMLDivElement>(null)
  const recognitionRef = useRef<SpeechRecognitionInstanceLike | null>(null)

  const speechAvailable = useMemo(() => Boolean(getSpeechRecognitionCtor()), [])

  const quickChips = useMemo(() => {
    const base: Array<{ label: string; prompt: string }> = [
      { label: 'Playing Now', prompt: 'How many keys are playing right now?' },
      { label: 'System Status', prompt: 'Give me a live status summary of all keys' },
      { label: 'Unused Stock', prompt: 'Show unused keys count' },
      { label: 'Mint 1 Day Key', prompt: 'Mint 1 FF MAX 1 day key' },
      { label: 'Purge Expired', prompt: 'Purge expired keys' },
    ]
    if (context.actorRole === 'owner' || context.actorRole === 'admin') {
      base.push({ label: 'Expiring Sellers', prompt: 'Which resellers are expiring soon?' })
      base.push({ label: 'Pause All', prompt: 'Pause all keys' })
    }
    if (context.isRootOwner) {
      base.push({ label: 'App Versions', prompt: 'Show registered apps and their current versions' })
    }
    return base
  }, [context.actorRole, context.isRootOwner])

  useEffect(() => {
    if (!isOpen) return
    const timer = window.setTimeout(() => inputRef.current?.focus(), 60)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('keydown', onKeyDown)
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop()
        } catch {}
        recognitionRef.current = null
      }
      setListening(false)
    }
  }, [isOpen, onClose])

  useEffect(() => {
    if (!isOpen) return
    feedEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages, isOpen, busy])

  if (!isOpen) return null

  const submitPrompt = async (customText?: string) => {
    const promptText = (customText ?? input).trim()
    if (!promptText || busy) return

    const userMsgId = `u_${Date.now()}`
    const nextHistory: AiChatHistoryTurn[] = messages
      .filter((m) => m.id !== 'welcome')
      .slice(-6)
      .map((m) => ({ role: m.role, text: m.text }))

    setMessages((prev) => [...prev, { id: userMsgId, role: 'user', text: promptText }])
    if (!customText) setInput('')
    setBusy(true)

    try {
      const res = await requestRymonAiAssistant({
        prompt: promptText,
        sessionToken,
        context,
        history: nextHistory,
      })
      setLastProvider(res.provider)
      setMessages((prev) => [
        ...prev,
        {
          id: `a_${Date.now()}`,
          role: 'assistant',
          text: res.reply,
          provider: res.provider,
          model: res.model,
          note: res.note,
          proposal: res.proposal,
          executionState: 'idle',
        },
      ])
    } finally {
      setBusy(false)
    }
  }

  const handleConfirmProposal = async (msgId: string, proposal: AiActionProposal) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === msgId ? { ...m, executionState: 'running' } : m))
    )
    try {
      const res = await onExecuteProposal(proposal)
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                executionState: res.success ? 'done' : 'failed',
                executionNote: res.message,
              }
            : m
        )
      )
      if (res.success && proposal.action === 'navigate_tab') {
        onClose()
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : 'Execution failed.'
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                executionState: 'failed',
                executionNote: errMsg,
              }
            : m
        )
      )
    }
  }

  const handleCancelProposal = (msgId: string) => {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msgId
          ? { ...m, executionState: 'cancelled', executionNote: 'Action cancelled before execution.' }
          : m
      )
    )
  }

  const toggleVoiceInput = () => {
    if (listening && recognitionRef.current) {
      try {
        recognitionRef.current.stop()
      } catch {}
      setListening(false)
      return
    }
    const Ctor = getSpeechRecognitionCtor()
    if (!Ctor) return
    try {
      const rec = new Ctor()
      rec.lang = 'en-IN'
      rec.interimResults = false
      rec.maxAlternatives = 1
      rec.onresult = (ev) => {
        const transcript = ev.results?.[0]?.[0]?.transcript?.trim() || ''
        if (transcript) {
          setInput((prev) => (prev ? `${prev} ${transcript}` : transcript))
        }
      }
      rec.onerror = () => {
        setListening(false)
        recognitionRef.current = null
      }
      rec.onend = () => {
        setListening(false)
        recognitionRef.current = null
      }
      recognitionRef.current = rec
      setListening(true)
      rec.start()
    } catch {
      setListening(false)
    }
  }

  const clearConversation = () => {
    setMessages([
      {
        id: 'welcome',
        role: 'assistant',
        text: `Cleared. Ready for new commands for **@${context.actorUsername}**.`,
        provider: 'local-engine',
      },
    ])
  }

  return (
    <div
      className="sg-modal-overlay sg-ai-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="rymon-ai-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="sg-modal-card sg-ai-modal">
        {/* Header */}
        <div className="sg-ai-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
            <div className="sg-ai-crest" aria-hidden="true">
              ⚡
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}>
                <span id="rymon-ai-title" className="sg-ai-title">
                  RYMON AI Copilot
                </span>
                <span className="sg-ai-role-badge">
                  {context.isRootOwner ? 'ROOT OWNER' : context.actorRole.toUpperCase()}
                </span>
                {lastProvider && (
                  <span className="sg-ai-provider-pill">{getProviderBadgeLabel(lastProvider)}</span>
                )}
              </div>
              <div className="sg-ai-subtitle">
                English + Hinglish commands • Zero DB spam • Confirm before any edit
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
            <button
              type="button"
              onClick={clearConversation}
              className="sg-ai-icon-btn"
              title="Reset conversation"
              aria-label="Reset conversation"
            >
              ↺
            </button>
            <button
              type="button"
              onClick={onClose}
              className="sg-ai-icon-btn"
              title="Close (Esc)"
              aria-label="Close AI Copilot"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Live Telemetry Micro-Strip */}
        <div className="sg-ai-telemetry-strip">
          <span>
            Playing <strong>{context.stats.playingNow}</strong>
          </span>
          <span>
            Active <strong>{context.stats.activeKeys}</strong>
          </span>
          <span>
            Unused <strong>{context.stats.waitingKeys}</strong>
          </span>
          <span>
            Balance{' '}
            <strong>
              {context.isRootOwner ? 'UNLIMITED' : `₹${context.walletBalance.toLocaleString('en-IN')}`}
            </strong>
          </span>
        </div>

        {/* Quick Prompt Chips */}
        <div className="sg-ai-chip-row">
          {quickChips.map((chip) => (
            <button
              key={chip.label}
              type="button"
              disabled={busy}
              className="sg-ai-chip"
              onClick={() => void submitPrompt(chip.prompt)}
            >
              {chip.label}
            </button>
          ))}
        </div>

        {/* Chat Messages */}
        <div className="sg-ai-feed">
          {messages.map((m) => (
            <div
              key={m.id}
              className={`sg-ai-msg ${m.role === 'user' ? 'sg-ai-msg-user' : 'sg-ai-msg-assistant'}`}
            >
              <div className="sg-ai-msg-bubble">
                <div className="sg-ai-msg-text">
                  {m.text.split('\n').map((line, i) => renderFormattedLine(line, i))}
                </div>
                {m.note && <div className="sg-ai-msg-note">{m.note}</div>}

                {/* Action Preview & Confirm Card */}
                {m.proposal && m.proposal.action !== 'reply_only' && (
                  <div className={`sg-ai-proposal sg-ai-risk-${m.proposal.riskLevel}`}>
                    <div className="sg-ai-proposal-head">
                      <span className="sg-ai-proposal-title">{m.proposal.title}</span>
                      <span className={`sg-ai-risk-tag sg-ai-risk-tag-${m.proposal.riskLevel}`}>
                        {m.proposal.deniedReason
                          ? 'BLOCKED'
                          : m.proposal.riskLevel === 'high'
                            ? 'HIGH IMPACT'
                            : m.proposal.riskLevel === 'moderate'
                              ? 'CONFIRM'
                              : 'SAFE'}
                      </span>
                    </div>
                    <div className="sg-ai-proposal-summary">{m.proposal.summary}</div>

                    {m.proposal.deniedReason ? (
                      <div className="sg-ai-proposal-denied">{m.proposal.deniedReason}</div>
                    ) : m.executionState === 'done' ? (
                      <div className="sg-ai-proposal-status sg-ai-status-done">
                        ✓ {m.executionNote || 'Completed successfully.'}
                      </div>
                    ) : m.executionState === 'failed' ? (
                      <div className="sg-ai-proposal-status sg-ai-status-failed">
                        ✕ {m.executionNote || 'Action failed.'}
                      </div>
                    ) : m.executionState === 'cancelled' ? (
                      <div className="sg-ai-proposal-status sg-ai-status-cancelled">
                        {m.executionNote}
                      </div>
                    ) : (
                      <div className="sg-ai-proposal-actions">
                        <button
                          type="button"
                          disabled={m.executionState === 'running'}
                          onClick={() => handleCancelProposal(m.id)}
                          className="sg-ai-btn-cancel"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={m.executionState === 'running'}
                          onClick={() => void handleConfirmProposal(m.id, m.proposal!)}
                          className="sg-ai-btn-confirm"
                        >
                          {m.executionState === 'running'
                            ? 'Running...'
                            : m.proposal.action === 'navigate_tab'
                              ? 'Open View →'
                              : 'Confirm & Execute'}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {m.role === 'assistant' && m.provider && m.id !== 'welcome' && (
                  <div className="sg-ai-msg-meta">
                    <span>{getProviderBadgeLabel(m.provider)}</span>
                    {m.model ? <span>• {m.model}</span> : null}
                  </div>
                )}
              </div>
            </div>
          ))}

          {busy && (
            <div className="sg-ai-msg sg-ai-msg-assistant">
              <div className="sg-ai-msg-bubble sg-ai-thinking">
                <span className="sg-ai-dot" />
                <span className="sg-ai-dot" />
                <span className="sg-ai-dot" />
                <span>Analyzing request...</span>
              </div>
            </div>
          )}
          <div ref={feedEndRef} />
        </div>

        {/* Input Dock */}
        <form
          className="sg-ai-composer"
          onSubmit={(e) => {
            e.preventDefault()
            void submitPrompt()
          }}
        >
          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void submitPrompt()
              }
            }}
            placeholder='Try: "Mint 5 FF MAX 7 day keys" or "Extend @vivek keys 3 days"'
            className="sg-ai-input"
            maxLength={900}
            aria-label="Ask RYMON AI Copilot"
          />
          {speechAvailable && (
            <button
              type="button"
              onClick={toggleVoiceInput}
              className={`sg-ai-mic-btn ${listening ? 'listening' : ''}`}
              title={listening ? 'Stop voice capture' : 'Speak command (English / Hinglish)'}
              aria-label={listening ? 'Stop voice capture' : 'Voice input'}
            >
              🎙️
            </button>
          )}
          <button
            type="submit"
            disabled={busy || !input.trim()}
            className="sg-ai-send-btn"
          >
            Send
          </button>
        </form>
      </div>
    </div>
  )
}
