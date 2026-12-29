import { describe, expect, test } from 'claude-code/testing'

import { check, compile } from '../hooks/rules'
import { CASES, CORES, REASONS } from './cases'
import { SCRIPTS_RULES } from './scripts-rules'

// The recorded verdicts are keyed by script; each script became one rule of SCRIPTS_RULES.
const SCRIPT_OF: Record<string, string> = {
  'wait-loops': 'keywords',
  'pr-creation': 'patterns',
  'source-writes': 'source-writes',
  'contained-builds': 'builds',
}

const MACHINE = { cores: CORES }

// A verdict reduced to what it decides: allowed, or the path a denial names.
const verdict = (reason: string | null): string =>
  reason === null ? 'allowed' : (reason.match(/\(([^()]*)\)$/)?.[1] ?? 'denied')

// Where the engine now decides differently from the shell hooks, on purpose. Every other verdict must match.
const INTENDED: Record<string, { command: string; was: string; now: string }[]> = {
  'source-writes': [
    // The real path, not the hook's internal rewrite of it.
    { command: "sed -i 's/a/b/' /tmp/../home/x.ts", was: '/climbs-out/../home/x.ts', now: '/tmp/../home/x.ts' },
    // A URL is not a file; the download goes to /tmp.
    { command: 'curl -sL https://claudemods.ai/api/mods.json -o /tmp/cmods/mods.json', was: '//claudemods.ai/api/mods.json', now: 'allowed' },
    // A copy writes its destination, not its source.
    { command: 'cp a.ts b.ts', was: 'a.ts', now: 'b.ts' },
    { command: 'mv old.rs new.rs', was: 'old.rs', now: 'new.rs' },
    { command: 'echo x > /tmp/../etc/a.md', was: '/climbs-out/../etc/a.md', now: '/tmp/../etc/a.md' },
    { command: 'echo x > $HOME/a.py', was: 'HOME/a.py', now: '$HOME/a.py' },
    // A redirect writes its target, not the file the command reads.
    { command: 'jq . a.json > b.json', was: 'a.json', now: 'b.json' },
    { command: 'echo done > /dev/null && cp x.md y.md', was: 'x.md', now: 'y.md' },
  ],
}

describe('a rules file can reproduce the shell hooks exactly', () => {
  const { rules, errors } = compile(SCRIPTS_RULES)

  test('the file compiles', async () => {
    expect(errors).toEqual([])
    expect(rules.map(rule => rule.name)).toEqual(Object.keys(SCRIPT_OF))
  })

  for (const rule of rules) {
    test(rule.name, async () => {
      const differences = CASES.flatMap(([command, fired]) => {
        const index = fired[SCRIPT_OF[rule.name]!]
        const was = index === undefined ? null : REASONS[index]!
        const now = rule.check(command, MACHINE)
        return now === was ? [] : [{ command, was: verdict(was), now: verdict(now) }]
      })
      expect(differences).toEqual(INTENDED[rule.name] ?? [])
    })
  }

  test('one denial names every rule that fires, in file order', async () => {
    const blocks = check('until cargo mutants; do :; done > src/log.md', rules, MACHINE)
    expect(blocks.map(block => block.rule)).toEqual(['wait-loops', 'source-writes', 'contained-builds'])
  })
})

describe('compiling a rules file', () => {
  test('no rules file content means no rules', async () => {
    expect(compile({ rules: [] })).toEqual({ rules: [], errors: [] })
    expect(compile(null).rules).toEqual([])
    expect(compile({}).errors).toEqual(['the file has no "rules" list'])
  })

  test('any error drops every rule and names each problem', async () => {
    const { rules, errors } = compile({
      rules: [
        { kind: 'pattern', name: 'fine', match: 'rm\\s+-rf', reason: 'no' },
        { kind: 'pattern', name: 'broken', match: '(unclosed', reason: 'no' },
        { kind: 'teleport', name: 'odd', reason: 'no' },
        { kind: 'pattern', match: 'x' },
      ],
    })
    expect(rules).toEqual([])
    expect(errors).toHaveLength(4)
    expect(errors[0]).toContain('rule 2 (broken)')
    expect(errors[1]).toBe('rule 3 (odd): "kind" must be one of pattern, source-writes, contained')
    expect(errors.slice(2)).toEqual(['rule 4: "name" is missing', 'rule 4: "reason" is missing'])
  })
})

