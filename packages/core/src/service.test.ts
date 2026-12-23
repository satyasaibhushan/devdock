import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse as parseYaml } from 'yaml'
import type { AuthManager } from './auth.js'
import type { AwsCreds } from './awsCreds.js'
import { type RunResult, loginShell, run } from './exec.js'
import type { SpawnFn } from './logTailer.js'
import { Operations } from './operations.js'
import { PtyBroker } from './ptyBroker.js'
import { CLUSTER_READ_TIMEOUT_MS } from './reconciler.js'
import { Service } from './service.js'
import { StateStore } from './stateStore.js'

// Keep pull-secret stamps out of the real ~/.devdock.
process.env.DEVDOCK_STATE_DIR = mkdtempSync(join(tmpdir(), 'devdock-state-'))

let root: string
let stateFile: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'devdock-svc-'))
  stateFile = join(root, 'state.json')
  mkdirSync(join(root, 'svc-a'), { recursive: true })
  writeFileSync(
    join(root, 'svc-a', 'devspace.yaml'),
    'name: svc-a\nnamespace: ns\ndeployments:\n  app: {}\n',
  )
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

/** A runner that returns canned results based on the command. */
function cannedRunner(podsJson: string, sessionExists: boolean, deploymentsJson = '{"items":[]}') {
  return vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
    if (cmd === 'tmux' && args[0] === 'has-session')
      return { code: sessionExists ? 0 : 1, stdout: '', stderr: '' }
    if (cmd === 'tmux' && args[0] === 'list-sessions')
      return { code: 0, stdout: sessionExists ? 'devdock-svc-a\n' : '', stderr: '' }
    // reconcile reads session liveness/deadness via `list-panes -a`; "0" = a
    // healthy (alive) dev pane.
    if (cmd === 'tmux' && args[0] === 'list-panes')
      return { code: 0, stdout: sessionExists ? 'devdock-svc-a 0\n' : '', stderr: '' }
    if (cmd === 'kubectl' && args[0] === 'get')
      return { code: 0, stdout: args[1] === 'deployments' ? deploymentsJson : podsJson, stderr: '' }
    if (cmd === loginShell && args[1]?.includes('devspace print'))
      return { code: 0, stdout: fakeDevspacePrint(args[1]), stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  })
}

/** Stand-in for `devspace print`: the config in the command's directory with
 *  the project-name vars resolved the way DevSpace resolves them. */
function fakeDevspacePrint(command: string): string {
  const dir = /cd '([^']+)'/.exec(command)?.[1] ?? ''
  const text = readFileSync(join(dir, 'devspace.yaml'), 'utf8')
  const name = /--override-name '([^']+)'/.exec(command)?.[1] ?? /^name: (.+)$/m.exec(text)?.[1]
  return `version: v2beta1\n${text}`
    .replaceAll('${WORKLOAD_NAME}', name ?? '')
    .replaceAll('${DEVSPACE_NAME}', name ?? '')
}

/** Records streaming spawns (tail -F, kubectl logs -f) without real children. */
function fakeStreamSpawner() {
  const spawns: Array<{ cmd: string; args: string[] }> = []
  const spawner = ((cmd: string, args: string[]) => {
    spawns.push({ cmd, args })
    return { stdout: { on() {} }, stderr: { on() {} }, kill() {} } as never
  }) as SpawnFn
  return { spawner, spawns }
}

