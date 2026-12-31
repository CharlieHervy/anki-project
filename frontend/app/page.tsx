'use client'

import { useState, useRef, useEffect } from 'react'
import Link from 'next/link'
import { useUser, useClerk } from '@clerk/nextjs'
import ReactMarkdown from 'react-markdown'
import Navbar from './components/Navbar'
import styles from './page.module.css'
import { buildStudyFile, studyFileName, downloadTextFile } from './lib/studyFile'

const API = 'https://anki-project-production.up.railway.app'

// Kept in sync with the file input's accept attribute and the backend's
// /api/upload dispatch. Images and scanned PDFs are admin-gated server-side.
const ACCEPTED_EXTENSIONS = ['.txt', '.pdf', '.jpg', '.jpeg', '.png']

// Bildläge — sidorna ligger server-side under upload_id fram till att en
// session skapas; frontend hanterar bara referensen och tumnaglarna.
type Attachment = {
  uploadId: string
  filename: string
  pageCount: number
  thumbnails: string[]
}

// En bild användaren lagt på ett kort. url är en signerad länk mot den privata
// card-images-bucketen och är null om signeringen misslyckades — miniatyren
// renderas då som en platshållare, men bilden finns kvar och följer med exporten.
type CardImage = {
  id: string
  url: string | null
  position: number
}

type Card = {
  id: string
  text: string
  extra: string
  // Exempelmening, tom sträng för cloze- och qa-kort.
  example: string
  tags: string
  deck: string
  logg: string
  approved: boolean
  // 'vocab' = glossary card (Dimindo_Vocab, type-in-the-answer). It carries no
  // log field — glossary cards are never marked CORRECTED/EXTERNAL.
  card_type: 'cloze' | 'qa' | 'vocab'
  images?: CardImage[]
  // Exportspårning. exported_at = senaste export (ISO), null = aldrig.
  // changed_since_export = texten eller bilderna har ändrats sedan dess, så
  // att kortet behöver skickas till Anki igen. Saknas båda (äldre backend)
  // behandlas kortet som aldrig exporterat.
  exported_at?: string | null
  changed_since_export?: boolean
}

type ExportStatus = Pick<Card, 'exported_at' | 'changed_since_export'>

// Glossary mode. Standard is the default on every page load — the mode is
// deliberately not remembered between sessions, so glossary is always a
// conscious choice.
type GenerationMode = 'standard' | 'glossary'

// Free list, not a fixed pair: any language can be source or target. Mirrors
// generator.LANGUAGE_ABBREVIATIONS server-side, which turns the name into the
// "(Fr)" prefix on the card front. A language missing there still works — the
// backend falls back to the first two letters.
const LANGUAGES = [
  'Arabic', 'Chinese', 'Danish', 'Dutch', 'English', 'Finnish', 'French',
  'German', 'Greek', 'Italian', 'Japanese', 'Latin', 'Norwegian', 'Polish',
  'Portuguese', 'Russian', 'Spanish', 'Swedish', 'Turkish',
]

// Speglar backendens card_image_storage.EXTENSION_BY_MEDIA_TYPE. Kontrollen
// här är bara för att slippa en round-trip på en uppenbart fel fil — servern
// är den som avgör.
const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

type AiMessage = { role: 'user' | 'assistant'; content: string }

type Session = {
  session_id: string
  title: string | null
  created_at: string
  card_count: number
}

type AppState = 'upload' | 'generating' | 'review'

type Quota =
  | {
      plan: 'free'
      lifetime_used: number
      lifetime_limit: number
      lifetime_remaining: number
      quick_refill_remaining: number
    }
  | {
      plan: 'pro'
      monthly_used: number
      monthly_limit: number
      monthly_remaining: number
      monthly_reset_at: string
      quick_refill_remaining: number
    }
  | {
      plan: 'admin'
      quick_refill_remaining: number
    }

// Preset Study-Assistant questions, keyed by the same output-language values the
// language <select> emits ('English' | 'Swedish' | 'German' | 'French' |
// 'Spanish'). These are the empty-state entry points into the AI chat; clicking
// one sends it verbatim as the first message. The backend system prompt mirrors
// the student's language automatically, so the only requirement here is that the
// suggestion text itself matches the language the cards were generated in.
//
// Lookups fall back to English when the key is missing — which is exactly the
// desired behaviour for historical sessions loaded via ?session_id= (those load
// on a fresh page where `language` holds its default 'English'; the output
// language is not persisted in the DB, and English fallback is the accepted
// behaviour per spec).
const AI_SUGGESTIONS: Record<string, [string, string, string]> = {
  English: [
    'Explain card 1',
    'Give me a memory trick for this topic',
    "What's the broader context here?",
  ],
  Swedish: [
    'Förklara kort 1',
    'Ge mig ett minnesknep för det här ämnet',
    'Vad är det större sammanhanget här?',
  ],
  German: [
    'Erkläre Karte 1',
    'Gib mir einen Merktrick für dieses Thema',
    'Was ist der größere Kontext hier?',
  ],
  French: [
    'Explique la carte 1',
    'Donne-moi un moyen mnémotechnique pour ce sujet',
    'Quel est le contexte plus large ici ?',
  ],
  Spanish: [
    'Explica la tarjeta 1',
    'Dame un truco mnemónico para este tema',
    '¿Cuál es el contexto más amplio aquí?',
  ],
}

function SidebarIcon() {
  return (
    <svg width="15" height="14" viewBox="0 0 15 14" fill="currentColor" aria-hidden="true">
      <rect x="0" y="0" width="4.5" height="14" rx="1.5" />
      <rect x="6.5" y="0" width="8.5" height="5.5" rx="1" />
      <rect x="6.5" y="8.5" width="8.5" height="5.5" rx="1" />
    </svg>
  )
}