describe('rule kinds', () => {
  const only = (rule: object) => {
    const compiled = compile({ rules: [rule] })
    expect(compiled.errors).toEqual([])
    return (command: string) => check(command, compiled.rules, { cores: 8 }).map(block => block.reason)
  }

  test('pattern: any match blocks unless an exception matches', async () => {
    const run = only({ kind: 'pattern', name: 'force', match: ['git\\s+push.*--force'], unless: '--force-with-lease', reason: 'use a lease' })
    expect(run('git push --force origin main')).toEqual(['use a lease'])
    expect(run('git push --force-with-lease origin main')).toEqual([])
    expect(run('git push origin main')).toEqual([])
  })

  test('source-writes: extensions, files and the scratch folder are the user\'s', async () => {
    const run = only({ kind: 'source-writes', name: 'w', reason: 'no', extensions: ['kt'], files: ['BUILD'], scratch: '/scratch/' })
    expect(run('echo x > Main.kt')).toEqual(['no (Main.kt)'])
    expect(run('echo x > BUILD')).toEqual(['no (BUILD)'])
    expect(run('echo x > main.ts')).toEqual([])
    expect(run('echo x > /scratch/Main.kt')).toEqual([])
    expect(run('echo x > /tmp/Main.kt')).toEqual(['no (/tmp/Main.kt)'])
  })

  test('source-writes: only the file a command writes counts, not every file it names', async () => {
    const run = only({ kind: 'source-writes', name: 'w', reason: 'no', scratch: ['/tmp/', '~/.cache/work/'] })
    expect(run('grep -n serde crates/ui/Cargo.toml; cargo build > ~/.cache/work/ui2.log 2>&1')).toEqual([])
    expect(run('cargo build > ~/.cache/work/b.log 2>&1; grep -n Fake crates/ui/src/lib.rs')).toEqual([])
    expect(run('curl -s https://openrouter.ai/api/v1/models > ~/.cache/work/models.json')).toEqual([])
    expect(run('curl -s https://openrouter.ai/api/v1/models > models.json')).toEqual(['no (models.json)'])
    expect(run('grep x a.rs; echo y > src/b.rs')).toEqual(['no (src/b.rs)'])
    expect(run('cat a.ts | sed -i s/x/y/ b.ts')).toEqual(['no (b.ts)'])
    expect(run('cp src/a.ts /tmp/backup.ts')).toEqual([])
    expect(run('cp /tmp/a.ts src/a.ts')).toEqual(['no (src/a.ts)'])
  })

  // A rule with skipText, over the commands that must pass and those that must not.
  const blocksAmp = only({ kind: 'pattern', name: 'amp', match: '(^|[^&>|<])&(?=\\s|$|[)}])', skipText: true, reason: 'no' })
  const passing = (commands: string[]) => commands.filter(command => blocksAmp(command).length > 0)
  const blocked = (commands: string[]) => commands.filter(command => blocksAmp(command).length === 0)

  test('skipText: what is only written down is not a command', async () => {
    expect(
      passing([
        'echo "A & B"',
        "git commit -m 'wait & see'",
        "cat > /tmp/justfile <<'EOF'\n    timeout 5 x </dev/null &\n    group=$!\nEOF",
        'cat <<EOF >> notes.md\nfish & chips\nEOF',
        'cat <<-EOF\n\ttom & jerry\n\tEOF',
        "cat <<'A' <<'B'\none & two\nA\nthree & four\nB",
        'ls # then run x &',
        "printf '%s\\n' $'it\\'s & that'",
        'grep -c "a & b" "my file"',
        "python3 -I - <<'E'\nprint('a & b')\nE",
        'echo "$(date) & more"',
        'x=$((1<<4)); echo "y & z"',
        'git commit -q -m "$(cat <<\'EOF\'\nfix: a & b (c)\n\nIt\'s done & dusted.\nEOF\n)"',
        "find . -name 'a & b'",
      ]),
    ).toEqual([])
  })

  test('skipText: what the shell runs is still read', async () => {
    expect(
      blocked([
        'sleep 9 &',
        'echo "a" & echo b',
        "bash -c 'sleep 9 &'",
        'sh -c "sleep 9 &"',
        '"bash" -c \'sleep 9 &\'',
        "/usr/bin/env bash -lc 'sleep 9 &'",
        "ssh host 'sleep 9 &'",
        "eval 'sleep 9 &'",
        "bash <<'EOF'\nsleep 9 &\nEOF",
        "cat <<'EOF' | sh\nsleep 9 &\nEOF",
        "echo 'sleep 9 &' | bash",
        "bash <<< 'sleep 9 &'",
        'echo "$(sleep 9 & echo done)"',
        'echo "`sleep 9 &`"',
        'cat <<EOF\n$(sleep 9 &)\nEOF',
        "cat <<'EOF'\ntext\nEOF\nsleep 9 &",
        'echo \\" sleep 9 & echo \\"',
        "x=$((1<<4))\nsleep 9 &",
        "find . -exec sh -c 'sleep 9 &' \\;",
        '"$SHELL" -c \'sleep 9 &\'',
        "source <(echo 'sleep 9 &')",
        "echo $(date)#; sleep 9 &",
        "cat <<'EOF' |\nsleep 9 &\nEOF\nbash",
        "(echo 'sleep 9 &') | sh",
        "bash -c \\\n'sleep 9 &'",
      ]),
    ).toEqual([])
  })

  test('skipText: a command that cannot be followed is read whole', async () => {
    expect(blocked(['echo "open & quote', "cat <<'EOF'\nno end & here", "echo 'a & b"])).toEqual([])
  })

  test('skipText is off unless a rule sets it, and takes only true or false', async () => {
    const plain = only({ kind: 'pattern', name: 'amp', match: 'a & b', reason: 'no' })
    expect(plain('echo "a & b"')).toEqual(['no'])
    expect(compile({ rules: [{ kind: 'pattern', name: 'amp', match: 'x', skipText: 'yes', reason: 'no' }] }).errors).toEqual([
      'rule 1 (amp): "skipText" must be true or false',
    ])
  })

  test('contained: the first missing part names the denial, and the job cap follows the cores', async () => {
    const run = only({
      kind: 'contained',
      name: 'make',
      match: '\\bmake\\b',
      steps: [{ present: '\\bnice\\b', why: 'not niced' }],
      jobs: { flag: '-j\\s*[0-9]+', maxFraction: 0.5, why: '-j{jobs} is over {cap}' },
      reason: '{why} ({cores} cores)',
    })
    expect(run('make -j2')).toEqual(['not niced (8 cores)'])
    expect(run('nice make -j6')).toEqual(['-j6 is over 4 (8 cores)'])
    expect(run('nice make -j4')).toEqual([])
    expect(run('ls')).toEqual([])
  })
})