describe('Service', () => {
  it.each([
    {
      label: 'a live worktree sharing its Helm release',
      peerName: 'svc-a',
      namespace: 'ns',
      release: 'shared-api',
      live: true,
      keep: true,
    },
    {
      label: 'a claimed deployment',
      peerName: 'different-project',
      namespace: 'ns',
      release: 'shared-api',
      claimed: true,
      keep: true,
    },
    {
      label: 'a live unrelated release',
      peerName: 'different-project',
      namespace: 'ns',
      release: 'other-api',
      live: true,
      keep: false,
    },
    {
      label: 'the same release in another namespace',
      peerName: 'svc-a',
      namespace: 'other',
      release: 'shared-api',
      live: true,
      keep: false,
    },
    {
      label: 'an inactive worktree',
      peerName: 'svc-a',
      namespace: 'ns',
      release: 'shared-api',
      keep: false,
    },
  ])(
    'stopping entry A leaves entry B untouched beside $label',
    async ({ peerName, namespace, release, live, claimed, keep }) => {
      const config = (name: string, ns: string, releaseName: string) =>
        `name: ${name}\nnamespace: ${ns}\nvars:\n  WORKLOAD_TYPE: api\ndeployments:\n  api:\n    helm:\n      releaseName: ${releaseName}\n`
      writeFileSync(join(root, 'svc-a', 'devspace.yaml'), config('svc-a', 'ns', 'shared-api'))
      mkdirSync(join(root, 'worktree'))
      writeFileSync(join(root, 'worktree', 'devspace.yaml'), config(peerName, namespace, release))

      const base = cannedRunner('{"items":[]}', false)
      let localSession = true
      const owner = 'aaaaaaaa-1111-4111-8111-111111111111'
      const claim = `devdock-owner-${createHash('sha256').update(peerName).digest('hex').slice(0, 32)}`
      const runner = vi.fn(async (cmd: string, args: string[]) => {
        if (cmd === 'tmux' && args[0] === 'list-panes')
          return {
            code: 0,
            stdout:
              (localSession ? 'devdock-svc-a 0\n' : '') + (live ? 'devdock-worktree 0\n' : ''),
            stderr: '',
          }
        if (cmd === 'tmux' && args[0] === 'kill-session' && args[2] === '=devdock-svc-a')
          localSession = false
        if (cmd === 'kubectl' && args[0] === 'get' && args[1] === 'configmaps')
          return { code: 0, stdout: claimed ? `${claim}\t${peerName}\t${owner}\n` : '', stderr: '' }
        if (cmd === 'kubectl' && args[0] === 'get' && args[1] === 'configmap')
          return { code: 0, stdout: '', stderr: '' }
        return base(cmd, args)
      })
      const svc = new Service(
        {
          roots: [root],
          stateFile,
          instanceId: claimed ? 'bbbbbbbb-2222-4222-8222-222222222222' : undefined,
        },
        { runner, streamSpawner: fakeStreamSpawner().spawner },
      )
      svc.rescan()

      expect((await svc.stop('svc-a')).code).toBe(0)
      expect(localSession).toBe(false)
      expect(
        runner.mock.calls.some(
          ([cmd, args]) => cmd === loginShell && args[1]?.includes('devspace purge'),
        ),
      ).toBe(!keep)
      expect(
        svc.logs('svc-a').some((line) => line.includes('shared-api') && line.includes('worktree')),
      ).toBe(keep)
      expect(runner).not.toHaveBeenCalledWith('tmux', ['kill-session', '-t', '=devdock-worktree'])
      if (keep) {
        expect(runner).not.toHaveBeenCalledWith('helm', expect.arrayContaining(['uninstall']))
        expect(runner).not.toHaveBeenCalledWith(
          'kubectl',
          expect.arrayContaining(['delete', 'deployment']),
        )
      }
    },
  )

  it.each(['start', 'build_start'] as const)(
    'repairs an API Service after %s and heals subsequent drift',
    async (action) => {
      writeFileSync(
        join(root, 'svc-a', 'devspace.yaml'),
        'name: svc-a\nnamespace: ns\nvars:\n  WORKLOAD_TYPE: api\ndeployments:\n  api:\n    helm:\n      releaseName: shared-api\n',
      )
      const ready = cannedRunner(
        JSON.stringify({
          items: [
            {
              metadata: { name: 'svc-a-devspace-abc-123' },
              status: { phase: 'Running', containerStatuses: [{ name: 'api', ready: true }] },
            },
          ],
        }),
        true,
      )
      const stopped = cannedRunner('{"items":[]}', false)
      let session = false
      let external = true
      let desiredType = 'ClusterIP'
      let customPorts = action === 'build_start'
      const patchCalls: object[][] = []
      const runner = vi.fn(async (cmd: string, args: string[]) => {
        if (cmd === 'tmux' && args[0] === 'new-session') session = true
        if (cmd === 'kubectl' && args[0] === 'get' && args[1] === 'service') {
          expect(args.slice(2)).toEqual(['shared-api', '-n', 'ns', '-o', 'json'])
          return {
            code: 0,
            stdout: JSON.stringify({
              metadata: { resourceVersion: '123' },
              spec: external
                ? { type: 'ExternalName', externalName: 'shared-api.uat-us.svc.cluster.local' }
                : { type: 'ClusterIP' },
            }),
            stderr: '',
          }
        }
        if (cmd === 'helm' && args[0] === 'get' && args[1] === 'manifest') {
          expect(args.slice(2)).toEqual(['shared-api', '-n', 'ns'])
          return {
            code: 0,
            stdout: `---\nkind: Deployment\nmetadata: {name: shared-api}\n---\nkind: Service\nmetadata: {name: shared-api}\nspec:\n  type: ${desiredType}\n  selector: {svc: shared-api}\n${customPorts ? '  ports: [{name: http, port: 8080, targetPort: web}]\n' : ''}`,
            stderr: '',
          }
        }
        if (cmd === 'kubectl' && args[0] === 'patch' && args[1] === 'service') {
          expect(args.slice(2, -1)).toEqual(['shared-api', '-n', 'ns', '--type=json', '-p'])
          patchCalls.push(JSON.parse(args.at(-1) ?? ''))
          external = false
        }
        return (session ? ready : stopped)(cmd, args)
      })
      const svc = new Service(
        { roots: [root], stateFile },
        { runner, streamSpawner: fakeStreamSpawner().spawner },
      )
      svc.rescan()
      await svc.reconcileOne('svc-a')
      expect(patchCalls).toHaveLength(0)
      if (action === 'start') expect((await svc.start('svc-a')).code).toBe(0)
      else expect((await svc.lifecycle('svc-a', action)).code).toBe(0)

      const ports = customPorts
        ? [{ name: 'http', port: 8080, targetPort: 'web' }]
        : [{ port: 80, targetPort: 80 }]
      expect(patchCalls).toEqual([
        [
          { op: 'test', path: '/metadata/resourceVersion', value: '123' },
          { op: 'test', path: '/spec/type', value: 'ExternalName' },
          { op: 'remove', path: '/spec/externalName' },
          { op: 'add', path: '/spec/type', value: 'ClusterIP' },
          { op: 'add', path: '/spec/selector', value: { svc: 'shared-api' } },
          { op: 'add', path: '/spec/ports', value: ports },
        ],
      ])
      expect(svc.logs('svc-a')).toContain('✓ repaired Service ns/shared-api to ClusterIP')
      await svc.reconcileOne('svc-a')
      expect(patchCalls).toHaveLength(1)

      external = true
      desiredType = 'ExternalName'
      await svc.reconcileOne('svc-a')
      expect(patchCalls).toHaveLength(1)
      desiredType = 'ClusterIP'
      customPorts = false
      await svc.reconcileOne('svc-a')
      expect(patchCalls).toHaveLength(2)
    },
  )

  it('starts and rescans with duplicates while retaining the registered path across restarts', async () => {
    const known = join(root, 'svc-a')
    const ignored = join(root, 'a', 'svc-a')
    const options = { roots: [root], stateFile }
    const deps = {
      runner: cannedRunner('{"items":[]}', false),
      streamSpawner: fakeStreamSpawner().spawner,
    }
    const original = new Service(options, deps)
    original.rescan()
    original.setStartupCommand('svc-a', 'echo ready')
    mkdirSync(ignored, { recursive: true })
    writeFileSync(join(ignored, 'devspace.yaml'), 'name: unrelated\n')
    const warning = `duplicate repo id "svc-a": keeping ${known}; ${ignored} is ignored`
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(original.rescan().find((repo) => repo.id === 'svc-a')?.path).toBe(known)
      const restarted = new Service(options, deps)
      try {
        await expect(restarted.startLoop()).resolves.toBeUndefined()
        expect(restarted.rescan().find((repo) => repo.id === 'svc-a')?.path).toBe(known)
        expect(restarted.health().warnings).toEqual([warning])
        expect(restarted.getStartupCommand('svc-a')).toBe('echo ready')
        expect(warn).toHaveBeenCalledWith(warning)
        rmSync(ignored, { recursive: true })
        restarted.rescan()
        expect(restarted.health().warnings).toEqual([])
      } finally {
        restarted.stopLoop()
      }
    } finally {
      warn.mockRestore()
    }
  })

  it.each([false, true])(
    'reserves replica identity when its checkout is missing: %s',
    (missing) => {
      const path = join(root, '.devdock-svc-a-r1')
      const config = join(path, 'devspace.yaml')
      const ignored = join(root, 'svc-a-r1')
      mkdirSync(ignored, { recursive: true })
      writeFileSync(join(ignored, 'devspace.yaml'), 'name: unrelated\n')
      if (!missing) {
        mkdirSync(path, { recursive: true })
        writeFileSync(config, 'name: svc-a-r1\n')
      }
      const store = new StateStore(stateFile)
      store.addReplica({
        id: 'svc-a-r1',
        parentId: 'svc-a',
        branch: 'feature',
        path,
        configPaths: [config],
        createdAt: Date.now(),
      })
      const svc = new Service(
        { roots: [root], stateFile },
        { runner: cannedRunner('{"items":[]}', false) },
      )
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const replica = svc.rescan().find((repo) => repo.id === 'svc-a-r1')
        if (missing) expect(replica).toBeUndefined()
        else expect(replica).toMatchObject({ path, parentId: 'svc-a', branch: 'feature' })
        expect(svc.health().warnings).toEqual([
          `duplicate repo id "svc-a-r1": keeping ${path}; ${ignored} is ignored`,
        ])
        expect(svc.listReplicas()).toEqual(store.listReplicas())
      } finally {
        warn.mockRestore()
      }
    },
  )

  it('completes the deploy-dev-verify workflow only after readiness and a matching HTTP response', async () => {
    writeFileSync(
      join(root, 'workflow.json'),
      JSON.stringify({
        verification: { 'svc-a': { url: 'https://example.invalid/health', contains: 'healthy' } },
      }),
    )
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false) },
    )
    svc.rescan()
    const stopped = await svc.reconcileOne('svc-a')
    const ready = {
      ...stopped,
      workloads: stopped.workloads.map((w) => ({
        ...w,
        status: 'RUNNING_MANAGED' as const,
        hasSession: true,
        pods: [{ name: 'svc-a-devspace', phase: 'Running', ready: true, restartCount: 0 }],
      })),
    }
    vi.spyOn(svc, 'reconcileOne').mockResolvedValueOnce(stopped).mockResolvedValue(ready)
    const lifecycle = vi
      .spyOn(svc, 'lifecycle')
      .mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    const fetch = vi.fn(async () => new Response('healthy', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const op = await svc.beginOperation('svc-a', 'verify')
    await vi.waitFor(() => expect(svc.getOperation(op.id).state).toBe('succeeded'))
    expect(lifecycle).toHaveBeenCalledWith('svc-a', 'build_start', undefined, op.id)
    expect(svc.getOperation(op.id).logs.map((l) => l.message)).toContain('verifying')
    expect(fetch).toHaveBeenCalledTimes(1)
  })
  it('marks an uncertain deployment interrupted after restart without replaying it', async () => {
    const receipts = new Operations(`${stateFile}.operations`)
    const op = receipts.create('svc-a', '', 'ns', 'build')
    receipts.update(op.id, { stage: 'deploying' })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false), streamSpawner: fakeStreamSpawner().spawner },
    )
    const build = vi.spyOn(svc, 'build')
    const start = vi.spyOn(svc, 'start')
    await svc.startLoop()
    try {
      expect(svc.getOperation(op.id).state).toBe('interrupted')
      expect(build).not.toHaveBeenCalled()
      expect(start).not.toHaveBeenCalled()
    } finally {
      svc.stopLoop()
    }
  })
  it('does not crash recovery when an operation checkout has been removed', async () => {
    const receipts = new Operations(`${stateFile}.operations`)
    const op = receipts.create('removed-repo', '', 'ns', 'start')
    receipts.update(op.id, { stage: 'waiting' })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false), streamSpawner: fakeStreamSpawner().spawner },
    )
    await svc.startLoop()
    try {
      expect(svc.getOperation(op.id).state).toBe('interrupted')
    } finally {
      svc.stopLoop()
    }
  })
  it('resumes observation of a verified surviving session without starting it again', async () => {
    const receipts = new Operations(`${stateFile}.operations`)
    const op = receipts.create('svc-a', '', 'ns', 'start')
    receipts.update(op.id, { stage: 'waiting' })
    new StateStore(stateFile).setSessionNamespace('svc-a', 'ns')
    const pods = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-devspace-1' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner(pods, true), streamSpawner: fakeStreamSpawner().spawner },
    )
    const start = vi.spyOn(svc, 'start')
    await svc.startLoop()
    try {
      await vi.waitFor(() => expect(svc.getOperation(op.id).state).toBe('succeeded'))
      expect(svc.getOperation(op.id).logs.some((l) => l.message.includes('Reconnected'))).toBe(true)
      expect(start).not.toHaveBeenCalled()
    } finally {
      svc.stopLoop()
    }
  })
  it('returns one operation ID for concurrent requests and keeps completed receipts', async () => {
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false) },
    )
    svc.rescan()
    let complete!: (result: RunResult) => void
    const lifecycle = vi.spyOn(svc, 'lifecycle').mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve
        }),
    )
    const [a, b] = await Promise.all([
      svc.beginOperation('svc-a', 'build'),
      svc.beginOperation('svc-a', 'build'),
    ])
    expect(a.id).toBe(b.id)
    await vi.waitFor(() => expect(lifecycle).toHaveBeenCalledTimes(1))
    await expect(svc.beginOperation('svc-a', 'destroy')).rejects.toThrow('active operation')
    complete({ code: 0, stdout: '', stderr: '' })
    await vi.waitFor(() => expect(svc.getOperation(a.id).state).toBe('succeeded'))
    const restarted = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false) },
    )
    expect(restarted.getOperation(a.id).logs.at(-1)?.message).toBe('Completed')
  })
  it('blocks an operation and direct start before auth or deployment when a prerequisite is unknown', async () => {
    writeFileSync(
      join(root, 'workflow.json'),
      JSON.stringify({ prerequisites: [{ id: 'vpn', label: 'VPN', command: ['probe-vpn'] }] }),
    )
    const base = cannedRunner('{"items":[]}', false)
    const runner = vi.fn(async (cmd: string, args: string[]) =>
      cmd === 'probe-vpn' ? { code: 2, stdout: 'hidden', stderr: 'hidden' } : base(cmd, args),
    )
    const svc = new Service({ roots: [root], stateFile }, { runner })
    svc.rescan()
    const lifecycle = vi.spyOn(svc, 'lifecycle')
    const operation = await svc.beginOperation('svc-a', 'build')
    await vi.waitFor(() => expect(svc.getOperation(operation.id).state).toBe('failed'))
    expect(svc.getOperation(operation.id).checks[0]?.status).toBe('unknown')
    expect(lifecycle).not.toHaveBeenCalled()
    expect((await svc.start('svc-a')).code).toBe(2)
    expect(JSON.stringify(svc.getOperation(operation.id))).not.toContain('hidden')
    expect(base.mock.calls.some(([cmd]) => cmd === 'tmux')).toBe(false)
  })
  it('reports checkout metadata without reading or returning file contents', async () => {
    const runner = vi.fn(async (_cmd: string, args: string[]) => ({
      code: 0,
      stderr: '',
      stdout:
        args[0] === 'symbolic-ref'
          ? 'main\n'
          : args[0] === 'rev-parse'
            ? 'abcdef012345\n'
            : ' M app.php\n',
    }))
    const svc = new Service({ roots: [root], stateFile }, { runner })
    svc.rescan()
    expect(await svc.checkout('svc-a')).toMatchObject({
      path: join(root, 'svc-a'),
      branch: 'main',
      commit: 'abcdef012345',
      dirty: true,
    })
    expect(runner.mock.calls.every(([cmd]) => cmd === 'git')).toBe(true)
  })
  it('opens normal repo terminals on the host and retains their panel scope', async () => {
    const spawn = vi.fn(() => ({ onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }))
    const broker = new PtyBroker(spawn)
    const svc = new Service(
      { roots: [root], stateFile },
      { broker, runner: cannedRunner('{"items":[]}', false) },
    )
    svc.rescan()
    const terminal = await svc.openRegisteredTerminal({ repo: 'svc-a', kind: 'local' })
    expect(terminal).toMatchObject({ repo: 'svc-a', kind: 'local', attach: 'host' })
    expect(spawn).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ cwd: join(root, 'svc-a') }),
    )
    expect(svc.listTerminals()).toContainEqual(terminal)
  })
  it('stops a pending dev session without deleting the deployment or reconnecting', async () => {
    const pods = JSON.stringify({
      items: [{ metadata: { name: 'svc-a-devspace-1' }, status: { phase: 'Pending' } }],
    })
    let alive = true
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'tmux' && args[0] === 'kill-session') alive = false
      if (cmd === 'kubectl' && args[1] === 'configmap')
        return { code: 0, stdout: '{"data":{}}', stderr: '' }
      return cannedRunner(
        pods,
        alive,
        '{"items":[{"metadata":{"name":"svc-a"},"spec":{"replicas":1}}]}',
      )(cmd, args)
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    await svc.reconcileAll()
    expect(svc.get('svc-a')?.hasSession).toBe(true)
    expect((await svc.stopSession('svc-a')).code).toBe(0)
    await svc.reconcileAll()
    expect(svc.get('svc-a')?.hasSession).toBe(false)
    expect(svc.get('svc-a')?.pods).toHaveLength(1)
    expect(
      runner.mock.calls.some(([cmd, args]) => cmd === 'tmux' && args[0] === 'new-session'),
    ).toBe(false)
    expect(
      runner.mock.calls.some(([, args]) =>
        args.some((arg) => /purge|reset pods|delete deployment/.test(arg)),
      ),
    ).toBe(false)
  })

  it('cancels a start already in flight when the session is stopped', async () => {
    let release: (value: RunResult) => void = () => {}
    const pending = new Promise<RunResult>((resolve) => {
      release = resolve
    })
    const fallback = cannedRunner('{"items":[]}', false)
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'tmux' && args[0] === 'new-session') return pending
      if (cmd === 'kubectl' && args[1] === 'configmap')
        return { code: 0, stdout: '{"data":{}}', stderr: '' }
      return fallback(cmd, args)
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    const starting = svc.start('svc-a')
    await vi.waitFor(() =>
      expect(runner.mock.calls.some(([, args]) => args[0] === 'new-session')).toBe(true),
    )
    await svc.stopSession('svc-a')
    release({ code: 0, stdout: '', stderr: '' })
    expect((await starting).stderr).toBe('Dev session start cancelled')
    expect(runner.mock.calls.filter(([, args]) => args[0] === 'kill-session')).toHaveLength(2)
    const stopped = await svc.start('svc-a', undefined, true)
    expect(stopped.stderr).toBe('Dev session start cancelled')
  })
  it('scans repos and reconciles to a status', async () => {
    const podsJson = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-app-1' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner(podsJson, true), streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    expect(svc.listRepos().map((r) => r.id)).toEqual(['svc-a'])

    const states = await svc.reconcileAll()
    expect(states[0]?.status).toBe('RUNNING_MANAGED')
    expect(svc.get('svc-a')?.status).toBe('RUNNING_MANAGED')
  })

  it('drops a checkout deleted from disk on the next reconcile pass', async () => {
    mkdirSync(join(root, 'svc-b'), { recursive: true })
    writeFileSync(
      join(root, 'svc-b', 'devspace.yaml'),
      'name: svc-b\nnamespace: ns\ndeployments:\n  app: {}\n',
    )
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false) },
    )
    svc.rescan()
    await svc.reconcileAll()
    expect(svc.list().map((s) => s.repo.id)).toEqual(['svc-a', 'svc-b'])

    rmSync(join(root, 'svc-b'), { recursive: true, force: true })
    await svc.reconcileAll()
    expect(svc.listRepos().map((r) => r.id)).toEqual(['svc-a'])
    expect(svc.list().map((s) => s.repo.id)).toEqual(['svc-a'])
  })

  it('reports DEPLOYED when deployment objects exist but nothing runs', async () => {
    const deploymentsJson = JSON.stringify({
      items: [{ metadata: { name: 'svc-a' }, spec: { replicas: 0 }, status: {} }],
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false, deploymentsJson) },
    )
    svc.rescan()
    await svc.reconcileAll()
    expect(svc.get('svc-a')?.status).toBe('DEPLOYED')
  })

  it('retires an old no-pod dev session only after the condition persists', async () => {
    const deploymentsJson = JSON.stringify({
      items: [{ metadata: { name: 'svc-a' }, spec: { replicas: 0 }, status: {} }],
    })
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'tmux' && args[0] === 'list-panes') {
        return { code: 0, stdout: 'devdock-svc-a 0 1\n', stderr: '' }
      }
      if (cmd === 'kubectl' && args[0] === 'get') {
        if (args[1] === 'deployments') return { code: 0, stdout: deploymentsJson, stderr: '' }
        if (args[1] === 'configmap') return { code: 0, stdout: '{"data":{}}', stderr: '' }
        return { code: 0, stdout: '{"items":[]}', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    const t0 = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0)

    // First no-pod observation starts the stale timer — no retire yet, even
    // though the session itself is ancient (created at epoch).
    await svc.reconcileAll()
    expect(svc.get('svc-a')?.status).toBe('BUILDING')
    expect(runner).not.toHaveBeenCalledWith('tmux', ['kill-session', '-t', '=devdock-svc-a'])

    // The condition has now held continuously past the threshold → retire.
    nowSpy.mockReturnValue(t0 + 31 * 60 * 1000)
    await svc.reconcileAll()
    expect(svc.get('svc-a')?.status).toBe('DEPLOYED')
    expect(svc.get('svc-a')?.hasSession).toBe(false)
    expect(runner).toHaveBeenCalledWith('tmux', ['kill-session', '-t', '=devdock-svc-a'])
    nowSpy.mockRestore()
  })

  it('includes the last termination, node memory, and RSS in status and wait', async () => {
    const pods = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-devspace-1' },
          spec: { nodeName: 'node-a' },
          status: {
            phase: 'Running',
            containerStatuses: [
              {
                name: 'php',
                ready: false,
                state: { running: {} },
                lastState: { terminated: { exitCode: 137, reason: 'OOMKilled' } },
              },
            ],
          },
        },
      ],
    })
    const base = cannedRunner(pods, true)
    const runner = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'kubectl' && args[1] === 'node') return { code: 0, stdout: '16Gi', stderr: '' }
      if (cmd === 'kubectl' && args[0] === 'exec')
        return { code: 0, stdout: 'Name:\tphp\nPid:\t3\nVmRSS:\t555 kB\n', stderr: '' }
      return base(cmd, args)
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    const diagnostics = {
      lastTermination: { reason: 'OOMKilled', exitCode: 137 },
      node: 'node-a',
      nodeAllocatableMemory: '16Gi',
      processRss: {
        pod: 'svc-a-devspace-1',
        container: 'php',
        top: [{ pid: 3, name: 'php', rssKiB: 555 }],
      },
    }
    expect((await svc.status('svc-a'))?.workloads[0]?.diagnostics).toMatchObject(diagnostics)
    expect(await svc.wait('svc-a', { ready: true, timeoutMs: 10, pollMs: 5 })).toMatchObject({
      reason: 'timeout',
      diagnostics,
    })
  })

  it('reports the current scheduler reason for an empty rollout and still retries the rollout', async () => {
    const start = 1_800_000_000_000
    const now = vi.spyOn(Date, 'now').mockReturnValue(start + 10_000)
    const deployment = 'svc-a-devspace'
    const base = cannedRunner(
      '{"items":[]}',
      true,
      JSON.stringify({
        items: [{ metadata: { name: deployment }, spec: { replicas: 1 }, status: {} }],
      }),
    )
    const event = (pod: string, message: string, time: number, reason = 'FailedScheduling') => ({
      involvedObject: { kind: 'Pod', name: pod },
      reason,
      message,
      lastTimestamp: new Date(time).toISOString(),
    })
    let podAppeared = false
    const runner = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'tmux' && args[0] === 'list-panes')
        return { code: 0, stdout: `devdock-svc-a 0 ${start / 1000}\n`, stderr: '' }
      if (cmd === 'kubectl' && args[0] === 'get' && args[1] === 'events') {
        expect(args).toContain('reason=FailedScheduling')
        expect(args.slice(-2)).toEqual(['-n', 'ns'])
        return {
          code: 0,
          stdout: JSON.stringify({
            items: [
              event(`${deployment}-rs-deleted`, 'Insufficient memory', start + 2000),
              event(`${deployment}-rs-stale`, 'Stale reason', start - 1000),
              event('other-devspace-rs-other', 'Unrelated reason', start + 9000),
              event(`${deployment}-rs-image`, 'Image error', start + 8000, 'Failed'),
              event(`${deployment}-rs-first`, 'Insufficient cpu', start + 1000),
            ],
          }),
          stderr: '',
        }
      }
      if (cmd === 'kubectl' && args[0] === 'get' && args[1] === 'pods' && podAppeared) {
        return {
          code: 0,
          stdout: JSON.stringify({
            items: [
              { metadata: { name: `${deployment}-rs-pending` }, status: { phase: 'Pending' } },
            ],
          }),
          stderr: '',
        }
      }
      return base(cmd, args)
    })
    const svc = new Service({ roots: [root], stateFile }, { runner })
    const line = '! svc-a-devspace has no pods. FailedScheduling: Insufficient memory'
    try {
      svc.rescan()
      const state = await svc.reconcileOne('svc-a')
      expect(state.workloads[0]).toMatchObject({
        status: 'BUILDING',
        schedulingFailure: 'Insufficient memory',
      })
      expect(svc.logs('svc-a')).toContain(line)

      now.mockReturnValue(start + 10_000 + 5 * 60_000)
      await svc.reconcileOne('svc-a')
      expect(runner).toHaveBeenCalledWith(
        'kubectl',
        ['rollout', 'restart', 'deployment/svc-a-devspace', '-n', 'ns'],
        { timeoutMs: 15_000 },
      )
      expect(svc.logs('svc-a').filter((log) => log === line)).toHaveLength(1)
      podAppeared = true
      expect((await svc.reconcileOne('svc-a')).workloads[0]?.schedulingFailure).toBeUndefined()
    } finally {
      now.mockRestore()
      svc.stopLoop()
    }
  })

  it.each([
    { situation: 'empty rollout', readyToPatch: true },
    { situation: 'terminated session', readyToPatch: true, dead: true },
    { situation: 'unschedulable pod', pod: true },
    { situation: 'scaled down intentionally', desired: 0 },
    { situation: 'paused deployment', paused: true },
    { situation: 'no session', hasSession: false },
    { situation: 'failed pod query', podQuery: 'failed' },
    { situation: 'unreadable pod list', podQuery: 'malformed' },
    { situation: 'controller reports existing replicas', actual: 1 },
  ])('reconciles a stalled rollout with $situation', async (scenario) => {
    const time = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(time)
    const deployments = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-devspace' },
          spec: { replicas: scenario.desired ?? 1, paused: scenario.paused },
          status: { replicas: scenario.actual ?? 0 },
        },
      ],
    })
    const pending = JSON.stringify({
      items: [{ metadata: { name: 'svc-a-devspace-1' }, status: { phase: 'Pending' } }],
    })
    const original = cannedRunner(
      scenario.pod ? pending : '{"items":[]}',
      scenario.hasSession ?? true,
      deployments,
    )
    let pendingPod = false
    const runner = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'tmux' && args[0] === 'list-panes' && scenario.dead)
        return { code: 0, stdout: 'devdock-svc-a 1', stderr: '' }
      if (cmd === 'kubectl' && args[0] === 'get' && args[1] === 'pods') {
        if (pendingPod) return { code: 0, stdout: pending, stderr: '' }
        if (scenario.podQuery === 'failed') return { code: 1, stdout: '', stderr: '' }
        if (scenario.podQuery === 'malformed') return { code: 0, stdout: 'invalid', stderr: '' }
      }
      return original(cmd, args)
    })
    const svc = new Service({ roots: [root], stateFile }, { runner })
    const attempts = () =>
      runner.mock.calls.filter(([cmd, args]) => cmd === 'kubectl' && args[0] === 'rollout')
    try {
      svc.rescan()
      await svc.reconcileAll()
      now.mockReturnValue(time + 4 * 60_000)
      await svc.reconcileAll()
      expect(attempts()).toHaveLength(0)
      if (scenario.readyToPatch && !scenario.dead) {
        // The Pending pod interrupts the empty-rollout timer.
        pendingPod = true
        await svc.reconcileAll()
        pendingPod = false
        now.mockReturnValue(time + 5 * 60_000)
        await svc.reconcileAll()
        expect(attempts()).toHaveLength(0)
      }
      now.mockReturnValue(time + 10 * 60_000)
      await svc.reconcileAll()
      now.mockReturnValue(time + 20 * 60_000)
      await svc.reconcileAll()
      expect(attempts()).toHaveLength(scenario.readyToPatch ? 1 : 0)
      if (scenario.readyToPatch) {
        expect(attempts()[0].slice(0, 2)).toEqual([
          'kubectl',
          ['rollout', 'restart', 'deployment/svc-a-devspace', '-n', 'ns'],
        ])
        expect(svc.logs('svc-a')).toContain(
          '! restarting rollout for svc-a-devspace: desired replicas but no pods for five minutes',
        )
      }
    } finally {
      now.mockRestore()
      svc.stopLoop()
    }
  })

  it('a transient kubectl failure never retires the session or drops the status', async () => {
    const podsJson = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-app-1' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    let kubectlDown = false
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'tmux' && args[0] === 'list-panes') {
        // an old, healthy session (created at epoch — well past any age gate)
        return { code: 0, stdout: 'devdock-svc-a 0 1\n', stderr: '' }
      }
      if (cmd === 'kubectl' && args[0] === 'get') {
        if (kubectlDown) return { code: 1, stdout: '', stderr: 'Unable to connect to the server' }
        return {
          code: 0,
          stdout: args[1] === 'deployments' ? '{"items":[]}' : podsJson,
          stderr: '',
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    await svc.reconcileAll()
    expect(svc.get('svc-a')?.status).toBe('RUNNING_MANAGED')

    kubectlDown = true
    await svc.reconcileAll()
    // unknown ≠ gone: last known status holds, session untouched
    expect(svc.get('svc-a')?.status).toBe('RUNNING_MANAGED')
    expect(runner).not.toHaveBeenCalledWith('tmux', ['kill-session', '-t', '=devdock-svc-a'])

    kubectlDown = false
    await svc.reconcileAll()
    expect(svc.get('svc-a')?.status).toBe('RUNNING_MANAGED')
  })

  it('a momentary empty pod read on an old session does not retire it', async () => {
    const podsJson = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-app-1' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    let podsGone = false
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'tmux' && args[0] === 'list-panes') {
        return { code: 0, stdout: 'devdock-svc-a 0 1\n', stderr: '' }
      }
      if (cmd === 'kubectl' && args[0] === 'get') {
        const pods = podsGone ? '{"items":[]}' : podsJson
        return { code: 0, stdout: args[1] === 'deployments' ? '{"items":[]}' : pods, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    await svc.reconcileAll()
    expect(svc.get('svc-a')?.status).toBe('RUNNING_MANAGED')

    podsGone = true
    await svc.reconcileAll() // pod recreating / blip — timer starts, nothing retired
    expect(runner).not.toHaveBeenCalledWith('tmux', ['kill-session', '-t', '=devdock-svc-a'])

    podsGone = false
    await svc.reconcileAll()
    expect(svc.get('svc-a')?.status).toBe('RUNNING_MANAGED')
  })

  it('auto-reconnects a dead dev session whose pod is still running', async () => {
    const podsJson = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-devspace-1' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'tmux' && args[0] === 'list-panes') {
        // pane_dead=1: devspace dev exited (dropped connection) — pod remains
        return { code: 0, stdout: 'devdock-svc-a 1 1\n', stderr: '' }
      }
      if (cmd === 'kubectl' && args[0] === 'get') {
        if (args[1] === 'configmap') return { code: 0, stdout: '{"data":{}}', stderr: '' }
        return {
          code: 0,
          stdout: args[1] === 'deployments' ? '{"items":[]}' : podsJson,
          stderr: '',
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    await svc.reconcileAll()
    // the dead shell is retired and `devspace dev` relaunched to reattach
    await vi.waitFor(() => {
      expect(runner).toHaveBeenCalledWith('tmux', ['kill-session', '-t', '=devdock-svc-a'])
      expect(runner).toHaveBeenCalledWith('tmux', expect.arrayContaining(['new-session']))
    })
    expect(svc.logs('svc-a').some((l) => l.includes('reconnecting'))).toBe(true)
  })

  it('keeps a fresh no-pod dev session in BUILDING', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000)
    const deploymentsJson = JSON.stringify({
      items: [{ metadata: { name: 'svc-a' }, spec: { replicas: 0 }, status: {} }],
    })
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'tmux' && args[0] === 'list-panes') {
        return { code: 0, stdout: `devdock-svc-a 0 ${nowSeconds}\n`, stderr: '' }
      }
      if (cmd === 'kubectl' && args[0] === 'get') {
        return {
          code: 0,
          stdout: args[1] === 'deployments' ? deploymentsJson : '{"items":[]}',
          stderr: '',
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    const svc = new Service({ roots: [root], stateFile }, { runner })
    svc.rescan()
    await svc.reconcileAll()
    expect(svc.get('svc-a')?.status).toBe('BUILDING')
    expect(runner).not.toHaveBeenCalledWith('tmux', ['kill-session', '-t', '=devdock-svc-a'])
  })

  it('keeps a fresh failed no-pod session as CRASHED when no deployment exists', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000)
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'tmux' && args[0] === 'list-panes') {
        return { code: 0, stdout: `devdock-svc-a 1 ${nowSeconds}\n`, stderr: '' }
      }
      if (cmd === 'kubectl' && args[0] === 'get') {
        return { code: 0, stdout: '{"items":[]}', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    const svc = new Service({ roots: [root], stateFile }, { runner })
    svc.rescan()
    await svc.reconcileAll()
    expect(svc.get('svc-a')?.status).toBe('CRASHED')
    expect(runner).not.toHaveBeenCalledWith('tmux', ['kill-session', '-t', '=devdock-svc-a'])
  })

  it('emits a status event on change', async () => {
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false) },
    )
    svc.rescan()
    const events: string[] = []
    svc.events.on('status', (s) => events.push(s.status))
    await svc.reconcileAll()
    expect(events).toEqual(['STOPPED'])
  })

  it('throws on unknown repo', async () => {
    const svc = new Service({ roots: [root], stateFile })
    svc.rescan()
    await expect(svc.start('nope')).rejects.toThrow(/unknown repo/)
  })

  it('discovers a repo cloned after startup when it is named', async () => {
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false) },
    )
    svc.rescan()
    mkdirSync(join(root, 'svc-b'), { recursive: true })
    writeFileSync(join(root, 'svc-b', 'devspace.yaml'), 'name: svc-b\ndeployments:\n  app: {}\n')
    expect(svc.get('svc-b')).toBeUndefined()

    const state = await svc.lookup('svc-b')
    expect(state?.repo.id).toBe('svc-b')
    expect(state?.status).toBe('STOPPED')
    expect(svc.listRepos().map((r) => r.id)).toEqual(['svc-a', 'svc-b'])
    expect(await svc.lookup('nope')).toBeUndefined()
  })

  it('discovers a new checkout when validating a sandbox member', async () => {
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false) },
    )
    svc.rescan()
    mkdirSync(join(root, 'svc-new'))
    writeFileSync(join(root, 'svc-new', 'devspace.yaml'), 'name: svc-new\n')
    await expect(
      svc.createSandbox({
        key: 'new-sandbox',
        actor: 'test',
        members: [
          { repo: 'svc-new', workload: 'api' },
          { repo: 'missing', workload: 'api' },
        ],
      }),
    ).rejects.toThrow('unknown repo: missing')
  })

  it('discovers every new checkout on the next repo list', async () => {
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false) },
    )
    svc.rescan()
    for (const name of ['svc-b', 'svc-c']) {
      mkdirSync(join(root, name))
      writeFileSync(join(root, name, 'devspace.yaml'), `name: ${name}\n`)
    }
    expect((await svc.listWithOwnership()).map((state) => state.repo.id)).toEqual([
      'svc-a',
      'svc-b',
      'svc-c',
    ])
  })

  it('throttles the filesystem scan unknown repo ids trigger', async () => {
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false) },
    )
    svc.rescan()
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    try {
      expect(await svc.lookup('nope')).toBeUndefined()
      mkdirSync(join(root, 'svc-c'), { recursive: true })
      writeFileSync(join(root, 'svc-c', 'devspace.yaml'), 'name: svc-c\ndeployments:\n  app: {}\n')
      expect(await svc.lookup('svc-c')).toBeUndefined()
      now.mockReturnValue(1_010_000)
      expect((await svc.lookup('svc-c'))?.repo.id).toBe('svc-c')
    } finally {
      now.mockRestore()
    }
  })

  it('terminal falls back to a devspace-enter pod shell for external deployments', async () => {
    const podsJson = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-devspace-1' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    const spawns: Array<{ file: string; args: string[]; cwd?: string }> = []
    const broker = new PtyBroker((file, args, opts) => {
      spawns.push({ file, args, cwd: opts.cwd })
      return {
        onData: () => {},
        onExit: () => {},
        write: () => {},
        resize: () => {},
        kill: () => {},
      }
    })
    // no tmux session, but live pods → RUNNING_EXTERNAL
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner(podsJson, false), broker },
    )
    svc.rescan()
    await svc.reconcileAll()
    expect(svc.get('svc-a')?.status).toBe('RUNNING_EXTERNAL')

    await svc.openTerminal('svc-a', 'ro')
    expect(spawns[0]?.file).toBe('devspace')
    // Pin the reconciled pod so the shell can't auto-pick a different service's
    // pod from the shared namespace; --wait covers a pod still coming up; -n
    // pins the namespace so a later global switch can't redirect the shell.
    expect(spawns[0]?.args).toEqual(['enter', '--pod', 'svc-a-devspace-1', '--wait', '-n', 'ns'])
    expect(spawns[0]?.cwd).toBe(join(root, 'svc-a'))
  })

  it('terminal refuses when nothing is running', async () => {
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false) },
    )
    svc.rescan()
    await svc.reconcileAll()
    await expect(svc.openTerminal('svc-a', 'ro')).rejects.toThrow(/start it first/)
  })

  it("kind:'shell' opens an independent pod shell even when a tmux session exists", async () => {
    const podsJson = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-devspace-1' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    const spawns: Array<{ file: string; args: string[] }> = []
    const broker = new PtyBroker((file, args) => {
      spawns.push({ file, args })
      return {
        onData: () => {},
        onExit: () => {},
        write: () => {},
        resize: () => {},
        kill: () => {},
      }
    })
    // A managed session IS present, so kind:'auto' would attach tmux…
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner(podsJson, true), broker },
    )
    svc.rescan()
    await svc.reconcileAll()

    await svc.openTerminal('svc-a', 'rw', undefined, undefined, undefined, 'auto')
    expect(spawns[0]?.file).toBe('tmux')

    // …but kind:'shell' bypasses it for a fresh `devspace enter` into the pod,
    // pinned to the reconciled pod so it can't drift to another service's pod.
    await svc.openTerminal('svc-a', 'rw', undefined, undefined, undefined, 'shell')
    expect(spawns[1]?.file).toBe('devspace')
    expect(spawns[1]?.args).toEqual(['enter', '--pod', 'svc-a-devspace-1', '--wait', '-n', 'ns'])
  })

  it('reuses the one auto terminal across concurrent and repeated opens', async () => {
    const podsJson = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-devspace-1' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    const spawns: string[] = []
    const broker = new PtyBroker((file) => {
      spawns.push(file)
      return {
        onData: () => {},
        onExit: () => {},
        write: () => {},
        resize: () => {},
        kill: () => {},
      }
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner(podsJson, true), broker },
    )
    svc.rescan()
    await svc.reconcileAll()

    // Concurrent opens (UI tab + agent racing) single-flight into one terminal…
    const [a, b] = await Promise.all([
      svc.openRegisteredTerminal({ repo: 'svc-a', kind: 'auto' }),
      svc.openRegisteredTerminal({ repo: 'svc-a', kind: 'auto' }),
    ])
    expect(a.id).toBe(b.id)
    expect(a.attach).toBe('tmux')
    // …and a later open finds the live one instead of spawning again.
    const c = await svc.openRegisteredTerminal({ repo: 'svc-a', kind: 'auto' })
    expect(c.id).toBe(a.id)
    expect(spawns).toEqual(['tmux'])
  })

  it('replaces a stale pod-shell auto terminal once a managed session appears', async () => {
    const podsJson = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-devspace-1' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    let sessionExists = false
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'tmux' && args[0] === 'has-session')
        return { code: sessionExists ? 0 : 1, stdout: '', stderr: '' }
      if (cmd === 'tmux' && args[0] === 'list-panes')
        return { code: 0, stdout: sessionExists ? 'devdock-svc-a 0\n' : '', stderr: '' }
      if (cmd === 'kubectl' && args[0] === 'get')
        return {
          code: 0,
          stdout: args[1] === 'deployments' ? '{"items":[]}' : podsJson,
          stderr: '',
        }
      return { code: 0, stdout: '', stderr: '' }
    })
    const spawns: string[] = []
    const broker = new PtyBroker((file) => {
      spawns.push(file)
      return {
        onData: () => {},
        onExit: () => {},
        write: () => {},
        resize: () => {},
        kill: () => {},
      }
    })
    const svc = new Service({ roots: [root], stateFile }, { runner, broker })
    svc.rescan()
    await svc.reconcileAll()

    // No managed session yet → the primary falls back to a pod shell.
    const first = await svc.openRegisteredTerminal({ repo: 'svc-a', kind: 'auto' })
    expect(first.attach).toBe('pod')
    expect(spawns).toEqual(['devspace'])

    // A dev session appears (workload started): the pod-shell primary is stale —
    // the next open closes it and attaches the tmux session instead.
    sessionExists = true
    const second = await svc.openRegisteredTerminal({ repo: 'svc-a', kind: 'auto' })
    expect(second.id).not.toBe(first.id)
    expect(second.attach).toBe('tmux')
    expect(spawns).toEqual(['devspace', 'tmux'])
    expect(
      svc
        .listTerminals()
        .filter((t) => t.alive)
        .map((t) => t.id),
    ).toEqual([second.id])
  })

  it('streams locally observed pod logs for a foreign owner while refusing mutations and terminals', async () => {
    const peer = 'bbbbbbbb-2222-4222-8222-222222222222'
    const claim = `devdock-owner-${createHash('sha256').update('svc-a').digest('hex').slice(0, 32)}`
    const base = cannedRunner(READY_PODS, false)
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'kubectl' && args.includes('configmaps'))
        return { code: 0, stdout: `${claim}\tsvc-a\t${peer}\n`, stderr: '' }
      if (cmd === 'kubectl' && args.includes('configmap'))
        return {
          code: 0,
          stdout: JSON.stringify({ data: { instance: peer, deployment: 'svc-a' } }),
          stderr: '',
        }
      return base(cmd, args)
    })
    const { spawner, spawns } = fakeStreamSpawner()
    const svc = new Service(
      { roots: [root], stateFile, instanceId: 'local' },
      { runner, streamSpawner: spawner },
    )
    svc.rescan()
    try {
      await svc.reconcileAll()
      expect((await svc.listWithOwnership())[0]?.workloads[0]?.ownerInstanceId).toBe(peer)
      const off = svc.subscribeLogs('svc-a', () => undefined)
      expect(spawns).toContainEqual({
        cmd: 'kubectl',
        args: ['logs', '-f', 'svc-a-app-devspace-1', '-n', 'ns'],
      })
      expect(() => svc.logs('svc-a')).not.toThrow()
      off()
      await expect(svc.start('svc-a')).rejects.toThrow(`owned by instance ${peer}`)
      await expect(svc.openRegisteredTerminal({ repo: 'svc-a' })).rejects.toThrow(
        `owned by instance ${peer}`,
      )
      expect(
        runner.mock.calls.some(
          ([cmd, args]) =>
            cmd === 'kubectl' && ['create', 'delete', 'apply'].includes(args[0] ?? ''),
        ),
      ).toBe(false)
    } finally {
      await svc.stopLoop()
    }
  })

  it('narrates verb activity into the repo logs, even with no pods', async () => {
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false) },
    )
    svc.rescan()
    const seen: string[] = []
    const unsub = svc.subscribeLogs('svc-a', (l) => seen.push(l))
    await svc.build('svc-a')
    expect(seen[0]).toBe('$ devspace deploy -n ns')
    expect(seen).toContain('✓ devspace deploy -n ns')
    expect(seen.at(-1)).toContain('callers with pooled connections may need a restart')
    unsub()

    await svc.stop('svc-a')
    const lines = svc.logs('svc-a')
    expect(lines).toContain('$ devspace purge -n ns')
    expect(lines).toContain('✓ devspace purge -n ns')
  })

  it('start mirrors the dev pane to the on-disk dev log only — never into Logs', async () => {
    const runner = cannedRunner('{"items":[]}', true)
    const { spawner, spawns } = fakeStreamSpawner()
    const svc = new Service({ roots: [root], stateFile }, { runner, streamSpawner: spawner })
    svc.rescan()
    await svc.start('svc-a')

    expect(runner).toHaveBeenCalledWith('tmux', [
      'pipe-pane',
      '-t',
      '=devdock-svc-a:',
      expect.stringContaining('svc-a.dev.log'),
    ])
    // The pane is the Terminal panel's content; tailing it into the log hub
    // would make Logs a duplicate of the Terminal. Only the verb marker lands.
    expect(spawns.map((s) => s.cmd)).not.toContain('tail')
    expect(svc.logs('svc-a')[0]).toBe('$ devspace dev -n ns')
  })

  it('re-pipes a live session found on reconcile (daemon restart) and backfills mouse mode', async () => {
    const runner = cannedRunner('{"items":[]}', true)
    const { spawner, spawns } = fakeStreamSpawner()
    const svc = new Service({ roots: [root], stateFile }, { runner, streamSpawner: spawner })
    svc.rescan()
    await svc.reconcileAll()

    expect(runner).toHaveBeenCalledWith('tmux', expect.arrayContaining(['pipe-pane']))
    expect(runner).toHaveBeenCalledWith('tmux', [
      'set-option',
      '-t',
      '=devdock-svc-a:',
      'mouse',
      'on',
    ])
    expect(spawns.map((s) => s.cmd)).not.toContain('tail')
  })

  it('fires a queued startup command even when the daemon restarts mid-deploy', async () => {
    // start() queues the configured command while the pod is still deploying…
    const before = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', true), streamSpawner: fakeStreamSpawner().spawner },
    )
    before.rescan()
    before.setStartupCommand('svc-a', 'pnpm run dev')
    await before.start('svc-a')
    writeFileSync(
      join(root, 'logs', 'svc-a.dev.log'),
      'term  Opening shell to svc-a\ndevspace ./app # \n',
    ) // shell is open

    // …the daemon restarts inside the deploy window (fresh Service, same store),
    // and the pod only becomes ready on the new process's watch.
    const readyPod = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-app-1' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    vi.useFakeTimers()
    try {
      const runner = cannedRunner(readyPod, true)
      const after = new Service(
        { roots: [root], stateFile },
        { runner, streamSpawner: fakeStreamSpawner().spawner },
      )
      after.rescan()
      await after.reconcileAll()
      expect(after.get('svc-a')?.status).toBe('RUNNING_MANAGED')
      await vi.advanceTimersByTimeAsync(3000) // past the startup grace
      expect(runner).toHaveBeenCalledWith('tmux', [
        'send-keys',
        '-t',
        '=devdock-svc-a:',
        expect.stringContaining('then pnpm run dev; fi'),
        'Enter',
      ])

      // One shot per start: the queue entry was consumed with the send.
      runner.mockClear()
      await after.reconcileAll()
      await vi.advanceTimersByTimeAsync(3000)
      expect(runner).not.toHaveBeenCalledWith('tmux', expect.arrayContaining(['send-keys']))
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['replacement', 'container restart'])(
    'replays startup once after %s, without deploying the parent',
    async (change) => {
      let name = 'svc-a-app-1'
      let restarts = 0
      let ready = true
      const base = cannedRunner('{"items":[]}', true)
      const runner = vi.fn(async (cmd: string, args: string[]) => {
        if (cmd === 'kubectl' && args[0] === 'get' && args[1] === 'pods') {
          return {
            code: 0,
            stderr: '',
            stdout: JSON.stringify({
              items: [
                {
                  metadata: { name },
                  status: {
                    phase: 'Running',
                    containerStatuses: [{ ready, restartCount: restarts }],
                  },
                },
              ],
            }),
          }
        }
        return base(cmd, args)
      })
      const createService = () =>
        new Service(
          { roots: [root], stateFile },
          {
            runner,
            streamSpawner: fakeStreamSpawner().spawner,
          },
        )
      const svc = createService()
      svc.rescan()
      svc.setStartupCommand('svc-a', 'python main.py')
      mkdirSync(join(root, 'logs'), { recursive: true })
      const devLog = join(root, 'logs', 'svc-a.dev.log')
      const banner = (pod: string) =>
        `term  Opening shell to app:${pod} (pod:container)\ndevspace ./app # \n`
      const original = banner(name)
      writeFileSync(devLog, original)
      vi.useFakeTimers()
      try {
        await svc.reconcileAll()
        await vi.advanceTimersByTimeAsync(3000)
        expect(runner).not.toHaveBeenCalledWith('tmux', expect.arrayContaining(['send-keys']))
        ready = false
        if (change === 'replacement') name = 'svc-a-app-2'
        else restarts++
        await svc.reconcileAll()
        await vi.advanceTimersByTimeAsync(3000)
        expect(runner).not.toHaveBeenCalledWith('tmux', expect.arrayContaining(['send-keys']))
        ready = true
        // Reconciliation after a daemon restart must still remember the previous pod.
        svc.stopLoop()
        const resumed = createService()
        resumed.rescan()
        await resumed.reconcileAll()
        await vi.advanceTimersByTimeAsync(31_000)
        expect(runner).not.toHaveBeenCalledWith('tmux', expect.arrayContaining(['send-keys']))
        writeFileSync(devLog, original + banner('another-workload'))
        await resumed.reconcileAll()
        await vi.advanceTimersByTimeAsync(3000)
        expect(runner).not.toHaveBeenCalledWith('tmux', expect.arrayContaining(['send-keys']))
        writeFileSync(devLog, original + banner('another-workload') + banner(name))
        await resumed.reconcileAll()
        await resumed.reconcileAll()
        await vi.advanceTimersByTimeAsync(3000)
        await resumed.reconcileAll()
        await vi.advanceTimersByTimeAsync(3000)
        resumed.stopLoop()
        expect(
          runner.mock.calls.filter(([cmd, args]) => cmd === 'tmux' && args[0] === 'send-keys'),
        ).toHaveLength(1)
        expect(runner.mock.calls.some(([cmd]) => cmd === loginShell)).toBe(false)
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('holds the startup command until the dev shell opens after the initial sync', async () => {
    const before = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', true), streamSpawner: fakeStreamSpawner().spawner },
    )
    before.rescan()
    before.setStartupCommand('svc-a', 'pnpm run dev')
    await before.start('svc-a')
    const readyPod = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-app-1' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    vi.useFakeTimers()
    try {
      const runner = cannedRunner(readyPod, true)
      const after = new Service(
        { roots: [root], stateFile },
        { runner, streamSpawner: fakeStreamSpawner().spawner },
      )
      after.rescan()
      await after.reconcileAll()
      await vi.advanceTimersByTimeAsync(3000)
      expect(runner).not.toHaveBeenCalledWith('tmux', expect.arrayContaining(['send-keys']))
      writeFileSync(
        join(root, 'logs', 'svc-a.dev.log'),
        'term  Opening shell to svc-a:app (pod:container)\ndevspace ./app # \n',
      )
      await after.reconcileAll()
      await vi.advanceTimersByTimeAsync(3000)
      expect(runner).toHaveBeenCalledWith('tmux', [
        'send-keys',
        '-t',
        '=devdock-svc-a:',
        expect.stringContaining('then pnpm run dev; fi'),
        'Enter',
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for pod readiness before startup injection and log tailing', async () => {
    const before = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', true), streamSpawner: fakeStreamSpawner().spawner },
    )
    before.rescan()
    before.setStartupCommand('svc-a', 'pnpm run dev')
    await before.start('svc-a')
    writeFileSync(
      join(root, 'logs', 'svc-a.dev.log'),
      'term  Opening shell to svc-a\ndevspace ./app # \n',
    ) // shell is open

    let ready = false
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'tmux' && args[0] === 'has-session') {
        return { code: 0, stdout: '', stderr: '' }
      }
      if (cmd === 'tmux' && args[0] === 'list-panes') {
        return { code: 0, stdout: 'devdock-svc-a 0\n', stderr: '' }
      }
      if (cmd === 'kubectl' && args[0] === 'get') {
        const items =
          args[1] === 'deployments'
            ? []
            : [
                {
                  metadata: { name: 'svc-a-app-1' },
                  status: {
                    phase: ready ? 'Running' : 'Pending',
                    containerStatuses: [{ ready, restartCount: 0 }],
                  },
                },
              ]
        return { code: 0, stdout: JSON.stringify({ items }), stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    const { spawner, spawns } = fakeStreamSpawner()

    vi.useFakeTimers()
    try {
      const after = new Service({ roots: [root], stateFile }, { runner, streamSpawner: spawner })
      after.rescan()
      await after.reconcileAll()
      expect(after.get('svc-a')?.status).toBe('BUILDING')
      after.logs('svc-a')
      await vi.advanceTimersByTimeAsync(3000)

      expect(spawns).toEqual([])
      expect(runner).not.toHaveBeenCalledWith('tmux', expect.arrayContaining(['send-keys']))
      expect(new StateStore(stateFile).getPendingStartup('svc-a')).toBe('pnpm run dev')

      ready = true
      await after.reconcileAll()
      after.logs('svc-a')
      await vi.advanceTimersByTimeAsync(3000)

      expect(spawns).toContainEqual({
        cmd: 'kubectl',
        args: ['logs', '-f', 'svc-a-app-1', '-n', 'ns'],
      })
      expect(runner).toHaveBeenCalledWith('tmux', [
        'send-keys',
        '-t',
        '=devdock-svc-a:',
        expect.stringContaining('then pnpm run dev; fi'),
        'Enter',
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('queues the startup command configured for the selected pod type', async () => {
    mkdirSync(join(root, 'svc-multi'), { recursive: true })
    writeFileSync(
      join(root, 'svc-multi', 'devspace.yaml'),
      [
        'name: svc-multi',
        'vars:',
        '  WORKLOAD_TYPE:',
        '    question: pod type',
        '    default: api',
        '    options: [api, worker]',
      ].join('\n'),
    )
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false), streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    svc.setStartupCommand('svc-multi', 'pnpm api', 'api')
    svc.setStartupCommand('svc-multi', 'pnpm worker', 'worker')

    expect(svc.getStartupCommands('svc-multi')).toEqual({
      api: 'pnpm api',
      worker: 'pnpm worker',
    })
    await svc.start('svc-multi', 'worker')
    expect(new StateStore(stateFile).getPendingStartup('svc-multi::worker')).toBe('pnpm worker')
  })

  it('stop clears a still-queued startup command — a canceled start must not fire later', async () => {
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', true), streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    svc.setStartupCommand('svc-a', 'pnpm run dev')
    await svc.start('svc-a')
    await svc.stop('svc-a')
    expect(new StateStore(stateFile).getPendingStartup('svc-a')).toBeUndefined()
  })

  it('restart redeploys without purging: deploy then dev', async () => {
    const runner = cannedRunner('{"items":[]}', false)
    const { spawner } = fakeStreamSpawner()
    const svc = new Service({ roots: [root], stateFile }, { runner, streamSpawner: spawner })
    svc.rescan()
    await svc.restart('svc-a')
    const shellCmds = runner.mock.calls
      .filter((c) => c[0] === loginShell)
      .map((c) => (c[1] as string[])[1] ?? '')
    // No purge: it would only flip the Ingress to the UAT proxy and back.
    expect(shellCmds.some((c) => c.includes('devspace purge'))).toBe(false)
    expect(shellCmds.some((c) => c.includes('devspace reset pods'))).toBe(false)
    expect(shellCmds.some((c) => c.includes('devspace deploy'))).toBe(true)
    expect(runner).toHaveBeenCalledWith('tmux', expect.arrayContaining(['new-session']))
  })

  it('restart drops an existing replacement pod first so dev pulls the new image', async () => {
    const devPod = JSON.stringify({
      items: [
        {
          metadata: { name: 'svc-a-devspace-1' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    const runner = cannedRunner(devPod, true)
    const { spawner } = fakeStreamSpawner()
    const svc = new Service({ roots: [root], stateFile }, { runner, streamSpawner: spawner })
    svc.rescan()
    await svc.restart('svc-a')
    const shellCmds = runner.mock.calls
      .filter((c) => c[0] === loginShell)
      .map((c) => (c[1] as string[])[1] ?? '')
    const reset = shellCmds.findIndex((c) => c.includes('devspace reset pods'))
    const deploy = shellCmds.findIndex((c) => c.includes('devspace deploy'))
    expect(reset).toBeGreaterThanOrEqual(0)
    expect(deploy).toBeGreaterThan(reset)
    expect(shellCmds.some((c) => c.includes('devspace purge'))).toBe(false)
  })

  it('namespaceInfo unions the context namespace, remembered ones, and repo-declared ones', async () => {
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'kubectl' && args[0] === 'config' && args[1] === 'view')
        return { code: 0, stdout: 'saibhushan\n', stderr: '' }
      if (cmd === 'kubectl') return { code: 0, stdout: '{"items":[]}', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    })
    const svc = new Service({ roots: [root], stateFile }, { runner })
    svc.rescan()
    const info = await svc.namespaceInfo()
    expect(info.current).toBe('saibhushan')
    // svc-a's config declares `namespace: ns` — offered alongside the current
    expect(info.known).toEqual(expect.arrayContaining(['ns', 'saibhushan']))
  })

  it('setNamespace switches the kube context (the kn alias) and remembers the namespace', async () => {
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'kubectl' && args[0] === 'config' && args[1] === 'view')
        return { code: 0, stdout: 'saibhushan', stderr: '' }
      if (cmd === 'kubectl') return { code: 0, stdout: '{"items":[]}', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    })
    const svc = new Service({ roots: [root], stateFile }, { runner })
    svc.rescan()
    const info = await svc.setNamespace('panels')
    expect(runner).toHaveBeenCalledWith('kubectl', [
      'config',
      'set-context',
      '--current',
      '--namespace=panels',
    ])
    expect(info.known).toContain('panels')
    await expect(svc.setNamespace('Not A Namespace!')).rejects.toThrow(/invalid namespace/)
    // let the switch-triggered background reconcile settle before teardown
    await new Promise((r) => setTimeout(r, 0))
  })

  it('pins a session to the namespace it started in and releases the pin on stop', async () => {
    mkdirSync(join(root, 'svc-b'), { recursive: true })
    writeFileSync(join(root, 'svc-b', 'devspace.yaml'), 'name: svc-b\ndeployments:\n  app: {}\n')
    let contextNs = 'saibhushan'
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'kubectl' && args[0] === 'config' && args[1] === 'view')
        return { code: 0, stdout: contextNs, stderr: '' }
      if (cmd === 'kubectl') return { code: 0, stdout: '{"items":[]}', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    await svc.start('svc-b')

    // `devspace dev` ran pinned to the start-time context namespace
    // (the inner command is login-shell wrapped, so quotes are nested/escaped)
    const dev = runner.mock.calls.find(
      (c) => c[0] === 'tmux' && (c[1] as string[])[0] === 'new-session',
    )
    expect(String((dev?.[1] as string[]).at(-1))).toMatch(/devspace dev -n \S*saibhushan/)

    // the user switches the global namespace — svc-b's cluster queries still
    // target its own namespace, so its pods can't "disappear" and get retired
    contextNs = 'panels'
    runner.mockClear()
    await svc.reconcileAll()
    expect(runner).toHaveBeenCalledWith(
      'kubectl',
      ['get', 'pods', '-o', 'json', '-n', 'saibhushan'],
      { timeoutMs: CLUSTER_READ_TIMEOUT_MS },
    )

    // stop purges in the pinned namespace, then releases the pin…
    runner.mockClear()
    await svc.stop('svc-b')
    const purge = runner.mock.calls.find(
      (c) => c[0] === loginShell && String((c[1] as string[])[1]).includes('devspace purge'),
    )
    expect(String((purge?.[1] as string[])[1])).toContain("-n 'saibhushan'")

    // …so the next start pins to wherever the context points now
    runner.mockClear()
    await svc.start('svc-b')
    const dev2 = runner.mock.calls.find(
      (c) => c[0] === 'tmux' && (c[1] as string[])[0] === 'new-session',
    )
    expect(String((dev2?.[1] as string[]).at(-1))).toMatch(/devspace dev -n \S*panels/)
  })

  it('restart holds one RESTARTING status, never flickering through STOPPED/DEPLOYED', async () => {
    const runner = cannedRunner('{"items":[]}', false)
    const { spawner } = fakeStreamSpawner()
    const svc = new Service({ roots: [root], stateFile }, { runner, streamSpawner: spawner })
    svc.rescan()
    await svc.reconcileAll() // settle initial STOPPED
    const seen: string[] = []
    svc.events.on('status', (s) => seen.push(s.status))
    await svc.restart('svc-a')
    // RESTARTING is surfaced once up front and held across purge→deploy→dev; the
    // intermediate STOPPED/DEPLOYED the steps pass through are never emitted.
    expect(seen[0]).toBe('RESTARTING')
    expect(seen).not.toContain('DEPLOYED')
    expect(seen.at(-1)).not.toBe('RESTARTING') // settles to the real status at the end
  })

  it('refuses verbs while kubernetes login is required, without spawning devspace', async () => {
    const runner = cannedRunner('{"items":[]}', false)
    const ensure = vi.fn()
    const auth = {
      snapshot: () => ({
        oidc: true,
        phase: 'login_required',
        message: 'kubernetes login required — sign in from the office network',
        checkedAt: Date.now(),
      }),
      ensure,
      kubectlAllowed: () => true,
      init: async () => ({ oidc: true, phase: 'login_required', checkedAt: Date.now() }),
    } as unknown as AuthManager
    const svc = new Service({ roots: [root], stateFile }, { runner, auth })
    svc.rescan()
    const r = await svc.start('svc-a')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('kubernetes auth')
    // the verb never reached tmux/devspace
    expect(runner.mock.calls.some((c) => c[0] === 'tmux' && c[1][0] === 'new-session')).toBe(false)
    // …and the failure is narrated into the workload's log hub
    expect(svc.logs('svc-a').some((l) => l.includes('office network'))).toBe(true)
    expect(ensure).not.toHaveBeenCalled()
  })

  it('returns start promptly while Kubernetes login is still in progress', async () => {
    const runner = cannedRunner('{"items":[]}', false)
    const ensure = vi.fn(() => new Promise(() => undefined))
    const auth = {
      snapshot: () => ({
        oidc: true,
        phase: 'login_required' as const,
        message: 'Kubernetes login required',
        checkedAt: Date.now(),
      }),
      ensure,
      kubectlAllowed: () => true,
      init: async () => ({ oidc: true, phase: 'login_required', checkedAt: Date.now() }),
    } as unknown as AuthManager
    const svc = new Service({ roots: [root], stateFile }, { runner, auth })
    svc.rescan()

    const result = await Promise.race([
      svc.start('svc-a'),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('start hung on login')), 50),
      ),
    ])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Kubernetes login required')
    expect(runner.mock.calls.some((c) => c[0] === 'tmux' && c[1][0] === 'new-session')).toBe(false)
    expect(ensure).not.toHaveBeenCalled()
  })

  it('refuses start/build while the AWS credential cannot be warmed', async () => {
    const runner = cannedRunner('{"items":[]}', false)
    const awsCreds = {
      status: () => ({ state: 'ok' }),
      configured: () => true,
      fresh: () => false,
      warm: async () => ({ ok: false, message: 'AWS sign-in did not complete in time' }),
    } as unknown as AwsCreds
    const svc = new Service({ roots: [root], stateFile }, { runner, awsCreds })
    svc.rescan()
    for (const r of [await svc.start('svc-a'), await svc.build('svc-a')]) {
      expect(r.code).toBe(1)
      expect(r.stderr).toContain('aws auth')
    }
    // the verb never reached tmux/devspace — no racing aws-cli-oidc logins
    expect(runner.mock.calls.some((c) => c[0] === 'tmux' && c[1][0] === 'new-session')).toBe(false)
    expect(svc.logs('svc-a').some((l) => l.includes('did not complete in time'))).toBe(true)
  })

  it('returns the open AWS sign-in URL instead of blocking a direct verb on it', async () => {
    const warm = vi.fn(() => new Promise(() => {}))
    const awsCreds = {
      status: () => ({ state: 'pending', loginUrl: 'https://sso.example/login' }),
      configured: () => true,
      fresh: () => false,
      warm,
    } as unknown as AwsCreds
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false), awsCreds },
    )
    svc.rescan()
    const r = await svc.build('svc-a')
    expect(r).toMatchObject({ code: 1, stderr: expect.stringContaining('sso.example/login') })
    expect(warm).not.toHaveBeenCalled()
  })

  it('shows pending AWS sign-in on the restart receipt before deploying', async () => {
    const runner = cannedRunner(READY_PODS, false)
    let finishAuth = (_: { ok: boolean; message: string }) => {}
    const awsCreds = {
      status: () => ({ state: 'pending' }),
      configured: () => true,
      fresh: () => false,
      warm: (onSignInPending: () => void) => {
        onSignInPending()
        return new Promise((resolve) => {
          finishAuth = resolve
        })
      },
    } as unknown as AwsCreds
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, awsCreds, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    await svc.reconcileAll()

    const op = await svc.beginOperation('svc-a', 'restart')
    await vi.waitFor(() => {
      const snapshot = svc.getOperation(op.id)
      expect(snapshot).toMatchObject({ stage: 'waiting-for-aws-sign-in', state: 'active' })
      expect(snapshot.logs.at(-1)?.message).toContain('devdock_auth_status')
    })
    expect(runner.mock.calls.some(([, args]) => args[1]?.includes('devspace deploy'))).toBe(false)
    finishAuth({ ok: false, message: 'AWS sign-in did not complete in time' })
    await vi.waitFor(() => expect(svc.getOperation(op.id).state).toBe('failed'))
    expect(svc.getOperation(op.id).logs.at(-1)?.message).toContain('did not complete in time')
  })

  it('starts normally once the AWS credential warms', async () => {
    const runner = cannedRunner('{"items":[]}', false)
    const warm = vi.fn(async () => ({ ok: true }))
    const awsCreds = {
      status: () => ({ state: 'ok' }),
      configured: () => true,
      fresh: () => false,
      warm,
    } as unknown as AwsCreds
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, awsCreds, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    const r = await svc.start('svc-a')
    expect(r.code).toBe(0)
    expect(warm).toHaveBeenCalledTimes(1)
    expect(runner.mock.calls.some((c) => c[0] === 'tmux' && c[1][0] === 'new-session')).toBe(true)
  })

  it('gates reconcile kubectl calls through the auth manager', async () => {
    const runner = cannedRunner('{"items":[]}', false)
    const auth = {
      snapshot: () => ({ oidc: true, phase: 'login_required', checkedAt: Date.now() }),
      kubectlAllowed: (args: string[]) => args[0] === 'config',
      init: async () => ({ oidc: true, phase: 'login_required', checkedAt: Date.now() }),
    } as unknown as AuthManager
    const svc = new Service({ roots: [root], stateFile }, { runner, auth })
    svc.rescan()
    await svc.reconcileAll()
    // no kubectl API call leaked past the gate (each would spawn a kubelogin)
    expect(runner.mock.calls.some((c) => c[0] === 'kubectl' && c[1][0] !== 'config')).toBe(false)
  })
})

const READY_PODS = JSON.stringify({
  items: [
    {
      metadata: { name: 'svc-a-app-devspace-1' },
      status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
    },
  ],
})

/** cannedRunner plus a hook for kubectl exec / kubectl logs calls. */
function execRunner(
  onExec: (args: string[]) => RunResult,
  podsJson = READY_PODS,
  onLogs?: (args: string[]) => RunResult,
) {
  const base = cannedRunner(podsJson, true)
  return vi.fn(async (cmd: string, args: string[], opts?: object): Promise<RunResult> => {
    if (cmd === 'kubectl' && args[0] === 'exec') return onExec(args)
    if (cmd === 'kubectl' && args[0] === 'logs' && onLogs) return onLogs(args)
    return base(cmd, args, opts as never)
  })
}

async function reconciledService(runner: ReturnType<typeof execRunner>) {
  const svc = new Service(
    { roots: [root], stateFile },
    { runner, streamSpawner: fakeStreamSpawner().spawner },
  )
  svc.rescan()
  await svc.reconcileAll()
  return svc
}

describe('Service.runInWorkload', () => {
  it.each([true, false])(
    'never execs into a terminating pod (replacement: %s)',
    async (replacement) => {
      const ready = {
        metadata: { name: 'svc-a-app-devspace-1' },
        status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
      }
      const runner = execRunner(
        () => ({ code: 0, stdout: 'ok', stderr: '' }),
        JSON.stringify({
          items: [
            {
              ...ready,
              metadata: {
                name: 'svc-a-app-devspace-terminating',
                deletionTimestamp: '2026-11-03T13:06:33Z',
              },
            },
            ...(replacement ? [ready] : []),
          ],
        }),
      )
      const svc = await reconciledService(runner)
      const result = await svc.runInWorkload('svc-a', 'true')
      if (replacement) {
        expect(result.ok).toBe(true)
        expect(result.pod).toBe('svc-a-app-devspace-1')
      } else {
        expect(result.ok).toBe(false)
        expect(result.infraError).toBeDefined()
        expect(
          runner.mock.calls.some(([cmd, args]) => cmd === 'kubectl' && args[0] === 'exec'),
        ).toBe(false)
      }
    },
  )

  it('execs into the ready dev pod and reports the real exit code', async () => {
    const runner = execRunner(() => ({ code: 0, stdout: '3 passed\n', stderr: '' }))
    const svc = await reconciledService(runner)
    const r = await svc.runInWorkload('svc-a', 'pytest -q')
    expect(r.ok).toBe(true)
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toBe('3 passed\n')
    expect(r.pod).toBe('svc-a-app-devspace-1')
    expect(r.infraError).toBeUndefined()
    expect(runner).toHaveBeenCalledWith(
      'kubectl',
      ['exec', 'svc-a-app-devspace-1', '-n', 'ns', '--', 'sh', '-c', 'pytest -q'],
      { timeoutMs: 120_000, maxOutputBytes: 1024 * 1024 },
    )
  })

  it('a failing command is NOT an infra error', async () => {
    const runner = execRunner(() => ({ code: 2, stdout: '', stderr: '1 test failed' }))
    const svc = await reconciledService(runner)
    const r = await svc.runInWorkload('svc-a', 'pytest -q')
    expect(r.ok).toBe(false)
    expect(r.exitCode).toBe(2)
    expect(r.infraError).toBeUndefined()
  })

  it('kubectl-side failures are flagged as infra errors', async () => {
    const runner = execRunner(() => ({
      code: 1,
      stdout: '',
      stderr: 'Error from server: error dialing backend: connect: connection refused',
    }))
    const svc = await reconciledService(runner)
    const r = await svc.runInWorkload('svc-a', 'pytest -q')
    expect(r.ok).toBe(false)
    expect(r.infraError).toContain('kubectl exec failed')
  })

  it('no running pod is an infra error, not a command failure', async () => {
    const runner = execRunner(() => ({ code: 0, stdout: '', stderr: '' }), '{"items":[]}')
    const svc = await reconciledService(runner)
    const r = await svc.runInWorkload('svc-a', 'pytest -q')
    expect(r.ok).toBe(false)
    expect(r.infraError).toContain('no running pod')
  })

  it('propagates timedOut and truncated from the runner', async () => {
    const runner = execRunner(() => ({
      code: -1,
      stdout: 'partial',
      stderr: '',
      timedOut: true,
      truncated: true,
    }))
    const svc = await reconciledService(runner)
    const r = await svc.runInWorkload('svc-a', 'sleep 999', { timeoutMs: 50 })
    expect(r.ok).toBe(false)
    expect(r.timedOut).toBe(true)
    expect(r.truncated).toBe(true)
  })
})

describe('Service.queryLogs', () => {
  const pipeFile = () => join(root, 'logs', 'svc-a.dev.log')
  const writePipe = (content: string) => {
    mkdirSync(join(root, 'logs'), { recursive: true })
    writeFileSync(pipeFile(), content)
  }

  it('application source reads the pipe file and resumes via cursor', async () => {
    const runner = execRunner(() => ({ code: 0, stdout: '', stderr: '' }))
    const svc = await reconciledService(runner)
    writePipe('boot ok\nlistening on :8000\n')
    const first = await svc.queryLogs('svc-a', { source: 'application' })
    expect(first.source).toBe('application')
    expect(first.lines).toEqual(['boot ok', 'listening on :8000'])
    expect(first.cursor).toMatch(/^f:\d+:\d+$/)

    appendFileSync(pipeFile(), 'request handled\n')
    const second = await svc.queryLogs('svc-a', { source: 'application', cursor: first.cursor })
    expect(second.lines).toEqual(['request handled'])
    expect(second.resync).toBeFalsy()
  })

  it('a stale-generation cursor resyncs from the tail instead of erroring', async () => {
    const runner = execRunner(() => ({ code: 0, stdout: '', stderr: '' }))
    const svc = await reconciledService(runner)
    writePipe('a\nb\nc\n')
    const r = await svc.queryLogs('svc-a', { source: 'application', cursor: 'f:99:4', tail: 2 })
    expect(r.resync).toBe(true)
    expect(r.lines).toEqual(['b', 'c'])
  })

  it('auto picks application when the pipe file exists, devdock when nothing runs', async () => {
    const runner = execRunner(() => ({ code: 0, stdout: '', stderr: '' }), '{"items":[]}')
    const svc = await reconciledService(runner)
    expect((await svc.queryLogs('svc-a')).source).toBe('devdock')
    writePipe('hello\n')
    expect((await svc.queryLogs('svc-a')).source).toBe('application')
  })

  it('auto ignores a stale application pipe when only an external pod is active', async () => {
    const base = cannedRunner(READY_PODS, false)
    const runner = vi.fn(async (cmd: string, args: string[], opts?: object): Promise<RunResult> => {
      if (cmd === 'kubectl' && args[0] === 'logs') {
        return { code: 0, stdout: 'current container log\n', stderr: '' }
      }
      return base(cmd, args, opts as never)
    })
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    await svc.reconcileAll()
    writePipe('stale managed-session log\n')

    const result = await svc.queryLogs('svc-a')

    expect(svc.get('svc-a')?.status).toBe('RUNNING_EXTERNAL')
    expect(result.source).toBe('container')
    expect(result.lines).toEqual(['current container log'])
  })

  it('devdock source resumes from a hub cursor', async () => {
    const runner = execRunner(() => ({ code: 0, stdout: '', stderr: '' }))
    const svc = await reconciledService(runner)
    await svc.stop('svc-a') // narrates into the hub
    const first = await svc.queryLogs('svc-a', { source: 'devdock' })
    expect(first.lines.length).toBeGreaterThan(0)
    expect(first.cursor).toMatch(/^h:\d+$/)
    const second = await svc.queryLogs('svc-a', { source: 'devdock', cursor: first.cursor })
    expect(second.lines).toEqual([])
  })

  it('container source uses kubectl logs with --since-time on a cursor', async () => {
    const logsCalls: string[][] = []
    const runner = execRunner(
      () => ({ code: 0, stdout: '', stderr: '' }),
      READY_PODS,
      (args) => {
        logsCalls.push(args)
        return { code: 0, stdout: 'line1\nline2\n', stderr: '' }
      },
    )
    const svc = await reconciledService(runner)
    const first = await svc.queryLogs('svc-a', { source: 'container', tail: 50 })
    expect(first.lines).toEqual(['line1', 'line2'])
    expect(first.pod).toBe('svc-a-app-devspace-1')
    expect(first.cursor).toMatch(/^c:/)
    expect(logsCalls[0]).toContain('--tail')

    await svc.queryLogs('svc-a', { source: 'container', cursor: first.cursor })
    expect(logsCalls[1]?.some((a) => a.startsWith('--since-time='))).toBe(true)
  })

  it('contains filters the returned lines', async () => {
    const runner = execRunner(() => ({ code: 0, stdout: '', stderr: '' }))
    const svc = await reconciledService(runner)
    writePipe('ok start\nERROR boom\nok end\n')
    const r = await svc.queryLogs('svc-a', { source: 'application', contains: 'ERROR' })
    expect(r.lines).toEqual(['ERROR boom'])
  })
})

describe('Service replicas', () => {
  // A two-member repo (.devspace/<service>/ layout) — the shape replicas require.
  const makeParent = () => {
    for (const type of ['api', 'worker']) {
      const dir = join(root, 'parent', '.devspace', `parent-${type}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'devspace.yaml'),
        [
          `name: parent-${type}`,
          'namespace: ns',
          'vars:',
          `  WORKLOAD_TYPE: ${type}`,
          '  INGRESS_PATH: parent',
          'dev:',
          '  common:',
          '    labelSelector:',
          '      svc: ${WORKLOAD_NAME}',
        ].join('\n'),
      )
    }
  }
  const parentPath = () => join(root, 'parent')
  const replicaPath = (id: string) => join(root, `.devdock-${id}`)

  const newService = (runner = cannedRunner('{"items":[]}', false)) => {
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    return { svc, runner }
  }

  const routedCluster = () => {
    const base = cannedRunner('{"items":[]}', false)
    const parent = {
      metadata: { resourceVersion: '1', annotations: {} as Record<string, string> },
      spec: {
        type: 'ClusterIP',
        selector: { svc: 'parent-api', app: 'parent' } as Record<string, string>,
      },
    }
    const annotation = 'devdock.dev/replica-route'
    const claim = () => parent.metadata.annotations[annotation]
    const pods = [
      {
        metadata: { name: 'parent-r1-api-devspace-abc', uid: 'pod-1' },
        status: {
          phase: 'Running',
          containerStatuses: [{ ready: true, restartCount: 0 }],
          conditions: [{ type: 'Ready', status: 'True' }],
        },
      },
    ]
    let ready = false
    let extraPod = false
    let patchUnavailable = false
    let beforePatch: (() => Promise<void>) | undefined
    let beforeRemoval: (() => Promise<void>) | undefined
    const success = (data?: unknown) => ({
      code: 0,
      stdout: data === undefined ? '' : JSON.stringify(data),
      stderr: '',
    })
    const runner = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'git' && args[2] === 'worktree' && args[3] === 'remove') {
        await beforeRemoval?.()
        rmSync(args[5] ?? '', { recursive: true, force: true })
      }
      if (cmd === 'tmux' && args[0] === 'list-panes')
        return { code: 0, stdout: ready ? 'devdock-parent-r1-api 0\n' : '', stderr: '' }
      if (cmd === 'kubectl') {
        if (args[0] === 'config' && args[1] === 'current-context')
          return { code: 0, stdout: 'dev-context\n', stderr: '' }
        if (args[0] === 'get' && args[1] === 'service') {
          if (args[2] === 'parent-api') return success(parent)
          if (args[2] === 'parent-r1-api')
            return success({
              metadata: { resourceVersion: '2' },
              spec: { type: 'ClusterIP', selector: { svc: 'parent-r1-api' } },
            })
          return success()
        }
        if (args[0] === 'get' && args[1] === 'pods') {
          return success({
            items: ready
              ? [
                  ...pods,
                  ...(extraPod && args.includes('-l')
                    ? [{ metadata: { name: 'parent-api-abc', uid: 'parent' } }]
                    : []),
                ]
              : [],
          })
        }
        if (args[0] === 'patch' && args[1] === 'service') {
          const ops = JSON.parse(args[args.indexOf('-p') + 1] ?? '') as {
            op: string
            path: string
            value?: unknown
          }[]
          expect(args).toContain('dev-context')
          if (beforePatch) await beforePatch()
          if (patchUnavailable || ops[0]?.value !== parent.metadata.resourceVersion)
            return { code: 1, stdout: '', stderr: 'patch rejected' }
          for (const op of ops.slice(1)) {
            if (op.op === 'remove') delete parent.metadata.annotations[annotation]
            else if (op.path.endsWith('/selector'))
              parent.spec.selector = op.value as Record<string, string>
            else parent.metadata.annotations[annotation] = op.value as string
          }
          parent.metadata.resourceVersion = String(Number(parent.metadata.resourceVersion) + 1)
          return success()
        }
      }
      return base(cmd, args)
    })
    const daemon = (file = stateFile) => {
      const svc = new Service(
        { roots: [root], stateFile: file },
        {
          runner,
          streamSpawner: fakeStreamSpawner().spawner,
        },
      )
      svc.rescan()
      vi.spyOn(svc, 'start').mockResolvedValue(success())
      return svc
    }
    const synced = () => {
      mkdirSync(join(root, 'logs'), { recursive: true })
      writeFileSync(join(root, 'logs', 'parent-r1.api.dev.log'), 'Initial sync completed\n')
    }
    return {
      daemon,
      parent,
      claim,
      runner,
      beforePatch: (hook: () => Promise<void>) => {
        beforePatch = hook
      },
      beforeRemoval: (hook: () => Promise<void>) => {
        beforeRemoval = hook
      },
      synced,
      ready: (initialSync = true) => {
        ready = true
        if (initialSync) synced()
      },
      stripClaim: () => {
        delete parent.metadata.annotations[annotation]
        parent.metadata.resourceVersion = String(Number(parent.metadata.resourceVersion) + 1)
      },
      includeParentPod: (include: boolean) => {
        extraPod = include
      },
      patchUnavailable: (unavailable: boolean) => {
        patchUnavailable = unavailable
      },
    }
  }

  it('routes the default Service only after the replica is ready and restores the full selector on delete', async () => {
    makeParent()
    const cluster = routedCluster()
    const svc = cluster.daemon()
    const created = await svc.createReplica('parent', 'feature', { route: true })
    expect(created.route).toEqual({
      owner: created.id,
      workload: 'api',
      namespace: 'ns',
      service: 'parent-api',
      state: 'pending',
    })
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-api', app: 'parent' })

    cluster.ready()
    cluster.includeParentPod(true)
    await svc.reconcileAll()
    expect(svc.listReplicas()[0]?.route?.state).toBe('pending')
    cluster.includeParentPod(false)
    await svc.reconcileOne(created.id)
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-r1-api' })
    expect((await svc.lookupWithRoutes('parent'))?.replicaRoutes?.[0]).toMatchObject({
      owner: created.id,
      state: 'active',
    })
    await svc.deleteReplica(created.id)
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-api', app: 'parent' })
    expect(cluster.claim()).toBeUndefined()
    expect(svc.listReplicas()).toEqual([])
  })

  it('gives the route back when the replica fails to launch', async () => {
    makeParent()
    const cluster = routedCluster()
    const svc = cluster.daemon()
    vi.spyOn(svc, 'start').mockResolvedValue({ code: 1, stdout: '', stderr: 'dev failed' })
    const created = await svc.createReplica('parent', 'feature', { route: true })
    await vi.waitFor(() => expect(svc.listReplicas()[0]?.route?.state).toBe('released'))
    expect(cluster.claim()).toBeUndefined()
    expect(svc.getOperation(created.operationId ?? '')).toMatchObject({
      kind: 'replica_create',
      state: 'failed',
    })
  })

  it('waits for initial file sync even when the replacement pod is already ready', async () => {
    makeParent()
    const cluster = routedCluster()
    const svc = cluster.daemon()
    const created = await svc.createReplica('parent', 'feature', { route: true })
    cluster.ready(false)
    await svc.reconcileOne(created.id)
    expect(svc.listReplicas()[0]?.route?.state).toBe('pending')
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-api', app: 'parent' })

    cluster.synced()
    await svc.reconcileOne(created.id)
    expect(svc.listReplicas()[0]?.route?.state).toBe('active')
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-r1-api' })
  })

  it('activates a ready replacement even after >512 KiB of dev logs scroll past the sync marker', async () => {
    makeParent()
    const cluster = routedCluster()
    const svc = cluster.daemon()
    const created = await svc.createReplica('parent', 'feature', { route: true })
    cluster.ready(false)
    mkdirSync(join(root, 'logs'), { recursive: true })
    const noise = `${'x'.repeat(1023)}\n`.repeat(600)
    writeFileSync(join(root, 'logs', 'parent-r1.api.dev.log'), `Initial sync completed\n${noise}`)
    await svc.reconcileOne(created.id)
    expect(svc.listReplicas()[0]?.route?.state).toBe('active')
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-r1-api' })
  })

  it('refuses a second daemon claim when annotation loss leaves the Service pointing at a replica', async () => {
    makeParent()
    const cluster = routedCluster()
    const svc = cluster.daemon()
    const other = cluster.daemon(join(root, 'peer.json'))
    const created = await svc.createReplica('parent', 'feature', { route: true })
    cluster.ready()
    await svc.reconcileOne(created.id)
    cluster.stripClaim()
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-r1-api' })

    await expect(other.createReplica('parent', 'another', { route: true })).rejects.toThrow(
      'still selects replica parent-r1',
    )
    expect(cluster.claim()).toBeUndefined()
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-r1-api' })

    await svc.deleteReplica(created.id)
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-api', app: 'parent' })
    expect((await other.createReplica('parent', 'another', { route: true })).route?.state).toBe(
      'pending',
    )
  })

  it('restores the original selector before deleting a replica whose route annotation was stripped', async () => {
    makeParent()
    const cluster = routedCluster()
    const svc = cluster.daemon()
    const created = await svc.createReplica('parent', 'feature', { route: true })
    cluster.ready()
    await svc.reconcileOne(created.id)
    cluster.stripClaim()
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-r1-api' })

    cluster.patchUnavailable(true)
    await expect(svc.deleteReplica(created.id)).rejects.toThrow('patch rejected')
    expect(svc.listReplicas()[0]?.route?.state).toBe('restoring')
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-r1-api' })
    expect(cluster.runner).not.toHaveBeenCalledWith('helm', expect.arrayContaining(['uninstall']))

    cluster.patchUnavailable(false)
    await svc.deleteReplica(created.id)
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-api', app: 'parent' })
    expect(cluster.claim()).toBeUndefined()
    expect(svc.listReplicas()).toEqual([])
  })

  it('joins a simultaneous expiry to the manual delete and preserves the reused route', async () => {
    makeParent()
    const cluster = routedCluster()
    const svc = cluster.daemon()
    const created = await svc.createReplica('parent', 'old', { route: true })
    let finishFirst = () => {}
    let finishSecond = () => {}
    const first = new Promise<void>((resolve) => {
      finishFirst = resolve
    })
    const second = new Promise<void>((resolve) => {
      finishSecond = resolve
    })
    let attempts = 0
    cluster.beforeRemoval(() => (++attempts === 1 ? first : second))

    const manual = svc.deleteReplica(created.id)
    await vi.waitFor(() => expect(attempts).toBe(1))
    const expiry = svc.gcReplicas(created.createdAt + 3 * 24 * 60 * 60 * 1000)
    finishFirst()
    await manual
    const replacement = await svc.createReplica('parent', 'new', { route: true })
    finishSecond()

    expect(await expiry).toEqual([created.id])
    expect(attempts).toBe(1)
    expect(replacement.id).toBe(created.id)
    expect(svc.listReplicas()).toMatchObject([{ id: created.id, branch: 'new' }])
    const token = new StateStore(stateFile).getReplica(created.id)?.route?.token
    expect(token).toBeDefined()
    expect(JSON.parse(cluster.claim() ?? '{}')).toMatchObject({ token })
  })

  it('rejects concurrent claims across daemons until the owner explicitly releases the route', async () => {
    makeParent()
    const cluster = routedCluster()
    const svc = cluster.daemon()
    const other = cluster.daemon(join(root, 'peer.json'))
    const created = await svc.createReplica('parent', 'feature', {
      route: true,
      requestId: 'retry',
    })
    await expect(svc.createReplica('parent', 'feature', { requestId: 'retry' })).rejects.toThrow(
      'different options',
    )
    await expect(other.createReplica('parent', 'another', { route: true })).rejects.toThrow(
      `owned by replica ${created.id}`,
    )
    expect((await other.status('parent'))?.replicaRoutes?.[0]).toMatchObject({
      owner: created.id,
      state: 'pending',
    })
    await svc.releaseReplicaRoute(created.id)
    expect(svc.listReplicas()[0]?.route?.state).toBe('released')
    expect((await other.createReplica('parent', 'another', { route: true })).route?.state).toBe(
      'pending',
    )
  })

  it('uses the Service version to arbitrate two simultaneous claims', async () => {
    makeParent()
    const cluster = routedCluster()
    const svc = cluster.daemon()
    let arrived = 0
    let proceed: () => void = () => {}
    const bothRead = new Promise<void>((resolve) => {
      proceed = resolve
    })
    cluster.beforePatch(async () => {
      arrived++
      if (arrived === 2) proceed()
      await bothRead
    })
    const results = await Promise.allSettled([
      svc.createReplica('parent', 'first', { route: true }),
      svc.createReplica('parent', 'second', { route: true }),
    ])
    const result = results.find((result) => result.status === 'fulfilled')
    expect(result?.value.route?.state).toBe('pending')
    expect(results.find((result) => result.status === 'rejected')?.reason.message).toContain(
      `owned by replica ${result?.value.id}`,
    )
    expect(svc.listReplicas()).toEqual([result?.value])
  })

  it('reuses a routed request that retries before the cluster acknowledges it', async () => {
    makeParent()
    const cluster = routedCluster()
    const svc = cluster.daemon()
    let onPatch: () => void = () => {}
    let proceed: () => void = () => {}
    const patching = new Promise<void>((resolve) => {
      onPatch = resolve
    })
    const acknowledged = new Promise<void>((resolve) => {
      proceed = resolve
    })
    cluster.beforePatch(async () => {
      onPatch()
      await acknowledged
    })
    const options = { route: true, requestId: 'same-request' }
    const first = svc.createReplica('parent', 'feature', options)
    await patching
    let retried = false
    const retry = svc.createReplica('parent', 'feature', options).then((created) => {
      retried = true
      return created
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const completedBeforeClaim = retried
    proceed()
    const [created, reused] = await Promise.all([first, retry])
    expect(completedBeforeClaim).toBe(false)
    expect(reused).toEqual(created)
    expect(svc.listReplicas()).toHaveLength(1)
  })

  it.each(['expiry', 'restart'])(
    'restores a routed Service on %s and retries failed writes',
    async (cleanup) => {
      makeParent()
      const cluster = routedCluster()
      const original = cluster.daemon()
      const created = await original.createReplica('parent', 'feature', { route: true })
      cluster.ready()
      await original.reconcileOne(created.id)
      expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-r1-api' })

      cluster.patchUnavailable(true)
      const svc = cleanup === 'restart' ? cluster.daemon() : original
      const expire = () => svc.gcReplicas(created.createdAt + 3 * 24 * 60 * 60 * 1000)
      if (cleanup === 'expiry') expect(await expire()).toEqual([])
      else await svc.reconcileAll()
      expect(svc.listReplicas()[0]?.route?.state).toBe('restoring')
      expect(cluster.claim()).toBeDefined()

      cluster.patchUnavailable(false)
      if (cleanup === 'expiry') expect(await expire()).toEqual([created.id])
      else {
        await svc.reconcileAll()
        expect(svc.listReplicas()[0]?.route?.state).toBe('released')
      }
      expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-api', app: 'parent' })
      expect(cluster.claim()).toBeUndefined()
    },
  )

  it('restores the Service on restart even if the local route acknowledgement was lost', async () => {
    makeParent()
    const cluster = routedCluster()
    const original = cluster.daemon()
    const created = await original.createReplica('parent', 'feature', { route: true })
    cluster.ready()
    await original.reconcileOne(created.id)
    const store = new StateStore(stateFile)
    const route = store.getReplica(created.id)?.route
    if (!route) throw new Error('missing recovery target')
    store.updateReplica(created.id, { route: { ...route, state: 'pending' } })
    rmSync(replicaPath(created.id), { recursive: true, force: true })
    await cluster.daemon().reconcileAll()
    expect(cluster.parent.spec.selector).toEqual({ svc: 'parent-api', app: 'parent' })
    expect(cluster.claim()).toBeUndefined()
  })

  it('never overwrites a selector changed by another operator during the session', async () => {
    makeParent()
    const cluster = routedCluster()
    const svc = cluster.daemon()
    const created = await svc.createReplica('parent', 'feature', { route: true })
    cluster.ready()
    await svc.reconcileOne(created.id)
    cluster.parent.spec.selector = { svc: 'operator-selected' }
    await svc.reconcileOne(created.id)
    expect(svc.listReplicas()[0]?.route?.state).toBe('released')
    expect(cluster.parent.spec.selector).toEqual({ svc: 'operator-selected' })
    expect(cluster.claim()).toBeUndefined()
  })

  it('reuses a replica request across concurrent retries and daemon restarts', async () => {
    makeParent()
    const { svc, runner } = newService()
    const [first, retry] = await Promise.all([
      svc.createReplica('parent', 'feature-x', { requestId: 'retry-1' }),
      svc.createReplica('parent', 'feature-x', { requestId: 'retry-1' }),
    ])
    expect(retry.id).toBe(first.id)
    expect(
      runner.mock.calls.filter(([cmd, args]) => cmd === 'git' && args.includes('add')),
    ).toHaveLength(1)
    const restarted = newService().svc
    expect(
      (await restarted.createReplica('parent', 'feature-x', { requestId: 'retry-1' })).id,
    ).toBe(first.id)
    await expect(
      restarted.createReplica('parent', 'different', { requestId: 'retry-1' }),
    ).rejects.toThrow('different options')
    await expect(
      restarted.createReplica('parent', 'feature-x', { requestId: '../invalid' }),
    ).rejects.toThrow('invalid replica request')
  })

  it('creates a replica: detached worktree, generated configs, inherited startup', async () => {
    makeParent()
    const { svc, runner } = newService()
    svc.setStartupCommand('parent', 'python main.py', 'api')
    writeFileSync(join(parentPath(), '.env'), 'EXAMPLE=parent\n')

    const rec = await svc.createReplica('parent', 'feature-x')
    expect(rec.id).toBe('parent-r1')
    const env = join(rec.path, '.env')
    expect(readFileSync(env, 'utf8')).toBe('EXAMPLE=parent\n')
    expect(statSync(env).mode & 0o777).toBe(0o600)
    expect(runner).toHaveBeenCalledWith('git', [
      '-C',
      parentPath(),
      'worktree',
      'add',
      '--detach',
      replicaPath('parent-r1'),
      'feature-x',
    ])
    const generated = parseYaml(
      readFileSync(
        join(replicaPath('parent-r1'), '.devspace', 'parent-r1-api', 'devspace.yaml'),
        'utf8',
      ),
    )
    expect(generated.name).toBe('parent-r1-api')
    expect(generated.vars.INGRESS_PATH).toBe('parent-r1')
    expect(generated.vars.IMAGE_TAG).toBe('ns-parent-api')

    const repo = svc.listRepos().find((r) => r.id === 'parent-r1')
    expect(repo?.parentId).toBe('parent')
    expect(repo?.branch).toBe('feature-x')
    expect(repo?.workloads).toEqual(['api', 'worker'])
    expect(repo?.namespace).toBe('ns')
    expect(svc.getStartupCommands('parent-r1').api).toBe('python main.py')
    expect(new StateStore(stateFile).getReplica('parent-r1')?.branch).toBe('feature-x')

    // ids increment; a leftover dir from a crashed create also claims its id
    expect((await svc.createReplica('parent', 'other')).id).toBe('parent-r2')
    mkdirSync(replicaPath('parent-r3'), { recursive: true })
    expect((await svc.createReplica('parent', 'third')).id).toBe('parent-r4')
  })

  it('makes a replica worktree and its build inputs readable after a restrictive checkout', async () => {
    const base = cannedRunner('{"items":[]}', false)
    const runner = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'git' && args[2] === 'worktree' && args[3] === 'add') {
        const path = args[5] as string
        mkdirSync(path, { mode: 0o700 })
        writeFileSync(join(path, 'composer.json'), '{}', { mode: 0o600 })
        mkdirSync(join(path, 'scripts'))
        chmodSync(join(path, 'scripts'), 0o700)
        writeFileSync(join(path, 'scripts', 'entrypoint'), '#!/bin/sh', { mode: 0o700 })
      }
      if (cmd === 'chmod') return run(cmd, args)
      return base(cmd, args)
    })
    const { svc } = newService(runner)
    const replica = await svc.createReplica('svc-a', 'feature')
    expect(statSync(replica.path).mode & 0o777).toBe(0o755)
    expect(statSync(join(replica.path, 'composer.json')).mode & 0o777).toBe(0o644)
    expect(statSync(join(replica.path, 'scripts', 'entrypoint')).mode & 0o777).toBe(0o755)
  })

  it('rejects replica-of-replica and blank branches', async () => {
    makeParent()
    const { svc } = newService()
    await svc.createReplica('parent', 'feature-x')
    await expect(svc.createReplica('parent-r1', 'other')).rejects.toThrow(/replica of a replica/)
    await expect(svc.createReplica('parent', '  ')).rejects.toThrow(/branch required/)
  })

  it('creates a replica of a single-config repo from its root devspace.yaml', async () => {
    const { svc, runner } = newService()
    const parentConfig = join(root, 'svc-a', 'devspace.yaml')
    const originalParentConfig = readFileSync(parentConfig, 'utf8')
    const rec = await svc.createReplica('svc-a', 'feature-x')
    expect(rec.id).toBe('svc-a-r1')
    const wt = join(root, '.devdock-svc-a-r1')
    expect(runner).toHaveBeenCalledWith('git', [
      '-C',
      join(root, 'svc-a'),
      'worktree',
      'add',
      '--detach',
      wt,
      'feature-x',
    ])
    // The generated config replaces the worktree's own devspace.yaml, so
    // relative paths and imports resolve exactly as they do for the parent.
    const generated = parseYaml(readFileSync(join(wt, 'devspace.yaml'), 'utf8'))
    expect(generated.name).toBe('svc-a-r1')
    expect(generated.vars.INGRESS_PATH).toBe('svc-a-r1')
    expect(generated.vars.IMAGE_TAG).toBe('ns-svc-a-${WORKLOAD_TYPE}')
    expect(readFileSync(parentConfig, 'utf8')).toBe(originalParentConfig)
    expect(rec.releases).toEqual(['svc-a-r1', 'svc-a-r1-api'])

    const repo = svc.listRepos().find((r) => r.id === 'svc-a-r1')
    expect(repo?.parentId).toBe('svc-a')
    expect(repo?.branch).toBe('feature-x')
    expect(repo?.members).toBeUndefined()
    expect(repo?.root).toBeUndefined()
    expect(repo?.namespace).toBe('ns')

    // Restart-safe: the record re-materializes as the same single-config shape.
    const { svc: after } = newService()
    const again = after.listRepos().find((r) => r.id === 'svc-a-r1')
    expect(again?.members).toBeUndefined()
    expect(again?.branch).toBe('feature-x')

    await svc.deleteReplica('svc-a-r1')
    expect(runner).toHaveBeenCalledWith('helm', ['uninstall', 'svc-a-r1', '-n', 'ns'])
    expect(runner).toHaveBeenCalledWith('helm', ['uninstall', 'svc-a-r1-api', '-n', 'ns'])
    expect(runner).toHaveBeenCalledWith('git', [
      '-C',
      join(root, 'svc-a'),
      'worktree',
      'remove',
      '--force',
      wt,
    ])
    expect(svc.listReplicas()).toEqual([])
  })

  it('restores the primary config and aborts if worktree creation changes it', async () => {
    const parentConfig = join(root, 'svc-a', 'devspace.yaml')
    const originalParentConfig = readFileSync(parentConfig, 'utf8')
    const baseRunner = cannedRunner('{"items":[]}', false)
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      const result = await baseRunner(cmd, args)
      if (cmd === 'git' && args.includes('add')) {
        writeFileSync(parentConfig, 'name: svc-a-r1\nnamespace: ns\n')
      }
      return result
    })
    const { svc } = newService(runner)

    await expect(svc.createReplica('svc-a', 'feature-x')).rejects.toThrow(
      /changed parent DevSpace config; restored/,
    )
    expect(readFileSync(parentConfig, 'utf8')).toBe(originalParentConfig)
    expect(runner).toHaveBeenCalledWith('git', [
      '-C',
      join(root, 'svc-a'),
      'worktree',
      'remove',
      '--force',
      join(root, '.devdock-svc-a-r1'),
    ])
    expect(svc.listReplicas()).toEqual([])
  })

  it("refuses a replica whose effective dev selector still matches the parent's pods", async () => {
    // What DevSpace resolves (imports, profiles) can differ from the generated
    // file; the guard must judge the resolved config, not the file.
    const base = cannedRunner('{"items":[]}', false)
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === loginShell && args[1]?.includes('devspace print'))
        return {
          code: 0,
          stdout: 'version: v2beta1\ndev:\n  common:\n    labelSelector:\n      svc: svc-a\n',
          stderr: '',
        }
      return base(cmd, args)
    })
    const { svc } = newService(runner)

    await expect(svc.createReplica('svc-a', 'feature-x')).rejects.toThrow(
      /Refusing replica svc-a-r1: .*dev\.common\.labelSelector \{svc=svc-a\}/,
    )
    expect(runner).toHaveBeenCalledWith('git', [
      '-C',
      join(root, 'svc-a'),
      'worktree',
      'remove',
      '--force',
      join(root, '.devdock-svc-a-r1'),
    ])
    expect(svc.listReplicas()).toEqual([])
    expect(svc.listRepos().some((r) => r.id === 'svc-a-r1')).toBe(false)
    const shellCmds = runner.mock.calls
      .filter((c) => c[0] === loginShell)
      .map((c) => (c[1] as string[])[1] ?? '')
    expect(shellCmds.some((c) => /devspace (dev|deploy)/.test(c))).toBe(false)
  })

  it('refuses a replica when DevSpace cannot resolve its config', async () => {
    const base = cannedRunner('{"items":[]}', false)
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === loginShell && args[1]?.includes('devspace print'))
        return { code: 1, stdout: '', stderr: 'fatal: error loading imports' }
      return base(cmd, args)
    })
    const { svc } = newService(runner)

    await expect(svc.createReplica('svc-a', 'feature-x')).rejects.toThrow(
      /devspace print failed: fatal: error loading imports/,
    )
    expect(svc.listReplicas()).toEqual([])
  })

  it('deleteReplica cancels a start still in flight from create', async () => {
    let releaseStart = () => {}
    let warms = 0
    const awsCreds = {
      status: () => ({ state: 'ok' }),
      configured: () => false,
      fresh: () => true,
      // create's own gate passes; the background start parks on the second.
      warm: () =>
        ++warms === 1
          ? Promise.resolve({ ok: true })
          : new Promise((resolve) => {
              releaseStart = () => resolve({ ok: true })
            }),
    } as unknown as AwsCreds
    const runner = cannedRunner('{"items":[]}', false)
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, awsCreds, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()

    await svc.createReplica('svc-a', 'feature-x')
    await new Promise((r) => setTimeout(r, 10))
    await svc.deleteReplica('svc-a-r1')
    releaseStart()
    await new Promise((r) => setTimeout(r, 10))

    expect(runner.mock.calls.some((c) => c[0] === 'tmux' && c[1][0] === 'new-session')).toBe(false)
    expect(svc.list().some((s) => s.repo.id === 'svc-a-r1')).toBe(false)
  })

  it('keeps the branch-provided env when creating a replica', async () => {
    makeParent()
    writeFileSync(join(parentPath(), '.env'), 'EXAMPLE=parent\n')
    const base = cannedRunner('{"items":[]}', false)
    const runner = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'git' && args.includes('add')) {
        const wt = replicaPath('parent-r1')
        mkdirSync(wt, { recursive: true })
        writeFileSync(join(wt, '.env'), 'EXAMPLE=branch\n')
      }
      return base(cmd, args)
    })
    const { svc } = newService(runner)
    const rec = await svc.createReplica('parent', 'feature-x')
    expect(readFileSync(join(rec.path, '.env'), 'utf8')).toBe('EXAMPLE=branch\n')
  })

  it('registers the own-image build before returning and reports failure through wait', async () => {
    makeParent()
    let finishBuild = (_: RunResult) => {}
    const build = new Promise<RunResult>((resolve) => {
      finishBuild = resolve
    })
    const base = cannedRunner('{"items":[]}', false)
    const runner = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === loginShell && args[1]?.includes('devspace deploy')) return build
      return base(cmd, args)
    })
    const { svc } = newService(runner)
    const rec = await svc.createReplica('parent', 'feature-x', { ownImage: true })
    expect(rec.ownImage).toBe(true)
    const operation = svc.listOperations(rec.id)[0]
    expect(rec.operationId).toBe(operation?.id)
    expect(operation).toMatchObject({ state: 'active', action: 'build_start', workload: 'api' })
    expect(new StateStore(stateFile).getReplica(rec.id)?.operationId).toBe(operation?.id)
    const generated = parseYaml(
      readFileSync(
        join(replicaPath('parent-r1'), '.devspace', 'parent-r1-api', 'devspace.yaml'),
        'utf8',
      ),
    )
    expect(generated.vars.IMAGE_TAG).toBe('ns-${WORKLOAD_NAME}')
    const wait = svc.wait(rec.id, {
      operationId: rec.operationId,
      status: 'running_managed',
      timeoutMs: 2_000,
      pollMs: 5,
    })
    await vi.waitFor(() => {
      expect(svc.listOperations(rec.id)[0]?.stage).toBe('deploying')
    })
    finishBuild({ code: 1, stdout: '', stderr: 'image build failed' })
    await expect(wait).resolves.toMatchObject({
      reason: 'operation_failed',
      operationId: rec.operationId,
      error: 'image build failed',
    })
  })

  it('re-materializes replicas from the store after a daemon restart', async () => {
    makeParent()
    const { svc } = newService()
    await svc.createReplica('parent', 'feature-x')

    const { svc: after } = newService()
    const repo = after.listRepos().find((r) => r.id === 'parent-r1')
    expect(repo?.parentId).toBe('parent')
    expect(repo?.branch).toBe('feature-x')
    expect(repo?.members?.map((m) => m.name)).toEqual(['parent-r1-api', 'parent-r1-worker'])
  })

  it('lists local branches most recently committed first', async () => {
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'git' && args.includes('for-each-ref'))
        return { code: 0, stdout: 'main\t1700000000\nfeature-x\t1690000000\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    })
    const { svc } = newService(runner)
    expect(await svc.listBranches('svc-a')).toEqual([
      { name: 'main', lastCommitAt: 1_700_000_000_000 },
      { name: 'feature-x', lastCommitAt: 1_690_000_000_000 },
    ])
  })

  it('deleteReplica stops workloads, removes the ingress and worktree, purges the record', async () => {
    makeParent()
    const { svc, runner } = newService()
    const rec = await svc.createReplica('parent', 'feature-x')

    await svc.deleteReplica('parent-r1')
    const shellCmds = runner.mock.calls
      .filter((c) => c[0] === loginShell)
      .map((c) => (c[1] as string[])[1] ?? '')
    expect(shellCmds.some((c) => c.includes('devspace purge'))).toBe(true)
    expect(runner).toHaveBeenCalledWith('kubectl', [
      'delete',
      'ingress',
      'parent-r1-alias',
      '-n',
      'ns',
      '--ignore-not-found',
    ])
    expect(runner).toHaveBeenCalledWith('helm', ['uninstall', 'parent-r1-api', '-n', 'ns'])
    expect(runner).toHaveBeenCalledWith('helm', ['uninstall', 'parent-r1-worker', '-n', 'ns'])
    expect(runner).toHaveBeenCalledWith('git', [
      '-C',
      parentPath(),
      'worktree',
      'remove',
      '--force',
      rec.path,
    ])
    expect(svc.listReplicas()).toEqual([])
    expect(svc.listRepos().some((r) => r.id === 'parent-r1')).toBe(false)
  })

  it('uninstalls only recorded replica releases when another checkout cannot load its env', async () => {
    const base = cannedRunner('{"items":[]}', false)
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'tmux' && args[0] === 'list-panes') {
        return { code: 0, stdout: 'devdock-unrelated 0\n', stderr: '' }
      }
      if (cmd === loginShell && args[1]?.includes('devspace print')) {
        if (args[1].includes('unrelated')) {
          return { code: 1, stdout: '', stderr: 'missing .env' }
        }
        return {
          code: 0,
          stdout:
            'version: v2beta1\ndeployments:\n  api:\n    helm:\n      releaseName: svc-a-r1-http\n',
          stderr: '',
        }
      }
      return base(cmd, args)
    })
    const unrelated = join(root, 'unrelated')
    mkdirSync(unrelated)
    writeFileSync(join(unrelated, 'devspace.yaml'), 'name: unrelated\nnamespace: ns\n')
    const { svc } = newService(runner)
    const rec = await svc.createReplica('svc-a', 'feature-x')
    expect(rec.releases).toEqual(['svc-a-r1-http'])

    await svc.deleteReplica(rec.id)
    const uninstalls = runner.mock.calls
      .filter(([cmd, args]) => cmd === 'helm' && args[0] === 'uninstall')
      .map(([, args]) => args)
    expect(uninstalls).toEqual([['uninstall', 'svc-a-r1-http', '-n', 'ns']])
    expect(runner.mock.calls.some(([, args]) => args[1]?.match(/unrelated.*devspace print/))).toBe(
      false,
    )
    expect(svc.listReplicas()).toEqual([])
  })

  it('keeps a live shared release when deleting a replica with a missing checkout', async () => {
    const id = 'missing-replica'
    const path = join(root, '.devdock-missing-replica')
    new StateStore(stateFile).addReplica({
      id,
      parentId: 'svc-a',
      path,
      branch: 'feature',
      configPaths: [join(path, 'devspace.yaml')],
      releases: ['svc-a', 'unused-release'],
      namespace: 'ns',
      createdAt: Date.now(),
    })
    const { svc, runner } = newService(cannedRunner('{"items":[]}', true))
    await svc.deleteReplica(id)

    expect(runner).not.toHaveBeenCalledWith('helm', ['uninstall', 'svc-a', '-n', 'ns'])
    expect(runner).toHaveBeenCalledWith('helm', ['uninstall', 'unused-release', '-n', 'ns'])
    expect(svc.listReplicas()).toEqual([])
  })

  it('stop uninstalls a non-api release the purge pipeline left behind, never the api one', async () => {
    makeParent()
    const released = new Set(['parent-api', 'parent-worker'])
    const base = cannedRunner('{"items":[]}', false)
    const runner = vi.fn(async (cmd: string, args: string[], opts?: object): Promise<RunResult> => {
      if (cmd === 'helm' && args[0] === 'status') {
        return { code: released.has(args[1] ?? '') ? 0 : 1, stdout: '', stderr: '' }
      }
      if (cmd === 'helm' && args[0] === 'uninstall') released.delete(args[1] ?? '')
      return base(cmd, args, opts as never)
    })
    const { svc } = newService(runner)

    await svc.stop('parent', 'api')
    await svc.stop('parent', 'worker')
    expect(runner).toHaveBeenCalledWith('helm', ['uninstall', 'parent-worker', '-n', 'ns'])
    expect(runner).not.toHaveBeenCalledWith('helm', ['uninstall', 'parent-api', '-n', 'ns'])
    expect([...released]).toEqual(['parent-api'])

    // once the pipeline purges properly there is nothing left to uninstall
    runner.mockClear()
    await svc.stop('parent', 'worker')
    expect(runner).not.toHaveBeenCalledWith('helm', expect.arrayContaining(['uninstall']))
  })

  it('gcReplicas deletes replicas past the 2-day TTL and keeps fresh ones', async () => {
    makeParent()
    const { svc } = newService()
    await svc.createReplica('parent', 'feature-x')
    expect(await svc.gcReplicas()).toEqual([]) // fresh — untouched
    expect(await svc.gcReplicas(Date.now() + 3 * 24 * 60 * 60 * 1000)).toEqual(['parent-r1'])
    expect(svc.listReplicas()).toEqual([])
  })

  it.each([false, true])(
    'applies the alias ingress and reports the shared URL (isolated chart host: %s)',
    async (isolated) => {
      makeParent()
      const podsJson = JSON.stringify({
        items: [
          {
            metadata: { name: 'parent-r1-api-abc' },
            status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
          },
        ],
      })
      let ingressJson = JSON.stringify({
        items: [
          {
            metadata: { name: 'parent-r1-api' },
            spec: {
              rules: [
                isolated
                  ? {
                      host: 'parent-r1.devdock.api-ns.example.dev',
                      http: { paths: [{ path: '/rendered-parent-path' }] },
                    }
                  : { host: 'api-ns.example.dev' },
              ],
            },
          },
        ],
      })
      const applied: string[][] = []
      const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
        if (cmd === 'kubectl' && args[0] === 'apply') {
          applied.push(args)
          return { code: 0, stdout: '', stderr: '' }
        }
        if (cmd === 'kubectl' && args[0] === 'get' && args[1] === 'ingress')
          return { code: 0, stdout: ingressJson, stderr: '' }
        if (cmd === 'kubectl' && args[0] === 'get')
          return {
            code: 0,
            stdout: args[1] === 'deployments' ? '{"items":[]}' : podsJson,
            stderr: '',
          }
        if (cmd === loginShell && args[1]?.includes('devspace print'))
          return { code: 0, stdout: fakeDevspacePrint(args[1]), stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      })
      const { svc } = newService(runner)
      await svc.createReplica('parent', 'feature-x')
      await new Promise((r) => setTimeout(r, 20)) // let the background start's reconcile settle

      await svc.reconcileAll()
      expect(applied.length).toBeGreaterThanOrEqual(1)
      const afterFirst = applied.length
      const manifest = readFileSync(String(applied[0]?.[2]), 'utf8')
      expect(manifest).toContain('name: parent-r1-alias')
      expect(manifest).toContain('namespace: ns')
      expect(manifest).toContain(
        `rewrite-target: /${isolated ? 'rendered-parent-path' : 'parent'}/$2`,
      )
      expect(manifest).toContain('host: api-ns.example.dev')
      expect(manifest).toContain('path: /parent-r1(/|$)(.*)')
      expect(svc.listReplicas()[0]?.ingressApplied).toBe(true)

      ingressJson = JSON.stringify({ items: [parseYaml(manifest)] })
      const states = await svc.reconcileAll() // marked applied, later passes skip it
      expect(
        states.find((s) => s.repo.id === 'parent-r1')?.workloads.find((w) => w.type === 'api')?.url,
      ).toBe('https://api-ns.example.dev/parent-r1/')
      expect(applied.length).toBe(afterFirst)
    },
  )

  it("a replica's pods never count as its parent's (longest name wins)", async () => {
    makeParent()
    const podsJson = JSON.stringify({
      items: [
        {
          metadata: { name: 'parent-r1-api-abc' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
        {
          metadata: { name: 'parent-api-xyz' },
          status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
        },
      ],
    })
    const base = cannedRunner(podsJson, false)
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'kubectl' && args[0] === 'get' && args[1] === 'ingress')
        return { code: 0, stdout: '{"items":[]}', stderr: '' }
      return base(cmd, args)
    })
    const { svc } = newService(runner)
    await svc.createReplica('parent', 'feature-x')

    await svc.reconcileAll()
    expect(svc.get('parent')?.pods.map((p) => p.name)).toEqual(['parent-api-xyz'])
    expect(svc.get('parent-r1')?.pods.map((p) => p.name)).toEqual(['parent-r1-api-abc'])
  })
})

describe('Service.wait', () => {
  it.each([
    ['start', 'prerequisites'],
    ['build', 'prerequisites'],
    ['start', 'kubernetes'],
    ['build', 'kubernetes'],
    ['stop', 'kubernetes'],
    ['start', 'aws'],
    ['build', 'aws'],
    ['restart', 'kubernetes'],
    ['restart', 'aws'],
  ] as const)('preserves a failed receipt when direct %s is denied by %s', async (verb, gate) => {
    let denied = false
    const auth = {
      snapshot: () => ({
        oidc: denied && gate === 'kubernetes',
        phase: 'login_required',
        checkedAt: Date.now(),
      }),
      kubectlAllowed: () => true,
    } as unknown as AuthManager
    const awsCreds = {
      status: () => ({ state: 'ok' }),
      configured: () => false,
      fresh: () => true,
      warm: async () => ({ ok: !(denied && gate === 'aws') }),
    } as unknown as AwsCreds
    const runner = cannedRunner(
      JSON.stringify({
        items: [{ metadata: { name: 'svc-a-devspace-1' }, status: { phase: 'Pending' } }],
      }),
      true,
    )
    const svc = new Service(
      { roots: [root], stateFile },
      { runner, auth, awsCreds, streamSpawner: fakeStreamSpawner().spawner },
    )
    svc.rescan()
    await svc.reconcileOne('svc-a')
    const lifecycle = vi.spyOn(svc, 'lifecycle').mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: 'Original start failed',
    })
    const op = await svc.beginOperation('svc-a', 'start')
    await vi.waitFor(() => expect(svc.getOperation(op.id).state).toBe('failed'))
    lifecycle.mockRestore()
    denied = true
    const prerequisites = vi.spyOn(svc, 'prerequisites')
    if (gate === 'prerequisites')
      prerequisites.mockResolvedValue([
        { id: 'vpn', label: 'VPN', status: 'failed', detail: 'VPN unavailable' },
      ])
    runner.mockClear()
    expect((await svc[verb]('svc-a')).code).not.toBe(0)
    // restart reconciles and may reset the session before reaching the gates
    if (verb !== 'restart') expect(runner).not.toHaveBeenCalled()
    if (verb === 'start') expect((await svc.lifecycle('svc-a', 'start')).code).not.toBe(0)
    for (let attempt = 0; attempt < 2; attempt++)
      expect(await svc.wait('svc-a', { ready: true, timeoutMs: 100, pollMs: 5 })).toMatchObject({
        matched: false,
        reason: 'operation_failed',
        operationId: op.id,
        error: 'Original start failed',
      })
  })

  it('returns when the operation fails during a wait', async () => {
    const svc = new Service(
      { roots: [root], stateFile },
      {
        runner: cannedRunner('{"items":[]}', false),
      },
    )
    svc.rescan()
    await svc.reconcileOne('svc-a')
    let fail: (value: { code: number; stdout: string; stderr: string }) => void = () => {}
    const lifecycle = vi.spyOn(svc, 'lifecycle').mockImplementation(
      () =>
        new Promise((resolve) => {
          fail = resolve
        }),
    )
    const op = await svc.beginOperation('svc-a', 'build_start')
    await vi.waitFor(() => expect(lifecycle).toHaveBeenCalled())
    const waiting = svc.wait('svc-a', {
      ready: true,
      operationId: op.id,
      timeoutMs: 1000,
      pollMs: 10,
    })
    await vi.waitFor(() => expect(svc.getOperation(op.id).state).toBe('active'))
    fail({ code: 1, stdout: '', stderr: 'Build failed' })
    expect(await waiting).toMatchObject({
      reason: 'operation_failed',
      operationId: op.id,
      error: 'Build failed',
    })
  })

  it('rejects invalid statuses, deadlines, and HTTP paths', async () => {
    const svc = await reconciledService(execRunner(() => ({ code: 0, stdout: '', stderr: '' })))
    for (const opts of [
      { status: 'RUNING_MANAGED' },
      { ready: true, timeoutMs: -1 },
      { http: { path: '//another-host/path' } },
      { http: { path: '/ready', status: 999 } },
    ])
      await expect(svc.wait('svc-a', opts)).rejects.toThrow('invalid wait')
  })

  it('returns immediately when a stopped workload has no operation to start it', async () => {
    const svc = new Service(
      { roots: [root], stateFile },
      {
        runner: cannedRunner('{"items":[]}', false),
      },
    )
    svc.rescan()
    await svc.reconcileOne('svc-a')
    const result = await svc.wait('svc-a', {
      status: 'RUNNING_MANAGED',
      timeoutMs: 100,
      pollMs: 10,
    })
    expect(result).toMatchObject({ matched: false, reason: 'unreachable', status: 'STOPPED' })
    expect(result.elapsedMs).toBeLessThan(100)
  })

  it('returns the failed operation id and error instead of timing out', async () => {
    const receipts = new Operations(`${stateFile}.operations`)
    const op = receipts.create('svc-a', '', 'ns', 'start')
    receipts.update(op.id, { state: 'failed' }, 'Image pull denied')
    const svc = new Service(
      { roots: [root], stateFile },
      {
        runner: cannedRunner('{"items":[]}', false),
      },
    )
    svc.rescan()
    await svc.reconcileOne('svc-a')
    expect(
      await svc.wait('svc-a', { ready: true, operationId: op.id, timeoutMs: 100, pollMs: 10 }),
    ).toMatchObject({
      matched: false,
      reason: 'operation_failed',
      status: 'STOPPED',
      operationId: op.id,
      error: 'Image pull denied',
    })
  })

  it.each(['failed', 'interrupted'] as const)(
    'keeps polling after a plain start supersedes a historical %s operation',
    async (state) => {
      const receipts = new Operations(`${stateFile}.operations`)
      const op = receipts.create('svc-a', '', 'ns', 'start')
      receipts.update(op.id, { state }, 'Previous attempt stopped')
      const svc = new Service(
        { roots: [root], stateFile },
        {
          runner: cannedRunner(
            JSON.stringify({
              items: [{ metadata: { name: 'svc-a-devspace-1' }, status: { phase: 'Pending' } }],
            }),
            true,
          ),
          streamSpawner: fakeStreamSpawner().spawner,
        },
      )
      svc.rescan()
      expect((await svc.start('svc-a')).code).toBe(0)
      expect(svc.get('svc-a')?.workloads[0]).toMatchObject({
        status: 'BUILDING',
        hasSession: true,
        pods: [{ phase: 'Pending' }],
      })
      const result = await svc.wait('svc-a', { ready: true, timeoutMs: 50, pollMs: 5 })
      expect(result.reason).toBe('timeout')
      expect(result.elapsedMs).toBeGreaterThanOrEqual(50)
    },
  )

  it('ignores finished recovery history while a live session can still progress', async () => {
    const receipts = new Operations(`${stateFile}.operations`)
    const op = receipts.create('svc-a', '', 'ns', 'start')
    receipts.update(op.id, { state: 'interrupted' }, 'Daemon restarted')
    const svc = await reconciledService(execRunner(() => ({ code: 0, stdout: '', stderr: '' })))
    expect(
      await svc.wait('svc-a', { contains: 'not logged', timeoutMs: 50, pollMs: 5 }),
    ).toMatchObject({ reason: 'timeout' })
  })

  it('lets a plain start supersede a failure during an existing wait', async () => {
    const svc = await reconciledService(
      execRunner(() => ({ code: 0, stdout: '', stderr: '' }), '{"items":[]}'),
    )
    let fail: (result: RunResult) => void = () => {}
    const lifecycle = vi.spyOn(svc, 'lifecycle').mockImplementation(
      () =>
        new Promise((resolve) => {
          fail = resolve
        }),
    )
    const op = await svc.beginOperation('svc-a', 'start')
    await vi.waitFor(() => expect(lifecycle).toHaveBeenCalled())
    const waiting = svc.wait('svc-a', { ready: true, timeoutMs: 200, pollMs: 1000 })
    fail({ code: 1, stdout: '', stderr: 'Start failed' })
    await vi.waitFor(() => expect(svc.getOperation(op.id).state).toBe('failed'))
    // A new implicit wait still reports the latest request's failure.
    expect(await svc.wait('svc-a', { ready: true })).toMatchObject({
      reason: 'operation_failed',
      operationId: op.id,
    })
    lifecycle.mockRestore()
    expect((await svc.start('svc-a')).code).toBe(0)
    expect(await waiting).toMatchObject({ reason: 'timeout' })
  })

  it.each(['CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull'])(
    'waits for readiness while kubelet retries %s',
    async (reason) => {
      const runner = execRunner(
        () => ({ code: 0, stdout: '', stderr: '' }),
        JSON.stringify({
          items: [
            {
              metadata: { name: 'svc-a-devspace-1' },
              status: {
                phase: reason === 'CrashLoopBackOff' ? 'Running' : 'Pending',
                containerStatuses: [
                  { ready: false, restartCount: 1, state: { waiting: { reason } } },
                ],
              },
            },
          ],
        }),
      )
      const svc = await reconciledService(runner)
      expect(svc.get('svc-a')?.workloads[0]?.status).toBe('CRASHED')
      const waiting = svc.wait('svc-a', { ready: true, timeoutMs: 500, pollMs: 5 })
      runner.mockImplementation(cannedRunner(READY_PODS, true))
      await svc.reconcileOne('svc-a')
      expect(await waiting).toMatchObject({ matched: true, reason: 'ready' })
    },
  )

  it('waits for a live crashlooping session to become RUNNING_MANAGED', async () => {
    const runner = execRunner(
      () => ({ code: 0, stdout: '', stderr: '' }),
      JSON.stringify({
        items: [
          {
            metadata: { name: 'svc-a-devspace-1' },
            status: {
              phase: 'Running',
              containerStatuses: [
                {
                  ready: false,
                  restartCount: 3,
                  state: { waiting: { reason: 'CrashLoopBackOff' } },
                },
              ],
            },
          },
        ],
      }),
    )
    const svc = await reconciledService(runner)
    expect(svc.get('svc-a')?.workloads[0]?.status).toBe('CRASHED')
    const waiting = svc.wait('svc-a', { status: 'RUNNING_MANAGED', timeoutMs: 500, pollMs: 5 })
    runner.mockImplementation(cannedRunner(READY_PODS, true))
    await svc.reconcileOne('svc-a')
    expect(await waiting).toMatchObject({
      matched: true,
      reason: 'status',
      status: 'RUNNING_MANAGED',
    })
  })

  it.each(['Pending', 'Running'])('waits for a %s sibling of an evicted pod', async (phase) => {
    const evicted = { metadata: { name: 'svc-a-devspace-old' }, status: { phase: 'Failed' } }
    const replacement = {
      metadata: { name: 'svc-a-devspace-new' },
      status: { phase, containerStatuses: [{ ready: false, restartCount: 0 }] },
    }
    const runner = execRunner(
      () => ({ code: 0, stdout: '', stderr: '' }),
      JSON.stringify({ items: [evicted, replacement] }),
    )
    const svc = await reconciledService(runner)
    const waiting = svc.wait('svc-a', { ready: true, timeoutMs: 500, pollMs: 5 })
    replacement.status.containerStatuses[0] = { ready: true, restartCount: 0 }
    runner.mockImplementation(cannedRunner(JSON.stringify({ items: [evicted, replacement] }), true))
    await svc.reconcileOne('svc-a')
    expect(await waiting).toMatchObject({ matched: true, reason: 'ready' })
  })

  it.each([{ ready: true }, { http: { path: '/health' } }, { contains: 'ready' }])(
    'rejects persistent crashes after two new restarts for %j',
    async (target) => {
      vi.useFakeTimers()
      try {
        let restarts = 7
        const base = cannedRunner('{"items":[]}', true)
        const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
          if (cmd === 'kubectl' && args[0] === 'get' && args[1] === 'pods')
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify({
                items: [
                  {
                    metadata: { name: 'svc-a-devspace-1' },
                    status: {
                      phase: 'Running',
                      containerStatuses: [
                        {
                          ready: false,
                          restartCount: restarts,
                          state: { waiting: { reason: 'CrashLoopBackOff' } },
                          lastState: { terminated: { reason: 'OOMKilled', exitCode: 137 } },
                        },
                      ],
                    },
                  },
                ],
              }),
            }
          return base(cmd, args)
        })
        const svc = await reconciledService(runner)
        const workload = svc.get('svc-a')?.workloads[0]
        if (!workload) throw new Error('Missing workload state')
        workload.url = 'https://example.test/'
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(null, { status: 503 })),
        )
        vi.spyOn(svc, 'queryLogs').mockResolvedValue({
          source: 'container',
          cursor: 'cursor',
          lines: [],
        })
        let settled = false
        const waiting = svc.wait('svc-a', { ...target, timeoutMs: 1000, pollMs: 10 }).then((r) => {
          settled = true
          return r
        })
        await vi.advanceTimersByTimeAsync(10)
        expect(settled).toBe(false)
        restarts++
        await svc.reconcileOne('svc-a')
        // Reconciliation replaces the workload object, including its ingress URL.
        const current = svc.get('svc-a')?.workloads[0]
        if (current) current.url = 'https://example.test/'
        await vi.advanceTimersByTimeAsync(10)
        expect(settled).toBe(false)
        restarts++
        await svc.reconcileOne('svc-a')
        const latest = svc.get('svc-a')?.workloads[0]
        if (latest) latest.url = 'https://example.test/'
        await vi.advanceTimersByTimeAsync(10)
        expect(await waiting).toMatchObject({
          matched: false,
          reason: 'unreachable',
          error:
            'Pod svc-a-devspace-1 restarted twice during this wait without becoming ready: CrashLoopBackOff: OOMKilled: exit 137',
          elapsedMs: 30,
        })
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it.each(['ImagePullBackOff', 'ErrImagePull'])(
    'keeps %s timeout-bound without new restarts',
    async (reason) => {
      vi.useFakeTimers()
      try {
        const svc = await reconciledService(
          execRunner(
            () => ({ code: 0, stdout: '', stderr: '' }),
            JSON.stringify({
              items: [
                {
                  metadata: { name: 'svc-a-devspace-1' },
                  status: {
                    phase: 'Pending',
                    containerStatuses: [
                      { ready: false, restartCount: 0, state: { waiting: { reason } } },
                    ],
                  },
                },
              ],
            }),
          ),
        )
        const waiting = svc.wait('svc-a', { ready: true, timeoutMs: 1000, pollMs: 10 })
        await vi.advanceTimersByTimeAsync(1000)
        expect(await waiting).toMatchObject({ matched: false, reason: 'timeout', elapsedMs: 1000 })
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('keeps an HTTP wait alive while a UI restart temporarily removes its ingress', async () => {
    const svc = await reconciledService(execRunner(() => ({ code: 0, stdout: '', stderr: '' })))
    const workload = svc.get('svc-a')?.workloads[0]
    if (!workload) throw new Error('Missing workload state')
    workload.url = 'https://example.test/svc-a/'
    let finishBuild: (result: RunResult) => void = () => {}
    const build = vi.spyOn(svc, 'build').mockImplementation(
      () =>
        new Promise((resolve) => {
          finishBuild = resolve
        }),
    )
    let restarting: Promise<RunResult> | undefined
    const fetch = vi
      .fn()
      .mockImplementationOnce(() => {
        restarting = svc.restart('svc-a')
        return Promise.resolve(new Response('', { status: 503 }))
      })
      .mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    const waiting = svc.wait('svc-a', {
      http: { path: '/health', status: 204 },
      timeoutMs: 500,
      pollMs: 5,
    })
    try {
      await vi.waitFor(() => expect(build).toHaveBeenCalled())
      const restartingWorkload = svc.get('svc-a')?.workloads[0]
      if (!restartingWorkload) throw new Error('Missing restarting workload state')
      expect(restartingWorkload).toMatchObject({ status: 'RESTARTING' })
      expect(restartingWorkload.url).toBeUndefined()
      restartingWorkload.url = 'https://example.test/svc-a/'
      expect(await waiting).toMatchObject({ matched: true, reason: 'http', httpStatus: 204 })
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      finishBuild({ code: 1, stdout: '', stderr: 'End restart fixture' })
      await restarting
      build.mockRestore()
    }
  })

  it.each(['transition', 'operation'] as const)(
    'rebaselines crash counts during an active %s',
    async (kind) => {
      vi.useFakeTimers()
      try {
        const svc = await reconciledService(execRunner(() => ({ code: 0, stdout: '', stderr: '' })))
        const ws = svc.get('svc-a')?.workloads[0]
        if (!ws) throw new Error('Missing workload')
        ws.pods = [{ name: 'pod', phase: 'Running', ready: false, restartCount: 0, crashing: true }]
        const internal = svc as unknown as { transitions: Map<string, string> }
        if (kind === 'transition') internal.transitions.set('svc-a', 'RESTARTING')
        else
          vi.spyOn(
            (svc as unknown as { operations: Operations }).operations,
            'list',
          ).mockReturnValue([
            {
              id: 'active',
              repo: 'svc-a',
              workload: '',
              namespace: 'ns',
              state: 'active',
              stage: 'deploying',
              createdAt: Date.now(),
            } as ReturnType<Operations['list']>[number],
          ])
        const waiting = svc.wait('svc-a', { ready: true, timeoutMs: 100, pollMs: 10 })
        ws.pods[0].restartCount = 2
        await vi.advanceTimersByTimeAsync(20)
        ws.pods[0].ready = true
        await vi.advanceTimersByTimeAsync(10)
        expect(await waiting).toMatchObject({ matched: true, reason: 'ready' })
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it.each([0, 2, 3])(
    'waits through reconnect cooldown only below the cap: %s',
    async (attempts) => {
      const svc = await reconciledService(execRunner(() => ({ code: 0, stdout: '', stderr: '' })))
      const ws = svc.get('svc-a')?.workloads[0]
      if (!ws) throw new Error('Missing workload')
      ws.status = 'CRASHED'
      ws.sessionDead = true
      ws.pods = [{ name: 'pod', phase: 'Running', ready: false, restartCount: 0 }]
      const internal = svc as unknown as {
        reconnects: Map<string, { attempts: number; lastAt: number }>
      }
      internal.reconnects.set('svc-a', { attempts, lastAt: Date.now() })
      expect(
        await svc.wait('svc-a', { status: 'RUNNING_MANAGED', timeoutMs: 15, pollMs: 1 }),
      ).toMatchObject({ reason: attempts < 3 ? 'timeout' : 'unreachable' })
    },
  )

  it('reads markers from wait start after the first container query fails', async () => {
    const svc = await reconciledService(execRunner(() => ({ code: 0, stdout: '', stderr: '' })))
    const query = vi
      .spyOn(svc, 'queryLogs')
      .mockRejectedValueOnce(new Error('Pending'))
      .mockResolvedValue({ source: 'container', cursor: 'next', lines: ['marker'] })
    const before = Date.now()
    expect(
      await svc.wait('svc-a', {
        contains: 'marker',
        source: 'container',
        timeoutMs: 200,
        pollMs: 1,
      }),
    ).toMatchObject({ matched: true, reason: 'contains' })
    const cursor = query.mock.calls[1]?.[1]?.cursor
    expect(Date.parse(cursor?.slice(2) ?? '')).toBeGreaterThanOrEqual(before)
  })

  it('retries HTTP readiness until the expected status arrives on the workload path', async () => {
    const svc = await reconciledService(execRunner(() => ({ code: 0, stdout: '', stderr: '' })))
    const workload = svc.get('svc-a')?.workloads[0]
    if (workload) workload.url = 'https://example.test/svc-a/'
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    const result = await svc.wait('svc-a', {
      http: { path: '/health', status: 204 },
      timeoutMs: 200,
      pollMs: 10,
    })
    expect(result).toMatchObject({ matched: true, reason: 'http', httpStatus: 204 })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://example.test/svc-a/health')
  })

  it('bounds HTTP requests and retries by the wait deadline', async () => {
    const svc = await reconciledService(execRunner(() => ({ code: 0, stdout: '', stderr: '' })))
    const workload = svc.get('svc-a')?.workloads[0]
    if (workload) workload.url = 'https://example.test/svc-a/'
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(new Error('aborted')))
          }),
      ),
    )
    const result = await svc.wait('svc-a', { http: { path: '/health' }, timeoutMs: 60, pollMs: 10 })
    expect(result.reason).toBe('timeout')
    expect(result.elapsedMs).toBeLessThan(200)
  })

  const writePipe = (content: string, append = false) => {
    mkdirSync(join(root, 'logs'), { recursive: true })
    const f = join(root, 'logs', 'svc-a.dev.log')
    append ? appendFileSync(f, content) : writeFileSync(f, content)
  }

  it('matches a log line that appears AFTER the wait started', async () => {
    const runner = execRunner(() => ({ code: 0, stdout: '', stderr: '' }))
    const svc = await reconciledService(runner)
    writePipe('old Uvicorn running line must not match\n')
    setTimeout(() => writePipe('INFO: Uvicorn running on :8000\n', true), 60)
    const r = await svc.wait('svc-a', {
      contains: 'Uvicorn running',
      timeoutMs: 3000,
      pollMs: 20,
    })
    expect(r.matched).toBe(true)
    expect(r.reason).toBe('contains')
    expect(r.line).toContain('Uvicorn running on :8000')
    expect(r.cursor).toBeTruthy()
  })

  it('pre-existing lines never match without a cursor — times out instead', async () => {
    const runner = execRunner(() => ({ code: 0, stdout: '', stderr: '' }))
    const svc = await reconciledService(runner)
    writePipe('INFO: Uvicorn running on :8000\n')
    const r = await svc.wait('svc-a', { contains: 'Uvicorn running', timeoutMs: 100, pollMs: 20 })
    expect(r.matched).toBe(false)
    expect(r.reason).toBe('timeout')
  })

  it('keeps OR log readiness usable when there is no HTTP ingress', async () => {
    const svc = await reconciledService(execRunner(() => ({ code: 0, stdout: '', stderr: '' })))
    writePipe('')
    setTimeout(() => writePipe('app reloaded\n', true), 20)
    expect(
      await svc.wait('svc-a', {
        http: { path: '/health' },
        contains: 'app reloaded',
        timeoutMs: 500,
        pollMs: 10,
      }),
    ).toMatchObject({ matched: true, reason: 'contains' })
  })

  it('matches on status and ready from the reconciled state', async () => {
    const runner = execRunner(() => ({ code: 0, stdout: '', stderr: '' }))
    const svc = await reconciledService(runner)
    const byStatus = await svc.wait('svc-a', { status: 'running_managed', timeoutMs: 1000 })
    expect(byStatus.matched).toBe(true)
    expect(byStatus.reason).toBe('status')
    expect(byStatus.status).toBe('RUNNING_MANAGED')

    const byReady = await svc.wait('svc-a', { ready: true, timeoutMs: 1000 })
    expect(byReady.matched).toBe(true)
    expect(byReady.reason).toBe('ready')
  })

  it('rejects a wait with no condition', async () => {
    const runner = execRunner(() => ({ code: 0, stdout: '', stderr: '' }))
    const svc = await reconciledService(runner)
    await expect(svc.wait('svc-a', {})).rejects.toThrow('at least one condition')
  })
})

describe('moving a deployment between instances', () => {
  const MAC = 'aaaaaaaa-1111-4111-8111-111111111111'
  const WSPACE = 'bbbbbbbb-2222-4222-8222-222222222222'
  const ok = { code: 0, stdout: '', stderr: '' }

  /** One namespace's owner ConfigMaps plus a single svc-a tmux session. */
  function cluster(session = true) {
    const claims = new Map<string, string>()
    const state = { session }
    const calls: string[][] = []
    const runner = vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
      calls.push([cmd, ...args])
      if (cmd === 'tmux' && args[0] === 'list-panes')
        return { ...ok, stdout: state.session ? 'devdock-svc-a 0 1\n' : '' }
      if (cmd === 'tmux' && args[0] === 'kill-session') {
        state.session = false
        return ok
      }
      if (cmd !== 'kubectl') return ok
      if (args[0] === 'get' && args[1] === 'configmaps')
        return {
          ...ok,
          stdout: [...claims].map(([name, id]) => `${name}\tsvc-a\t${id}\n`).join(''),
        }
      const name = args[2] ?? ''
      if (args[1] === 'configmap' && name.startsWith('devdock-owner-')) {
        if (args[0] === 'get') {
          const id = claims.get(name)
          return {
            ...ok,
            stdout: id ? JSON.stringify({ data: { instance: id, deployment: 'svc-a' } }) : '',
          }
        }
        if (args[0] === 'create') {
          if (claims.has(name)) return { code: 1, stdout: '', stderr: 'AlreadyExists' }
          claims.set(
            name,
            args.find((a) => a.startsWith('--from-literal=instance='))?.split('=')[2] ?? '',
          )
          return ok
        }
        if (args[0] === 'delete') {
          claims.delete(name)
          return ok
        }
      }
      if (args[0] === 'get') return { ...ok, stdout: '{"items":[]}' }
      return ok
    })
    const make = (instanceId: string) => {
      const svc = new Service({ roots: [root], stateFile, instanceId }, { runner })
      svc.rescan()
      return svc
    }
    return {
      claims,
      calls,
      state,
      make,
      owner: () => [...claims.values()][0],
    }
  }

  it('releases from the owner: stops its dev session and drops the claim', async () => {
    const c = cluster()
    const mac = c.make(MAC)
    await mac.build('svc-a')
    expect(c.owner()).toBe(MAC)
    const result = await mac.release('svc-a')
    expect(result.code).toBe(0)
    expect(c.state.session).toBe(false)
    expect(c.owner()).toBeUndefined()
    expect(
      await c
        .make(WSPACE)
        .build('svc-a')
        .then(() => c.owner()),
    ).toBe(WSPACE)
  })

  it('never releases or takes over a claim held by someone else', async () => {
    const c = cluster()
    await c.make(WSPACE).build('svc-a')
    await expect(c.make(MAC).release('svc-a')).rejects.toThrow(`owned by instance ${WSPACE}`)
    await expect(
      c.make('cccccccc-3333-4333-8333-333333333333').takeOver('svc-a', undefined, MAC),
    ).rejects.toThrow(`owned by instance ${WSPACE}`)
    expect(c.owner()).toBe(WSPACE)
  })

  it('takes over from an unreachable owner, and that owner stops its session on return', async () => {
    const c = cluster()
    const mac = c.make(MAC)
    await mac.build('svc-a')
    const wspace = c.make(WSPACE)
    expect((await wspace.takeOver('svc-a', undefined, MAC)).code).toBe(0)
    expect(c.owner()).toBe(WSPACE)
    // The mac wakes up with its tmux session still alive.
    c.calls.length = 0
    const state = await c.make(MAC).reconcileOne('svc-a')
    expect(c.state.session).toBe(false)
    expect(state.workloads[0]?.hasSession).toBe(false)
    expect(c.calls.some((call) => call.includes('devspace-dependencies'))).toBe(false)
  })

  it('releases ownership once a purge succeeds, so any instance can deploy next', async () => {
    const c = cluster(false)
    const mac = c.make(MAC)
    await mac.build('svc-a')
    expect(c.owner()).toBe(MAC)
    expect((await mac.stop('svc-a')).code).toBe(0)
    expect(c.owner()).toBeUndefined()
  })
})

it.each([
  ['', false],
  ['Initial sync completed\n', false],
  ['', true],
] as const)(
  'completes readiness without waiting for sync and ignores old sync logs: %j, fresh sync=%s',
  async (oldLog, freshSync) => {
    const svc = new Service(
      { roots: [root], stateFile },
      { runner: cannedRunner('{"items":[]}', false) },
    )
    svc.rescan()
    const stopped = await svc.reconcileOne('svc-a')
    const ready = {
      ...stopped,
      workloads: stopped.workloads.map((w) => ({
        ...w,
        status: 'RUNNING_MANAGED' as const,
        hasSession: true,
        pods: [
          {
            name: 'svc-a-devspace',
            phase: 'Running',
            ready: true,
            restartCount: 0,
            scheduled: true,
            imagePulled: true,
          },
        ],
      })),
    }
    const logPath = join(root, 'logs', 'svc-a.dev.log')
    vi.spyOn(svc, 'reconcileOne').mockImplementation(async () => {
      if (freshSync) appendFileSync(logPath, 'Initial sync completed\nInitial sync completed\n')
      return ready
    })
    vi.spyOn(svc, 'lifecycle').mockImplementation(async () => {
      mkdirSync(join(root, 'logs'), { recursive: true })
      writeFileSync(logPath, oldLog)
      return { code: 0, stdout: '', stderr: '' }
    })
    const op = await svc.beginOperation('svc-a', 'start')
    await vi.waitFor(() => expect(svc.getOperation(op.id).state).toBe('succeeded'))
    const messages = svc.getOperation(op.id).logs.map((l) => l.message)
    for (const milestone of ['Pod scheduled', 'Image pulled', 'Containers ready'])
      expect(messages.filter((message) => message === milestone)).toHaveLength(1)
    expect(messages.filter((message) => message === 'Initial file sync done')).toHaveLength(
      freshSync ? 1 : 0,
    )
  },
)
