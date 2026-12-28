import { expect, test } from 'claude-code/testing'

import { attribute, describe, leftovers, parse, short, tagValue } from '../hooks/scan'

const NOW = 1_000_000_000
const CALLS = [
  { id: 1, at: NOW - 600_000, end: NOW - 599_000, command: 'nohup sleep 900 &' },
  { id: 2, at: NOW - 60_000, end: NOW - 59_000, command: 'wezterm start -- claude' },
]

// Columns: pid, ppid, start ticks, attached, in a session of its own, age in seconds, call ids from the tag, argv.
const STDOUT = [
  '5001\t774\t9000\t0\t0\t590\t1\tsleep 900',
  '5002\t5001\t9100\t1\t1\t30\t3\tbash -c tail -f log',
  '5003\t774\t9200\t0\t0\t55\t2\t/usr/bin/wezterm-gui start -- claude',
  '',
].join('\n')

test('the tag names the session and the calls in flight', async () => {
  expect(tagValue('k', [3])).toBe('k:3')
  expect(tagValue('k', new Set([3, 4]))).toBe('k:3,4')
})

test('parse reads each tagged process and names the Bash call that started it', async () => {
  const procs = parse(STDOUT, NOW, CALLS)
  expect(procs.map(proc => [proc.pid, proc.isAttached, proc.from])).toEqual([
    [5001, false, 'nohup sleep 900 &'],
    [5003, false, 'wezterm start -- claude'],
    [5002, true, 'wezterm start -- claude'],
  ])
  expect(procs[0]!.id).toBe('5001:9000')
  expect(procs[0]!.startedAt).toBe(NOW - 590_000)
})

test('the call in the tag wins over timing: a background child started after a later call began', async () => {
  // Call 1 ran in the background; its child started only after call 2 began.
  const calls = [
    { id: 1, at: NOW - 5000, end: NOW - 4900, command: 'bash -c "sleep 300 & wait"' },
    { id: 2, at: NOW - 4000, end: NOW - 3900, command: 'nohup sleep 612 &' },
  ]
  const [child] = parse('6001\t4000\t1\t1\t1\t3\t1\tsleep 300\n', NOW, calls)
  expect(child!.from).toBe('bash -c "sleep 300 & wait"')
})

test('overlapping calls are all named, and a tag with no call falls back to timing', async () => {
  expect(attribute([1, 2], NOW, CALLS)).toBe('one of: nohup sleep 900 & | wezterm start -- claude')
  expect(attribute([], NOW - 30_000, CALLS)).toBe('wezterm start -- claude')
  expect(attribute([], NOW - 700_000, CALLS)).toBeNull()
})

test('only detached processes are leftovers, and the ignore pattern hides matches', async () => {
  const procs = parse(STDOUT, NOW, CALLS)
  expect(leftovers(procs, null).map(proc => proc.pid)).toEqual([5001, 5003])
  expect(leftovers(procs, /wezterm/).map(proc => proc.pid)).toEqual([5001])
})

// A test browser's crash handler detaches itself at once, while the command that started the browser runs on.
const HANDLER = (ids: string) => `8001\t774\t1\t0\t1\t5\t${ids}\tchrome_crashpad_handler\n`
const pids = (stdout: string) => leftovers(parse(stdout, NOW, CALLS), null).map(proc => proc.pid)

test('a detached process is no leftover while its own Bash call still runs, and is one after it', async () => {
  const command = (id: number) => `8002\t4000\t2\t1\t1\t5\t${id}\tbash -c make check\n`
  expect(pids(HANDLER('1') + command(1))).toEqual([])
  expect(pids(HANDLER('1'))).toEqual([8001])
  expect(pids(HANDLER('1') + command(2))).toEqual([8001])
  expect(pids(HANDLER('1,2') + command(2))).toEqual([])
  expect(pids(HANDLER('') + command(2))).toEqual([8001])
})

test("Claude Code's own helper, tagged by a call, does not hide what that call left", async () => {
  expect(pids(HANDLER('1') + '8003\t4000\t2\t1\t0\t5\t1\tnpm exec some-mcp\n')).toEqual([8001])
})

test('the note gives each leftover a pid and short name, one line per Bash call', async () => {
  const text = describe(leftovers(parse(STDOUT, NOW, CALLS), null))
  expect(text).toBe(
    [
      "Still running, detached, from this session's Bash calls:",
      '- 5001 sleep 900 (from: nohup sleep 900 &)',
      '- 5003 wezterm-gui start -- claude (from: wezterm start -- claude)',
      'Stop the ones no longer needed by pid, or tell the user why they stay. /leftovers lists them.',
    ].join('\n'),
  )
})

test('long command lines are cut short and processes from one call share its line', async () => {
  const flags = '--monitor-self --database=/home/u/.config/chromium/Crash Reports --annotation=channel=Arch'
  const call = 'node --check scripts/verify.mjs && .venv/bin/python scripts/page_server.py --run node scripts/verify.mjs'
  const procs = parse(
    `7001\t774\t1\t0\t0\t0\t1\t/usr/lib/chromium/chrome_crashpad_handler ${flags}\n7002\t774\t2\t0\t0\t0\t1\t/usr/lib/chromium/chrome_crashpad_handler ${flags}\n`,
    NOW,
    [{ id: 1, at: NOW, end: NOW, command: call }],
  )
  const lines = describe(procs).split('\n')
  expect(lines).toHaveLength(3)
  expect(lines[1]).toBe(
    `- 7001 ${short(procs[0]!.args)}; 7002 ${short(procs[1]!.args)} (from: ${call.slice(0, 79)}…)`,
  )
  expect(short(procs[0]!.args)).toBe('chrome_crashpad_handler --monitor-self --database=/home/u/.…')
  expect(short(procs[0]!.args)).toHaveLength(60)
})