// O5 — auto-grow helper for the edit textareas. DOM-only (no state/props), so
// it is defined at module scope and stays referentially stable: as a ref
// callback it sizes the field to its content on mount, and is called again
// from onChange so the field grows as the user types.
function autoResize(el: HTMLTextAreaElement | null) {
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${el.scrollHeight}px`
}

// Pencil icon used as the persistent edit affordance in the card header strip.
function PencilIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 20h4L18.5 9.5a2.1 2.1 0 0 0-3-3L5 17z" />
      <path d="M13.5 6.5l3 3" />
    </svg>
  )
}

// Download arrow for the AI study-file button. Same stroke style as PencilIcon.
function DownloadIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 4v11" />
      <path d="M7 10.5l5 5 5-5" />
      <path d="M5 20h14" />
    </svg>
  )
}

// Zone 3 (log) — formats the non-editable CORRECTED / EXTERNAL marking, or
// returns null so the zone is omitted entirely when there is no marking.
function loggDisplay(logg?: string): string | null {
  if (!logg) return null
  if (logg.startsWith('CORRECTED:')) return 'ⓘ ' + logg.replace(/^CORRECTED: /, '')
  if (logg.startsWith('EXTERNAL:')) return '+ ' + logg.replace(/^EXTERNAL: /, '')
  return null
}

// Exportpanelens nummerfält: "14–27, 1–13 40" → [1..13, 14..27, 40].
// Kortnumren är desamma som på sidan (1-baserade). Tankstreck, minus och
// långa streck räknas lika, mellanslag runt strecket ignoreras, och ett
// baklänges intervall ("27–14") vänds. Allt som inte går att tolka — eller
// ligger utanför 1..max — returneras som invalid i stället för att tyst
// ignoreras, så att användaren ser exakt vad som inte kom med.
function parseCardRanges(input: string, max: number): { numbers: number[]; invalid: string[] } {
  const normalised = input.replace(/[–—−]/g, '-').replace(/\s*-\s*/g, '-')
  const tokens = normalised.split(/[,;\s]+/).filter(Boolean)
  const picked = new Set<number>()
  const invalid: string[] = []
  for (const token of tokens) {
    const single = /^(\d+)$/.exec(token)
    const range = /^(\d+)-(\d+)$/.exec(token)
    if (single) {
      const n = Number(single[1])
      if (n >= 1 && n <= max) picked.add(n)
      else invalid.push(token)
    } else if (range) {
      let from = Number(range[1])
      let to = Number(range[2])
      if (from > to) [from, to] = [to, from]
      if (from < 1 || to > max) {
        invalid.push(token.replace('-', '–'))
        continue
      }
      for (let n = from; n <= to; n++) picked.add(n)
    } else {
      invalid.push(token)
    }
  }
  return { numbers: [...picked].sort((a, b) => a - b), invalid }
}

// "30 Dec" — kort nog för kortets översta rad.
function formatExportDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

// Ett kort behöver skickas till Anki om det är godkänt och antingen aldrig
// exporterats eller ändrats sedan exporten.
function needsExport(card: Card): boolean {
  return card.approved && (!card.exported_at || card.changed_since_export === true)
}

export default function Home() {
  const { user, isLoaded } = useUser()
  const { openSignIn } = useClerk()

  const authHeaders = {
    'x-user-id': user?.id || 'anonymous_user',
  }

  const [state, setState] = useState<AppState>('upload')
  const [sourceText, setSourceText] = useState('')
  const [sessionId, setSessionId] = useState('')
  const [cards, setCards] = useState<Card[]>([])
  const [streamCards, setStreamCards] = useState<Card[]>([])
  const [streamDone, setStreamDone] = useState(false)
  const [isReviewing, setIsReviewing] = useState(false)
  const [error, setError] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [isUploading, setIsUploading] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const dragDepth = useRef(0)
  // Bildläge: uppladdningen returnerar en referens i stället för text, eftersom
  // sidorna går direkt till modellen och aldrig blir redigerbar text.
  const [attachment, setAttachment] = useState<Attachment | null>(null)
  const [editingIndex, setEditingIndex] = useState<number | null>(null)
  const [editText, setEditText] = useState('')
  const [editExtra, setEditExtra] = useState('')
  const [editExample, setEditExample] = useState('')
  const [deckName, setDeckName] = useState('')
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const [language, setLanguage] = useState('English')
  // Glosläget: alltid 'standard' vid sidladdning. Ingen localStorage, ingen
  // URL-parameter — läget måste väljas om varje gång.
  const [mode, setMode] = useState<GenerationMode>('standard')
  const [sourceLanguage, setSourceLanguage] = useState('Swedish')
  const [targetLanguage, setTargetLanguage] = useState('French')
  // Rader extraktionen hoppade över för att de inte gick att läsa säkert.
  // Visas i granskningsvyn: det finns inget granskningssteg som fångar dem,
  // så användaren är den enda som kan upptäcka att materialet inte gick igenom helt.
  const [skippedRows, setSkippedRows] = useState<string[]>([])
  const [quota, setQuota] = useState<Quota | null>(null)
  const [quotaExceeded, setQuotaExceeded] = useState(false)
  const [quotaExceededReason, setQuotaExceededReason] = useState<
    'lifetime_quota_exceeded' | 'monthly_quota_exceeded' | null
  >(null)
  const [paymentSuccess, setPaymentSuccess] = useState(false)
  const [sourceMaterial, setSourceMaterial] = useState<string | null>(null)
  const [showSource, setShowSource] = useState(false)
  // ── Exportpanelen (export i omgångar) ──
  const [exportPanelOpen, setExportPanelOpen] = useState(false)
  // 'pending' = nya och ändrade kort (förvalet), 'custom' = nummer/intervall.
  const [exportMode, setExportMode] = useState<'pending' | 'custom'>('pending')
  const [exportRangeText, setExportRangeText] = useState('')
  const [exportBusy, setExportBusy] = useState(false)
  // Kvitto efter en export. Visas ovanför korten tills det stängs.
  const [exportNotice, setExportNotice] = useState<string | null>(null)
  const exportDialogRef = useRef<HTMLDivElement>(null)
  const exportRangeRef = useRef<HTMLInputElement>(null)
  // Sessionens rubrik (modellens TITLE-rad). Hämtas tillsammans med källan och
  // används bara som rubrik och filnamn i AI-studiefilen.
  const [sessionTitle, setSessionTitle] = useState<string | null>(null)
  // Kort bekräftelse på knappen efter nedladdning av AI-studiefilen.
  const [studyFileSaved, setStudyFileSaved] = useState(false)

  // One-time educational modal: shown the first time a Pro user generates with
  // text over 3,000 words (a 2–3 pool-generation upload). Gated by localStorage.
  const [showMultiGenModal, setShowMultiGenModal] = useState(false)

  // ── AI Chat state ──────────────────────────────────────
  const [aiOpen, setAiOpen] = useState(false)
  const [aiMessages, setAiMessages] = useState<AiMessage[]>([])
  const [aiInput, setAiInput] = useState('')
  const [aiLoading, setAiLoading] = useState(false)
  const aiMessagesEndRef = useRef<HTMLDivElement>(null)
  // ──────────────────────────────────────────────────────

  // ── Sidebar state ──────────────────────────────────────
  // ── Kortbilder (admin-gatead; servern avgör via images_enabled) ──────────
  const [imagesEnabled, setImagesEnabled] = useState(false)
  // Kort-id med en uppladdning i flykten — spärrar dubbeldropp och visar spinner.
  const [imageBusyIds, setImageBusyIds] = useState<Set<string>>(new Set())
  // Kortet som just nu är drag-over. Ett id, inte ett index: listan kan
  // omordnas mellan render och drop.
  const [dragCardId, setDragCardId] = useState<string | null>(null)
  // Kortet ett Ctrl/Cmd+V ska landa på. I en ref, inte state: paste-lyssnaren
  // sitter på document och får inte bindas om vid varje hover.
  const pasteTargetRef = useRef<string | null>(null)

  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarSessions, setSidebarSessions] = useState<Session[]>([])
  const [sidebarLoading, setSidebarLoading] = useState(false)
  // ──────────────────────────────────────────────────────

  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone

  // Exportpanelen: fokus till nummerfältet om det är det valda läget,
  // annars till dialogen, så att Escape stänger direkt.
  useEffect(() => {
    if (!exportPanelOpen) return
    if (exportMode === 'custom') exportRangeRef.current?.focus()
    else exportDialogRef.current?.focus()
    // Bara när panelen öppnas — inte vid varje lägesbyte.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exportPanelOpen])

  // Auto-scroll AI messages to bottom
  useEffect(() => {
    aiMessagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [aiMessages, aiLoading])

  // Restore source text after sign-in redirect
  useEffect(() => {
    if (!isLoaded || !user) return
    const saved = sessionStorage.getItem('dimindo_source_text')
    if (saved) {
      setSourceText(saved)
      sessionStorage.removeItem('dimindo_source_text')
    }
  }, [user, isLoaded])

  // Handle return from Stripe Checkout
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (params.get('payment') === 'success') {
      window.history.replaceState({}, '', '/')
      setPaymentSuccess(true)
    }
  }, [])

  // Load a previous session from ?session_id= URL param (e.g. from /history)
  useEffect(() => {
    if (!isLoaded || !user) return
    const params = new URLSearchParams(window.location.search)
    const sid = params.get('session_id')
    if (!sid) return
    window.history.replaceState({}, '', '/')
    fetch(`${API}/api/cards/${sid}`, {
      headers: { 'x-user-id': user.id },
    })
      .then(r => r.json())
      .then(data => {
        const loaded = data.cards ?? []
        setCards(loaded)
        setImagesEnabled(data.images_enabled === true)
        // Pre-fill the deck name from the loaded session so the field reflects
        // the stored name (avoids an empty field overwriting it on blur).
        const storedDeck = loaded[0]?.deck ?? ''
        setDeckName(storedDeck === 'Huvudmeny' ? '' : storedDeck)
        setSessionId(sid)
        setState('review')
        fetch(`${API}/api/sessions/${sid}/source`, {
          headers: { 'x-user-id': user.id },
        })
          .then(r => r.json())
          .then(src => {
            setSourceMaterial(src.source_material ?? null)
            setSessionTitle(src.title ?? null)
          })
          .catch(() => {})
      })
      .catch(() => {})
  }, [user, isLoaded])

  // Fetch quota when user lands on or returns to upload view
  useEffect(() => {
    if (!user || !isLoaded) return
    if (state !== 'upload') return
    fetch(`${API}/api/quota?timezone=${encodeURIComponent(timezone)}`, {
      headers: { 'x-user-id': user.id },
    })
      .then(r => r.json())
      .then(data => setQuota(data))
      .catch(() => {})
  }, [user, isLoaded, state, timezone])

  // Fetch session history for sidebar (eager — no loading flash on open)
  useEffect(() => {
    if (!user || !isLoaded) return
    setSidebarLoading(true)
    fetch(`${API}/api/sessions`, {
      headers: { 'x-user-id': user.id },
    })
      .then(r => r.json())
      .then(data => setSidebarSessions(Array.isArray(data) ? data : (data.sessions ?? [])))
      .catch(() => {})
      .finally(() => setSidebarLoading(false))
  }, [user, isLoaded])

  // --- File Upload ---
  // uploadFile is the single upload path — the file picker and the drop zone
  // both go through it, so they share the endpoint and the error handling.
  // The backend answers a non-admin scanned PDF or image with a 403 whose
  // detail we surface verbatim rather than failing silently.
  async function uploadFile(file: File) {
    setError('')
    setIsUploading(true)
    try {
      const formData = new FormData()
      formData.append('file', file)
      const res = await fetch(`${API}/api/upload`, {
        method: 'POST',
        headers: authHeaders,
        body: formData,
      })
      const data = await res.json().catch(() => null)

      if (!res.ok) {
        setError(data?.detail || "We couldn't read that file. Try another one.")
        return
      }

      if (data?.mode === 'images') {
        // Sidorna finns bara server-side. Textarean töms så att det aldrig är
        // otydligt vilket material som faktiskt skickas till modellen.
        setAttachment({
          uploadId: data.upload_id,
          filename: data.filename ?? file.name,
          pageCount: data.page_count ?? 0,
          thumbnails: data.thumbnails ?? [],
        })
        setSourceText('')
      } else if (data?.text) {
        setAttachment(null)
        setSourceText(data.text)
      } else {
        setError("That file didn't contain any readable text.")
      }
    } catch {
      setError('Upload failed — check your connection and try again.')
    } finally {
      setIsUploading(false)
    }
  }

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    await uploadFile(file)
    e.target.value = '' // låt samma fil kunna väljas igen
  }

  // --- Drag and drop ---
  // dragDepth counts enter/leave pairs so that dragging across child elements
  // inside the zone doesn't flicker the highlight off.
  function handleDragEnter(e: React.DragEvent) {
    if (state !== 'upload') return
    e.preventDefault()
    dragDepth.current += 1
    setIsDragging(true)
  }

  function handleDragOver(e: React.DragEvent) {
    if (state !== 'upload') return
    e.preventDefault() // utan detta avfyras drop-eventet aldrig
  }

  function handleDragLeave(e: React.DragEvent) {
    e.preventDefault()
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setIsDragging(false)
  }

  async function handleDrop(e: React.DragEvent) {
    e.preventDefault()
    dragDepth.current = 0
    setIsDragging(false)
    if (state !== 'upload') return

    const file = e.dataTransfer.files?.[0]
    if (!file) return

    const name = file.name.toLowerCase()
    if (!ACCEPTED_EXTENSIONS.some(ext => name.endsWith(ext))) {
      setError(
        `${file.name} isn't a supported file type. Use .txt, .pdf, .jpg or .png.`
      )
      return
    }
    await uploadFile(file)
  }

  // --- Card Generation with SSE Streaming ---
  // handleGenerate runs the guards (auth, then the one-time multi-generation
  // education gate for Pro). runGeneration holds the actual streaming flow, so
  // the modal's "Confirm & Generate" can re-enter it directly without re-running
  // the guards.
  async function handleGenerate() {
    if (!sourceText.trim() && !attachment) return
    if (!user) {
      sessionStorage.setItem('dimindo_source_text', sourceText)
      openSignIn()
      return
    }

    // Glosläget är en egen pipeline hela vägen: egen endpoint, ingen kvot,
    // inget strömmande. Den delar inga av gaterna nedan.
    if (mode === 'glossary') {
      await runVocabularyGeneration()
      return
    }

    // One-time educational modal — first time a Pro user generates with text
    // over 3,000 words (i.e. an upload that costs 2 or 3 pool generations).
    // Once seen, the localStorage flag suppresses it for good, on any device
    // this browser keeps.
    if (quota?.plan === 'pro' && wordCount > 3000) {
      let seen = false
      try {
        seen = !!localStorage.getItem('dimindo_multi_gen_educated')
      } catch {
        seen = false
      }
      if (!seen) {
        setShowMultiGenModal(true)
        return
      }
    }

    await runGeneration()
  }

  // The actual generation flow. Entered from handleGenerate (gate cleared) or
  // from the modal's Confirm button.
  //
  // Not an SSE stream anymore. /api/generate kicks off the whole pipeline
  // (preprocess → generate → review → save) in a backend thread that keeps
  // running no matter what happens to this connection, and returns
  // immediately with a session_id. We poll a small status endpoint instead of
  // holding one long-lived connection open — a big generation used to die on
  // an infra-level connection timeout even though Claude had already
  // finished and the cost was already spent. Polling means a dropped request,
  // a flaky network, or even closing the tab never loses a finished
  // generation — it only loses this tab's ability to watch it finish.
  async function runGeneration() {
    setState('generating')
    setStreamCards([])
    setStreamDone(false)
    setIsReviewing(false)
    setQuotaExceeded(false)
    setError('')
    startTimer()

    const formData = new FormData()
    formData.append('source_material', attachment ? '' : sourceText)
    formData.append('upload_id', attachment?.uploadId ?? '')
    formData.append('language', language)
    formData.append('timezone', timezone)

    try {
      const res = await fetch(`${API}/api/generate`, {
        method: 'POST',
        headers: authHeaders,
        body: formData,
      })
      const started = await res.json()

      if (started.status === 'error' || !started.session_id) {
        stopTimer()
        if (started.message === 'quota_exceeded') {
          setQuotaExceeded(true)
          setQuotaExceededReason(
            started.reason === 'monthly_quota_exceeded'
              ? 'monthly_quota_exceeded'
              : 'lifetime_quota_exceeded'
          )
        } else {
          setError(started.message || 'Something went wrong. Make sure the backend is running.')
        }
        setState('upload')
        return
      }

      const currentSessionId = started.session_id
      setSessionId(currentSessionId)

      // Poll until the background pipeline reaches a terminal state. The
      // interval is deliberately not tight — this is a progress check, not a
      // live feed, and a generation realistically takes minutes either way.
      while (true) {
        await new Promise(resolve => setTimeout(resolve, 4000))

        let statusData: { status?: string; error_message?: string } | null = null
        try {
          const statusRes = await fetch(`${API}/api/generate/${currentSessionId}/status`, {
            headers: authHeaders,
          })
          statusData = await statusRes.json()
        } catch (err) {
          // One bad poll (network blip) doesn't mean the job failed — the
          // pipeline is running server-side regardless of this fetch. Just
          // try again on the next tick.
          console.error(err)
          continue
        }

        if (statusData?.status === 'reviewing') {
          setIsReviewing(true)
        } else if (statusData?.status === 'done') {
          stopTimer()
          const cardsRes = await fetch(`${API}/api/cards/${currentSessionId}`, {
            headers: authHeaders,
          })
          const cardsData = await cardsRes.json()
          setCards(cardsData.cards)
          setImagesEnabled(cardsData.images_enabled === true)
          // Fill streamCards before flipping streamDone, same reason as in
          // runVocabularyGeneration: otherwise the header briefly reads
          // "DONE — 0 CARDS GENERATED" before the real count lands.
          setStreamCards(cardsData.cards ?? [])
          setStreamDone(true)
          fetch(`${API}/api/sessions/${currentSessionId}/source`, {
            headers: authHeaders,
          })
            .then(r => r.json())
            .then(data => {
              setSourceMaterial(data.source_material ?? null)
              setSessionTitle(data.title ?? null)
            })
            .catch(() => {})
          setTimeout(() => setState('review'), 800)
          return
        } else if (statusData?.status === 'error') {
          stopTimer()
          setError(statusData.error_message || 'Something went wrong.')
          setState('upload')
          return
        }
        // 'processing' (or an unrecognized/missing status) → keep polling.
      }
    } catch (err) {
      stopTimer()
      setError('Something went wrong. Make sure the backend is running.')
      setState('upload')
      console.error(err)
    }
  }

  // --- Glossary generation ---
  // No SSE: the extraction returns a structured result in one piece, so there
  // is nothing to stream card by card. The generating view shows the timer and
  // then the review view opens with the finished set.
  async function runVocabularyGeneration() {
    setState('generating')
    setStreamCards([])
    setStreamDone(false)
    setIsReviewing(false)
    setQuotaExceeded(false)
    setSkippedRows([])
    setError('')
    startTimer()

    const formData = new FormData()
    formData.append('source_material', attachment ? '' : sourceText)
    formData.append('upload_id', attachment?.uploadId ?? '')
    formData.append('source_language', sourceLanguage)
    formData.append('target_language', targetLanguage)

    try {
      const res = await fetch(`${API}/api/generate-vocabulary`, {
        method: 'POST',
        headers: authHeaders,
        body: formData,
      })
      const data = await res.json().catch(() => null)
      stopTimer()

      if (!res.ok) {
        setError(data?.detail || "We couldn't read any word pairs from that material.")
        setState('upload')
        return
      }

      setSessionId(data.session_id)
      setSkippedRows(Array.isArray(data.skipped) ? data.skipped : [])

      const cardsRes = await fetch(`${API}/api/cards/${data.session_id}`, {
        headers: authHeaders,
      })
      const cardsData = await cardsRes.json()
      setCards(cardsData.cards)
      // Fyll strömvyn först, sätt sedan streamDone: annars visar rubriken
      // "DONE — 0 CARDS GENERATED" i ögonblicket innan korten kommer.
      setStreamCards(cardsData.cards ?? [])
      setStreamDone(true)
      setImagesEnabled(cardsData.images_enabled === true)
      // Källmaterialet i bildläge är en platshållartext, inte sidorna — samma
      // som i standardflödet. Chatten läser sidorna server-side via session_id.
      fetch(`${API}/api/sessions/${data.session_id}/source`, { headers: authHeaders })
        .then(r => r.json())
        .then(src => {
          setSourceMaterial(src.source_material ?? null)
          setSessionTitle(src.title ?? null)
        })
        .catch(() => {})
      setTimeout(() => setState('review'), 400)
    } catch {
      stopTimer()
      setError('Something went wrong. Make sure the backend is running.')
      setState('upload')
    }
  }

  // Multi-generation education modal — both buttons mark it as "seen" so it
  // never appears again, regardless of which one the user picks (per spec).
  function confirmMultiGen() {
    try {
      localStorage.setItem('dimindo_multi_gen_educated', '1')
    } catch {
      // storage unavailable (private mode, disabled) — proceed anyway
    }
    setShowMultiGenModal(false)
    runGeneration()
  }

  function dismissMultiGen() {
    try {
      localStorage.setItem('dimindo_multi_gen_educated', '1')
    } catch {
      // ignore — flag is best-effort
    }
    setShowMultiGenModal(false)
  }

  // --- AI Chat ---
  // Accepts an optional preset question (from the empty-state suggestions).
  // The `typeof preset === 'string'` guard means an accidental click event
  // passed as the argument falls back to the textarea value.
  async function handleAiSend(preset?: string) {
    const text = typeof preset === 'string' ? preset : aiInput
    if (!text.trim() || aiLoading) return
    const userMsg: AiMessage = { role: 'user', content: text.trim() }
    const newMessages = [...aiMessages, userMsg]
    setAiMessages(newMessages)
    setAiInput('')
    setAiLoading(true)
    try {
      const res = await fetch(`${API}/api/explain`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source_material: sourceMaterial,
          cards,
          messages: newMessages,
          // Bildläge: nyckeln till sidbilderna. Servern ägarkontrollerar den
          // och ignorerar den för textbaserade sessioner.
          session_id: sessionId,
        }),
      })
      const data = await res.json()
      setAiMessages(prev => [
        ...prev,
        { role: 'assistant', content: data.response ?? 'No response received.' },
      ])
    } catch {
      setAiMessages(prev => [
        ...prev,
        { role: 'assistant', content: 'Something went wrong. Please try again.' },
      ])
    } finally {
      setAiLoading(false)
    }
  }

  // --- Approve/Reject Cards ---
  async function toggleCard(index: number) {
    const updated = [...cards]
    updated[index].approved = !updated[index].approved
    setCards(updated)
    const card = updated[index]
    await fetch(`${API}/api/cards/${sessionId}/${card.id}/content`, {
      method: 'PATCH',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: card.approved }),
    })
  }

  function startEditing(index: number) {
    setEditingIndex(index)
    setEditText(cards[index].text)
    setEditExtra(cards[index].extra)
    setEditExample(cards[index].example ?? '')
  }

  async function saveEdit(index: number) {
    const card = cards[index]
    const isVocab = card.card_type === 'vocab'
    const updated = [...cards]
    updated[index].text = editText
    updated[index].extra = editExtra
    if (isVocab) updated[index].example = editExample
    setCards(updated)
    setEditingIndex(null)

    const res = await fetch(`${API}/api/cards/${sessionId}/${card.id}/content`, {
      method: 'PATCH',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: editText,
        extra: editExtra,
        // Bara för glosortkort: PATCH:en är partiell, så att utelämna nyckeln
        // lämnar kolumnen orörd för cloze och qa i stället för att nolla den.
        ...(isVocab ? { example: editExample } : {}),
      }),
    }).catch(() => null)
    const data = await res?.json().catch(() => null)
    applyExportStatus(card.id, data?.export_status)
  }

  function cancelEdit() {
    setEditingIndex(null)
  }

  // --- Card images ---
  // Dropp och klistra-in går båda hit: paste-handlern packar urklippets
  // bilddata som en File innan den anropar, så det finns en enda uppladdningsväg
  // precis som uploadFile() är den enda vägen för källmaterial.
  // Uppladdningen sker direkt, utan separat spara-steg — samma mönster som
  // redigeringens auto-save.
  async function uploadCardImage(cardId: string, file: File) {
    if (!sessionId || !imagesEnabled) return
    if (file.type && !ACCEPTED_IMAGE_TYPES.includes(file.type)) {
      setError('Image format not supported. Use PNG, JPG, GIF or WebP.')
      return
    }

    setError('')
    setImageBusyIds(prev => new Set(prev).add(cardId))
    try {
      const formData = new FormData()
      // Urklippsfiler saknar ofta namn — ge ett så att multipart-delen är
      // välformad. Backend bestämmer ändå ändelsen från content-type.
      formData.append('file', file, file.name || 'pasted-image.png')

      const res = await fetch(`${API}/api/cards/${sessionId}/${cardId}/images`, {
        method: 'POST',
        headers: authHeaders,
        body: formData,
      })
      const data = await res.json().catch(() => null)

      if (!res.ok) {
        setError(data?.detail || "We couldn't add that image. Try another one.")
        return
      }

      const { export_status, ...image } = data
      setCards(prev =>
        prev.map(c =>
          c.id === cardId
            ? { ...c, ...(export_status ?? {}), images: [...(c.images ?? []), image as CardImage] }
            : c
        )
      )
    } catch {
      setError("We couldn't add that image. Try again.")
    } finally {
      setImageBusyIds(prev => {
        const next = new Set(prev)
        next.delete(cardId)
        return next
      })
    }
  }

  // Flera filer i ett dropp laddas upp i tur och ordning så att position i
  // databasen följer den ordning användaren släppte dem i.
  async function uploadCardImages(cardId: string, files: File[]) {
    for (const file of files) {
      await uploadCardImage(cardId, file)
    }
  }

  async function deleteCardImage(cardId: string, imageId: string) {
    if (!sessionId || !imagesEnabled) return
    const res = await fetch(
      `${API}/api/cards/${sessionId}/${cardId}/images/${imageId}`,
      { method: 'DELETE', headers: authHeaders }
    )
    if (!res.ok) {
      setError("We couldn't remove that image. Try again.")
      return
    }
    const data = await res.json().catch(() => null)
    setCards(prev =>
      prev.map(c =>
        c.id === cardId
          ? {
              ...c,
              ...(data?.export_status ?? {}),
              images: (c.images ?? []).filter(img => img.id !== imageId),
            }
          : c
      )
    )
  }

  // Ctrl/Cmd+V på ett hovrat kort. Lyssnaren sitter på document eftersom ett
  // <div> inte tar emot paste-event utan att göras fokuserbart — hovern i
  // pasteTargetRef är det som avgör vilket kort bilden hamnar på.
  useEffect(() => {
    if (state !== 'review' || !imagesEnabled) return

    function onPaste(e: ClipboardEvent) {
      const cardId = pasteTargetRef.current
      if (!cardId) return

      // Klistra in i ett textfält är fortfarande att klistra in text.
      const target = e.target as HTMLElement | null
      if (target?.closest?.('input, textarea, [contenteditable="true"]')) return

      const item = Array.from(e.clipboardData?.items ?? []).find(
        it => it.kind === 'file' && it.type.startsWith('image/')
      )
      const file = item?.getAsFile()
      if (!file) return

      e.preventDefault()
      uploadCardImage(cardId, file)
    }

    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
    // uploadCardImage läses vid anrop, inte vid bindning — lyssnaren behöver
    // bara bindas om när vyn eller gaten ändras.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, imagesEnabled, sessionId])

  function startTimer() {
    setElapsedSeconds(0)
    timerRef.current = setInterval(() => {
      setElapsedSeconds(prev => prev + 1)
    }, 1000)
  }

  function stopTimer() {
    if (timerRef.current) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
  }

  // Apply the deck name to every card in the session. The value is persisted
  // through the existing content-PATCH (the backend accepts a `deck` field), so
  // the export contract stays untouched — export reads card.deck server-side.
  // An empty name writes '' to all cards, so export then carries no deck name
  // (no fallback, no blocking), exactly as specified.
  async function applyDeckName(name: string) {
    if (!sessionId || cards.length === 0) return
    // Bara kort vars kortlek faktiskt ändras skickas till servern. Förut gick
    // en förfrågan iväg för varje kort vid varje export — hundratals på en
    // gång — vilket kunde få exporten att hänga sig.
    const changed = cards.filter(c => (c.deck ?? '') !== name)
    if (changed.length === 0) return
    const updated = cards.map(c => ({ ...c, deck: name }))
    setCards(updated)
    await Promise.all(
      changed.map(card =>
        fetch(`${API}/api/cards/${sessionId}/${card.id}/content`, {
          method: 'PATCH',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: card.text, extra: card.extra, deck: name }),
        })
      )
    )
  }

  // Servern skickar tillbaka exportstatus efter varje ändring som påverkar
  // kortets fingeravtryck (text, bilder). Äldre backend skickar ingen —
  // då lämnas kortet orört.
  function applyExportStatus(cardId: string, status: ExportStatus | undefined) {
    if (!status) return
    setCards(prev => prev.map(c => (c.id === cardId ? { ...c, ...status } : c)))
  }

  // --- Export to .apkg ---
  function openExportPanel() {
    // An image upload is added to card_images only after its POST resolves
    // (put_card_image's Storage round-trip, then the DB commit). Exporting
    // while imageBusyIds is non-empty would query card_images before that
    // commit lands, silently producing a card with no image. Block instead
    // of racing it.
    if (imageBusyIds.size > 0) {
      setError('Wait for images to finish uploading before exporting.')
      return
    }
    // Förvalet är nya och ändrade kort; finns inga sådana går panelen direkt
    // till nummerfältet, eftersom det är det enda som återstår.
    setExportMode(cards.some(needsExport) ? 'pending' : 'custom')
    setExportPanelOpen(true)
  }

  function closeExportPanel() {
    if (exportBusy) return
    setExportPanelOpen(false)
  }

  async function handleExport(cardIds: string[]) {
    if (cardIds.length === 0 || exportBusy) return
    setExportBusy(true)
    setError('')
    try {
      // Persist the latest deck name first — covers the case where the field
      // still has focus and its onBlur write hasn't fired yet.
      await applyDeckName(deckName)
      const res = await fetch(`${API}/api/export/${sessionId}`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ card_ids: cardIds }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => null)
        setError(`Export failed (${res.status}). ${data?.detail ?? ''}`.trim())
        return
      }
      // Servern har byggt filen och ger oss en engångslänk. Nedladdningen
      // lämnas till webbläsaren själv i stället för att hämtas som en Blob:
      // en kortlek med bilder är lätt 10–20 MB, och att läsa in den i minnet
      // via fetch gör nedladdningen både onödigt tung och känslig för
      // avbrott — den kan inte återupptas och ger bara "Failed to fetch".
      // Svaret är en bilaga, så sidan ligger kvar: man fortsätter granska.
      const data = await res.json()
      window.location.href = `${API}${data.download_url}`

      const exported: Record<string, ExportStatus> = data.exported ?? {}
      setCards(prev => prev.map(c => (exported[c.id] ? { ...c, ...exported[c.id] } : c)))
      const count = Object.keys(exported).length || cardIds.length
      setExportNotice(
        `${count} card${count !== 1 ? 's' : ''} exported. Open the downloaded file to import ${count !== 1 ? 'them' : 'it'} into Anki.`
      )
      setExportRangeText('')
      setExportPanelOpen(false)
    } catch (e) {
      setError(`Export failed: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setExportBusy(false)
    }
  }

  // Stripe Checkout
  async function handleCheckout(productType: 'pro' | 'quick_refill') {
    if (sourceText.trim()) {
      sessionStorage.setItem('dimindo_source_text', sourceText)
    }
    const formData = new FormData()
    formData.append('product_type', productType)
    const res = await fetch(`${API}/api/stripe/create-checkout`, {
      method: 'POST',
      headers: authHeaders,
      body: formData,
    })
    const data = await res.json()
    if (data.url) {
      window.location.href = data.url
    }
  }

  // Reset to blank upload state — clears AI chat too
  function handleNewDeck() {
    setState('upload')
    setSourceText('')
    // Glosläget nollställs med resten: det ska aldrig hänga kvar mellan kortlekar.
    setMode('standard')
    setSkippedRows([])
    setAttachment(null)
    setCards([])
    setStreamCards([])
    setQuotaExceeded(false)
    setQuotaExceededReason(null)
    setSourceMaterial(null)
    setShowSource(false)
    setSessionTitle(null)
    setStudyFileSaved(false)
    setExportPanelOpen(false)
    setExportRangeText('')
    setExportNotice(null)
    setSessionId('')
    setDeckName('')
    setShowMultiGenModal(false)
    setAiOpen(false)
    setAiMessages([])
    setAiInput('')
    setAiLoading(false)
    setDragCardId(null)
    setImageBusyIds(new Set())
    pasteTargetRef.current = null
  }

  // ── Word count + quota-aware limit ─────────────────────
  const wordCount = sourceText.trim() === ''
    ? 0
    : sourceText.trim().split(/\s+/).filter(Boolean).length

  // Effective per-upload word ceiling, derived from the live quota:
  //   Free, no Quick Refill      → 2,000
  //   Free + Quick Refill        → 3,000  (QR allows 3,000 on any plan)
  //   Pro, monthly pool left     → 9,000
  //   Pro, pool empty + QR       → 3,000  (QR upload, capped at 3,000)
  //   Pro, pool empty + no QR    → 9,000  (nominal — the quota wall takes over)
  // Returns null while quota is still loading, so the counter degrades to a
  // neutral placeholder rather than flashing a wrong limit.
  function effectiveWordLimit(): number | null {
    if (!quota) return null
    if (quota.plan === 'admin') return 9000
    if (quota.plan === 'pro') {
      if (quota.monthly_remaining > 0) return 9000
      return quota.quick_refill_remaining > 0 ? 3000 : 9000
    }
    return quota.quick_refill_remaining > 0 ? 3000 : 2000
  }

  // Pro-only: monthly-pool generations an upload of this size consumes. QR
  // uploads always cost exactly 1 credit, but they are capped at 3,000 words,
  // so this never mis-reports in QR mode (≤3,000 → 1).
  function generationCost(words: number): 1 | 2 | 3 {
    if (words <= 3000) return 1
    if (words <= 6000) return 2
    return 3
  }

  const wordLimit = effectiveWordLimit()
  const wordLimitExceeded = !!user && wordLimit !== null && wordCount > wordLimit
  const wordLimitOver = wordLimit !== null ? wordCount - wordLimit : 0

  // P1b — idle "awaiting input" styling applies only when the textarea is
  // empty (not while generating, not when over the word limit).
  const generateIdle = state === 'upload' && sourceText.trim() === ''

  function wordCountColor(): string {
    if (wordLimit === null) return 'var(--muted)'
    const pct = wordCount / wordLimit
    if (pct > 1) return '#b04a2a'
    if (pct >= 0.9) return 'var(--gold)'
    return 'var(--muted)'
  }

  // Word counter — count / effective limit. Generation cost has moved to its
  // own line (generationCostDisplay), so this stays a pure "words" metric.
  // en-US locale forces comma grouping regardless of the browser locale, so it
  // always reads "1,847 / 2,000" in the English product.
  function wordCountDisplay(): string | null {
    if (!user || !quota || wordLimit === null || wordCount === 0) return null
    return `${wordCount.toLocaleString('en-US')} / ${wordLimit.toLocaleString('en-US')} words`
  }

  // Muted sub-line under the counter: when/that Quick Refill applies.
  function quotaSuffix(): string | null {
    if (!quota) return null
    if (quota.plan === 'free' && quota.lifetime_remaining > 0 && quota.quick_refill_remaining > 0) {
      return 'Quick Refill activates after 2,000'
    }
    if (
      quota.plan === 'pro' &&
      quota.monthly_remaining === 0 &&
      quota.quick_refill_remaining > 0
    ) {
      return 'Quick Refill active'
    }
    return null
  }

  // Pro-only real-time generation-cost line, shown above the word counter.
  function generationCostDisplay(): string | null {
    if (!quota || quota.plan !== 'pro' || wordCount === 0) return null
    const cost = generationCost(wordCount)
    if (cost === 1) return '1 generation'
    if (cost === 2) return '2 generations · longer text'
    return '3 generations · full analysis'
  }

  // Quota indicator helpers
  function formatResetDate(isoString: string): string {
    return new Date(isoString).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    })
  }

  function quotaIndicatorText(): string | null {
    if (!user || !quota) return null
    if (quota.plan === 'admin') return null
    const refill = quota.quick_refill_remaining
    const refillSuffix = `${refill} Quick Refill generation${refill !== 1 ? 's' : ''} remaining`

    if (quota.plan === 'free') {
      const base = `${quota.lifetime_remaining} free generation${quota.lifetime_remaining !== 1 ? 's' : ''} remaining`
      return refill > 0 ? `${base} · ${refillSuffix}` : base
    }

    // pro plan
    const resetLabel = `Resets ${formatResetDate(quota.monthly_reset_at)}`
    if (quota.monthly_remaining === 0) {
      const base = `No generations remaining · ${resetLabel}`
      return refill > 0 ? `${base} · ${refillSuffix}` : base
    }
    const base = `${quota.monthly_remaining} generation${quota.monthly_remaining !== 1 ? 's' : ''} remaining this month · ${resetLabel}`
    return refill > 0 ? `${base} · ${refillSuffix}` : base
  }

  const approvedCount = cards.filter(c => c.approved).length

  // ── Export i omgångar ──
  const pendingCards = cards.filter(needsExport)
  const pendingNewCount = pendingCards.filter(c => !c.exported_at).length
  const pendingChangedCount = pendingCards.length - pendingNewCount
  const exportedCount = cards.filter(c => c.exported_at).length
  const rangeParse = parseCardRanges(exportRangeText, cards.length)
  const rangeCards = rangeParse.numbers.map(n => cards[n - 1])
  const rangeApproved = rangeCards.filter(c => c.approved)
  const rangeRejectedCount = rangeCards.length - rangeApproved.length
  const rangeAlreadyExported = rangeApproved.filter(
    c => c.exported_at && !c.changed_since_export
  ).length
  const exportSelection =
    exportMode === 'pending' ? pendingCards : rangeParse.invalid.length > 0 ? [] : rangeApproved
  const exportButtonLabel =
    imageBusyIds.size > 0
      ? 'Uploading image…'
      // Fast text: knappen öppnar en panel där urvalet görs, så den ska inte
      // lova ett visst antal, eller en viss filtyp.
      : 'Export cards to Anki →'

  // AI-studiefilen: alla kort (även underkända, numrerade som på sidan) plus
  // källtexten, som en .md-fil att ladda upp till en AI-chatt. Rubriken
  // faller tillbaka på kortlekens namn om modellen inte gav någon.
  function handleDownloadStudyFile() {
    const storedDeck = cards[0]?.deck ?? ''
    const title =
      sessionTitle?.trim() ||
      deckName.trim() ||
      (storedDeck && storedDeck !== 'Huvudmeny' ? storedDeck : '') ||
      'Dimindo cards'
    const content = buildStudyFile({ title, cards, sourceMaterial })
    downloadTextFile(content, studyFileName(title))
    setStudyFileSaved(true)
    setTimeout(() => setStudyFileSaved(false), 2500)
  }

  // Free plan genuinely near the wall: 0-1 lifetime generations left AND no
  // Quick Refill credits to fall back on. Only then do we surface the proactive
  // upgrade link in the quota indicator. Never on Pro, never while QR credits
  // remain (the user still has generations via the QR pool), never at >= 2
  // lifetime generations left.
  const showPlansLink =
    !!quota &&
    quota.plan === 'free' &&
    quota.lifetime_remaining <= 1 &&
    quota.quick_refill_remaining === 0

  function formatDate(iso: string): string {
    const d = new Date(iso)
    const date = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
    const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    return `${date} at ${time}`
  }

  // --- Rendering ---
  return (
    <main className={[
      styles.root,
      sidebarOpen ? styles.rootSidebarOpen : '',
    ].filter(Boolean).join(' ')}>

      {/* ── Topbar (shared) ── */}
      <Navbar onLogoClick={state !== 'upload' ? handleNewDeck : undefined} />

      <div className={styles.content}>

        {/* ══════════════════════════════════
            STEP 1 — Upload / Generating
        ══════════════════════════════════ */}
        {(state === 'upload' || state === 'generating') && (
          <>
            {paymentSuccess && (
              <p className={styles.paymentSuccess}>
                ✓ Payment successful. Your plan has been updated.
              </p>
            )}

            {quotaExceeded && (
              <div className={styles.quotaError}>
                {quotaExceededReason === 'monthly_quota_exceeded' ? (
                  <>
                    <p className={styles.quotaErrorTitle}>
                      You&apos;ve used all generations for this month.
                    </p>
                    <p className={styles.quotaErrorSub}>
                      Buy a Quick Refill to continue.
                    </p>
                    <div className={styles.quotaErrorActions}>
                      <div className={styles.quotaOption}>
                        <button onClick={() => handleCheckout('quick_refill')} className={styles.btnPrimary}>
                          Buy a Quick Refill →
                        </button>
                        <p className={styles.quotaOptionDesc}>
                          One-time purchase · 5 generations · never expires
                        </p>
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <p className={styles.quotaErrorTitle}>
                      You&apos;ve used all 3 lifetime generations.
                    </p>
                    <p className={styles.quotaErrorSub}>
                      See your options on the pricing page.
                    </p>
                    <div className={styles.quotaErrorActions}>
                      <div className={styles.quotaOption}>
                        <Link href="/pricing" className={styles.btnPrimary}>
                          View plans →
                        </Link>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            <p className={styles.eyebrow}>New deck</p>

            {user && quota && state === 'upload' && quotaIndicatorText() && (
              <p className={styles.quotaIndicator}>
                {quotaIndicatorText()}
                {showPlansLink && (
                  <>
                    {' · '}
                    <Link href="/pricing" className={styles.quotaIndicatorLink}>
                      View plans →
                    </Link>
                  </>
                )}
              </p>
            )}

            <h1 className={styles.heading}>Upload your source material</h1>

            {/* Mode switch — Standard is selected on every page load. Glossary
                is a separate pipeline (different model, prompt and note type),
                so it changes what the whole view produces, not just a setting
                inside it. Hidden while generating: switching mid-run would
                misdescribe what is being made. */}
            {state === 'upload' && (
              <div className={styles.modeToggle} role="group" aria-label="Generation mode">
                <button
                  type="button"
                  onClick={() => setMode('standard')}
                  aria-pressed={mode === 'standard'}
                  className={[styles.modeBtn, mode === 'standard' ? styles.modeBtnActive : '']
                    .filter(Boolean)
                    .join(' ')}
                >
                  Standard
                </button>
                <button
                  type="button"
                  onClick={() => setMode('glossary')}
                  aria-pressed={mode === 'glossary'}
                  className={[styles.modeBtn, mode === 'glossary' ? styles.modeBtnActive : '']
                    .filter(Boolean)
                    .join(' ')}
                >
                  Glossary
                </button>
                <span className={styles.modeHint}>
                  {mode === 'glossary'
                    ? 'Word pairs become type-in-the-answer cards'
                    : 'Full cards from your source material'}
                </span>
              </div>
            )}

            {/* P3 — error banner anchored directly above the textarea that caused it */}
            {error && (
              <div className={styles.error}>
                <span className={styles.errorIcon}>⚠</span>
                <div className={styles.errorBody}>
                  <p className={styles.errorTitle}>Something went wrong</p>
                  <p className={styles.errorMsg}>{error}</p>
                </div>
                <button onClick={() => setError('')} className={styles.errorClose}>
                  ×
                </button>
              </div>
            )}

            <div
              className={[styles.dropzone, isDragging ? styles.dropzoneActive : '']
                .filter(Boolean)
                .join(' ')}
              onDragEnter={handleDragEnter}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
            >
              {attachment ? (
                <div className={styles.attachment}>
                  <div className={styles.attachmentHeader}>
                    <span className={styles.attachmentName}>
                      📄 {attachment.filename}
                    </span>
                    <span className={styles.attachmentMeta}>
                      {attachment.pageCount} page
                      {attachment.pageCount !== 1 ? 's' : ''}
                    </span>
                    <button
                      onClick={() => setAttachment(null)}
                      disabled={state === 'generating'}
                      className={styles.attachmentRemove}
                      aria-label="Remove attached file"
                    >
                      ×
                    </button>
                  </div>

                  {attachment.thumbnails.length > 0 && (
                    <div className={styles.thumbStrip}>
                      {attachment.thumbnails.map((src, i) => (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          key={i}
                          src={src}
                          alt={`Page ${i + 1}`}
                          className={styles.thumb}
                        />
                      ))}
                      {attachment.pageCount > attachment.thumbnails.length && (
                        <span className={styles.thumbMore}>
                          +{attachment.pageCount - attachment.thumbnails.length}
                        </span>
                      )}
                    </div>
                  )}

                  <p className={styles.attachmentNote}>
                    Pages are sent to the model as images — no text preview or
                    editing available.
                  </p>
                </div>
              ) : (
                <textarea
                  className={styles.textarea}
                  placeholder={
                    mode === 'glossary'
                      ? 'Paste a word list here — or drop a photo of a textbook table…'
                      : 'Paste your source material here — or drop a .txt, .pdf, or image file…'
                  }
                  value={sourceText}
                  onChange={e => setSourceText(e.target.value)}
                  disabled={state === 'generating' || isUploading}
                  autoFocus
                />
              )}
              {isDragging && (
                <div className={styles.dropOverlay}>Drop to upload</div>
              )}
            </div>

            {isUploading && (
              <p className={styles.uploadStatus}>Reading file…</p>
            )}

            {/* Counter stack — generation cost (Pro, top) · count/limit · QR
                suffix (bottom). While quota is still loading we show a neutral
                placeholder so a wrong limit never flashes in. */}
            {state === 'upload' && mode === 'standard' && user && wordCount > 0 && (
              <div className={styles.counterStack}>
                {generationCostDisplay() && (
                  <p className={styles.counterMeta}>{generationCostDisplay()}</p>
                )}
                {quota ? (
                  <>
                    <p
                      className={styles.wordCounter}
                      style={{ color: wordCountColor() }}
                    >
                      {wordCountDisplay()}
                    </p>
                    {quotaSuffix() && (
                      <p className={styles.counterMeta}>{quotaSuffix()}</p>
                    )}
                  </>
                ) : (
                  <p className={styles.counterPlaceholder}>— / — words</p>
                )}
              </div>
            )}

            {state === 'upload' && mode === 'standard' && (
              <div className={styles.settingsRow}>
                <label htmlFor="lang-select" className={styles.settingsLabel}>
                  Output language:
                </label>
                <select
                  id="lang-select"
                  className={styles.langSelect}
                  value={language}
                  onChange={e => setLanguage(e.target.value)}
                >
                  <option value="English">🇬🇧 English</option>
                  <option value="Swedish">🇸🇪 Swedish</option>
                  <option value="German">🇩🇪 German</option>
                  <option value="French">🇫🇷 French</option>
                  <option value="Spanish">🇪🇸 Spanish</option>
                </select>
              </div>
            )}

            {/* Glossary: the pair of languages replaces the output-language
                setting — cards are always source → target, one direction. */}
            {state === 'upload' && mode === 'glossary' && (
              <div className={styles.settingsRow}>
                <div className={styles.langPair}>
                  <div className={styles.langPairField}>
                    <label htmlFor="source-lang" className={styles.settingsLabel}>
                      Source language
                    </label>
                    <select
                      id="source-lang"
                      className={styles.langSelect}
                      value={sourceLanguage}
                      onChange={e => setSourceLanguage(e.target.value)}
                    >
                      {LANGUAGES.map(l => (
                        <option key={l} value={l}>{l}</option>
                      ))}
                    </select>
                  </div>
                  <span className={styles.langPairArrow} aria-hidden="true">→</span>
                  <div className={styles.langPairField}>
                    <label htmlFor="target-lang" className={styles.settingsLabel}>
                      Target language
                    </label>
                    <select
                      id="target-lang"
                      className={styles.langSelect}
                      value={targetLanguage}
                      onChange={e => setTargetLanguage(e.target.value)}
                    >
                      {LANGUAGES.map(l => (
                        <option key={l} value={l}>{l}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <p className={styles.counterMeta}>
                  You are shown the {sourceLanguage} word and type the{' '}
                  {targetLanguage} one.
                </p>
              </div>
            )}

            <div className={styles.buttonRow}>
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={state === 'generating' || isUploading}
                className={styles.btnSecondary}
              >
                {isUploading ? 'Reading file…' : 'Upload file (.txt / .pdf / image)'}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.pdf,.jpg,.jpeg,.png"
                className={styles.fileInput}
                onChange={handleFileUpload}
              />
              <button
                onClick={handleGenerate}
                disabled={
                  (!sourceText.trim() && !attachment) ||
                  state === 'generating' ||
                  isUploading ||
                  // Ordtaket hör till kvotsystemet, som glosläget inte rör.
                  (mode === 'standard' && !attachment && wordLimitExceeded) ||
                  (mode === 'glossary' && sourceLanguage === targetLanguage)
                }
                className={[styles.btnPrimary, generateIdle ? styles.btnPrimaryIdle : '']
                  .filter(Boolean)
                  .join(' ')}
              >
                {state === 'generating'
                  ? 'Generating…'
                  : mode === 'glossary'
                    ? 'Extract glossary →'
                    : 'Generate cards →'}
              </button>
            </div>

            {state === 'upload' && mode === 'glossary' && sourceLanguage === targetLanguage && (
              <p className={styles.limitNotice}>
                Pick two different languages to continue.
              </p>
            )}

            {/* P2 — explicit reason the Generate button is disabled when over the limit */}
            {state === 'upload' && mode === 'standard' && wordLimitExceeded && (
              <p className={styles.limitNotice}>
                {wordLimitOver.toLocaleString('en-US')} word
                {wordLimitOver !== 1 ? 's' : ''} over the limit — shorten your text to continue.
              </p>
            )}

            {state === 'generating' && (
              <div className={styles.processView}>
                <div className={styles.streamHeader}>
                  <p className={styles.streamLabel}>
                    <span className={streamDone ? styles.scanDotDone : styles.scanDot} />
                    {isReviewing
                      ? 'Reviewing cards…'
                      : streamDone
                        ? `DONE — ${streamCards.length} CARDS GENERATED`
                        : 'ANALYSING SOURCE MATERIAL…'}
                  </p>
                  <span className={styles.timer}>
                    {Math.floor(elapsedSeconds / 60)}:{String(elapsedSeconds % 60).padStart(2, '0')}
                  </span>
                </div>
                {!isReviewing && <div className={styles.streamCardsList}>
                  {streamCards.map((card, i) => {
                    const logg = loggDisplay(card.logg)
                    const showPanel = !!(card.text?.trim() || card.extra?.trim())
                    return (
                      <div key={card.id || i} className={styles.streamCard}>
                        {/* Card shell — same zone structure as the review cards,
                            with a number-only header (pencil/approve are review
                            interactions and would be inert mid-stream). */}
                        <div className={styles.card}>
                          <div className={styles.cardHeader}>
                            <span className={styles.cardNumber}>
                              {String(i + 1).padStart(2, '0')}
                            </span>
                          </div>

                          {showPanel && (
                            <div className={styles.cardPanel}>
                              <div className={styles.clozeZone}>
                                <p
                                  className={styles.cardTextContent}
                                  dangerouslySetInnerHTML={{
                                    __html: (card.text || '').replace(
                                      /\{\{c1::(.*?)\}\}/g,
                                      '<strong>$1</strong>'
                                    ),
                                  }}
                                />
                              </div>
                              {card.extra?.trim() && (
                                <div className={styles.extraZone}>
                                  <p className={styles.cardExtra}>{card.extra}</p>
                                </div>
                              )}
                            </div>
                          )}

                          {logg && <div className={styles.loggZone}>{logg}</div>}
                        </div>
                      </div>
                    )
                  })}
                </div>}
              </div>
            )}
          </>
        )}

        {/* ══════════════════════════════════
            STEP 2 — Review
        ══════════════════════════════════ */}
        {state === 'review' && (
          <>
            <button className={styles.reviewBack} onClick={handleNewDeck}>
              ← New deck
            </button>

            {/* Export failures land back here, so the banner has to exist in
                this view too — the upload-view copy never renders during
                review, which made a failed export look like a silent bounce
                back to the card list. */}
            {error && (
              <div className={styles.error}>
                <span className={styles.errorIcon}>⚠</span>
                <div className={styles.errorBody}>
                  <p className={styles.errorTitle}>Something went wrong</p>
                  <p className={styles.errorMsg}>{error}</p>
                </div>
                <button onClick={() => setError('')} className={styles.errorClose}>
                  ×
                </button>
              </div>
            )}

            <div className={styles.reviewHeader}>
              <div>
                <h2 className={styles.reviewTitle}>Review cards</h2>
                <p className={styles.reviewCount}>
                  {approvedCount} of {cards.length} cards approved
                  {exportedCount > 0 && ` · ${exportedCount} exported`}
                </p>
              </div>
              <button
                onClick={openExportPanel}
                disabled={approvedCount === 0 || imageBusyIds.size > 0}
                className={styles.exportBtn}
              >
                {exportButtonLabel}
              </button>
            </div>

            {/* Kvitto efter export. Sidan ligger kvar — exporten sker i
                omgångar, så man fortsätter oftast granska direkt efteråt. */}
            {exportNotice && (
              <div className={styles.exportNotice} role="status">
                <span className={styles.exportNoticeIcon} aria-hidden="true">✓</span>
                <p className={styles.exportNoticeText}>{exportNotice}</p>
                <button
                  onClick={() => setExportNotice(null)}
                  className={styles.exportNoticeClose}
                  aria-label="Dismiss"
                >
                  ×
                </button>
              </div>
            )}

            {/* Verktygsrad: källtexten till vänster, AI-studiefilen till
                höger. Ligger ovanför korten så att filen går att hämta direkt
                utan att scrolla igenom hela leken. */}
            <div className={styles.reviewTools}>
              {sourceMaterial ? (
                <button
                  className={styles.sourceToggle}
                  onClick={() => setShowSource(prev => !prev)}
                >
                  {showSource ? 'Hide source material ↑' : 'Show source material ↓'}
                </button>
              ) : (
                <span />
              )}
              <button
                className={styles.studyFileBtn}
                onClick={handleDownloadStudyFile}
                disabled={cards.length === 0}
                title="A text file with every card and the source material — upload it to ChatGPT, Claude or Gemini and study with the AI."
              >
                <DownloadIcon />
                {studyFileSaved ? 'Downloaded ✓' : 'Download for AI study (.md)'}
              </button>
            </div>

            {sourceMaterial && showSource && (
              <div className={styles.sourcePanel}>
                <p className={styles.sourceText}>{sourceMaterial}</p>
              </div>
            )}

            {/* Överhoppade rader. Ingen granskare kontrollerar glosorna mot
                källan, så det här är enda stället användaren får veta att
                materialet inte gick igenom helt. */}
            {skippedRows.length > 0 && (
              <div className={styles.skippedNotice}>
                <p className={styles.skippedTitle}>
                  {skippedRows.length} row{skippedRows.length !== 1 ? 's' : ''} skipped —
                  couldn&apos;t be read with confidence. Add {skippedRows.length !== 1 ? 'them' : 'it'} by hand if you need {skippedRows.length !== 1 ? 'them' : 'it'}.
                </p>
                <ul className={styles.skippedList}>
                  {skippedRows.map((row, i) => (
                    <li key={i}>{row}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className={styles.cardsList}>
              {cards.map((card, i) => {
                const logg = loggDisplay(card.logg)
                // Zone 1 stays visible whenever either field has content — so an
                // emptied cloze with surviving extra keeps both zones (the cloze
                // zone simply renders as an empty band). Hidden only when both
                // fields are empty.
                const showPanel = !!(card.text.trim() || card.extra.trim())
                const images = card.images ?? []
                const imageBusy = imageBusyIds.has(card.id)
                // Dropzon och paste finns bara när servern sagt att bilder är
                // påslagna. För alla andra planer är funktionen osynlig, inte
                // synlig-men-blockerad.
                const dropProps = imagesEnabled
                  ? {
                      onMouseEnter: () => { pasteTargetRef.current = card.id },
                      onMouseLeave: () => {
                        if (pasteTargetRef.current === card.id) pasteTargetRef.current = null
                      },
                      onDragOver: (e: React.DragEvent) => {
                        // Textdragg i redigeringsläget ska fortfarande gå till
                        // textarean — bara filer kapas.
                        if (!e.dataTransfer.types.includes('Files')) return
                        e.preventDefault()
                        setDragCardId(card.id)
                      },
                      onDragLeave: (e: React.DragEvent) => {
                        if (e.currentTarget.contains(e.relatedTarget as Node)) return
                        setDragCardId(prev => (prev === card.id ? null : prev))
                      },
                      onDrop: (e: React.DragEvent) => {
                        if (!e.dataTransfer.types.includes('Files')) return
                        e.preventDefault()
                        setDragCardId(null)
                        const files = Array.from(e.dataTransfer.files)
                        if (files.length) uploadCardImages(card.id, files)
                      },
                    }
                  : {}
                return (
                  <div
                    key={i}
                    className={[
                      styles.card,
                      !card.approved ? styles.cardRejected : '',
                      imagesEnabled ? styles.cardDroppable : '',
                      dragCardId === card.id ? styles.cardDropActive : '',
                    ].filter(Boolean).join(' ')}
                    {...dropProps}
                  >
                    {editingIndex === i ? (
                      <div className={styles.editForm}>
                        <div className={styles.fieldGroup}>
                          <label className={styles.fieldLabel}>
                            {card.card_type === 'vocab'
                              ? 'Prompt'
                              : card.card_type === 'qa'
                                ? 'Question'
                                : 'Cloze text'}
                          </label>
                          <textarea
                            className={styles.fieldTextarea}
                            rows={3}
                            ref={autoResize}
                            value={editText}
                            onChange={e => { setEditText(e.target.value); autoResize(e.target) }}
                            autoFocus
                          />
                        </div>
                        <div className={styles.fieldGroup}>
                          <label className={styles.fieldLabel}>
                            {card.card_type === 'vocab'
                              ? 'Answer — typed exactly as written'
                              : card.card_type === 'qa'
                                ? 'Answer'
                                : 'Back extra'}
                          </label>
                          <textarea
                            className={styles.fieldTextarea}
                            rows={2}
                            ref={autoResize}
                            value={editExtra}
                            onChange={e => { setEditExtra(e.target.value); autoResize(e.target) }}
                          />
                        </div>
                        {card.card_type === 'vocab' && (
                          <div className={styles.fieldGroup}>
                            <label className={styles.fieldLabel}>
                              Example sentence
                            </label>
                            <textarea
                              className={styles.fieldTextarea}
                              rows={2}
                              ref={autoResize}
                              value={editExample}
                              onChange={e => { setEditExample(e.target.value); autoResize(e.target) }}
                            />
                          </div>
                        )}
                        <div className={styles.editActions}>
                          <button onClick={cancelEdit} className={styles.btnSmallGhost}>
                            Cancel
                          </button>
                          <button onClick={() => saveEdit(i)} className={styles.btnSmallDark}>
                            Save
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        {/* Header strip — always visible: number, persistent
                            edit pencil, approve toggle (Fork 2b, right-aligned). */}
                        <div className={styles.cardHeader}>
                          <span className={styles.cardNumber}>
                            {String(i + 1).padStart(2, '0')}
                          </span>
                          <button
                            className={styles.cardEditBtn}
                            onClick={() => startEditing(i)}
                            aria-label="Edit card"
                          >
                            <PencilIcon />
                          </button>
                          {card.exported_at && (
                            card.changed_since_export ? (
                              <span
                                className={`${styles.exportBadge} ${styles.exportBadgeChanged}`}
                                title={`Edited after it was exported on ${formatExportDate(card.exported_at)}. Export it again to update it in Anki.`}
                              >
                                Changed since export
                              </span>
                            ) : (
                              <span
                                className={styles.exportBadge}
                                title="Already in the exported .apkg. Exporting it again updates it in Anki — no duplicate."
                              >
                                Exported {formatExportDate(card.exported_at)}
                              </span>
                            )
                          )}
                          <button
                            onClick={() => toggleCard(i)}
                            className={`${styles.approveBtn}${card.approved ? ` ${styles.approveBtnOn}` : ''}`}
                            aria-label={card.approved ? 'Approved, click to reject' : 'Rejected, click to approve'}
                          >
                            {card.approved ? '✓' : ''}
                          </button>
                        </div>

                        {card.card_type === 'vocab' ? (
                          /* Glossary — same two-box shape as Q&A. The prompt
                             already carries its own "(Fr, mask.)" prefix, so it
                             renders bare; the answer is labelled because it is
                             what the student types character by character. */
                          showPanel && (
                            <div
                              className={`${styles.qaPanel} ${styles.cardPanelEditable}`}
                              onClick={() => startEditing(i)}
                            >
                              <div className={styles.qaQuestion}>
                                <p className={styles.cardTextContent}>{card.text}</p>
                              </div>
                              <div className={styles.qaAnswer}>
                                <p className={styles.cardTextContent}>
                                  <span className={styles.qaPrefix}>Type ·</span> {card.extra}
                                </p>
                              </div>
                              {card.example?.trim() && (
                                <div className={styles.vocabExample}>
                                  <p className={styles.vocabExampleText}>{card.example}</p>
                                </div>
                              )}
                            </div>
                          )
                        ) : card.card_type === 'qa' ? (
                          /* Q&A — two separate white boxes (question / answer)
                             split by a 2px beige gap. Clickable-to-edit like the
                             cloze panel. */
                          showPanel && (
                            <div
                              className={`${styles.qaPanel} ${styles.cardPanelEditable}`}
                              onClick={() => startEditing(i)}
                            >
                              <div className={styles.qaQuestion}>
                                <p className={styles.cardTextContent}>
                                  <span className={styles.qaPrefix}>Q ·</span> {card.text}
                                </p>
                              </div>
                              <div className={styles.qaAnswer}>
                                <p className={styles.cardTextContent}>
                                  <span className={styles.qaPrefix}>A ·</span> {card.extra}
                                </p>
                              </div>
                            </div>
                          )
                        ) : (
                          /* Zone 1 + Zone 2 — shared white panel, hairline between */
                          showPanel && (
                            <div
                              className={`${styles.cardPanel} ${styles.cardPanelEditable}`}
                              onClick={() => startEditing(i)}
                            >
                              <div className={styles.clozeZone}>
                                <p
                                  className={styles.cardTextContent}
                                  dangerouslySetInnerHTML={{
                                    __html: (card.text || '').replace(
                                      /\{\{c1::(.*?)\}\}/g,
                                      '<strong>$1</strong>'
                                    ),
                                  }}
                                />
                              </div>
                              {card.extra.trim() && (
                                <div className={styles.extraZone}>
                                  <p className={styles.cardExtra}>{card.extra}</p>
                                </div>
                              )}
                            </div>
                          )
                        )}

                        {/* Zone 3 — log: separate block, never editable */}
                        {logg && <div className={styles.loggZone}>{logg}</div>}
                      </>
                    )}

                    {/* Zone 4 — bilder. Ligger utanför edit/display-grenen så
                        miniatyrerna står kvar medan kortets text redigeras.
                        Renderas överhuvudtaget inte utan gaten. */}
                    {imagesEnabled && (
                      <>
                        {images.length > 0 && (
                          <div className={styles.cardImages}>
                            {images.map(img => (
                              <div key={img.id} className={styles.cardImageThumb}>
                                {img.url ? (
                                  // eslint-disable-next-line @next/next/no-img-element
                                  <img
                                    src={img.url}
                                    alt=""
                                    className={styles.cardImage}
                                  />
                                ) : (
                                  <span className={styles.cardImageMissing}>?</span>
                                )}
                                <button
                                  type="button"
                                  className={styles.cardImageRemove}
                                  onClick={() => deleteCardImage(card.id, img.id)}
                                  aria-label="Remove image"
                                >
                                  ×
                                </button>
                              </div>
                            ))}
                          </div>
                        )}

                        <div className={styles.cardDropHint}>
                          {imageBusy
                            ? 'Adding image…'
                            : dragCardId === card.id
                              ? 'Drop to add image'
                              : 'Drop or paste an image'}
                        </div>
                      </>
                    )}
                  </div>
                )
              })}
            </div>

            <div className={styles.exportActions}>
              <div className={styles.deckField}>
                <label htmlFor="deck-name" className={styles.deckFieldLabel}>
                  Anki deck name
                </label>
                <textarea
                  id="deck-name"
                  className={styles.deckInput}
                  rows={1}
                  ref={autoResize}
                  value={deckName}
                  onChange={e => {
                    // A deck name is logically one line — strip any newlines
                    // (e.g. from a paste) so the field can wrap visually but
                    // never carry a literal line break.
                    const cleaned = e.target.value.replace(/[\r\n]+/g, '')
                    setDeckName(cleaned)
                    autoResize(e.target)
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter') e.preventDefault()
                  }}
                  onBlur={() => applyDeckName(deckName)}
                  placeholder="e.g. History — World War II"
                />
              </div>
              <button
                onClick={openExportPanel}
                disabled={approvedCount === 0 || imageBusyIds.size > 0}
                className={styles.exportBtn}
              >
                {exportButtonLabel}
              </button>
            </div>

            {/* ── AI Float Button ── */}
            {!aiOpen && (
              <button
                className={styles.aiFloatBtn}
                onClick={() => setAiOpen(true)}
                aria-label="Open Study Assistant"
              >
                AI
              </button>
            )}

            {/* ── AI Chat Panel ── */}
            {aiOpen && (
              <div className={styles.aiPanel}>
                <div className={styles.aiPanelHeader}>
                  <span className={styles.aiPanelTitle}>Study Assistant</span>
                  <button
                    className={styles.aiPanelClose}
                    onClick={() => setAiOpen(false)}
                    aria-label="Close Study Assistant"
                  >
                    ×
                  </button>
                </div>

                <div className={styles.aiMessages}>
                  {aiMessages.length === 0 && !aiLoading && (
                    <div className={styles.aiEmpty}>
                      <p className={styles.aiEmptyState}>
                        Ask about any card or concept in your source material.
                      </p>
                      <div className={styles.aiSuggestions}>
                        {/* Preset questions in the output language chosen at
                            generation time. Falls back to English for historical
                            sessions (?session_id=), where `language` is its
                            default 'English' because the output language is not
                            persisted in the DB. */}
                        {(AI_SUGGESTIONS[language] ?? AI_SUGGESTIONS.English).map(q => (
                          <button
                            key={q}
                            className={styles.aiSuggestion}
                            onClick={() => handleAiSend(q)}
                          >
                            {q}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {aiMessages.map((msg, i) => (
                    <div
                      key={i}
                      className={msg.role === 'user' ? styles.aiMsgUser : styles.aiMsgAssistant}
                    >
                      {msg.role === 'user' ? (
                        <p className={styles.aiMsgContentUser}>{msg.content}</p>
                      ) : (
                        <div className={styles.aiMsgContentAssistant}>
                          <ReactMarkdown>{msg.content}</ReactMarkdown>
                        </div>
                      )}
                    </div>
                  ))}
                  {aiLoading && (
                    <div className={styles.aiMsgAssistant}>
                      <p className={styles.aiMsgContentLoading}>···</p>
                    </div>
                  )}
                  <div ref={aiMessagesEndRef} />
                </div>

                <div className={styles.aiInputArea}>
                  <textarea
                    className={styles.aiTextarea}
                    value={aiInput}
                    onChange={e => setAiInput(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        handleAiSend()
                      }
                    }}
                    placeholder="Ask a question…"
                    rows={2}
                    disabled={aiLoading}
                  />
                  <button
                    onClick={() => handleAiSend()}
                    disabled={!aiInput.trim() || aiLoading}
                    className={styles.aiSendBtn}
                  >
                    Send
                  </button>
                </div>
              </div>
            )}
          </>
        )}

      </div>

      {/* ══════════════════════════════════
          Export panel — export i omgångar
          Förval: nya och ändrade kort. Alternativ: kortnummer och intervall,
          samma nummer som på sidan. Underkända kort följer aldrig med.
      ══════════════════════════════════ */}
      {exportPanelOpen && (
        <div
          className={styles.modalOverlay}
          role="presentation"
          onMouseDown={e => {
            if (e.target === e.currentTarget) closeExportPanel()
          }}
        >
          <div
            ref={exportDialogRef}
            tabIndex={-1}
            className={`${styles.modal} ${styles.exportModal}`}
            role="dialog"
            aria-modal="true"
            aria-labelledby="export-title"
            onKeyDown={e => {
              if (e.key === 'Escape') closeExportPanel()
            }}
          >
            <h2 id="export-title" className={styles.modalTitle}>
              Export to Anki
            </h2>
            <p className={styles.exportLead}>
              {exportedCount > 0
                ? `${exportedCount} of ${cards.length} cards are already exported. Exporting a card again updates it in Anki — it never creates a duplicate.`
                : 'Export everything now, or a few sections at a time as you finish reviewing them.'}
            </p>

            <div className={styles.exportOptions} role="radiogroup" aria-label="Cards to export">
              <button
                type="button"
                role="radio"
                aria-checked={exportMode === 'pending'}
                disabled={pendingCards.length === 0}
                onClick={() => setExportMode('pending')}
                className={[
                  styles.exportOption,
                  exportMode === 'pending' ? styles.exportOptionActive : '',
                ].filter(Boolean).join(' ')}
              >
                <span className={styles.exportRadio} aria-hidden="true" />
                <span className={styles.exportOptionBody}>
                  <span className={styles.exportOptionTitle}>
                    {exportedCount === 0 ? 'All approved cards' : 'New and changed cards'}
                  </span>
                  <span className={styles.exportOptionMeta}>
                    {pendingCards.length === 0
                      ? 'Everything approved is already in Anki'
                      : exportedCount === 0
                        ? 'Everything you have approved'
                        : [
                            pendingNewCount > 0 && `${pendingNewCount} not yet exported`,
                            pendingChangedCount > 0 && `${pendingChangedCount} changed since export`,
                          ].filter(Boolean).join(' · ')}
                  </span>
                </span>
                <span className={styles.exportOptionCount}>{pendingCards.length}</span>
              </button>

              <div
                role="radio"
                aria-checked={exportMode === 'custom'}
                tabIndex={0}
                onClick={() => {
                  setExportMode('custom')
                  exportRangeRef.current?.focus()
                }}
                onKeyDown={e => {
                  if (e.target !== e.currentTarget) return
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setExportMode('custom')
                    exportRangeRef.current?.focus()
                  }
                }}
                className={[
                  styles.exportOption,
                  exportMode === 'custom' ? styles.exportOptionActive : '',
                ].filter(Boolean).join(' ')}
              >
                <span className={styles.exportRadio} aria-hidden="true" />
                <span className={styles.exportOptionBody}>
                  <span className={styles.exportOptionTitle}>Choose cards</span>
                  <input
                    ref={exportRangeRef}
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label="Card numbers, for example 14–27, 1–13"
                    className={styles.exportRangeInput}
                    value={exportRangeText}
                    placeholder="e.g. 14–27, 1–13"
                    onFocus={() => setExportMode('custom')}
                    onChange={e => setExportRangeText(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && exportSelection.length > 0) {
                        e.preventDefault()
                        handleExport(exportSelection.map(c => c.id))
                      }
                    }}
                  />
                  {rangeParse.invalid.length > 0 ? (
                    <span className={styles.exportRangeError}>
                      Couldn&apos;t read {rangeParse.invalid.join(', ')} — cards are numbered 1–{cards.length}.
                    </span>
                  ) : exportRangeText.trim() === '' ? (
                    <span className={styles.exportOptionMeta}>
                      Numbers 1–{cards.length} and ranges, as shown on each card.
                    </span>
                  ) : (
                    <span className={styles.exportOptionMeta}>
                      {rangeApproved.length} card{rangeApproved.length !== 1 ? 's' : ''} selected
                      {rangeRejectedCount > 0 && ` · ${rangeRejectedCount} rejected skipped`}
                      {rangeAlreadyExported > 0 && ` · ${rangeAlreadyExported} already exported`}
                    </span>
                  )}
                </span>
                <span className={styles.exportOptionCount}>
                  {exportRangeText.trim() && rangeParse.invalid.length === 0 ? rangeApproved.length : '–'}
                </span>
              </div>
            </div>

            {deckName.trim() && (
              <p className={styles.exportDeckLine}>
                Deck <span className={styles.exportDeckName}>{deckName.trim()}</span>
              </p>
            )}

            <div className={styles.modalActions}>
              <button
                onClick={closeExportPanel}
                disabled={exportBusy}
                className={styles.modalBtnGhost}
              >
                Cancel
              </button>
              <button
                onClick={() => handleExport(exportSelection.map(c => c.id))}
                disabled={exportSelection.length === 0 || exportBusy}
                className={`${styles.modalBtnSolid} ${styles.exportConfirmBtn}`}
              >
                {exportBusy
                  ? 'Building file…'
                  : exportSelection.length > 0
                    ? `Export ${exportSelection.length} card${exportSelection.length !== 1 ? 's' : ''} →`
                    : 'Export →'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════
          Multi-generation education modal (Pro · >3,000 words · once)
      ══════════════════════════════════ */}
      {showMultiGenModal && quota?.plan === 'pro' && (
        <div className={styles.modalOverlay} role="presentation">
          <div
            className={styles.modal}
            role="dialog"
            aria-modal="true"
            aria-labelledby="multigen-title"
          >
            <h2 id="multigen-title" className={styles.modalTitle}>
              Advanced analysis
            </h2>
            <p className={styles.modalBody}>
              Your text is {wordCount.toLocaleString('en-US')} words. To thoroughly
              analyze all your material and generate high-quality flashcards, this
              will use {generationCost(wordCount)} of your monthly generations. You
              have {quota.monthly_remaining} generation
              {quota.monthly_remaining !== 1 ? 's' : ''} remaining this period.
            </p>
            <div className={styles.modalActions}>
              <button onClick={dismissMultiGen} className={styles.modalBtnGhost}>
                Shorten text
              </button>
              <button onClick={confirmMultiGen} className={styles.modalBtnSolid}>
                Confirm &amp; Generate →
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Sidebar Drawer ── */}
      {user && (
        <>
          <aside className={`${styles.sidebar}${sidebarOpen ? ` ${styles.sidebarOpen}` : ''}`}>
            <div className={styles.sidebarHeader}>
              <span className={styles.sidebarTitle}>Recents</span>
              <button
                className={styles.sidebarIconBtn}
                onClick={() => setSidebarOpen(false)}
                aria-label="Close sidebar"
              >
                <SidebarIcon />
              </button>
            </div>
            <div className={styles.sidebarList}>
              {sidebarLoading && (
                <p className={styles.sidebarEmpty}>Loading…</p>
              )}
              {!sidebarLoading && sidebarSessions.length === 0 && (
                <p className={styles.sidebarEmpty}>No sessions yet.</p>
              )}
              {sidebarSessions.map(session => (
                <a
                  key={session.session_id}
                  href={`/?session_id=${session.session_id}`}
                  className={styles.sidebarItem}
                >
                  <p className={styles.sidebarItemTitle}>
                    {session.title || 'Untitled session'}
                  </p>
                  <p className={styles.sidebarItemMeta}>
                    {formatDate(session.created_at)} · {session.card_count} card{session.card_count !== 1 ? 's' : ''}
                  </p>
                </a>
              ))}
            </div>
          </aside>

          {!sidebarOpen && (
            <button
              className={styles.sidebarToggle}
              onClick={() => setSidebarOpen(true)}
              aria-label="Open recent sessions"
              data-tooltip="Recent sessions"
            >
              <SidebarIcon />
            </button>
          )}
        </>
      )}

    </main>
  )
}