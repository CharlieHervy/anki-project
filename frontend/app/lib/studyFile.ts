// AI-studiefilen: en Markdown-fil med alla kort i en session, gjord för att
// laddas upp till en AI-chatt (ChatGPT, Claude, Gemini …) som sedan används som
// lärare. Det är inte en Anki-export — läsaren är en språkmodell, så allt som
// spelar roll är att formatet är entydigt: numrerade kort, tydliga fältnamn och
// cloze-markeringarna {{c1::…}} orörda.
//
// Byggs helt i webbläsaren av det som redan finns i granskningsvyn, så filen
// speglar exakt vad användaren ser — även osparade godkänn/underkänn-val.

export type StudyFileCard = {
  text: string
  extra: string
  example?: string
  logg?: string
  card_type: 'cloze' | 'qa' | 'vocab'
  images?: unknown[]
}

// Källan i bildläge sparas som en platshållare, inte som text — se
// resolve_source() i backend/main.py.
const IMAGE_SOURCE_PREFIX = '[Image-based source:'

const FIELD_LABELS: Record<StudyFileCard['card_type'], { type: string; front: string; back: string }> = {
  cloze: { type: 'Cloze', front: 'Front', back: 'Back extra' },
  qa: { type: 'Question & answer', front: 'Front (question)', back: 'Back (answer)' },
  vocab: { type: 'Vocabulary', front: 'Front (prompt)', back: 'Back (answer, typed exactly)' },
}

function field(label: string, value: string): string {
  return `**${label}:**\n${value.trim()}\n`
}

function renderCard(card: StudyFileCard, number: number): string {
  const labels = FIELD_LABELS[card.card_type] ?? FIELD_LABELS.cloze
  const parts: string[] = [`### Card ${number} · ${labels.type}\n`]

  parts.push(field(labels.front, card.text.trim() || '(empty)'))
  if (card.extra.trim()) parts.push(field(labels.back, card.extra))
  if (card.example?.trim()) parts.push(field('Example sentence', card.example))
  // Loggen är alltid "EXTERNAL: …" eller "CORRECTED: …" — prefixet behålls,
  // det är just det AI:n behöver för att veta vad noten betyder.
  if (card.logg?.trim()) parts.push(field('Dimindo note', card.logg))

  const imageCount = card.images?.length ?? 0
  if (imageCount > 0) {
    parts.push(`*(${imageCount} image${imageCount !== 1 ? 's' : ''} attached in Dimindo — not included in this file)*\n`)
  }
  return parts.join('\n')
}

export function buildStudyFile(opts: {
  title: string
  cards: StudyFileCard[]
  sourceMaterial: string | null
}): string {
  const { title, cards, sourceMaterial } = opts
  const types = new Set(cards.map(c => c.card_type))
  const date = new Date().toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  })
  const source = sourceMaterial?.trim() ?? ''
  const sourceIsImages = source.startsWith(IMAGE_SOURCE_PREFIX)
  const hasSourceText = source !== '' && !sourceIsImages

  const out: string[] = []
  out.push(`# ${title}\n`)
  out.push(`Flashcards generated with Dimindo · ${cards.length} card${cards.length !== 1 ? 's' : ''} · exported ${date}\n`)

  // Formatförklaringen — bara de korttyper som faktiskt finns i filen, så att
  // AI:n inte läser om fält som aldrig dyker upp.
  out.push('## How to read this file\n')
  out.push(
    'This file contains a student\'s flashcards' +
      (hasSourceText ? ' and, at the end, the source material they were made from' : '') +
      '. It is meant to give an AI full access to the material so it can help the student study it.\n',
  )
  const notes: string[] = [
    '- Cards are numbered in the same order the student sees them, so the student may refer to them as "card 12".',
  ]
  if (types.has('cloze')) {
    notes.push(
      '- **Cloze cards:** the **Front** is a statement where the part the student must recall is marked like `{{c1::this}}`. When studying, that part is hidden. **Back extra** is extra context shown after the answer.',
    )
  }
  if (types.has('qa')) {
    notes.push('- **Question & answer cards:** the **Front** is a question and the **Back** is its answer.')
  }
  if (types.has('vocab')) {
    notes.push(
      '- **Vocabulary cards:** the **Front** is a word or phrase (prefixed with a language label such as "(Fr)"), and the **Back** is the translation the student must type exactly. Some cards have an **Example sentence**.',
    )
  }
  if (cards.some(c => c.logg?.trim())) {
    notes.push(
      '- **Dimindo note:** `EXTERNAL` means the card adds a fact that is not in the source material. `CORRECTED` means the source material contained an error that the card corrects.',
    )
  }
  out.push(notes.join('\n') + '\n')

  out.push('---\n')
  out.push('## Cards\n')
  cards.forEach((card, i) => out.push(renderCard(card, i + 1)))

  if (hasSourceText) {
    out.push('---\n')
    out.push('## Source material\n')
    out.push('The original text the cards were made from, unchanged, until the end of the file.\n')
    out.push(source + '\n')
  } else if (sourceIsImages) {
    out.push('---\n')
    out.push('## Source material\n')
    out.push('The source material was uploaded as images and is not included in this file.\n')
  }

  return out.join('\n')
}

// Filnamn av rubriken. Tecken som inte får finnas i filnamn på Windows/macOS
// tas bort; å, ä, ö och mellanslag får stå kvar.
export function studyFileName(title: string): string {
  const safe = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return `${safe || 'Dimindo cards'} – AI study.md`
}

export function downloadTextFile(content: string, filename: string) {
  // Filen är liten (ren text), så den kan byggas i minnet och sparas direkt —
  // till skillnad från .apkg-exporten som går via en serverlänk.
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
