// A command as the shell runs it, for rules with skipText: what is only written down (quoted text,
// here-documents, comments) is taken out, and what a shell is handed to run stands on lines of its own.
// It reads text, so a command held in a variable or run by another language is not seen.

// Programs that run their quoted arguments, or their input, as commands.
const RUNNERS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'eval', 'ssh', 'su', 'trap', 'watch', 'flock', 'script', 'parallel',
  'tmux', 'screen', 'source', '$SHELL', '${SHELL}', '$BASH', '${BASH}',
])

// One stretch of the command and what stands there when its pipeline has a runner, and when it has none.
type Change = { start: number; end: number; pipeline: number; run: string | null; data: string | null }

type HereDoc = { delimiter: string; isLiteral: boolean; stripsTabs: boolean; pipeline: number }

class Unreadable extends Error {}

function read(command: string): string {
  const changes: Change[] = []
  const running = new Set<number>()
  const hereDocs: HereDoc[] = []
  let pipelines = 0

  const written = (start: number, end: number, pipeline: number, data: string): void => {
    if (end > start) changes.push({ start, end, pipeline, run: null, data })
  }
  // A quote or backtick: a line break around what a shell runs.
  const edge = (at: number, pipeline: number, always: boolean): void => {
    changes.push({ start: at, end: at + 1, pipeline, run: '\n', data: always ? '\n' : null })
  }

  // Past the `))` that closes arithmetic opened at `from`.
  const arithmetic = (from: number): number => {
    let depth = 0
    for (let i = from; i < command.length; i++) {
      if (command[i] === '(') depth++
      else if (command[i] === ')' && --depth === 0) return i + 1
    }
    throw new Unreadable()
  }

  // Text in double quotes or in a here-document, which still runs its substitutions.
  const literal = (from: number, to: number, closer: '"' | null, pipeline: number, data: string): number => {
    let start = from
    let i = from
    while (i < to) {
      const c = command[i]!
      if (c === closer) break
      if (c === '\\') {
        i += 2
      } else if (command.startsWith('$((', i)) {
        i = arithmetic(i + 1)
      } else if (command.startsWith('$(', i)) {
        written(start, i, pipeline, data)
        start = i = commands(i + 2, ')')
      } else if (c === '`') {
        written(start, i, pipeline, data)
        edge(i, pipeline, true)
        start = i = commands(i + 1, '`')
      } else {
        i++
      }
    }
    if (closer !== null && command[i] !== closer) throw new Unreadable()
    written(start, i, pipeline, data)
    return i
  }

  // The bodies of the here-documents that the line ending before `from` opened.
  const bodies = (from: number): number => {
    let at = from
    for (const { delimiter, isLiteral, stripsTabs, pipeline } of hereDocs.splice(0)) {
      const start = at
      for (;;) {
        if (at >= command.length) throw new Unreadable()
        const newline = command.indexOf('\n', at)
        const end = newline === -1 ? command.length : newline
        const line = command.slice(at, end)
        const found = (stripsTabs ? line.replace(/^\t+/, '') : line) === delimiter
        if (found) {
          if (isLiteral) written(start, at, pipeline, '')
          else literal(start, at, null, pipeline, '')
          at = end + 1
          break
        }
        at = end + 1
      }
    }
    return at
  }

  // Reads commands from `from` up to `closer`, and returns where it stopped, past the closer.
  function commands(from: number, closer: ')' | '`' | null): number {
    let pipeline = pipelines++
    let word = ''
    let depth = 0
    let isPiped = false
    const endWord = (): void => {
      if (RUNNERS.has(word.slice(word.lastIndexOf('/') + 1))) running.add(pipeline)
      if (word !== '') isPiped = false
      word = ''
    }
    const endPipeline = (): void => {
      endWord()
      pipeline = pipelines++
    }
    let i = from
    while (i < command.length) {
      const c = command[i]!
      const next = command[i + 1]
      if (c === closer && (closer !== ')' || depth === 0)) {
        endWord()
        if (closer === '`') edge(i, pipeline, true)
        return i + 1
      }
      if (c === '\\') {
        if (next !== '\n') word += next ?? ''
        i += 2
      } else if (c === "'" || (c === '$' && next === "'")) {
        const open = c === "'" ? i : i + 1
        let close = open + 1
        while (close < command.length && command[close] !== "'") close += c === '$' && command[close] === '\\' ? 2 : 1
        if (command[close] !== "'") throw new Unreadable()
        word += command.slice(open + 1, close)
        edge(open, pipeline, false)
        written(open + 1, close, pipeline, 'Q')
        edge(close, pipeline, false)
        i = close + 1
      } else if (c === '"') {
        edge(i, pipeline, false)
        const close = literal(i + 1, command.length, '"', pipeline, 'Q')
        word += command.slice(i + 1, close)
        edge(close, pipeline, false)
        i = close + 1
      } else if (c === '`') {
        endWord()
        edge(i, pipeline, true)
        i = commands(i + 1, '`')
      } else if (c === '#' && word === '' && (i === from || /[\s;&|(]/.test(command[i - 1]!))) {
        const newline = command.indexOf('\n', i)
        const end = newline === -1 ? command.length : newline
        changes.push({ start: i, end, pipeline, run: '', data: '' })
        i = end
      } else if (command.startsWith('$((', i)) {
        i = arithmetic(i + 1)
      } else if (command.startsWith('((', i)) {
        i = arithmetic(i)
      } else if (command.startsWith('<<<', i)) {
        endWord()
        i += 3
      } else if (command.startsWith('<<', i)) {
        endWord()
        const found = /^<<(-?)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\.|[^\s;&|()<>'"\\])+)/.exec(command.slice(i))
        if (found === null) throw new Unreadable()
        hereDocs.push({
          delimiter: found[2]!.replace(/\\(.)|['"]/g, '$1'),
          isLiteral: /['"\\]/.test(found[2]!),
          stripsTabs: found[1] === '-',
          pipeline,
        })
        i += found[0].length
      } else if (c === '\n') {
        endWord()
        i = hereDocs.length > 0 ? bodies(i + 1) : i + 1
        // A line that ends in a pipe goes on in the next.
        if (!isPiped) pipeline = pipelines++
      } else if (c === ';') {
        endPipeline()
        i++
      } else if (c === '&') {
        const isRedirect = command[i - 1] === '>' || command[i - 1] === '<' || next === '>'
        if (isRedirect || command[i - 1] === '|') endWord()
        else endPipeline()
        i++
      } else if (c === '|') {
        if (next === '|') {
          endPipeline()
          i += 2
        } else {
          endWord()
          isPiped = true
          i++
        }
      } else if (/[\s<>()]/.test(c)) {
        if (c === '(') depth++
        if (c === ')') depth--
        endWord()
        i++
      } else {
        word += c
        i++
      }
    }
    if (closer !== null) throw new Unreadable()
    endWord()
    return i
  }

  commands(0, null)
  if (hereDocs.length > 0) throw new Unreadable()

  let out = ''
  let done = 0
  for (const { start, end, pipeline, run, data } of changes.sort((a, b) => a.start - b.start)) {
    const put = running.has(pipeline) ? run : data
    if (put === null || start < done) continue
    out += command.slice(done, start) + put
    done = end
  }
  return out + command.slice(done)
}

// The command unchanged when it cannot be followed, so a rule reads all of it.
export function asRun(command: string): string {
  try {
    return read(command)
  } catch {
    return command
  }
}
