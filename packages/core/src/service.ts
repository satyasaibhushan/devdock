// service — the one brain (spec §19.1). Composes the core modules and exposes
// transport-free verbs that the daemon (HTTP/WS) and MCP both call.
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { AuthManager, type AuthState } from './auth.js'
import { type AwsCredential, AwsCreds } from './awsCreds.js'
import { CrashWatch } from './crashWatch.js'
import { type DaemonBuild, daemonVersion } from './daemonVersion.js'
import { environmentWarning } from './environmentWarning.js'
import { type RunOptions, type RunResult, run, runStream, spawnStream } from './exec.js'
import { clusterIPService, helmReleaseNames } from './helmRelease.js'
import { type LifecycleAction, lifecyclePlan } from './lifecycle.js'
import { decodeCursor, encodeCursor, readFileSlice, scanFileLines } from './logQuery.js'
import { LogHub, LogTailer, type SpawnFn, cleanLine } from './logTailer.js'
import { type Operation, type OperationStage, Operations } from './operations.js'
import { DeploymentOwnership } from './ownership.js'
import {
  latestTermination,
  rssContainer,
  terminationEvent,
  topProcessRss,
} from './podDiagnostics.js'
import { PtyBroker } from './ptyBroker.js'
import {
  type ClusterCache,
  Reconciler,
  matchesWorkloadName,
  newClusterCache,
} from './reconciler.js'
import { duplicateRepoWarning, parseDevspaceConfig, scanRepos, sessionName } from './registry.js'
import { replicaImageWarnings } from './replicaImage.js'
import { ReplicaRoutes, publicRoute } from './replicaRoutes.js'
import {
  aliasIngressManifest,
  copyReplicaEnv,
  generateReplicaConfig,
  ingressPathOf,
  inspectReplicaConfig,
  nextReplicaId,
  replicaCheckoutPath,
  replicaIngressHostPrefix,
} from './replicas.js'
import { SandboxController, type SandboxControllerStatus } from './sandboxController.js'
import { sandboxWorkloadName } from './sandboxRouting.js'
import {
  type SandboxBuild,
  type SandboxCreate,
  type SandboxUpdate,
  Sandboxes,
  requireActor,
} from './sandboxes.js'
import {
  devSessionPods,
  devSessionReady,
  initialSyncDone,
  shellPod,
  shellPromptReady,
  startProgress,
} from './startProgress.js'
import { type ReplicaInfo, type ReplicaRecord, StateStore } from './stateStore.js'
import { type SessionState, type StreamRunner, Supervisor, verbLabel } from './supervisor.js'
import { type RunOutcome, type TermInfo, type TermKind, TermRegistry } from './termRegistry.js'
import { type TestRunOptions, TestRuns } from './testRuns.js'
import type {
  DeploymentInfo,
  PodInfo,
  Repo,
  RepoState,
  RepoStatus,
  TermMode,
  WorkloadDiagnostics,
  WorkloadState,
} from './types.js'
import { WAIT_STATUSES, WaitCrashTracker, waitBlocked } from './wait.js'
import {
  type CheckResult,
  type WorkflowAction,
  checkPrerequisites,
  loadWorkflowConfig,
  verifyEndpoint,
} from './workflow.js'
import {
  canReusePullSecret,
  guidelinesTemplate,
  markPullSecretRefreshed,
  usesGuidelinesServiceIngress,
} from './workloadConfig.js'
import {
  assembleState,
  resolveWorkload,
  scopeRepo,
  startupPodType,
  startupPodTypes,
  workloadTypes,
} from './workloads.js'

export interface ServiceOptions {
  roots?: string[]
  stateFile?: string
  reconcileMs?: number
  instanceId?: string
  daemonBuild?: DaemonBuild
}

/** Grace after DevSpace reports the shell open before sending the startup
 *  command, so the keystrokes land at its prompt rather than in its banner. */
const STARTUP_RUN_DELAY_MS = 1000
const SHELL_WATCH_MS = 500
const STARTUP_NO_SYNC_GRACE_MS = 30_000
/** How long the "live session but no attributed pods" condition must hold —
 *  continuously, across reconcile passes that could actually see the cluster —
 *  before the session is retired as stale. A single empty/failed kubectl read
 *  must never retire a healthy session. */
const STALE_NO_POD_SESSION_MS = 30 * 60 * 1000
const EMPTY_DEV_ROLLOUT_MS = 5 * 60 * 1000
/** Auto-reconnect pacing for a dead dev session whose pod still runs: at most
 *  one attempt per cooldown, giving up after the cap until the workload holds
 *  RUNNING_MANAGED for RECONNECT_RESET_MS (or a manual stop/clear intervenes),
 *  so a genuinely crash-looping `devspace dev` degrades to CRASHED instead of
 *  thrashing forever. */
const RECONNECT_COOLDOWN_MS = 60 * 1000
const RECONNECT_RESET_MS = 5 * 60 * 1000
const MAX_RECONNECT_ATTEMPTS = 3
/** Background auth maintenance cadence. Each pass silently force-refreshes the
 *  OIDC token when it has < 20 min left (see AuthManager.maintain), so kubectl
 *  and devspace essentially never see a stale token — and never each spawn
 *  their own kubelogin browser flow. */
const AUTH_MAINTAIN_MS = 5 * 60 * 1000
/** Replicas are ephemeral test deployments: anything older than this is
 *  deleted by the hourly GC pass. */
const REPLICA_TTL_MS = 2 * 24 * 60 * 60 * 1000
const REPLICA_GC_MS = 60 * 60 * 1000
/** Floor between filesystem scans triggered by unknown repo ids. */
const MISS_SCAN_INTERVAL_MS = 10_000

/** RFC 1123 label — what Kubernetes accepts as a namespace name. */
const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/

/** Where devdock_logs reads from. `application` = the tmux pipe-pane mirror of
 *  the `devspace dev` pane (the app's real stdout). `container` = kubectl logs.
 *  `devdock` = the verb-activity hub. `auto` picks application when a dev
 *  session's pipe file exists, else container, else devdock. */
export type LogSource = 'auto' | 'application' | 'container' | 'devdock'

export interface LogQueryOptions {
  /** Internal command budget, used by bounded waits. */
  timeoutMs?: number
  sandbox?: string
  workload?: string
  source?: LogSource
  /** Opaque cursor from a previous query — returns only what happened since. */
  cursor?: string
  /** Lines to return on a fresh (cursorless) read. */
  tail?: number
  /** Only lines containing this substring. */
  contains?: string
}

export interface LogQueryResult {
  source: Exclude<LogSource, 'auto'>
  pod?: string
  lines: string[]
  /** Pass back as `cursor` to resume exactly here. */
  cursor: string
  /** The given cursor was stale/invalid — this read restarted from the tail. */
  resync?: boolean
  /** Lines between the cursor and this read were lost (buffer/size limits). */
  dropped?: boolean
}

export interface WorkloadRunResult {
  /** True iff the command ran to completion in the pod and exited 0. */
  ok: boolean
  exitCode: number
  stdout: string
  stderr: string
  pod?: string
  timedOut: boolean
  truncated: boolean
  /** Set when the failure was devdock/cluster plumbing (no pod, auth, kubectl
   *  connectivity) rather than the command itself. */
  infraError?: string
}

export interface WaitOptions {
  /** Bind the wait to a durable operation, including one already failed. */
  operationId?: string
  /** GET the workload ingress URL with this path appended, preserving its prefix. */
  http?: { path: string; status?: number }
  workload?: string
  /** Match: a log line containing this substring appears. */
  contains?: string
  /** Which logs `contains` watches (default auto). */
  source?: LogSource
  /** Resume watching from a prior cursor; without one, watching starts NOW —
   *  pre-existing lines never match. */
  cursor?: string
  /** Match: the workload reaches this status (e.g. RUNNING_MANAGED). */
  status?: string
  /** Match: at least one pod is ready. */
  ready?: boolean
  timeoutMs?: number
  /** Internal poll cadence — exposed for tests. */
  pollMs?: number
}

export interface WaitResult {
  matched: boolean
  reason: 'contains' | 'status' | 'ready' | 'http' | 'timeout' | 'operation_failed' | 'unreachable'
  error?: string
  operationId?: string
  httpStatus?: number
  /** The log line that matched (reason=contains). */
  line?: string
  /** The workload's status at resolution time. */
  status?: RepoStatus
  elapsedMs: number
  diagnostics?: WorkloadDiagnostics
  /** Where log-watching stopped — pass to the next wait/logs call. */
  cursor?: string
}

const WAIT_TIMEOUT_DEFAULT_MS = 30_000
const WAIT_TIMEOUT_MAX_MS = 300_000
const WAIT_POLL_MS = 250
const RUN_TIMEOUT_DEFAULT_MS = 120_000
const RUN_TIMEOUT_MAX_MS = 600_000
const RUN_MAX_OUTPUT_BYTES = 1024 * 1024
/** kubectl-side failure signatures — distinguish "the cluster/exec plumbing
 *  broke" from "the command ran and failed". */
const KUBECTL_INFRA_RE =
  /error from server|unable to upgrade connection|error dialing backend|connection refused|error: unknown command|kubernetes login required/i

/** The global namespace view: what the kube context points at now, plus every
 *  namespace devdock can offer in the selector. */
export interface NamespaceInfo {
  /** The kube context's current namespace (the thing `kn <ns>` sets). */
  current: string
  /** Selectable namespaces: remembered ones + repo-declared ones + current.
   *  Listing cluster namespaces needs RBAC most users lack, so this is learned,
   *  not queried. */
  known: string[]
}

/** Injectable collaborators (defaults are the real implementations). */
export interface ServiceDeps {
  supervisor?: Supervisor
  reconciler?: Reconciler
  broker?: PtyBroker
  runner?: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>
  /** Spawner for streaming children (kubectl logs -f, tail -F). Tests inject a fake. */
  streamSpawner?: SpawnFn
  /** Kubernetes OIDC login owner — injectable so tests can pin auth phases. */
  auth?: AuthManager
  /** AWS/ECR credential warmer — injectable so tests can pin warm outcomes. */
  awsCreds?: AwsCreds
}

/** Whether a release is named after the replica, as creation requires. */
function isReplicaRelease(release: string, replicaId: string): boolean {
  return release === replicaId || release.startsWith(`${replicaId}-`)
}

export class Service {
  readonly events = new EventEmitter()
  private readonly opts: Required<Omit<ServiceOptions, 'instanceId' | 'daemonBuild'>>
  private readonly daemonBuild?: DaemonBuild
  private readonly ownership?: DeploymentOwnership
  private readonly instanceId?: string
  private readonly replicaInstanceSuffix: string
  private readonly supervisor: Supervisor
  private readonly reconciler: Reconciler
  private readonly broker: PtyBroker
  private readonly runner: NonNullable<ServiceDeps['runner']>
  private readonly streamSpawner: SpawnFn
  private readonly store: StateStore
  private readonly repos = new Map<string, Repo>()
  private missScanAt = 0
  private scanWarnings: string[] = []
  private readonly states = new Map<string, RepoState>()
  /** One log stream per workload: pod logs + verb activity. The `devspace dev`
   *  pane itself is deliberately NOT fed in here — the Terminal panel already
   *  shows that pane live; mirroring it into Logs made the two panels
   *  near-duplicates. It is still mirrored to disk (see devLogPath). */
  private readonly hubs = new Map<string, LogHub>()
  private readonly tailers = new Map<string, LogTailer>()
  /** Pipe-file generation per workload key, bumped each time start() truncates
   *  the file — an `f:` cursor from before the truncation is detected by its
   *  stale gen and resyncs instead of reading garbage offsets. */
  private readonly logGens = new Map<string, number>()
  /** Workload keys whose live session already got its once-per-sighting setup
   *  (keepalive + mouse backfill) this daemon run. */
  private readonly piped = new Set<string>()
  private readonly watchers = new Map<string, CrashWatch>()
  /** Per-workload status override held during a multi-step verb (restart) so the
   *  reconcile loop can't surface the STOPPED/DEPLOYED states it passes through. */
  private readonly transitions = new Map<string, RepoStatus>()
  /** The latest lifecycle request owns implicit waits. Plain verbs have no receipt. */
  private readonly lifecycleOperations = new Map<string, string | undefined>()
  /** When a dev session was first seen with no attributed pods — the stale
   *  timer counts the *condition's* duration, not the session's age. Reset by
   *  any pass that sees pods or couldn't see the cluster at all. */
  private readonly noPodsSince = new Map<string, number>()
  private readonly emptyDevRollouts = new Map<
    string,
    { target: string; since: number; attempted: boolean }
  >()
  /** Auto-reconnect bookkeeping for dead sessions whose pod still runs. */
  private readonly reconnects = new Map<string, { attempts: number; lastAt: number }>()
  private readonly pausedSessions = new Set<string>()
  private readonly sessionGenerations = new Map<string, number>()
  private readonly initialSyncState = new Map<
    string,
    { generation: number; offset: number; synced: boolean }
  >()
  private readonly readyPodGenerations = new Map<string, string>()
  /** Effective release names are stable for a running DevSpace session. */
  private readonly sessionHelmReleases = new Map<string, { target: string; names: string[] }>()
  /** Node of each workload's most recent DevSpace pod (in-memory). */
  private readonly lastDevNodes = new Map<string, string>()
  private readonly lastPodNodes = new Map<string, { namespace?: string; node: string }>()
  /** When a pending startup command first saw its session pods ready. */
  private readonly startingPods = new Set<string>()
  private readonly startupReadySince = new Map<string, number>()
  /** Fast re-checks for a pending startup between the 5s reconcile ticks. */
  private readonly shellWatches = new Map<string, NodeJS.Timeout>()
  private readonly creatingReplicas = new Set<string>()
  private readonly deletingReplicas = new Map<string, Promise<void>>()
  private readonly replicaRoutes: ReplicaRoutes
  readonly testRuns: TestRuns
  private readonly replicaRequests = new Map<string, Promise<ReplicaRecord>>()
  private timer?: NodeJS.Timeout
  private reconcilePass?: Promise<RepoState[]>
  private authTimer?: NodeJS.Timeout
  private gcTimer?: NodeJS.Timeout
  /** kubectl calls that hit the API server, behind the auth gate. */
  private readonly kubectl: NonNullable<ServiceDeps['runner']>
  private readonly auth: AuthManager
  private readonly awsCreds: AwsCreds
  /** All terminals: id → live PTY session + scrollback (spec §8). */
  private readonly terms = new TermRegistry()
  private readonly sandboxController: SandboxController
  private readonly sandboxes: Sandboxes
  private readonly operations: Operations
  private readonly operationTasks = new Map<string, Promise<void>>()
  private stopped = false
  /** In-flight `auto` terminal opens by workload key — concurrent requests
   *  (two browser tabs, an agent and the UI) share one open instead of racing
   *  the tmux write-lock. */
  private readonly pendingTermOpens = new Map<string, Promise<TermInfo>>()

  constructor(opts: ServiceOptions = {}, deps: ServiceDeps = {}) {
    this.daemonBuild = opts.daemonBuild
    this.replicaInstanceSuffix = opts.instanceId ? `-${opts.instanceId.slice(0, 8)}` : ''
    this.opts = {
      roots: opts.roots ?? [],
      stateFile: opts.stateFile ?? join(process.cwd(), '.devdock', 'state.json'),
      reconcileMs: opts.reconcileMs ?? 5000,
    }
    const baseRunner = deps.runner ?? run
    // Injected runners are test doubles and generally do not model kubeconfig.
    // Keep auth disabled unless the test supplies its own AuthManager.
    this.auth =
      deps.auth ??
      new AuthManager(
        deps.runner
          ? {
              runner: async (cmd, args, options) =>
                cmd === 'kubectl' && args[0] === 'config'
                  ? { code: 0, stdout: '{"users":[]}', stderr: '' }
                  : baseRunner(cmd, args, options),
            }
          : {},
      )
    // With an injected (test) runner, default to a disabled warmer — unit tests
    // must never read the machine's ~/.aws-cli-oidc config or mint credentials.
    this.awsCreds =
      deps.awsCreds ?? (deps.runner ? new AwsCreds({ oidcConfigPath: null }) : new AwsCreds())
    // Every kubectl that talks to the API server goes through the auth gate:
    // with a stale OIDC token, each such call would spawn its own kubelogin —
    // all racing to bind localhost:8040 and each opening a browser tab. Gated,
    // the call is refused (read as a transient kubectl failure by the callers,
    // which hold last-known status) while ONE silent refresh runs instead.
    const gatedRunner: NonNullable<ServiceDeps['runner']> = (cmd, args, o) => {
      if (cmd === 'kubectl' && !this.auth.kubectlAllowed(args)) {
        return Promise.resolve({
          code: 1,
          stdout: '',
          stderr: 'devdock: kubectl deferred — kubernetes login required',
        })
      }
      // preserve the caller's arity — injected test runners assert exact calls
      return o === undefined ? baseRunner(cmd, args) : baseRunner(cmd, args, o)
    }
    // Streaming (devspace deploy/purge output) bypasses the gate — those verbs
    // run through the login shell, not kubectl, and are gated at the verb level
    // by ensureAuth. Injected runners keep their old double-duty behaviour.
    const streamRunner: StreamRunner = deps.runner
      ? (c, a, o) => baseRunner(c, a, o)
      : (c, a, o, onLine) => runStream(c, a, o, onLine)
    this.kubectl = gatedRunner
    this.instanceId = opts.instanceId
    if (opts.instanceId) this.ownership = new DeploymentOwnership(opts.instanceId, gatedRunner)
    this.supervisor = deps.supervisor ?? new Supervisor(gatedRunner, streamRunner, this.awsCreds)
    this.reconciler = deps.reconciler ?? new Reconciler(gatedRunner)
    this.broker = deps.broker ?? new PtyBroker()
    // The service's own kubectl uses are `kubectl config …` (local, no API
    // server, no token) — safe ungated.
    this.runner = baseRunner
    this.streamSpawner = deps.streamSpawner ?? spawnStream
    this.store = new StateStore(this.opts.stateFile)
    this.replicaRoutes = new ReplicaRoutes(this.store, this.kubectl)
    this.testRuns = new TestRuns(`${this.opts.stateFile}.tests`, this.runner)
    this.operations = new Operations(`${this.opts.stateFile}.operations`)
    this.sandboxes = new Sandboxes({
      store: this.store,
      operations: this.operations,
      runner: this.runner,
      kubectl: this.kubectl,
      supervisor: this.supervisor,
      instanceId: opts.instanceId ?? '',
      repos: (id) => {
        if (id) this.discoverOnMiss(id)
        else this.discoverNewRepos()
        return this.listRepos()
      },
      namespace: () => this.contextNamespace(),
      emit: (sandbox) => this.events.emit('sandbox', sandbox),
      authorize: async (id, build = true) => {
        const denied =
          (await this.ensureAuth(id)) ?? (build ? await this.ensureAwsCreds(id) : undefined)
        if (denied) throw new Error(denied.stderr || 'auth required')
      },
      assertAvailable: async (repo, namespace) => {
        if (namespace !== (await this.contextNamespace())) return
        const owners = this.ownership ? await this.ownership.owners(namespace) : {}
        const state = await this.reconciler.reconcileWorkload(
          { ...repo, namespace },
          await this.supervisor.hasSession(repo),
          newClusterCache(),
          repo.workloadType ?? '',
        )
        if (
          state.unreachable ||
          state.hasSession ||
          state.pods.some((pod) => pod.name.includes('-devspace')) ||
          owners[repo.name]
        )
          throw new Error(`Live dev session holds ${repo.name} in personal namespace`)
      },
    })
    this.sandboxController = new SandboxController({
      sandboxes: this.sandboxes,
      operations: this.operations,
      kubectl: this.kubectl,
      instanceId: opts.instanceId ?? randomUUID(),
      namespace: () => this.contextNamespace(),
    })
  }

  sandboxControllerStatus(): SandboxControllerStatus {
    return this.sandboxController.status()
  }

  private async sandboxTarget(key: string, id: string, workload?: string): Promise<Repo> {
    const sandbox = await this.sandboxes.status(key)
    if (sandbox.personal) throw new Error('Use ordinary repo tools for personal dev sessions')
    if (!sandbox.slot) throw new Error('Sandbox expired; rebuild first')
    const matches = sandbox.members.filter(
      (m) => m.repo === id && (workload === undefined || m.workload === workload),
    )
    const member = matches[0]
    if (!member || matches.length !== 1) throw new Error('Select one sandbox member workload')
    const parent = this.repoOrThrow(id)
    const repo =
      parent.workloads?.length || parent.members?.length
        ? scopeRepo(parent, member.workload)
        : parent
    return {
      ...repo,
      name: sandboxWorkloadName(repo, member.workload, sandbox.slot),
      namespace: await this.contextNamespace(),
    }
  }

  /** `kubectl logs|exec deployment/x` waits for a pod with a watch when none
   *  runs (an asleep sandbox), and personal namespaces do not grant watch on
   *  pods. Resolve the running pod with plain gets instead. */
  private async sandboxPod(repo: Repo): Promise<string> {
    const ns = repo.namespace as string
    const deployment = await this.kubectl(
      'kubectl',
      ['get', 'deployment', repo.name, '-n', ns, '-o', 'jsonpath={.spec.selector.matchLabels}'],
      { timeoutMs: 15_000 },
    )
    if (deployment.code !== 0)
      throw new Error(
        `kubectl get deployment failed: ${deployment.stderr.trim() || deployment.code}`,
      )
    const labels = JSON.parse(deployment.stdout.trim() || '{}') as Record<string, string>
    const selector = Object.entries(labels)
      .map(([k, v]) => `${k}=${v}`)
      .join(',')
    if (!selector) throw new Error(`deployment ${repo.name} has no pod selector`)
    const pods = await this.kubectl(
      'kubectl',
      [
        'get',
        'pods',
        '-n',
        ns,
        '-l',
        selector,
        '--field-selector=status.phase=Running',
        '-o',
        'jsonpath={.items[*].metadata.name}',
      ],
      { timeoutMs: 15_000 },
    )
    if (pods.code !== 0)
      throw new Error(`kubectl get pods failed: ${pods.stderr.trim() || pods.code}`)
    const pod = pods.stdout.trim().split(/\s+/)[0]
    if (!pod) throw new Error('No running pod: the sandbox is asleep, wake it first')
    return pod
  }

  listSandboxes() {
    return this.sandboxes.list()
  }
  sandboxStatus(key: string) {
    return this.sandboxes.status(key)
  }
  createSandbox(input: SandboxCreate) {
    return this.sandboxes.create(input)
  }
  updateSandbox(key: string, input: SandboxUpdate) {
    return this.sandboxes.update(key, input)
  }
  buildSandbox(key: string, input: SandboxBuild) {
    return this.sandboxes.build(key, input)
  }
  snapshotSandbox(key: string, input: SandboxBuild) {
    return this.sandboxes.snapshot(key, input)
  }
  wakeSandbox(key: string, actor: string, options: { evict?: boolean } = {}) {
    return this.sandboxes.wake(key, actor, options)
  }
  sleepSandbox(key: string, actor: string) {
    return this.sandboxes.sleep(key, actor)
  }
  expireSandbox(key: string, actor: string) {
    return this.sandboxes.expire(key, actor)
  }
  deleteSandbox(key: string, actor: string) {
    return this.sandboxes.delete(key, actor)
  }

  async checkout(id: string, workload?: string) {
    const { repo } = this.scoped(id, workload)
    const options = { cwd: repo.path, timeoutMs: 5000, maxOutputBytes: 16384 }
    const [branch, commit, dirty] = await Promise.all([
      this.runner('git', ['symbolic-ref', '--short', '-q', 'HEAD'], options),
      this.runner('git', ['rev-parse', '--short=12', 'HEAD'], options),
      this.runner('git', ['status', '--porcelain', '--untracked-files=normal'], options),
    ])
    return {
      machine: hostname(),
      path: repo.path,
      branch: branch.code === 0 ? branch.stdout.trim() : null,
      commit: commit.code === 0 ? commit.stdout.trim() : null,
      dirty: dirty.code === 0 ? !!dirty.stdout.trim() : null,
      checkedAt: Date.now(),
    }
  }

  private workflowConfig() {
    return loadWorkflowConfig(join(dirname(this.opts.stateFile), 'workflow.json'))
  }

  async prerequisites(
    id: string,
    action: WorkflowAction,
    workload?: string,
  ): Promise<CheckResult[]> {
    const { repo, type } = this.scoped(id, workload)
    try {
      const config = this.workflowConfig()
      if (!config.prerequisites.length) return []
      return await checkPrerequisites(
        config.prerequisites,
        action,
        repo.path,
        {
          ...process.env,
          DEVDOCK_REPO: id,
          DEVDOCK_WORKLOAD: type ?? '',
          DEVDOCK_NAMESPACE: repo.namespace ?? (await this.contextNamespace()) ?? 'default',
        },
        this.runner,
      )
    } catch {
      return [
        {
          id: 'configuration',
          label: 'Machine prerequisites',
          status: 'unknown',
          detail: 'Cannot read valid workflow.json',
        },
      ]
    }
  }

  listOperations(repo?: string): Operation[] {
    return this.operations.list(repo)
  }
  getOperation(id: string): Operation {
    return this.operations.get(id)
  }

  async beginOperation(id: string, action: WorkflowAction, workload?: string): Promise<Operation> {
    const { repo, type, key } = this.scoped(id, workload)
    const namespace = repo.namespace || (await this.contextNamespace()) || 'default'
    const prior = this.operations.active(id, type ?? '')
    if (prior) {
      if (prior.action !== action || prior.namespace !== namespace)
        throw new Error(`Workload already has active operation ${prior.id}`)
      return prior
    }
    if (action === 'verify' && !this.workflowConfig().verification[id])
      throw new Error('Configure a verification URL for this repo first')
    return this.queueOperation(id, type, key, namespace, action)
  }

  private queueOperation(
    id: string,
    type: string | undefined,
    key: string,
    namespace: string,
    action: WorkflowAction,
    kind?: string,
  ): Operation {
    const record = this.operations.create(id, type ?? '', namespace, action, kind)
    this.lifecycleOperations.set(key, record.id)
    // Pin all later steps, including recovery, to the namespace this request selected.
    this.store.setSessionNamespace(key, namespace)
    this.trackOperation(record, false)
    return record
  }

  private trackOperation(record: Operation, resume: boolean): void {
    const task = this.executeOperation(record, resume)
      .catch((error: unknown) => {
        if (!this.stopped && this.operations.get(record.id).state === 'active')
          this.operations.update(
            record.id,
            { state: 'failed' },
            error instanceof Error ? error.message : 'Operation failed',
          )
      })
      .finally(() => this.operationTasks.delete(record.id))
    this.operationTasks.set(record.id, task)
    void task.catch(() => undefined)
  }

  private operationStage(id: string, workload: string | undefined, stage: OperationStage): void {
    const op = this.operations.active(id, this.scoped(id, workload).type ?? '')
    if (op) this.operations.update(op.id, { stage }, stage)
  }

  private async executeOperation(op: Operation, resume: boolean): Promise<void> {
    const workload = op.workload || undefined
    if (!resume) {
      const checks = await this.prerequisites(op.repo, op.action, workload)
      if (this.stopped || this.operations.get(op.id).state !== 'active') return
      this.operations.update(op.id, { checks }, 'Machine prerequisites checked')
      if (checks.some((c) => c.status !== 'passed')) throw new Error('Prerequisites did not pass')
      if (this.stopped || this.operations.get(op.id).state !== 'active') return
      let action = op.action
      if (action === 'verify') {
        const state = await this.reconcileOne(op.repo)
        const selected = state.workloads.find((w) => w.type === op.workload)
        if (selected?.unreachable) throw new Error('Cannot determine workload state')
        const status = selected?.status ?? state.status
        action = status === 'STOPPED' ? 'build_start' : status === 'DEPLOYED' ? 'start' : 'verify'
        if (action === 'verify' && status !== 'RUNNING_MANAGED')
          throw new Error('Workload is not ready for verification')
      }
      if (action !== 'verify') {
        // A replica reusing the parent image deploys through the dev pipeline.
        const result =
          op.kind === 'replica_create' && action === 'start'
            ? await this.start(op.repo, workload)
            : await this.lifecycle(op.repo, action, workload, op.id)
        if (result.code !== 0) throw new Error(result.stderr || `Operation exited ${result.code}`)
      }
    }
    if (this.stopped || this.operations.get(op.id).state !== 'active') return
    if (!['build', 'destroy'].includes(op.action)) {
      this.operationStage(op.repo, workload, 'waiting')
      let ready = false
      const logPath = this.devLogPath(this.scoped(op.repo, workload).key)
      let logOffset = existsSync(logPath) ? statSync(logPath).size : 0
      let synced = false
      while (
        !this.stopped &&
        this.operations.get(op.id).state === 'active' &&
        Date.now() - op.createdAt < 30 * 60_000
      ) {
        const state = await this.reconcileOne(op.repo)
        const selected = state.workloads.find((w) => w.type === op.workload)
        if (selected && !selected.unreachable) {
          const slice = readFileSlice(logPath, logOffset)
          if (slice) logOffset = slice.nextOffset
          for (const line of slice?.lines ?? []) this.operations.observeLine(op.id, line)
          if (slice && initialSyncDone(slice.lines)) synced = true
          for (const message of startProgress(selected.pods, slice?.lines ?? [])) {
            if (!this.operations.get(op.id).logs.some((l) => l.message === message)) {
              if (message === 'Pod scheduled') this.operations.phase(op.id, 'imagePull', 'start')
              if (message === 'Image pulled') this.operations.phase(op.id, 'imagePull', 'end')
              if (message === 'Containers ready') {
                this.operations.phase(op.id, 'rollout', 'end')
                this.operations.phase(op.id, 'ready', 'start')
              }
              this.operations.update(op.id, {}, message)
            }
          }
          if (selected.hasSession && devSessionReady(selected.pods, synced)) {
            this.operations.phase(op.id, 'rollout', 'end')
            this.operations.phase(op.id, 'ready', 'end')
            ready = true
            break
          }
          if (selected.status === 'CRASHED' || !selected.hasSession)
            throw new Error('Dev session stopped before readiness')
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000)
          timer.unref?.()
        })
      }
      if (this.stopped || this.operations.get(op.id).state !== 'active') return
      if (!ready) throw new Error('Readiness timed out after 30 minutes')
    }
    if (op.action === 'verify') {
      const check = this.workflowConfig().verification[op.repo]
      if (!check) throw new Error('Verification configuration no longer exists')
      this.operationStage(op.repo, workload, 'verifying')
      await verifyEndpoint(check)
    }
    if (!this.stopped && this.operations.get(op.id).state === 'active')
      this.operations.update(op.id, { state: 'succeeded' }, 'Completed')
  }

  private recoverOperations(): void {
    for (const op of this.operations.list().filter((r) => r.state === 'active')) {
      if (op.repo.startsWith('sandbox:')) continue
      const state = this.states.get(op.repo)?.workloads.find((w) => w.type === op.workload)
      let namespace: string | undefined
      try {
        namespace = this.store.getSessionNamespace(
          this.scoped(op.repo, op.workload || undefined).key,
        )
      } catch {
        /* checkout was removed */
      }
      if (
        ['waiting', 'starting', 'verifying'].includes(op.stage) &&
        state?.hasSession &&
        !state.unreachable &&
        namespace === op.namespace
      ) {
        this.operations.update(op.id, {}, 'Reconnected to surviving dev session')
        this.trackOperation(op, true)
      } else
        this.operations.update(
          op.id,
          { state: 'interrupted' },
          'Daemon restarted; surviving work could not be verified. Nothing was replayed.',
        )
    }
  }

  /** (Re)discover repos from the filesystem, then materialize replicas from
   *  their persisted records — never from the scanner, which would re-register
   *  the parent's own configs found inside each worktree. */
  rescan(): Repo[] {
    this.scanWarnings = []
    const onWarning = (warning: string) => {
      this.scanWarnings.push(warning)
      console.warn(warning)
    }
    const replicas = this.store.listReplicas()
    const found = this.scanRoots(replicas, onWarning)
    const next = new Map<string, Repo>()
    for (const r of found) next.set(r.id, r)
    for (const rec of replicas) {
      const existing = next.get(rec.id)
      // A replica record owns its id even when its checkout is missing. Never
      // attach its sessions/startup commands to an unrelated scanned checkout.
      if (existing && existing.path !== rec.path) {
        onWarning(duplicateRepoWarning(rec.id, rec.path, existing.path))
      }
      next.delete(rec.id)
      const repo = this.materializeReplica(rec)
      if (repo) next.set(repo.id, repo)
    }
    this.store.rememberRepoPaths([...next.values()])
    this.repos.clear()
    for (const [id, repo] of next) this.repos.set(id, repo)
    return this.listRepos()
  }

  private scanRoots(replicas: ReplicaRecord[], onWarning: (warning: string) => void): Repo[] {
    const preferredPaths = this.store.repoPaths()
    for (const repo of this.repos.values()) preferredPaths.set(repo.id, repo.path)
    for (const rec of replicas) preferredPaths.set(rec.id, rec.path)
    return scanRepos({
      roots: this.opts.roots.length ? this.opts.roots : undefined,
      preferredPaths,
      onWarning,
    })
  }

  /** Discover new checkouts without replacing entries a running reconcile uses. */
  private discoverNewRepos(): void {
    const now = Date.now()
    if (now - this.missScanAt < MISS_SCAN_INTERVAL_MS) return
    this.missScanAt = now
    const replicas = this.store.listReplicas()
    const reserved = new Set(replicas.map((rec) => rec.id))
    const found = this.scanRoots(replicas, (warning) => console.warn(warning)).filter(
      (repo) => !this.repos.has(repo.id) && !reserved.has(repo.id),
    )
    if (!found.length) return
    this.store.rememberRepoPaths(found)
    for (const repo of found) this.repos.set(repo.id, repo)
  }

  private discoverOnMiss(id: string): Repo | undefined {
    if (!this.repos.has(id)) this.discoverNewRepos()
    return this.repos.get(id)
  }

  /** `get`, but a repo cloned since startup is discovered and reconciled once
   *  instead of reading as unknown. */
  async lookup(id: string): Promise<RepoState | undefined> {
    const state = this.get(id)
    if (state) return state
    if (!this.discoverOnMiss(id)) return undefined
    return this.reconcileOne(id)
  }

  async status(id: string): Promise<RepoState | undefined> {
    const state = await this.lookupWithRoutes(id)
    if (!state) return
    const [daemon, workloads] = await Promise.all([
      this.versionInfo(),
      Promise.all(
        state.workloads.map(async (workload) => {
          const { repo, key } = this.scoped(id, workload.type || undefined)
          const diagnostics = await this.workloadDiagnostics(repo, key, workload)
          return diagnostics ? { ...workload, diagnostics } : workload
        }),
      ),
    ])
    return { ...state, workloads, ...(daemon ? { daemon } : {}) }
  }

  private async workloadDiagnostics(
    repo: Repo,
    key: string,
    ws: WorkloadState,
  ): Promise<WorkloadDiagnostics | undefined> {
    if (ws.unreachable) return
    const remembered = this.lastPodNodes.get(key)
    const active = ws.hasSession || ws.sessionDead || ws.deployments.some((d) => d.replicas > 0)
    const lost = ws.pods.length === 0 && (active || !!ws.lastTermination || !!remembered)
    const unhealthy = ws.status === 'CRASHED' || ws.pods.some((pod) => !pod.ready)
    if (!lost && !unhealthy && !ws.schedulingFailure) return

    const target = ws.pods.find((pod) => pod.phase === 'Running' && rssContainer(pod))
    const container = target && rssContainer(target)
    const incidentNode = ws.pods.find((pod) => pod.name === ws.lastTermination?.pod)?.node
    const node =
      ws.lastTermination?.node ??
      incidentNode ??
      target?.node ??
      ws.pods.find((pod) => pod.node)?.node ??
      (remembered?.namespace === repo.namespace ? remembered?.node : undefined)
    const ns = repo.namespace ? ['-n', repo.namespace] : []
    const query = (args: string[]) =>
      this.kubectl('kubectl', args, { timeoutMs: 3_000, maxOutputBytes: 256 * 1024 }).catch(
        () => undefined,
      )
    const [events, memory, rss] = await Promise.all([
      query(['get', 'events', ...ns, '--field-selector', 'involvedObject.kind=Pod', '-o', 'json']),
      node
        ? query(['get', 'node', node, '-o', 'jsonpath={.status.allocatable.memory}'])
        : undefined,
      target && container
        ? query([
            'exec',
            ...ns,
            target.name,
            '-c',
            container,
            '--',
            'sh',
            '-c',
            "if command -v grep >/dev/null; then grep -h -E '^(Name|Pid|VmRSS):' /proc/[0-9]*/status 2>/dev/null; else cat /proc/[0-9]*/status 2>/dev/null; fi",
          ])
        : undefined,
    ])
    let lastTermination = ws.lastTermination
    if (events?.code === 0) {
      try {
        const items = (JSON.parse(events.stdout) as { items?: unknown[] }).items
        const known = this.knownClusterNames()
        const event = terminationEvent(items ?? [], (name) =>
          matchesWorkloadName(name, repo.name, known),
        )
        // A live pod's status is better evidence than a historical event of unknown age.
        lastTermination = lastTermination ?? event
      } catch {
        // Diagnostic reads are best-effort.
      }
    }
    const top = rss?.stdout ? topProcessRss(rss.stdout) : []
    const nodeAllocatableMemory = memory?.code === 0 ? memory.stdout.trim() : undefined
    const diagnostics: WorkloadDiagnostics = {
      ...(lastTermination ? { lastTermination } : {}),
      ...(ws.schedulingFailure ? { schedulingFailure: ws.schedulingFailure } : {}),
      ...(node ? { node } : {}),
      ...(nodeAllocatableMemory ? { nodeAllocatableMemory } : {}),
      ...(top.length && target && container
        ? { processRss: { pod: target.name, container, top } }
        : {}),
    }
    if (Object.keys(diagnostics).length) return diagnostics
  }

  async versionInfo() {
    if (this.daemonBuild) return daemonVersion(this.daemonBuild, this.runner)
  }

  listRepos(): Repo[] {
    return [...this.repos.values()]
  }

  list(): RepoState[] {
    return [...this.states.values()].map((state) => this.withReplicaRoutes(state))
  }

  async listWithOwnership() {
    this.discoverNewRepos()
    const missing = this.listRepos().filter((repo) => !this.states.has(repo.id))
    if (missing.length) {
      const sessions = await this.supervisor.sessionStates()
      const cache = newClusterCache()
      for (const repo of missing) {
        if (!this.states.has(repo.id)) await this.reconcileOne(repo.id, cache, sessions)
      }
    }
    const namespace = (await this.contextNamespace()) || 'default'
    return Promise.all(
      this.list().map(async (state) => {
        const ns = state.repo.namespace || namespace
        let owners: Record<string, string> = {}
        let ownershipKnown = !this.ownership
        try {
          owners = (await this.ownership?.owners(ns)) ?? {}
          ownershipKnown = true
        } catch {
          /* Keep visibility when auth or the cluster is unavailable. */
        }
        return {
          ...state,
          repo: { ...state.repo, namespace: ns },
          workloads: state.workloads.map((workload) => ({
            ...workload,
            ownershipKnown,
            ownerInstanceId: owners[scopeRepo(state.repo, workload.type).name],
          })),
        }
      }),
    )
  }

  get(id: string): RepoState | undefined {
    const state = this.states.get(id)
    return state && this.withReplicaRoutes(state)
  }

  private withReplicaRoutes(state: RepoState): RepoState {
    const routes = this.store
      .listReplicas()
      .flatMap(({ id, parentId, route }) =>
        route &&
        (state.repo.id === id || (state.repo.id === parentId && route.state !== 'released'))
          ? [publicRoute(id, route)]
          : [],
      )
    return routes.length ? { ...state, replicaRoutes: routes } : state
  }

  health(): { ok: boolean; state: { ok: boolean; error?: string }; warnings: string[] } {
    const state = this.store.health()
    return { ok: state.ok, state, warnings: [...this.scanWarnings] }
  }

  private repoOrThrow(id: string): Repo {
    const repo = this.discoverOnMiss(id)
    if (!repo) throw new Error(`unknown repo: ${id}`)
    return repo
  }

  /** Resolve a (repo, workload) request into the scoped repo to act on and the
   *  per-workload key its logs/session/state live under. For single-workload
   *  repos `type` is undefined and the key is just the id — behaviour and keys
   *  are unchanged. For multi-workload repos the repo is cloned to the chosen
   *  workload and everything is keyed `<id>::<type>`. */
  private scoped(
    id: string,
    workload?: string,
  ): {
    base: Repo
    repo: Repo
    type?: string
    key: string
  } {
    const base = this.repoOrThrow(id)
    const type = resolveWorkload(base, workload)
    const key = workloadKey(id, type)
    return { base, repo: this.pinned(scopeRepo(base, type), key), type, key }
  }

  /** Apply the session-namespace pin: a repo with no config-declared namespace
   *  acts in the namespace its dev session was started in — not whatever the
   *  kube context points at now — so the global selector can move without
   *  orphaning running sessions. */
  private pinned(repo: Repo, key: string): Repo {
    if (repo.namespace) return repo
    const ns = this.store.getSessionNamespace(key)
    return ns ? { ...repo, namespace: ns } : repo
  }

  // ---- lifecycle verbs (spec §7) ----
  // Every verb narrates into the repo's log hub — the same output you'd see
  // running the devspace command in a terminal streams to the Logs panel live.

  private recordLifecycle(id: string, workload?: string): void {
    const { type, key } = this.scoped(id, workload)
    this.lifecycleOperations.set(key, this.operations.active(id, type ?? '')?.id)
  }

  /** Execute one state-checked lifecycle action. Every transport uses this
   *  interface so invalid actions cannot bypass the UI's buttons. */
  async lifecycle(
    id: string,
    action: LifecycleAction,
    workload?: string,
    operationId?: string,
  ): Promise<RunResult> {
    const { type } = this.scoped(id, workload)
    const operation = this.operations.active(id, type ?? '')
    if (operation && operation.id !== operationId)
      return {
        code: 2,
        stdout: '',
        stderr: `Workload already has active operation ${operation.id}`,
      }
    if (!operationId) {
      const checks = await this.prerequisites(id, action, workload)
      if (checks.some((c) => c.status !== 'passed'))
        return { code: 2, stdout: '', stderr: 'Machine prerequisites did not pass' }
    }
    const state = this.states.get(id) ?? (await this.reconcileOne(id))
    const selected = state.workloads.find((candidate) => candidate.type === (type ?? ''))
    if (selected?.unreachable) {
      return {
        code: 2,
        stdout: '',
        stderr: 'cannot determine workload state while the cluster is unreachable',
      }
    }
    const status = selected?.status ?? state.status
    if (operationId && this.operations.get(operationId).state !== 'active')
      return { code: 1, stdout: '', stderr: 'Operation interrupted' }
    try {
      lifecyclePlan(status, action)
    } catch (error) {
      return {
        code: 2,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      }
    }

    if (action === 'build') return this.build(id, workload)
    if (action === 'start') return this.start(id, workload)
    if (action === 'destroy') return this.stop(id, workload)
    if (action === 'restart') return this.restart(id, workload)

    const built = await this.build(id, workload)
    if (built.code !== 0) return built
    if (operationId && this.operations.get(operationId).state !== 'active')
      return { code: 1, stdout: '', stderr: 'Operation interrupted' }
    return this.start(id, workload)
  }

  /** Lifecycle calls never trigger auth. A failed probe stays failed until an
   *  explicit UI/MCP login, preventing retries from background activity. */
  private ensureAuth(key: string): RunResult | null {
    const hub = this.hubFor(key)
    const before = this.auth.snapshot()
    const quiet =
      !before.oidc ||
      (before.tokenExpiresAt !== undefined && before.tokenExpiresAt > Date.now() + 60_000)
    if (quiet) return null

    const detail = before.message ?? 'Kubernetes login required'
    hub.push(`✗ ${detail} — use the login button or devdock_auth_login`)
    return { code: 1, stdout: '', stderr: `kubernetes auth: ${detail}` }
  }

  /** Verb gate #2, for the verbs that spawn devspace deploys: repos' devspace
   *  config shells out to `aws ecr get-login-password`, whose profile reads
   *  the daemon-minted credential (via the devdock-aws-cred shim). The daemon
   *  refreshes it silently through the OIDC refresh token — a browser sign-in
   *  happens only when that token is gone/expired, and single-flight even then. */
  private async ensureAwsCreds(key: string): Promise<RunResult | null> {
    const operationId = this.lifecycleOperations.get(key)
    const operationActive = () =>
      operationId !== undefined && this.operations.get(operationId).state === 'active'
    // A tracked operation waits for a sign-in that is already open and shows it
    // as its stage. A direct verb has nowhere to show the wait, so it returns.
    const pending = operationActive() ? undefined : this.awsCreds.status()
    if (pending?.state === 'pending') {
      return {
        code: 1,
        stdout: '',
        stderr: ['aws auth: sign-in pending', pending.loginUrl].filter(Boolean).join('\n'),
      }
    }
    const quiet = !this.awsCreds.configured() || this.awsCreds.fresh()
    const hub = this.hubFor(key)
    if (!quiet) hub.push('! AWS credential being refreshed')
    const r = await this.awsCreds.warm(() => {
      const message = 'Waiting for AWS sign-in. Open the sign-in URL from devdock_auth_status.'
      hub.push(`! ${message}`)
      if (operationId && operationActive()) {
        this.operations.update(operationId, { stage: 'waiting-for-aws-sign-in' }, message)
      }
    })
    if (r.ok) {
      if (!quiet) hub.push('✓ aws auth ok')
      return null
    }
    const detail = r.message ?? 'aws login required'
    hub.push(`✗ ${detail}`)
    const url = this.awsCreds.status().loginUrl
    return { code: 1, stdout: '', stderr: [`aws auth: ${detail}`, url].filter(Boolean).join('\n') }
  }

  async start(id: string, workload?: string, automatic = false): Promise<RunResult> {
    const { base, repo: scopedRepo, type, key } = this.scoped(id, workload)
    const warning = environmentWarning(scopedRepo)
    if (warning) this.hubFor(key).push(`! ${warning}`)
    if (!automatic) this.pausedSessions.delete(key)
    const generation = this.sessionGenerations.get(key) ?? 0
    const cancelled = () =>
      this.pausedSessions.has(key) || generation !== (this.sessionGenerations.get(key) ?? 0)
    const cancellation = { code: 1, stdout: '', stderr: 'Dev session start cancelled' }
    const checks = await this.prerequisites(id, 'start', workload)
    if (checks.some((c) => c.status !== 'passed'))
      return { code: 2, stdout: '', stderr: 'Machine prerequisites did not pass' }
    if (cancelled()) return cancellation
    // `dev` needs AWS only to mint the pull-secret token; with a fresh secret in
    // the namespace it runs without it, so an expired AWS sign-in does not
    // block reattaching or starting a session.
    const denied =
      (await this.ensureAuth(key)) ??
      (canReusePullSecret(scopedRepo) ? null : await this.ensureAwsCreds(key))
    if (denied) return denied
    let repo = scopedRepo
    // First start of an un-namespaced repo: run it against the kube context's
    // current namespace explicitly, and pin the session there (below, once the
    // start succeeds) so devspace/kubectl keep targeting it even after the
    // global namespace selector moves elsewhere.
    let pin: string | undefined
    if (!repo.namespace) {
      pin = (await this.contextNamespace()) || undefined
      if (pin) repo = { ...repo, namespace: pin }
    }
    if (this.ownership)
      await this.ownership.claim({ ...repo, namespace: repo.namespace || 'default' })
    if (cancelled()) return cancellation
    this.operationStage(id, workload, 'starting')
    this.recordLifecycle(id, workload)
    const hub = this.hubFor(key)
    const pipeFile = this.devLogPath(key)
    mkdirSync(dirname(pipeFile), { recursive: true })
    writeFileSync(pipeFile, '') // fresh run, fresh file — old output doesn't linger
    this.logGens.set(key, (this.logGens.get(key) ?? 0) + 1) // invalidate old f: cursors
    hub.push(`$ ${verbLabel(repo, 'dev')}`)
    this.sessionHelmReleases.delete(key)
    const r = await this.supervisor.start(
      { ...repo, preferNodes: this.imageNodes(id, workload) },
      pipeFile,
    )
    if (cancelled()) {
      await this.supervisor.stopSession(repo)
      return cancellation
    }
    if (r.code === 0) {
      const op = this.operations.active(id, type ?? '')
      if (op) this.operations.phase(op.id, 'rollout', 'start')
      if (pin) {
        this.store.setSessionNamespace(key, pin)
        this.store.rememberNamespace(pin)
      }
      this.piped.add(key) // supervisor.start piped + keepalive'd the fresh session
      // Queue the configured startup command to run in the dev session once its
      // pod is ready (handled in reconcile). Only the tmux dev session gets it;
      // `devspace enter` shells are separate PTYs, so they never receive it.
      // Queued in the store: the ready-wait spans the whole deploy (minutes),
      // and a daemon restart in that window must not eat the command.
      const startup = this.store.getStartup(id, startupPodType(base, type))
      const previousPod = this.store.getStartupPod(key)
      if (automatic && previousPod) {
        // The new tmux log starts at byte zero. Its shell can reattach to the
        // same container and screen session, where startup already ran.
        this.store.setStartupPod(key, { ...previousPod, shellOffset: 0 })
      } else if (startup) this.store.setPendingStartup(key, startup)
    } else {
      for (const line of nonEmptyLines(r.stderr)) hub.push(line)
      hub.push(`✗ devspace dev failed to start (exit ${r.code})`)
    }
    await this.reconcileOne(id)
    return warning ? { ...r, stdout: `${warning}\n${r.stdout}` } : r
  }

  /** Nodes that hold this workload's current image: where its pods run now
   *  (after a deploy, the pod that just pulled it) and where its last dev pod ran. */
  private imageNodes(id: string, workload?: string): string[] {
    const { key, type } = this.scoped(id, workload)
    const pods = this.states.get(id)?.workloads.find((w) => w.type === (type ?? ''))?.pods ?? []
    const nodes = pods.flatMap((p) => (p.node ? [p.node] : []))
    const last = this.lastDevNodes.get(key)
    return [...new Set(last ? [...nodes, last] : nodes)]
  }

  async build(id: string, workload?: string): Promise<RunResult> {
    const { repo, key, type } = this.scoped(id, workload)
    const generation = this.sessionGenerations.get(key) ?? 0
    const cancelled = () => generation !== (this.sessionGenerations.get(key) ?? 0)
    const cancellation = { code: 1, stdout: '', stderr: 'Build cancelled' }
    const warning = environmentWarning(repo)
    if (warning) this.hubFor(key).push(`! ${warning}`)
    const checks = await this.prerequisites(id, 'build', workload)
    if (checks.some((c) => c.status !== 'passed'))
      return { code: 2, stdout: '', stderr: 'Machine prerequisites did not pass' }
    const denied = (await this.ensureAuth(key)) ?? (await this.ensureAwsCreds(key))
    if (denied) return denied
    if (cancelled()) return cancellation
    await this.claimOwnership(repo)
    if (cancelled()) return cancellation
    this.operationStage(id, workload, 'deploying')
    this.recordLifecycle(id, workload)
    const op = this.operations.active(id, type ?? '')
    const r = await this.narrate(key, verbLabel(repo, 'deploy'), (onLine) =>
      this.supervisor.build(repo, (line) => {
        if (op) this.operations.observeLine(op.id, line)
        onLine(line)
      }),
    )
    if (op) {
      this.operations.phase(op.id, 'build', 'end')
      this.operations.phase(op.id, 'helm', 'end')
    }
    if (r.code === 0) markPullSecretRefreshed(repo)
    await this.reconcileOne(id)
    const hint =
      r.code === 0
        ? 'After redeploying a dependency, callers with pooled connections may need a restart if they still reach the previous target.'
        : undefined
    if (hint) this.hubFor(key).push(`! ${hint}`)
    return { ...r, stdout: [warning, hint, r.stdout].filter(Boolean).join('\n') }
  }

  /** Stop synchronization and forwarding only. Keep Kubernetes workloads and ownership. */
  async stopSession(id: string, workload?: string): Promise<RunResult> {
    const { repo, key, type } = this.scoped(id, workload)
    const activeOperation = this.operations.active(id, this.scoped(id, workload).type ?? '')
    if (activeOperation && ['deploying', 'stopping'].includes(activeOperation.stage))
      return {
        code: 2,
        stdout: '',
        stderr: 'Wait for deployment changes to finish before stopping the session',
      }
    await this.releaseRouteForWorkload(id, type)
    this.recordLifecycle(id, workload)
    await this.claimOwnership(repo)
    if (activeOperation)
      this.operations.update(
        activeOperation.id,
        { state: 'interrupted' },
        'Dev session stopped by request',
      )
    this.pausedSessions.add(key)
    this.sessionGenerations.set(key, (this.sessionGenerations.get(key) ?? 0) + 1)
    this.reconnects.delete(key)
    this.noPodsSince.delete(key)
    this.emptyDevRollouts.delete(key)
    this.store.setPendingStartup(key, undefined)
    const result = await this.supervisor.stopSession(repo)
    if (result.code !== 0) return result
    this.tailers.get(key)?.stop()
    this.tailers.delete(key)
    this.piped.delete(key)
    this.transitions.delete(key)
    this.hubFor(key).push('✓ dev session stopped; deployment kept.')
    await this.reconcileOne(id)
    return result
  }

  async stop(id: string, workload?: string): Promise<RunResult> {
    const { repo: scoped, key, type: scopedType } = this.scoped(id, workload)
    this.operationStage(id, workload, 'stopping')
    const denied = await this.ensureAuth(key)
    if (denied) return denied
    await this.releaseRouteForWorkload(id, scopedType)
    const namespace = scoped.namespace || (await this.contextNamespace()) || 'default'
    const repo = { ...scoped, namespace }
    const sessions = await this.supervisor.sessionStates()
    // A replica's recorded releases were proven its own at creation, so no
    // other checkout (whose config may not even resolve) can share them.
    const recorded = this.store.getReplica(id)?.releases
    const shared = recorded?.every((release) => isReplicaRelease(release, id))
      ? undefined
      : await this.sharedRelease(
          key,
          namespace,
          sessions,
          async () => {
            const names = await this.releaseNames(repo)
            const type = repo.varDefaults?.WORKLOAD_TYPE ?? repo.workloadType
            // The non-api fallback also uninstalls the release named after the project.
            return type && type !== 'api' ? [...names, repo.name] : names
          },
          repo.name,
        )
    if (!shared) await this.claimOwnership(repo)
    this.pausedSessions.add(key)
    this.sessionGenerations.set(key, (this.sessionGenerations.get(key) ?? 0) + 1)
    this.recordLifecycle(id, workload)
    this.noPodsSince.delete(key)
    this.emptyDevRollouts.delete(key)
    this.reconnects.delete(key)
    this.tailers.get(key)?.stop()
    this.tailers.delete(key)
    let r: RunResult
    if (shared) {
      const message = `Skipping purge of Helm release ${shared.release} in ${namespace}: ${shared.workload} is active or holds its deployment claim.`
      this.hubFor(key).push(message)
      const ours = !(await this.claimedElsewhere(repo))
      if (!shared.sameProject && ours && sessions.has(repo.session)) {
        // DevSpace resets pods recorded for this project without running the purge pipeline.
        r = await this.narrate(key, verbLabel(repo, 'reset pods'), (onLine) =>
          this.supervisor.clear(repo, onLine),
        )
      } else {
        // Worktrees of one project can share both the replacement pod and its lock.
        await this.supervisor.abandonSession(repo)
        r = { code: 0, stdout: message, stderr: '' }
      }
    } else {
      r = await this.narrate(key, verbLabel(repo, 'purge'), (onLine) =>
        this.supervisor.kill(repo, onLine),
      )
      if (r.code === 0) {
        await this.uninstallLeftoverRelease(repo, key)
        // Nothing of this workload runs any more, so any instance may deploy it next.
        await this.releaseOwnership(repo).catch((error: unknown) =>
          this.hubFor(key).push(
            `! ownership kept: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
      }
    }
    this.piped.delete(key)
    this.store.setSessionNamespace(key, undefined) // session gone → pin released
    this.store.setPendingStartup(key, undefined) // canceled start must not fire later
    await this.reconcileOne(id)
    return r
  }

  private async releaseNames(repo: Repo): Promise<string[]> {
    const printed = await this.supervisor.print(repo)
    if (printed.code !== 0)
      throw new Error(
        `Cannot resolve Helm releases for ${repo.id}: ${printed.stderr.trim() || printed.code}`,
      )
    const names = helmReleaseNames(printed.stdout)
    return names.length ? names : [repo.name]
  }

  private async sharedRelease(
    key: string,
    namespace: string,
    sessions: Map<string, SessionState>,
    releaseNames: () => Promise<string[]>,
    project?: string,
  ): Promise<{ release: string; workload: string; sameProject: boolean } | undefined> {
    const candidates = []
    for (const [id, base] of this.repos) {
      if (id === key) continue
      for (const type of workloadTypes(base)) {
        const candidateKey = workloadKey(id, type)
        if (candidateKey === key) continue
        const candidate = this.pinned(scopeRepo(base, type), candidateKey)
        if ((candidate.namespace || namespace) !== namespace) continue
        candidates.push({ candidate, candidateKey })
      }
    }
    if (!candidates.length) return
    const owners = await this.ownership?.owners(namespace, true)
    const active = candidates.filter(({ candidate }) => {
      const session = sessions.get(candidate.session)
      const holder = owners?.[candidate.name]
      // Our claim is keyed by project name, so aliases with the same name
      // can only be distinguished by their local session.
      return (
        (session && !session.dead) ||
        (holder && !(candidate.name === project && holder === this.instanceId))
      )
    })
    if (!active.length) return
    const releases = await releaseNames()
    const sameProject = active.some(({ candidate }) => candidate.name === project)
    for (const { candidate, candidateKey } of active) {
      const names = await this.releaseNames({ ...candidate, namespace })
      const release = names.find((name) => releases.includes(name))
      if (release) return { release, workload: candidateKey, sameProject }
    }
  }

  /** The shared purge pipeline removes a non-api workload with
   *  `purge_deployments ${WORKLOAD_TYPE}`, but DevSpace keys deployments by
   *  release name (`<name>-<type>`), so it silently matches nothing and
   *  `stop_dev` scales the workload back up. Finish the job: a purged non-api
   *  workload must leave no release behind. The api keeps its stopped-state
   *  release (ExternalName service routing to uat) by design. */
  private async uninstallLeftoverRelease(repo: Repo, key: string): Promise<void> {
    const type = repo.varDefaults?.WORKLOAD_TYPE ?? repo.workloadType
    if (!type || type === 'api') return
    const ns = repo.namespace || (await this.contextNamespace())
    const nsArgs = ns ? ['-n', ns] : []
    const status = await this.kubectl('helm', ['status', repo.name, ...nsArgs]).catch(
      () => undefined,
    )
    if (!status || status.code !== 0) return
    const hub = this.hubFor(key)
    hub.push(`purge left release ${repo.name} installed; uninstalling it`)
    const r = await this.kubectl('helm', ['uninstall', repo.name, ...nsArgs]).catch(
      (err: unknown) => ({ code: 1, stdout: '', stderr: String(err) }),
    )
    hub.push(
      r.code === 0
        ? `✓ release ${repo.name} uninstalled`
        : `✗ helm uninstall ${repo.name} failed: ${r.stderr.trim()}`,
    )
  }

  /** Clear a crashed dev session: drop the replaced dev pod and release the
   *  session lock without purge or rebuild (image/deployment stay as deployed). */
  async clear(id: string, workload?: string): Promise<RunResult> {
    if (this.operations.active(id, this.scoped(id, workload).type ?? ''))
      return { code: 2, stdout: '', stderr: 'A workflow operation is active' }
    return this.resetSession(id, workload)
  }

  /** Drop the dev session and its replaced pod, restoring the deployment as
   *  deployed (`devspace reset pods`). No purge: the Ingress is not rewritten. */
  private async resetSession(id: string, workload?: string): Promise<RunResult> {
    const { repo, key, type } = this.scoped(id, workload)
    const denied = await this.ensureAuth(key)
    if (denied) return denied
    await this.releaseRouteForWorkload(id, type)
    await this.claimOwnership(repo)
    this.noPodsSince.delete(key)
    this.emptyDevRollouts.delete(key)
    this.reconnects.delete(key)
    this.tailers.get(key)?.stop()
    this.tailers.delete(key)
    const r = await this.narrate(key, verbLabel(repo, 'reset pods'), (onLine) =>
      this.supervisor.clear(repo, onLine),
    )
    this.piped.delete(key)
    this.store.setSessionNamespace(key, undefined) // session gone → pin released
    this.store.setPendingStartup(key, undefined) // canceled start must not fire later
    await this.reconcileOne(id)
    return r
  }

  /** Recycle the workload from any state: reset → build → start (drop the dev
   *  session and its pod, then deploy, then dev). Available in every state as a
   *  one-click "start fresh". Stops early if a step fails.
   *
   *  No purge: purging only pointed the Ingress at the UAT proxy for deploy to
   *  point it straight back, two ~4.6s Ingress writes plus the purge itself.
   *  The rebuilt image keeps its tag, so it reaches the session through the
   *  fresh replacement pod `dev` creates (the chart pulls Always); the reset
   *  makes sure no earlier replacement is reused.
   *
   *  The whole sequence is held under a RESTARTING status override so the row
   *  shows one stable "restarting" state instead of flickering STOPPED → DEPLOYED
   *  → RUNNING as each sub-step reconciles. */
  async restart(id: string, workload?: string): Promise<RunResult> {
    const { key } = this.scoped(id, workload)
    // No recordLifecycle here: resetSession, build and start each record after
    // their own gates, so a denied restart keeps the earlier failure visible.
    this.transitions.set(key, 'RESTARTING')
    await this.reconcileOne(id) // reflect RESTARTING immediately
    try {
      const state = this.states.get(id) ?? (await this.reconcileOne(id))
      const current = state.workloads.find((w) => w.type === (this.scoped(id, workload).type ?? ''))
      if (current?.hasSession || current?.pods.some((p) => p.name.includes('-devspace'))) {
        const reset = await this.resetSession(id, workload)
        if (reset.code !== 0) return reset
      }
      const built = await this.build(id, workload)
      if (built.code !== 0) return built
      return await this.start(id, workload)
    } finally {
      this.transitions.delete(key)
      await this.reconcileOne(id) // settle to the real, reconciled status
    }
  }

  /** Take over an externally-run dev session ("move here"). `devspace dev`
   *  replaces the target pod and then holds the session (port-forward/sync/
   *  terminal) from whatever process started it; RUNNING_EXTERNAL means that
   *  process is running outside devdock. We stop that process — which releases
   *  devspace's namespace session lock and leaves the replaced dev pod running —
   *  then run `devspace dev` here, which reconnects to that same pod. No purge or
   *  deploy is involved, so the deployment/image and other workloads sharing the
   *  namespace are never disturbed.
   *
   *  Held under the RESTARTING override so the row shows one stable state instead
   *  of flickering as the sub-steps reconcile. */
  async adopt(id: string, workload?: string): Promise<RunResult> {
    const { repo, key } = this.scoped(id, workload)
    if (this.operations.active(id, this.scoped(id, workload).type ?? ''))
      return { code: 2, stdout: '', stderr: 'A workflow operation is active' }
    const denied = await this.ensureAuth(key)
    if (denied) return denied
    await this.claimOwnership(repo)
    this.transitions.set(key, 'RESTARTING')
    await this.reconcileOne(id) // reflect RESTARTING immediately
    const hub = this.hubFor(key)
    try {
      hub.push('$ move here — releasing the external devspace dev session')
      const { pids } = await this.supervisor.stopExternalDev(repo, (l) => hub.push(l))
      if (pids.length === 0) {
        hub.push(
          '! no live external session holds the lock (stale or owned elsewhere) — reconnecting to the existing dev pod',
        )
      } else {
        hub.push(`✓ external session stopped (pid ${pids.join(', ')}); the dev pod is kept`)
      }
      // Reconnect: `devspace dev` takes over the freed lock and reuses the
      // existing replaced pod — no rebuild, no redeploy, no purge.
      return await this.start(id, workload)
    } finally {
      this.transitions.delete(key)
      await this.reconcileOne(id) // settle to the real, reconciled status
    }
  }

  /** Run a verb with a `$ cmd` header and ✓/✗ footer, streaming lines into the repo's hub. */
  private async narrate(
    id: string,
    label: string,
    fn: (onLine: (line: string) => void) => Promise<RunResult>,
  ): Promise<RunResult> {
    const hub = this.hubFor(id)
    hub.push(`$ ${label}`)
    const r = await fn((line) => hub.push(line))
    hub.push(r.code === 0 ? `✓ ${label}` : `✗ ${label} exited ${r.code}`)
    return r
  }

  /** Hand the deployment to another instance. The dev session here stops, the
   *  deployment keeps running, and the claim is dropped so the target can claim it. */
  async release(id: string, workload?: string): Promise<RunResult> {
    const { repo, key, type } = this.scoped(id, workload)
    if (!this.ownership)
      return { code: 2, stdout: '', stderr: 'This instance does not track ownership' }
    if (this.operations.active(id, type ?? ''))
      return { code: 2, stdout: '', stderr: 'A workflow operation is active' }
    const denied = await this.ensureAuth(key)
    if (denied) return denied
    await this.claimOwnership(repo)
    if ((await this.supervisor.sessionStates()).has(repo.session)) {
      const stopped = await this.stopSession(id, workload)
      if (stopped.code !== 0) return stopped
    }
    await this.releaseOwnership(repo)
    this.store.setSessionNamespace(key, undefined)
    this.hubFor(key).push('✓ ownership released; another instance can take this deployment')
    await this.reconcileOne(id)
    return { code: 0, stdout: '', stderr: '' }
  }

  /** Claim a deployment whose owner is unreachable. When that owner returns,
   *  its reconcile sees the new claim and stops its own dev session. */
  async takeOver(id: string, workload: string | undefined, from: string): Promise<RunResult> {
    const { repo, key } = this.scoped(id, workload)
    if (!this.ownership)
      return { code: 2, stdout: '', stderr: 'This instance does not track ownership' }
    const denied = await this.ensureAuth(key)
    if (denied) return denied
    const namespace = repo.namespace || (await this.contextNamespace()) || 'default'
    await this.ownership.takeOver({ ...repo, namespace }, from)
    this.hubFor(key).push(`✓ ownership taken over from instance ${from}`)
    await this.reconcileOne(id)
    return { code: 0, stdout: '', stderr: '' }
  }

  private async releaseOwnership(repo: Repo): Promise<void> {
    if (!this.ownership) return
    await this.ownership.release({
      ...repo,
      namespace: repo.namespace || (await this.contextNamespace()) || 'default',
    })
  }

  /** The instance holding this workload's claim when it is not us, else undefined.
   *  Unreadable ownership is not proof of a move, so it reads as ours. */
  private async claimedElsewhere(repo: Repo): Promise<string | undefined> {
    if (!this.ownership || !this.instanceId) return undefined
    const namespace = repo.namespace || (await this.contextNamespace()) || 'default'
    const owners = await this.ownership.owners(namespace).catch(() => undefined)
    const holder = owners?.[repo.name]
    return holder && holder !== this.instanceId ? holder : undefined
  }

  private async claimOwnership(repo: Repo): Promise<void> {
    if (!this.ownership) return
    await this.ownership.claim({
      ...repo,
      namespace: repo.namespace || (await this.contextNamespace()) || 'default',
    })
  }

  awsAuthState(): { configured: boolean; fresh: boolean } {
    return { configured: this.awsCreds.configured(), fresh: this.awsCreds.fresh() }
  }

  /** Send a one-off command into the workload's dev session (spec §8).
   *  `tmux send-keys` under the hood: keystrokes only, no output capture —
   *  callers that need the output should use a registered terminal instead. */
  async exec(id: string, command: string, workload?: string): Promise<RunResult> {
    await this.claimOwnership(this.scoped(id, workload).repo)
    return this.supervisor.execVerified(this.scoped(id, workload).repo, command)
  }

  /** The configured startup command for a repo's selected/default pod type. */
  getStartupCommand(id: string, workload?: string): string | undefined {
    const repo = this.repoOrThrow(id)
    return this.store.getStartup(id, startupPodType(repo, workload))
  }

  /** All startup commands keyed by the pod types offered by the repo. */
  getStartupCommands(id: string): Record<string, string> {
    const repo = this.repoOrThrow(id)
    return this.store.getStartupCommands(id, startupPodTypes(repo))
  }

  /** Persist (or, for an empty command, clear) one pod type's startup command.
   *  The cached state is updated so `/repos` reflects it immediately. */
  setStartupCommand(id: string, command: string, workload?: string): void {
    const repo = this.repoOrThrow(id)
    const podTypes = startupPodTypes(repo)
    this.store.setStartup(id, startupPodType(repo, workload), command, podTypes)
    const state = this.states.get(id)
    if (state) this.applyStartupCommands(state)
  }

  private applyStartupCommands(state: RepoState): void {
    const types = startupPodTypes(state.repo)
    state.startupCommands = this.store.getStartupCommands(state.repo.id, types)
    state.startupCommand = this.store.getStartup(
      state.repo.id,
      startupPodType(state.repo, state.repo.defaultWorkload),
    )
  }

  startTest(id: string, options: TestRunOptions) {
    return this.testRuns.start(this.repoOrThrow(id), options)
  }

  // ---- replicas: ephemeral branch-pinned parallel deployments (spec: replicas) ----

  listReplicas(): ReplicaInfo[] {
    return this.store.listReplicas().map(publicReplica)
  }

  async lookupWithRoutes(id: string): Promise<RepoState | undefined> {
    const state = await this.lookup(id)
    if (!state || state.repo.parentId) return state
    try {
      const { repo, type } = this.scoped(id)
      const route = await this.replicaRoutes.status(
        {
          context: await this.currentContext(),
          namespace: repo.namespace || (await this.contextNamespace()) || 'default',
          service: repo.name,
        },
        type ?? '',
      )
      if (route && !state.replicaRoutes?.some(({ owner }) => owner === route.owner)) {
        return { ...state, replicaRoutes: [route] }
      }
    } catch {
      // Preserve locally known route state when the cluster is unavailable.
    }
    return state
  }

  /** Local branches of a repo's checkout, most recently committed first — the
   *  create-replica picker's data. Worktree branches are local heads too, so
   *  agents' in-flight branches show up. */
  async listBranches(id: string): Promise<{ name: string; lastCommitAt: number }[]> {
    const repo = this.repoOrThrow(id)
    const r = await this.runner('git', [
      '-C',
      repo.path,
      'for-each-ref',
      '--sort=-committerdate',
      '--format',
      '%(refname:short)\t%(committerdate:unix)',
      'refs/heads/',
    ])
    if (r.code !== 0) throw new Error(r.stderr.trim() || `git for-each-ref exited ${r.code}`)
    const out: { name: string; lastCommitAt: number }[] = []
    for (const line of r.stdout.split('\n')) {
      const [name, ts] = line.trim().split('\t')
      if (name) out.push({ name, lastCommitAt: Number(ts) * 1000 || 0 })
    }
    return out
  }

  /** Create a replica of `parentId` pinned to `branch`: a detached hidden
   *  sibling worktree plus generated configs (per-member for
   *  the `.devspace/<service>/` layout, the root devspace.yaml otherwise), so
   *  that branch's code deploys beside the parent in the same namespace with
   *  zero changes to tracked files anywhere. By default the replica reuses the
   *  parent's deployed image (fast; code arrives via sync); `ownImage` builds
   *  its own image from the branch first, so Dockerfile / system-dep changes
   *  take effect. Returns once the record is persisted; the deploy itself runs
   *  in the background (poll status / `wait`). */
  async createReplica(
    parentId: string,
    branch: string,
    opts: { ownImage?: boolean; requestId?: string; route?: boolean } = {},
  ): Promise<ReplicaInfo> {
    return publicReplica(await this.requestReplica(parentId, branch, opts))
  }

  private async requestReplica(
    parentId: string,
    branch: string,
    opts: { ownImage?: boolean; requestId?: string; route?: boolean } = {},
  ): Promise<ReplicaRecord> {
    const requestId = opts.requestId
    if (requestId === undefined) return this.createReplicaOnce(parentId, branch, opts)
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
      throw new Error('invalid replica request id')
    const key = `${parentId}:${requestId}`
    const prior =
      this.replicaRequests.get(key) ??
      this.store
        .listReplicas()
        .find((record) => record.parentId === parentId && record.requestId === requestId)
    if (prior) {
      const record = await prior
      if (
        record.branch !== branch.trim() ||
        !!record.ownImage !== !!opts.ownImage ||
        !!record.route !== !!opts.route
      )
        throw new Error('replica request id already belongs to different options')
      return record
    }
    const pending = this.createReplicaOnce(parentId, branch, opts)
    this.replicaRequests.set(key, pending)
    try {
      return await pending
    } finally {
      this.replicaRequests.delete(key)
    }
  }

  private async createReplicaOnce(
    parentId: string,
    branch: string,
    opts: { ownImage?: boolean; requestId?: string; route?: boolean },
  ): Promise<ReplicaRecord> {
    const parent = this.repoOrThrow(parentId)
    if (parent.parentId) throw new Error('cannot create a replica of a replica')
    const trimmedBranch = branch.trim()
    if (!trimmedBranch) throw new Error('branch required')
    const denied = (await this.ensureAuth(parentId)) ?? (await this.ensureAwsCreds(parentId))
    if (denied) throw new Error(denied.stderr || 'auth required')

    // Replica generation may only write inside the new worktree. Keep an
    // exact snapshot of every parent config so a worktree/sync regression
    // cannot silently turn the primary checkout into the replica project.
    const parentConfigs = new Map(
      (parent.members?.map((member) => member.configPath) ?? [parent.configPath]).map((path) => [
        path,
        readFileSync(path, 'utf8'),
      ]),
    )
    const assertParentConfigsUnchanged = (): void => {
      const changed = [...parentConfigs].filter(
        ([path, original]) => readFileSync(path, 'utf8') !== original,
      )
      if (!changed.length) return
      for (const [path, original] of changed) writeFileSync(path, original)
      throw new Error(
        `Replica creation changed parent DevSpace config; restored ${changed.map(([path]) => path).join(', ')}`,
      )
    }

    // Orphan dirs from a crashed create still occupy their id (existsSync), so
    // a new replica can never collide with leftovers GC hasn't swept yet.
    const legacyReplicasDir = join(parent.path, '.agents', 'replicas')
    const id = nextReplicaId(
      `${parentId}${this.replicaInstanceSuffix}`,
      (cand) =>
        this.repos.has(cand) ||
        this.creatingReplicas.has(cand) ||
        this.deletingReplicas.has(cand) ||
        !!this.store.getReplica(cand) ||
        existsSync(replicaCheckoutPath(parent.path, cand)) ||
        existsSync(join(legacyReplicasDir, cand)),
    )
    const wt = replicaCheckoutPath(parent.path, id)
    // --detach: no branch is checked out twice (git forbids that) and the
    // worktree can't accumulate commits — replicas are strictly read-only
    // snapshots of the branch's tip at creation time.
    this.creatingReplicas.add(id)
    let worktreeAdded = false
    try {
      const added = await this.runner('git', [
        '-C',
        parent.path,
        'worktree',
        'add',
        '--detach',
        wt,
        trimmedBranch,
      ])
      if (added.code !== 0) {
        throw new Error(added.stderr.trim() || `git worktree add exited ${added.code}`)
      }
      worktreeAdded = true
      assertParentConfigsUnchanged()
      let namespace = parent.namespace
      if (!namespace) namespace = (await this.contextNamespace()) || undefined
      // Own image: pin `<ns>-${WORKLOAD_NAME}` — the guidelines' default tag
      // with the namespace frozen at create time. WORKLOAD_NAME flows from the
      // renamed project, so the tag never collides with the parent's, and
      // `deploy` builds it before `dev` runs (the dev pipeline never builds).
      const ownTag = opts.ownImage ? `${namespace ?? ''}-\${WORKLOAD_NAME}` : undefined
      const configPaths: string[] = []
      if (parent.members?.length) {
        for (const member of parent.members) {
          const type = member.workloadType ?? member.id
          const yaml = readFileSync(member.configPath, 'utf8')
          const generated = generateReplicaConfig(yaml, {
            useGuidelinesEnv: !!guidelinesTemplate(yaml),
            replicaId: id,
            preserveIngressPath: usesGuidelinesServiceIngress(yaml),
            workloadType: type,
            // Default: the parent's tag — code arrives via sync, so the
            // replica runs on the parent's base image.
            imageTag: ownTag ?? `${namespace ?? ''}-${member.name}`,
            ...(ownTag ? { cacheSeed: `${namespace ?? ''}-${member.name}` } : {}),
          })
          const dir = join(wt, '.devspace', `${id}-${type}`)
          mkdirSync(dir, { recursive: true })
          const configPath = join(dir, 'devspace.yaml')
          writeFileSync(configPath, generated)
          configPaths.push(configPath)
        }
      } else {
        // Single root config: overwrite the worktree's own devspace.yaml so
        // relative paths and imports resolve exactly as they do for the
        // parent. The worktree is force-removed on delete, so the dirty file
        // never matters. The parent's tag mirrors the guidelines' convention:
        // `<ns>-<name>` for ui charts, `<ns>-<name>-<type>` otherwise (the
        // type is left for devspace to interpolate per workload).
        const parentTag =
          parent.codeArea === 'frontend'
            ? `${namespace ?? ''}-${parent.name}`
            : `${namespace ?? ''}-${parent.name}-\${WORKLOAD_TYPE}`
        const yaml = readFileSync(parent.configPath, 'utf8')
        const generated = generateReplicaConfig(yaml, {
          useGuidelinesEnv: !!guidelinesTemplate(yaml),
          replicaId: id,
          preserveIngressPath: usesGuidelinesServiceIngress(yaml),
          imageTag: ownTag ?? parentTag,
          ...(ownTag ? { cacheSeed: parentTag } : {}),
        })
        mkdirSync(wt, { recursive: true })
        const configPath = join(wt, 'devspace.yaml')
        writeFileSync(configPath, generated)
        configPaths.push(configPath)
      }
      assertParentConfigsUnchanged()
      const permissions = await this.runner('chmod', ['-R', 'go+rX', wt])
      if (permissions.code !== 0)
        throw new Error(
          `Cannot make replica checkout readable: ${permissions.stderr.trim() || permissions.code}`,
        )
      // After the chmod: the env file holds secrets and stays owner-only.
      copyReplicaEnv(parent.root ?? parent.path, wt)
      this.store.copyStartup(parentId, id) // inherit `python main.py` etc.
      const record: ReplicaRecord = {
        ...(opts.requestId ? { requestId: opts.requestId } : {}),
        id,
        parentId,
        branch: trimmedBranch,
        path: wt,
        createdAt: Date.now(),
        configPaths,
        namespace,
      }
      if (opts.ownImage) record.ownImage = true
      const repo = this.materializeReplica(record)
      if (!repo) throw new Error('generated replica configs failed to parse')
      const { configs, releases } = await this.inspectReplica(repo, id)
      if (!opts.ownImage) {
        const warnings = new Set(
          (
            await Promise.all(
              configs.map(({ scoped, effective }) =>
                replicaImageWarnings(scoped, effective, this.runner).catch(() => []),
              ),
            )
          ).flat(),
        )
        if (warnings.size) record.warnings = [...warnings]
      }
      // Remember the verified release names so teardown needs no DevSpace
      // config resolution, even when local env files or worktrees are gone.
      record.releases = releases
      this.store.addReplica(record) // persisted before start — restart-safe
      if (opts.route) {
        const type = resolveWorkload(parent)
        const parentWorkload = this.pinned(scopeRepo(parent, type), workloadKey(parentId, type))
        const replicaWorkload = scopeRepo(repo, type)
        const parentNamespace = parentWorkload.namespace || namespace || 'default'
        if (parentNamespace !== (replicaWorkload.namespace || namespace || 'default'))
          throw new Error('Replica and parent Services must be in the same namespace')
        await this.replicaRoutes.reserve(id, {
          context: await this.currentContext(),
          namespace: parentNamespace,
          service: parentWorkload.name,
          replicaService: replicaWorkload.name,
          workload: type ?? '',
        })
      }
      this.repos.set(id, repo)
      const created = this.store.getReplica(id) ?? record
      for (const warning of created.warnings ?? []) this.hubFor(id).push(`! ${warning}`)
      const action = created.ownImage ? 'building image, then deploying' : 'deploying'
      this.hubFor(id).push(`✓ replica ${id} created from ${trimmedBranch} — ${action}`)
      return this.launchReplica(created, resolveWorkload(repo), namespace || 'default')
    } catch (err) {
      await this.releaseReplicaRoute(id).catch(() => undefined)
      if (worktreeAdded) {
        await this.runner('git', ['-C', parent.path, 'worktree', 'remove', '--force', wt]).catch(
          () => undefined,
        )
      }
      const route = this.store.getReplica(id)?.route
      if (!route || route.state === 'released') this.store.removeReplica(id)
      this.store.clearStartup(id)
      this.repos.delete(id)
      throw err
    } finally {
      this.creatingReplicas.delete(id)
    }
  }

  private launchReplica(
    record: ReplicaRecord,
    type: string | undefined,
    namespace: string,
  ): ReplicaRecord {
    const { id, route } = record
    const operation = this.queueOperation(
      id,
      type,
      workloadKey(id, type),
      namespace,
      record.ownImage ? 'build_start' : 'start',
      'replica_create',
    )
    this.store.updateReplica(id, { operationId: operation.id })
    if (route) {
      void this.operationTasks.get(operation.id)?.then(async () => {
        // Past `waiting` the session did start, and a reconnect can still
        // recover it, so only a failed build or start gives the route back.
        const { state, stage } = this.operations.get(operation.id)
        if (state === 'failed' && stage !== 'waiting')
          await this.replicaRoutes.release(id, route).catch(() => undefined)
      })
    }
    return this.store.getReplica(id) ?? { ...record, operationId: operation.id }
  }

  private async releaseRouteForWorkload(id: string, workload: string | undefined): Promise<void> {
    if (this.store.getReplica(id)?.route?.workload === (workload ?? '')) {
      await this.releaseReplicaRoute(id)
    }
  }

  async releaseReplicaRoute(id: string): Promise<void> {
    const record = this.store.getReplica(id)
    if (!record) throw new Error(`unknown replica: ${id}`)
    if (record.route && record.route.state !== 'released') {
      await this.replicaRoutes.release(id, record.route)
    }
  }

  /** Refuse a replica whose effective DevSpace config could attach to pods or
   *  releases it does not own. Generation retargets the known shapes; this
   *  checks what DevSpace itself resolves (imports, profiles, vars), so a
   *  config shape generation misses fails here instead of syncing over the
   *  parent's checkout. */
  private async inspectReplica(
    repo: Repo,
    id: string,
  ): Promise<{ configs: Array<{ scoped: Repo; effective: string }>; releases: string[] }> {
    const configs: Array<{ scoped: Repo; effective: string }> = []
    const releases = new Set<string>()
    for (const type of workloadTypes(repo)) {
      const scoped = scopeRepo(repo, type)
      const printed = await this.supervisor.print(scoped)
      if (printed.code !== 0) {
        throw new Error(
          `Refusing replica ${id}: devspace print failed: ${printed.stderr.trim() || `exit ${printed.code}`}`,
        )
      }
      const inspected = inspectReplicaConfig(printed.stdout, id)
      if (inspected.problems.length) {
        throw new Error(
          `Refusing replica ${id}: cannot prove ${scoped.name} only targets its own workloads (${inspected.problems.join('; ')}). Make the parent's DevSpace selectors and release names derive from \${DEVSPACE_NAME} or \${WORKLOAD_NAME}.`,
        )
      }
      configs.push({ scoped, effective: printed.stdout })
      for (const release of inspected.releases) releases.add(release)
    }
    if (!releases.size) {
      for (const type of workloadTypes(repo)) releases.add(scopeRepo(repo, type).name)
      for (const type of startupPodTypes(repo)) releases.add(`${id}-${type}`)
    }
    return { configs, releases: [...releases] }
  }

  /** Delete a replica: stop its workloads, remove its alias ingress and its
   *  worktree, and purge every trace from the store. Works from stored paths
   *  even when the worktree or parent checkout has already gone. */
  async deleteReplica(id: string): Promise<void> {
    const pending = this.deletingReplicas.get(id)
    if (pending) return pending
    const rec = this.store.getReplica(id)
    if (!rec || this.creatingReplicas.has(id)) throw new Error(`unknown replica: ${id}`)
    const deletion = this.deleteReplicaOnce(rec).finally(() => this.deletingReplicas.delete(id))
    this.deletingReplicas.set(id, deletion)
    return deletion
  }

  private async deleteReplicaOnce(rec: ReplicaRecord): Promise<void> {
    const { id } = rec
    await this.releaseReplicaRoute(id)
    const repo = this.repos.get(id)
    if (repo) {
      for (const type of workloadTypes(repo)) await this.claimOwnership(scopeRepo(repo, type))
    } else if (this.ownership) {
      throw new Error('Cannot verify ownership of a missing replica checkout')
    }
    if (repo) {
      for (const type of workloadTypes(repo)) {
        // Cancel any in-flight start (create's background kickoff, a
        // reconnect) so it cannot launch `devspace dev` after the purge.
        const key = workloadKey(id, type)
        this.pausedSessions.add(key)
        this.sessionGenerations.set(key, (this.sessionGenerations.get(key) ?? 0) + 1)
        const operation = this.operations.active(id, type ?? '')
        if (operation) {
          this.operations.update(operation.id, { state: 'interrupted' }, 'Replica deleted')
          if (operation.stage === 'deploying') await this.operationTasks.get(operation.id)
        }
      }
      for (const type of workloadTypes(repo)) {
        await this.stop(id, type).catch(() => undefined)
      }
    }
    if (rec.namespace) {
      await this.kubectl('kubectl', [
        'delete',
        'ingress',
        rec.ingressName ?? `${id}-alias`,
        '-n',
        rec.namespace,
        '--ignore-not-found',
      ]).catch(() => undefined)
      // purge leaves the chart's stopped-state release behind (ExternalName
      // service + base ingress routing to uat); a deleted replica must not.
      // Older records lack `releases`; their config dirs carry the names.
      const releases =
        rec.releases ??
        rec.configPaths.map((cfg) => (dirname(cfg) === rec.path ? id : basename(dirname(cfg))))
      for (const release of releases) {
        const shared = isReplicaRelease(release, id)
          ? undefined
          : await this.sharedRelease(
              id,
              rec.namespace,
              await this.supervisor.sessionStates(),
              async () => [release],
            )
        if (shared) {
          this.hubFor(id).push(
            `Skipping uninstall of Helm release ${release} in ${rec.namespace}: ${shared.workload} is active or holds its deployment claim.`,
          )
          continue
        }
        await this.kubectl('helm', ['uninstall', release, '-n', rec.namespace]).catch(
          () => undefined,
        )
      }
    }
    const parentPath = this.repos.get(rec.parentId)?.path ?? dirname(dirname(dirname(rec.path)))
    const removed = await this.runner('git', [
      '-C',
      parentPath,
      'worktree',
      'remove',
      '--force',
      rec.path,
    ]).catch(() => undefined)
    if (!removed || removed.code !== 0) {
      await this.runner('rm', ['-rf', rec.path]).catch(() => undefined)
      await this.runner('git', ['-C', parentPath, 'worktree', 'prune']).catch(() => undefined)
    }
    this.store.removeReplica(id)
    this.store.clearStartup(id)
    this.repos.delete(id)
    this.states.delete(id)
    this.purgeWorkloadState(id)
  }

  /** Delete replicas past their TTL, plus worktree dirs recorded nowhere
   *  (a crashed create) that are old enough that nothing can still be
   *  materializing them. Returns the deleted replica ids. */
  async gcReplicas(now = Date.now()): Promise<string[]> {
    const deleted: string[] = []
    for (const rec of this.store.listReplicas()) {
      if (now - rec.createdAt < REPLICA_TTL_MS) continue
      const current = this.store.getReplica(rec.id)
      if (current?.createdAt !== rec.createdAt || current.route?.token !== rec.route?.token)
        continue
      try {
        await this.deleteReplica(rec.id)
        deleted.push(rec.id)
      } catch {
        // Keep the record so an unavailable cluster can be retried.
      }
    }
    for (const repo of this.repos.values()) {
      if (repo.parentId) continue
      const dir = join(repo.path, '.agents', 'replicas')
      let names: string[]
      try {
        names = readdirSync(dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (this.store.getReplica(name)) continue
        const orphan = join(dir, name)
        try {
          const st = statSync(orphan)
          if (!st.isDirectory() || now - st.mtimeMs < REPLICA_TTL_MS) continue
        } catch {
          continue
        }
        await this.runner('git', ['-C', repo.path, 'worktree', 'remove', '--force', orphan]).catch(
          () => undefined,
        )
        await this.runner('rm', ['-rf', orphan]).catch(() => undefined)
        await this.runner('git', ['-C', repo.path, 'worktree', 'prune']).catch(() => undefined)
      }
    }
    return deleted
  }

  /** Build a replica's Repo from its stored record, parsing only the
   *  generated configs — base + members for the `.devspace/<service>/` layout,
   *  a plain single-config repo when the generated config sits at the worktree
   *  root. A missing worktree materializes nothing; the record is kept so
   *  delete/GC can still clean up from stored paths. */
  private materializeReplica(rec: ReplicaRecord): Repo | undefined {
    const rootConfig = rec.configPaths.length === 1 ? rec.configPaths[0] : undefined
    if (rootConfig && dirname(rootConfig) === rec.path) {
      let text: string
      try {
        text = readFileSync(rootConfig, 'utf8')
      } catch {
        return undefined
      }
      const cfg = parseDevspaceConfig(text)
      // No `root`: like any single-config repo, devspace runs in the worktree
      // root directly (no DEVSPACE_BINARY_DIR wrapper).
      return {
        id: rec.id,
        name: cfg.name ?? rec.id,
        path: rec.path,
        codeArea: this.repos.get(rec.parentId)?.codeArea,
        configPath: rootConfig,
        namespace: cfg.namespace ?? rec.namespace,
        workload: cfg.workload,
        ports: cfg.ports,
        varDefaults: Object.keys(cfg.varDefaults).length ? cfg.varDefaults : undefined,
        workloads: cfg.workloads,
        defaultWorkload: cfg.defaultWorkload,
        workloadType: cfg.workloadType,
        session: sessionName(rec.id),
        parentId: rec.parentId,
        branch: rec.branch,
        replicaCreatedAt: rec.createdAt,
      }
    }
    const members: Repo[] = []
    for (const configPath of rec.configPaths) {
      let text: string
      try {
        text = readFileSync(configPath, 'utf8')
      } catch {
        continue
      }
      const cfg = parseDevspaceConfig(text)
      const memberPath = dirname(configPath)
      const memberId = basename(memberPath)
      const type =
        cfg.workloadType ??
        (memberId.startsWith(`${rec.id}-`) ? memberId.slice(rec.id.length + 1) : memberId)
      members.push({
        id: memberId,
        name: cfg.name ?? memberId,
        path: memberPath,
        codeArea: this.repos.get(rec.parentId)?.codeArea,
        root: rec.path,
        configPath,
        namespace: cfg.namespace ?? rec.namespace,
        workload: cfg.workload,
        ports: cfg.ports,
        varDefaults: Object.keys(cfg.varDefaults).length ? cfg.varDefaults : undefined,
        workloadType: type,
        session: sessionName(memberId),
      })
    }
    if (!members.length) return undefined
    members.sort(
      (a, b) =>
        Number(a.workloadType !== 'api') - Number(b.workloadType !== 'api') ||
        (a.workloadType ?? '').localeCompare(b.workloadType ?? ''),
    )
    const types = members.map((m) => m.workloadType ?? m.id)
    const first = members[0] as Repo
    return {
      id: rec.id,
      name: rec.id,
      path: rec.path,
      codeArea: this.repos.get(rec.parentId)?.codeArea,
      root: rec.path,
      configPath: first.configPath,
      namespace: first.namespace,
      workload: first.workload,
      ports: [...new Set(members.flatMap((m) => m.ports))].sort((a, b) => a - b),
      workloads: types,
      defaultWorkload: types.includes('api') ? 'api' : types[0],
      members,
      session: sessionName(rec.id),
      parentId: rec.parentId,
      branch: rec.branch,
      replicaCreatedAt: rec.createdAt,
    }
  }

  /** Apply the replica's URL-alias Ingress once its pods exist. Failures stay
   *  silent — the next reconcile pass retries, so a stale AWS token or a slow
   *  chart ingress only delays the URL, never wedges it. */
  private async applyReplicaIngress(repo: Repo, rec: ReplicaRecord): Promise<void> {
    const ns = rec.namespace ?? repo.namespace
    if (!ns) return
    // The default workload's chart service (its name flows from the scoped
    // project name; a scalar WORKLOAD_TYPE suffixes it the same way).
    const member = scopeRepo(repo, repo.defaultWorkload ?? repo.workloadType)
    const parent = this.repos.get(rec.parentId)
    const parentMember = parent ? scopeRepo(parent, parent.defaultWorkload) : undefined
    // The shared hostname comes from an existing chart-created ingress —
    // the replica's own, else the parent's (they serve the same host).
    const chart = await this.chartIngress(ns, [member.name, parentMember?.name])
    if (!chart) return
    const prefix = replicaIngressHostPrefix(rec.id)
    const isolated = chart.host.startsWith(prefix)
    const host = isolated ? chart.host.slice(prefix.length) : chart.host
    let parentPath = isolated ? chart.path : undefined
    if (!parentPath && parentMember) {
      try {
        parentPath = ingressPathOf(readFileSync(parentMember.configPath, 'utf8'))
      } catch {
        /* fall back to the parent id */
      }
    }
    const manifest = aliasIngressManifest({
      replicaId: rec.id,
      namespace: ns,
      host,
      parentIngressPath: parentPath || rec.parentId,
      serviceName: member.name,
    })
    // exec has no stdin, so apply goes through a manifest file.
    const file = join(dirname(this.opts.stateFile), 'ingress', `${rec.id}.yaml`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, manifest)
    const r = await this.kubectl('kubectl', ['apply', '-f', file]).catch(() => undefined)
    if (!r || r.code !== 0) return
    this.store.updateReplica(rec.id, { ingressApplied: true, ingressName: `${rec.id}-alias` })
    this.hubFor(rec.id).push(`✓ url alias ready: https://${host}/${rec.id}/`)
  }

  /** The chart ingress for the replica, or its parent's while it deploys. */
  private async chartIngress(
    ns: string,
    preferredNames: (string | undefined)[],
  ): Promise<{ host: string; path?: string } | undefined> {
    const r = await this.kubectl('kubectl', ['get', 'ingress', '-o', 'json', '-n', ns]).catch(
      () => undefined,
    )
    if (!r || r.code !== 0) return undefined
    let items: {
      metadata?: { name?: string }
      spec?: { rules?: { host?: string; http?: { paths?: { path?: string }[] } }[] }
    }[]
    try {
      items = (JSON.parse(r.stdout)?.items ?? []) as typeof items
    } catch {
      return undefined
    }
    for (const want of preferredNames) {
      if (!want) continue
      const hit =
        items.find((i) => i.metadata?.name === want) ??
        items.find(
          (i) => i.metadata?.name?.startsWith(`${want}-`) && !i.metadata.name.endsWith('-alias'),
        )
      const rule = hit?.spec?.rules?.find((rule) => rule.host)
      if (rule?.host) {
        return { host: rule.host, path: rule.http?.paths?.[0]?.path?.replace(/^\/+|\/+$/g, '') }
      }
    }
    return undefined
  }

  /** Drop every per-workload artifact for a repo id — keys are the bare id or
   *  `<id>::<type>`. */
  private purgeWorkloadState(id: string): void {
    const match = (key: string) => key === id || key.startsWith(`${id}::`)
    for (const [key, t] of [...this.tailers]) {
      if (!match(key)) continue
      t.stop()
      this.tailers.delete(key)
    }
    for (const m of [
      this.hubs,
      this.logGens,
      this.watchers,
      this.transitions,
      this.noPodsSince,
      this.emptyDevRollouts,
      this.lastPodNodes,
      this.sessionHelmReleases,
      this.reconnects,
      this.pendingTermOpens,
    ] as Map<string, unknown>[]) {
      for (const key of [...m.keys()]) if (match(key)) m.delete(key)
    }
    for (const key of [...this.piped]) if (match(key)) this.piped.delete(key)
  }

  // ---- namespace (the UI face of the user's `kn` alias) ----
  private async currentContext(): Promise<string> {
    const result = await this.runner('kubectl', ['config', 'current-context'], {
      timeoutMs: 10_000,
    })
    if (result.code !== 0 || !result.stdout.trim())
      throw new Error(
        result.stderr.trim() || 'Cannot determine Kubernetes context for replica route',
      )
    return result.stdout.trim()
  }

  /** The kube context's current namespace ('' when unset or unreadable). */
  private async contextNamespace(): Promise<string> {
    const r = await this.runner('kubectl', [
      'config',
      'view',
      '--minify',
      '--output',
      'jsonpath={..namespace}',
    ]).catch(() => undefined)
    return r && r.code === 0 ? r.stdout.trim() : ''
  }

  /** Current namespace + the selectable list. Learns the current one, so a
   *  `kn` switch done in a terminal shows up as an option here too. */
  async namespaceInfo(): Promise<NamespaceInfo> {
    const current = await this.contextNamespace()
    if (current) this.store.rememberNamespace(current)
    const known = new Set(this.store.getNamespaces())
    for (const r of this.repos.values()) {
      if (r.namespace) known.add(r.namespace)
    }
    if (current) known.add(current)
    return { current: current || 'default', known: [...known].sort() }
  }

  /** Switch the kube context's namespace — exactly what the user's `kn <ns>`
   *  alias runs, so the UI selector and terminal `kn` stay in sync. Pinned dev
   *  sessions keep their own namespace; everything else (queries, verbs, new
   *  sessions) follows the context from the next reconcile pass on. */
  async setNamespace(ns: string): Promise<NamespaceInfo> {
    const trimmed = ns.trim()
    if (!NAMESPACE_RE.test(trimmed)) throw new Error(`invalid namespace: ${ns}`)
    const r = await this.runner('kubectl', [
      'config',
      'set-context',
      '--current',
      `--namespace=${trimmed}`,
    ])
    if (r.code !== 0) {
      throw new Error(`kubectl set-context failed: ${r.stderr.trim() || `exit ${r.code}`}`)
    }
    this.store.rememberNamespace(trimmed)
    void this.reconcileAll().catch(() => undefined) // reflect the new view promptly
    return this.namespaceInfo()
  }

  /** Poll faster than reconcile while a new shell is opening. */
  private watchShell(id: string, key: string, isOpen: () => boolean): void {
    if (this.shellWatches.has(key)) return
    const deadline = Date.now() + STARTUP_NO_SYNC_GRACE_MS
    const timer = setInterval(() => {
      if (this.stopped || Date.now() > deadline) return this.stopShellWatch(key)
      if (isOpen()) {
        this.stopShellWatch(key)
        void this.reconcileOne(id).catch(() => undefined)
      }
    }, SHELL_WATCH_MS)
    timer.unref?.()
    this.shellWatches.set(key, timer)
  }

  private stopShellWatch(key: string): void {
    clearInterval(this.shellWatches.get(key))
    this.shellWatches.delete(key)
  }

  private scheduleStartup(
    scoped: Repo,
    key: string,
    command: string,
    generation: string,
    openOffset: () => number | undefined,
    initial: boolean,
  ): void {
    const sessionGeneration = this.sessionGenerations.get(key)
    this.startingPods.add(key)
    const timer = setTimeout(async () => {
      try {
        if (
          this.stopped ||
          this.pausedSessions.has(key) ||
          this.sessionGenerations.get(key) !== sessionGeneration ||
          this.readyPodGenerations.get(key) !== generation ||
          (initial && this.store.getPendingStartup(key) !== command)
        )
          return
        const shellOffset = openOffset()
        if (shellOffset === undefined) return
        const hub = this.hubFor(key)
        hub.push(`$ ${command}  (startup)`)
        const r = await this.supervisor.startup(scoped, command)
        if (r.code !== 0) {
          hub.push(`✗ could not send startup command (exit ${r.code})`)
          return
        }
        this.store.setStartupPod(key, { generation, shellOffset })
        if (initial && this.store.getPendingStartup(key) === command)
          this.store.setPendingStartup(key, undefined)
      } catch {
        this.hubFor(key).push('✗ could not send startup command to the dev session')
      } finally {
        this.startingPods.delete(key)
      }
    }, STARTUP_RUN_DELAY_MS)
    timer.unref()
  }

  private reconcileStartup(
    id: string,
    key: string,
    scoped: Repo,
    pods: PodInfo[],
    command: string | undefined,
  ): void {
    const ready = pods.filter((pod) => pod.ready)
    const generation = ready.length
      ? JSON.stringify([
          scoped.namespace,
          ready.map((pod) => [pod.name, pod.uid, pod.restartCount]).sort(),
        ])
      : undefined
    if (this.readyPodGenerations.get(key) !== generation) {
      this.stopShellWatch(key)
      this.startupReadySince.delete(key)
    }
    if (!generation) {
      this.readyPodGenerations.delete(key)
      return
    }
    this.readyPodGenerations.set(key, generation)

    const pending = this.store.getPendingStartup(key)
    const last = this.store.getStartupPod(key)
    if (last?.generation === generation && !pending) return
    const path = this.devLogPath(key)
    if (!pending && (!last || !command)) {
      // Adopt an already-running session without typing into its terminal.
      this.store.setStartupPod(key, {
        generation,
        shellOffset: readFileSlice(path, 0)?.nextOffset ?? 0,
      })
      return
    }

    const startup = pending ?? command
    if (!startup || this.startingPods.has(key)) return
    const since = this.startupReadySince.get(key) ?? Date.now()
    this.startupReadySince.set(key, since)
    const openOffset = (): number | undefined => {
      const output = readFileSlice(path, pending ? 0 : (last?.shellOffset ?? 0), 256 * 1024)
      if (pending) {
        if (shellPromptReady(output?.lines ?? []) || Date.now() - since >= STARTUP_NO_SYNC_GRACE_MS)
          return output?.nextOffset ?? 0
      } else if (output) {
        // A ready replacement alone cannot tell us which pod receives tmux
        // input. Require a new terminal banner naming this ready pod.
        const attached = shellPod(output.lines)
        if (ready.some((pod) => pod.name === attached) && shellPromptReady(output.lines))
          return output.nextOffset
      }
      return undefined
    }
    const offset = openOffset()
    if (offset === undefined) this.watchShell(id, key, () => openOffset() !== undefined)
    else {
      this.stopShellWatch(key)
      this.scheduleStartup(scoped, key, startup, generation, openOffset, !!pending)
    }
  }

  // ---- reconciliation (spec §6) ----
  async reconcileOne(
    id: string,
    cache?: ClusterCache,
    sessions?: Map<string, SessionState>,
  ): Promise<RepoState> {
    const repo = this.repoOrThrow(id)
    // One `tmux list-panes -a` answers "is each workload's session live/dead?" —
    // the pass shares the map so a 47-repo reconcile is a single tmux call.
    const states = sessions ?? (await this.supervisor.sessionStates())
    const cc = cache ?? newClusterCache()
    cc.knownNames ??= this.knownClusterNames()

    const workloads = []
    for (const type of workloadTypes(repo)) {
      const key = workloadKey(id, type)
      // The pin routes this workload's kubectl queries (and any retire) to the
      // namespace its session actually runs in, not the context's current one.
      const scoped = this.pinned(scopeRepo(repo, type), key)
      const session = states.get(scoped.session)
      let exists = !!session
      let sessionDead = session?.dead === true
      let hasSession = exists && !sessionDead
      const transitioning = this.transitions.has(key)
      const holder = exists && !transitioning ? await this.claimedElsewhere(scoped) : undefined
      if (holder) {
        // Moved while this instance slept or was unreachable. Leave the session
        // lock alone: it now belongs to the new owner's session.
        this.pausedSessions.add(key)
        this.reconnects.delete(key)
        this.store.setPendingStartup(key, undefined)
        this.store.setSessionNamespace(key, undefined)
        await this.supervisor.abandonSession(scoped)
        this.piped.delete(key)
        this.hubFor(key).push(
          `! deployment now owned by instance ${holder}; dev session stopped here`,
        )
        exists = false
        sessionDead = false
        hasSession = false
      }
      const ws = await this.reconciler.reconcileWorkload(
        // Multi-config members carry their own id but share the replica's alias ingress.
        repo.parentId ? { ...scoped, id: repo.id, parentId: repo.parentId } : scoped,
        hasSession,
        cc,
        type ?? repo.defaultWorkload ?? '',
        sessionDead,
        session?.createdAt,
      )

      // While a multi-step verb (restart) is in flight, force the transient
      // status so the loop doesn't surface the intermediate STOPPED/DEPLOYED.
      const transition = this.transitions.get(key)

      // Stale timer: starts when a session is first seen with no pods, resets
      // on any pass that sees pods — or that couldn't see the cluster at all.
      if (!session || ws.unreachable || ws.pods.length > 0) this.noPodsSince.delete(key)
      else if (!this.noPodsSince.has(key)) this.noPodsSince.set(key, Date.now())

      if (!transition && ws.unreachable && !sessionDead) {
        // kubectl failed: pods/deployments are unknown, not gone. Hold the last
        // known status instead of fabricating STOPPED/BUILDING for one pass.
        const prev = this.states.get(id)?.workloads.find((w) => w.type === ws.type)
        if (prev && prev.status !== 'RESTARTING') ws.status = prev.status
      }

      // A Pending pod is already in the scheduler's hands. Only an empty
      // DevSpace deployment with positive desired replicas needs a new rollout.
      const recovering = exists && !transition && !ws.unreachable && !this.pausedSessions.has(key)
      const dev = ws.deployments.find(
        (deployment) => deployment.name === `${scoped.name}-devspace` && deployment.replicas > 0,
      )
      if (recovering && dev && ws.pods.length === 0 && ws.schedulingFailure) {
        const previous = this.states.get(id)?.workloads.find((w) => w.type === ws.type)
        if (previous?.schedulingFailure !== ws.schedulingFailure) {
          const message = `${dev.name} has no pods. FailedScheduling: ${ws.schedulingFailure}`
          this.hubFor(key).push(`! ${message}`)
          const op = this.operations.active(id, type ?? '')
          if (op) this.operations.update(op.id, {}, message)
        }
      }
      await this.recoverEmptyRollout(
        scoped,
        key,
        session,
        recovering && ws.pods.length === 0 && !dev?.paused && dev?.actualReplicas === 0
          ? dev
          : undefined,
      )

      if (!transition && !dev && this.shouldRetireNoPodSession(ws, session, key)) {
        const target = ws.deployments.length > 0 ? 'DEPLOYED' : 'STOPPED'
        this.hubFor(key).push(
          `! stale dev session retired: no matching pods; reconciled to ${target.toLowerCase()}`,
        )
        await this.supervisor.retireSession(scoped)
        this.piped.delete(key)
        this.noPodsSince.delete(key)
        this.reconnects.delete(key)
        this.store.setSessionNamespace(key, undefined)
        this.store.setPendingStartup(key, undefined) // its target session is gone
        exists = false
        sessionDead = false
        hasSession = false
        ws.hasSession = false
        ws.status = target
      } else if (!transition && sessionDead && !ws.unreachable && ws.pods.length > 0) {
        // `devspace dev` died but its pod is still running (laptop sleep, a
        // dropped port-forward/sync connection). Reconnect instead of sitting
        // in CRASHED — devspace reattaches to the existing dev pod.
        if (this.scheduleReconnect(id, type, key)) ws.status = 'RESTARTING'
      }
      if (!hasSession) {
        this.sessionHelmReleases.delete(key)
        this.initialSyncState.delete(key)
      }
      if (session && ws.status === 'RUNNING_MANAGED' && !ws.unreachable) {
        await this.repairApiService(scoped, key, session).catch(() => undefined)
      }
      if (transition) ws.status = transition

      // A workload that has run managed for a while proved the reconnect took —
      // re-arm the attempt budget for the next disconnect.
      if (ws.status === 'RUNNING_MANAGED') {
        const r = this.reconnects.get(key)
        if (r && Date.now() - r.lastAt >= RECONNECT_RESET_MS) this.reconnects.delete(key)
      }
      workloads.push(ws)

      const previous = this.states.get(id)?.workloads.find((w) => w.type === ws.type)
      if (!ws.unreachable && (ws.pods.length === 0 || ws.pods.some((pod) => !pod.ready))) {
        const incident = latestTermination([previous?.lastTermination, ws.lastTermination])
        if (incident) ws.lastTermination = incident
      }
      const podNode =
        ws.pods.find((pod) => pod.name === ws.lastTermination?.pod)?.node ??
        ws.pods.find((pod) => pod.node)?.node
      if (podNode) this.lastPodNodes.set(key, { node: podNode, namespace: scoped.namespace })
      const devNode = ws.pods.find((p) => p.name.includes('-devspace') && p.node)?.node
      if (devNode) this.lastDevNodes.set(key, devNode)
      if (!exists && this.store.getStartupPod(key)) this.store.setStartupPod(key, undefined)
      this.reconcileStartup(
        id,
        key,
        scoped,
        ws.status === 'RUNNING_MANAGED' && !ws.unreachable ? devSessionPods(ws.pods) : [],
        this.store.getStartup(id, startupPodType(repo, type)),
      )
      if (exists) {
        // The session is present (alive or a dead/crashed shell). Keep its pane
        // mirrored to the on-disk dev log — a forensic record of the session
        // (including its last lines before a crash). It is not fed into the
        // Logs hub: the Terminal panel shows this pane live.
        const file = this.devLogPath(key)
        mkdirSync(dirname(file), { recursive: true })
        if (!sessionDead) {
          // pipe-pane -o is a no-op if already piped; re-asserting it recovers a
          // pipe dropped by a tmux server restart. keepalive/mouse backfill
          // sessions started before those options were set.
          await this.supervisor.pipe(scoped, file)
          if (!this.piped.has(key)) {
            await this.supervisor.keepalive(scoped)
            await this.supervisor.mouse(scoped)
            this.piped.add(key)
          }
        }
      } else {
        this.piped.delete(key)
      }
    }
    const state = assembleState(repo, workloads, Date.now())
    // A pass that outlived its repo (replica deleted mid-pass) must not
    // re-list it.
    if (this.repos.get(id) !== repo) return state
    this.applyStartupCommands(state)
    this.applyState(state)
    if (repo.parentId) {
      const rec = this.store.getReplica(id)
      const route = rec?.route
      if (route && (route.state === 'pending' || route.state === 'active')) {
        const target = workloads.find((w) => w.type === route.workload)
        const key = workloadKey(id, route.workload || undefined)
        if (target && !target.unreachable && !this.pausedSessions.has(key)) {
          if (route.state === 'pending' && target.hasSession) {
            // A ready replacement can still be serving the reused parent image's code.
            const synced = this.hasInitialSync(key)
            if (synced && devSessionReady(target.pods, synced)) {
              await this.replicaRoutes
                .activate(id, route, devSessionPods(target.pods))
                .catch((error: unknown) =>
                  this.replicaRoutes.reportActivationError(id, route.token, error),
                )
            }
          } else if (route.state === 'active') {
            const reconcile = target.hasSession
              ? this.replicaRoutes.releaseIfChanged(id, route)
              : this.replicaRoutes.release(id, route)
            await reconcile.catch(() => undefined)
          }
        }
      }
      if (rec && !rec.ingressApplied && state.pods.length > 0)
        await this.applyReplicaIngress(repo, rec).catch(() => undefined)
    }
    return this.withReplicaRoutes(state)
  }

  private hasInitialSync(key: string): boolean {
    const generation = this.sessionGenerations.get(key) ?? 0
    const file = this.devLogPath(key)
    let size: number
    try {
      size = statSync(file).size
    } catch {
      this.initialSyncState.delete(key)
      return false
    }
    const prev = this.initialSyncState.get(key)
    if (prev && prev.generation === generation && prev.offset <= size && prev.synced) {
      return true
    }
    const startOffset =
      prev && prev.generation === generation && prev.offset <= size ? prev.offset : 0
    const scanned = scanFileLines(file, startOffset, initialSyncDone)
    if (!scanned) return false
    this.initialSyncState.set(key, {
      generation,
      offset: scanned.nextOffset,
      synced: scanned.matched,
    })
    return scanned.matched
  }

  private async repairApiService(repo: Repo, key: string, session: SessionState): Promise<void> {
    const type =
      repo.varDefaults?.WORKLOAD_TYPE ??
      repo.workloadType ??
      (repo.codeArea === 'backend' ? 'api' : undefined)
    if (type !== 'api' || this.pausedSessions.has(key)) return
    const generation = this.sessionGenerations.get(key)
    const namespace = repo.namespace || (await this.contextNamespace()) || 'default'
    const target = `${repo.configPath}:${namespace}:${session.createdAt ?? ''}`
    let releases = this.sessionHelmReleases.get(key)
    if (releases?.target !== target) {
      releases = { target, names: await this.releaseNames({ ...repo, namespace }) }
      this.sessionHelmReleases.set(key, releases)
    }
    for (const name of releases.names) {
      const service = await this.kubectl(
        'kubectl',
        ['get', 'service', name, '-n', namespace, '-o', 'json'],
        { timeoutMs: 10_000 },
      )
      if (service.code !== 0) continue
      const live = JSON.parse(service.stdout) as {
        metadata?: { resourceVersion?: string }
        spec?: { type?: string; externalName?: string }
      } | null
      const version = live?.metadata?.resourceVersion
      if (live?.spec?.type !== 'ExternalName' || !version) continue

      const manifest = await this.kubectl('helm', ['get', 'manifest', name, '-n', namespace], {
        timeoutMs: 10_000,
      })
      if (manifest.code !== 0) continue
      const desired = clusterIPService(manifest.stdout, name, namespace)
      if (!desired) continue
      if (
        this.stopped ||
        this.pausedSessions.has(key) ||
        generation !== this.sessionGenerations.get(key)
      )
        return

      // Reject stale reads if Helm or another reconcile touched the Service.
      const patch = [
        { op: 'test', path: '/metadata/resourceVersion', value: version },
        { op: 'test', path: '/spec/type', value: 'ExternalName' },
        ...(live.spec.externalName !== undefined
          ? [{ op: 'remove', path: '/spec/externalName' }]
          : []),
        { op: 'add', path: '/spec/type', value: 'ClusterIP' },
        { op: 'add', path: '/spec/selector', value: desired.selector },
        { op: 'add', path: '/spec/ports', value: desired.ports },
      ]
      const repaired = await this.kubectl(
        'kubectl',
        ['patch', 'service', name, '-n', namespace, '--type=json', '-p', JSON.stringify(patch)],
        { timeoutMs: 10_000 },
      )
      if (repaired.code === 0)
        this.hubFor(key).push(`✓ repaired Service ${namespace}/${name} to ClusterIP`)
    }
  }

  /** Every name that can claim pods this pass — repo names plus their
   *  workload-scoped variants — so attribution lets the longest name win
   *  (a replica's pods must not also count as its parent's). */
  private knownClusterNames(): string[] {
    const names = new Set<string>()
    for (const repo of this.repos.values()) {
      names.add(repo.name)
      for (const type of workloadTypes(repo)) names.add(scopeRepo(repo, type).name)
    }
    return [...names]
  }

  /** Discovery only runs at startup, so a checkout deleted from disk would
   *  otherwise stay listed until the daemon restarts. Persisted records
   *  (replicas, startup flags) are left alone: rescan re-derives from them. */
  private pruneMissingCheckouts(): void {
    for (const [id, repo] of [...this.repos]) {
      if (existsSync(repo.path)) continue
      this.repos.delete(id)
      this.states.delete(id)
      this.purgeWorkloadState(id)
    }
  }

  /** One pass at a time. The loop ticks on a fixed interval; when the cluster
   *  is slow a pass outlasts the tick, and overlapping passes multiply kubectl
   *  processes. Callers that arrive mid-pass share the running one. */
  reconcileAll(): Promise<RepoState[]> {
    if (this.reconcilePass) return this.reconcilePass
    const pass = this.reconcilePassOnce().finally(() => {
      this.reconcilePass = undefined
    })
    this.reconcilePass = pass
    return pass
  }

  private async reconcilePassOnce(): Promise<RepoState[]> {
    const authSync = this.auth.syncContext?.()
    if (authSync) await authSync.catch(() => undefined)
    await this.replicaRoutes.recover()
    this.pruneMissingCheckouts()
    // Share one cluster snapshot + one session map across the pass — repos in
    // the same namespace reuse a single kubectl query instead of one each.
    const cache = newClusterCache()
    const sessions = await this.supervisor.sessionStates()
    const out: RepoState[] = []
    for (const id of this.repos.keys()) out.push(await this.reconcileOne(id, cache, sessions))
    return out
  }

  private applyState(state: RepoState): void {
    const prev = this.states.get(state.repo.id)
    this.states.set(state.repo.id, state)
    this.store.setStatus(state.repo.id, state.status)

    const watcher = this.watcherFor(state.repo.id)
    for (const e of watcher.observePods(state.pods, state.updatedAt)) {
      this.events.emit('crash', e)
    }
    if (!prev || prev.status !== state.status) {
      this.events.emit('status', state)
    }
  }

  /** Retire a no-pod session only on proof, never on a blip: the cluster must
   *  have been reachable this pass, the no-pods condition must have held
   *  continuously for STALE_NO_POD_SESSION_MS, and the session must be old
   *  enough that this can't be a slow first build. A dead session with
   *  deployment objects but no pods retires immediately — its dev process
   *  already exited and the cluster is authoritative. */
  private shouldRetireNoPodSession(
    ws: { pods: unknown[]; deployments: unknown[]; unreachable?: boolean },
    session: SessionState | undefined,
    key: string,
  ): boolean {
    if (!session || ws.unreachable || ws.pods.length > 0) return false
    if (session.dead && ws.deployments.length > 0) return true
    const since = this.noPodsSince.get(key)
    if (since === undefined || Date.now() - since < STALE_NO_POD_SESSION_MS) return false
    return (
      session.createdAt !== undefined && Date.now() - session.createdAt >= STALE_NO_POD_SESSION_MS
    )
  }

  private async recoverEmptyRollout(
    repo: Repo,
    key: string,
    session: SessionState | undefined,
    deployment: DeploymentInfo | undefined,
  ): Promise<void> {
    if (!deployment || this.stopped) {
      this.emptyDevRollouts.delete(key)
      return
    }
    const now = Date.now()
    const target = JSON.stringify([repo.namespace, deployment.name, session?.createdAt])
    const previous = this.emptyDevRollouts.get(key)
    if (previous?.target !== target) {
      this.emptyDevRollouts.set(key, { target, since: now, attempted: false })
      return
    }
    if (previous.attempted || now - previous.since < EMPTY_DEV_ROLLOUT_MS) return

    const namespace = repo.namespace || (await this.contextNamespace()) || 'default'
    if (this.ownership && !(await this.ownership.owns(repo, namespace).catch(() => false))) return
    if (
      this.stopped ||
      this.transitions.has(key) ||
      this.pausedSessions.has(key) ||
      this.emptyDevRollouts.get(key) !== previous ||
      previous.attempted
    )
      return
    previous.attempted = true

    const hub = this.hubFor(key)
    hub.push(
      `! restarting rollout for ${deployment.name}: desired replicas but no pods for five minutes`,
    )
    const result = await this.kubectl(
      'kubectl',
      ['rollout', 'restart', `deployment/${deployment.name}`, '-n', namespace],
      { timeoutMs: 15_000 },
    ).catch(() => undefined)
    if (result?.code !== 0) hub.push(`✗ rollout restart failed for ${deployment.name}`)
  }

  /** Kick off an auto-reconnect for a dead dev session whose pod still runs.
   *  Returns true when one was started (the caller shows RESTARTING); paced by
   *  a cooldown and capped so a crash-looping dev settles into CRASHED. */
  private scheduleReconnect(id: string, workload: string | undefined, key: string): boolean {
    if (this.pausedSessions.has(key)) return false
    const now = Date.now()
    const prior = this.reconnects.get(key) ?? { attempts: 0, lastAt: 0 }
    if (prior.attempts >= MAX_RECONNECT_ATTEMPTS || now - prior.lastAt < RECONNECT_COOLDOWN_MS) {
      return false
    }
    const attempts = prior.attempts + 1
    this.reconnects.set(key, { attempts, lastAt: now })
    this.transitions.set(key, 'RESTARTING')
    this.hubFor(key).push(
      `! dev session died but its pod is still running — reconnecting (attempt ${attempts}/${MAX_RECONNECT_ATTEMPTS})`,
    )
    void this.reconnect(id, workload, key)
    return true
  }

  /** Reconnect = retire the dead tmux shell (and its stale namespace lock),
   *  then `devspace dev` again — it reattaches to the existing dev pod, no
   *  purge or rebuild, and the startup command re-fires once the session is
   *  up. Held under RESTARTING like adopt/restart so the row doesn't flicker. */
  private async reconnect(id: string, workload: string | undefined, key: string): Promise<void> {
    const hub = this.hubFor(key)
    try {
      const { repo } = this.scoped(id, workload)
      await this.supervisor.retireSession(repo)
      this.piped.delete(key)
      const r = await this.start(id, workload, true)
      hub.push(r.code === 0 ? '✓ dev session reconnected' : `✗ reconnect failed (exit ${r.code})`)
    } catch (err) {
      hub.push(`✗ reconnect failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      this.transitions.delete(key)
      await this.reconcileOne(id).catch(() => undefined)
    }
  }

  private watcherFor(id: string): CrashWatch {
    let w = this.watchers.get(id)
    if (!w) {
      w = new CrashWatch(id)
      this.watchers.set(id, w)
    }
    return w
  }

  // ---- logs (spec §12) ----
  /** Recent lines from a workload's hub (pod logs + verb activity). */
  logs(id: string, tail = 200, workload?: string): string[] {
    const { key } = this.scoped(id, workload)
    this.ensureTailer(id, workload)
    return this.hubFor(key).recent(tail)
  }

  subscribeLogs(id: string, cb: (line: string) => void, workload?: string): () => void {
    const { key } = this.scoped(id, workload)
    this.ensureTailer(id, workload)
    return this.hubFor(key).subscribe(cb)
  }

  private hubFor(id: string): LogHub {
    let hub = this.hubs.get(id)
    if (!hub) {
      hub = new LogHub()
      this.hubs.set(id, hub)
    }
    return hub
  }

  /** Where `tmux pipe-pane` mirrors a workload's `devspace dev` pane — an
   *  on-disk record for debugging/forensics, not shown in the Logs panel.
   *  `key` is the per-workload key (`<id>` or `<id>::<type>`); `::` is
   *  unfilesystemy so it becomes `.`. */
  private devLogPath(key: string): string {
    return join(dirname(this.opts.stateFile), 'logs', `${key.replace('::', '.')}.dev.log`)
  }

  // ---- agent loop primitives: run / query / wait ----

  /** The pod to exec into / read container logs from: prefer a ready dev pod
   *  (the `-devspace` replacement `devspace dev` creates), then any ready pod,
   *  then whatever exists. */
  private pickPod(id: string, type?: string): PodInfo | undefined {
    const state = this.states.get(id)
    const pods = (type ? state?.workloads.find((w) => w.type === type)?.pods : state?.pods) ?? []
    return (
      pods.find((p) => p.ready && p.name.includes('-devspace')) ??
      pods.find((p) => p.ready) ??
      pods[0]
    )
  }

  /** Run a one-shot command inside the workload's pod and return its REAL exit
   *  code and output (kubectl exec propagates the remote exit status) — unlike
   *  exec(), which types into the dev session and captures nothing. Infra
   *  failures (no pod, auth, connectivity) are reported via infraError so an
   *  agent never mistakes a broken cluster for a failing test. */
  async runInWorkload(
    id: string,
    command: string,
    opts: { workload?: string; timeoutMs?: number; sandbox?: string; actor?: string } = {},
  ): Promise<WorkloadRunResult> {
    if (opts.sandbox) {
      requireActor(opts.actor ?? '')
      const repo = await this.sandboxTarget(opts.sandbox, id, opts.workload)
      await this.sandboxes.recordExec(opts.sandbox, opts.actor as string)
      const r = await this.kubectl(
        'kubectl',
        [
          'exec',
          await this.sandboxPod(repo),
          '-n',
          repo.namespace as string,
          '--',
          'sh',
          '-c',
          command,
        ],
        {
          timeoutMs: Math.min(opts.timeoutMs ?? RUN_TIMEOUT_DEFAULT_MS, RUN_TIMEOUT_MAX_MS),
          maxOutputBytes: RUN_MAX_OUTPUT_BYTES,
        },
      )
      return {
        ok: r.code === 0,
        exitCode: r.code,
        stdout: r.stdout,
        stderr: r.stderr,
        timedOut: r.timedOut === true,
        truncated: r.truncated === true,
      }
    }
    const { repo, type, key } = this.scoped(id, opts.workload)
    await this.claimOwnership(repo)
    const fail = (infraError: string, pod?: string): WorkloadRunResult => ({
      ok: false,
      exitCode: -1,
      stdout: '',
      stderr: '',
      pod,
      timedOut: false,
      truncated: false,
      infraError,
    })
    if (!this.auth.kubectlAllowed(['exec'])) {
      return fail('kubernetes login required — run devdock_auth_login and retry')
    }
    const pod = this.pickPod(id, type)
    if (!pod) return fail(`no running pod for ${key} — start it first`)
    const ns = repo.namespace ? ['-n', repo.namespace] : []
    const timeoutMs = Math.min(opts.timeoutMs ?? RUN_TIMEOUT_DEFAULT_MS, RUN_TIMEOUT_MAX_MS)
    const r = await this.runner('kubectl', ['exec', pod.name, ...ns, '--', 'sh', '-c', command], {
      timeoutMs,
      maxOutputBytes: RUN_MAX_OUTPUT_BYTES,
    })
    const timedOut = r.timedOut === true
    const infra = r.code !== 0 && !timedOut && KUBECTL_INFRA_RE.test(r.stderr)
    return {
      ok: r.code === 0 && !timedOut,
      exitCode: r.code,
      stdout: r.stdout,
      stderr: r.stderr,
      pod: pod.name,
      timedOut,
      truncated: r.truncated === true,
      ...(infra ? { infraError: `kubectl exec failed: ${r.stderr.trim().slice(0, 500)}` } : {}),
    }
  }

  /** Read a workload's logs by source with cursor-based resume. A stale or
   *  unparseable cursor resyncs from the tail (flagged via `resync`) instead
   *  of erroring — mirrors the Kubernetes watch 410 Gone pattern. */
  async queryLogs(id: string, opts: LogQueryOptions = {}): Promise<LogQueryResult> {
    if (opts.sandbox) {
      if (opts.source && opts.source !== 'auto' && opts.source !== 'container')
        throw new Error('Sandbox logs require container source')
      const repo = await this.sandboxTarget(opts.sandbox, id, opts.workload)
      const cursor = decodeCursor(opts.cursor)
      const now = new Date().toISOString()
      const args = ['logs', await this.sandboxPod(repo), '-n', repo.namespace as string]
      if (cursor?.kind === 'container') args.push(`--since-time=${cursor.sinceTime}`)
      else args.push('--tail', String(Math.min(Math.max(opts.tail ?? 200, 0), 2000)))
      const r = await this.kubectl('kubectl', args, { timeoutMs: 30_000 })
      if (r.code !== 0) throw new Error(`kubectl logs failed: ${r.stderr}`)
      return {
        source: 'container',
        lines: nonEmptyLines(r.stdout).filter((l) => !opts.contains || l.includes(opts.contains)),
        cursor: encodeCursor({ kind: 'container', sinceTime: now }),
        resync: opts.cursor !== undefined && cursor?.kind !== 'container',
      }
    }
    const { type, key } = this.scoped(id, opts.workload)
    const tail = Math.min(Math.max(opts.tail ?? 200, 0), 2000)
    const cursor = decodeCursor(opts.cursor)
    const badCursor = opts.cursor !== undefined && cursor === undefined

    let source = opts.source ?? 'auto'
    if (source === 'auto') {
      const state = this.states.get(id)
      const workloadState = type ? state?.workloads.find((w) => w.type === type) : state
      const applicationLogExists = readFileSlice(this.devLogPath(key), 0, 1) !== undefined
      if (workloadState?.hasSession && applicationLogExists) source = 'application'
      else if (this.pickPod(id, type)) source = 'container'
      else if (applicationLogExists) source = 'application'
      else source = 'devdock'
    }

    const filter = (lines: string[]) =>
      opts.contains ? lines.filter((l) => l.includes(opts.contains as string)) : lines

    if (source === 'application') {
      const gen = this.logGens.get(key) ?? 0
      const live = cursor?.kind === 'file' && cursor.gen === gen ? cursor : undefined
      const stale = !live
      const slice = readFileSlice(this.devLogPath(key), live?.offset ?? 0)
      if (!slice) {
        // No pipe file (never started / logs dir gone) — empty read, cursor at 0.
        return {
          source,
          lines: [],
          cursor: encodeCursor({ kind: 'file', gen, offset: 0 }),
          resync: badCursor || (cursor !== undefined && stale),
        }
      }
      let lines = filter(slice.lines.map(cleanLine).filter((l) => l.trim() !== ''))
      if (stale) lines = tail > 0 ? lines.slice(-tail) : []
      return {
        source,
        lines,
        cursor: encodeCursor({ kind: 'file', gen, offset: slice.nextOffset }),
        resync: badCursor || (cursor !== undefined && stale),
        dropped: slice.truncated,
      }
    }

    if (source === 'container') {
      if (!this.auth.kubectlAllowed(['logs'])) {
        throw new Error('kubernetes login required — run devdock_auth_login and retry')
      }
      const { repo } = this.scoped(id, opts.workload)
      const pod = this.pickPod(id, type)
      if (!pod) throw new Error(`no running pod for ${key} — start it first`)
      const ns = repo.namespace ? ['-n', repo.namespace] : []
      // Mint the next cursor BEFORE reading so lines landing mid-read are
      // caught by the next call rather than skipped.
      const now = new Date().toISOString()
      const args = ['logs', pod.name, ...ns]
      if (cursor?.kind === 'container') args.push(`--since-time=${cursor.sinceTime}`)
      else args.push('--tail', String(tail))
      const r = await this.runner('kubectl', args, { timeoutMs: opts.timeoutMs ?? 30_000 })
      if (r.code !== 0) throw new Error(`kubectl logs failed: ${r.stderr.trim() || r.code}`)
      return {
        source,
        pod: pod.name,
        lines: filter(nonEmptyLines(r.stdout)),
        cursor: encodeCursor({ kind: 'container', sinceTime: now }),
        resync: badCursor || (opts.cursor !== undefined && cursor?.kind !== 'container'),
      }
    }

    // devdock: the verb-activity/pod-log hub
    this.ensureTailer(id, opts.workload)
    const hub = this.hubFor(key)
    if (cursor?.kind === 'hub') {
      const r = hub.since(cursor.seq)
      return {
        source,
        lines: filter(r.lines),
        cursor: encodeCursor({ kind: 'hub', seq: r.nextSeq }),
        dropped: r.dropped,
      }
    }
    return {
      source,
      lines: filter(tail > 0 ? hub.recent(tail) : []),
      cursor: encodeCursor({ kind: 'hub', seq: hub.currentSeq }),
      resync: opts.cursor !== undefined,
    }
  }

  /** Conditions are OR'd. Poll locally until matched, blocked, or the deadline.
   * Without a cursor, log watching starts at this call's first observation. */
  async wait(id: string, opts: WaitOptions): Promise<WaitResult> {
    const result = await this.waitForCondition(id, opts)
    const state = this.states.get(id)
    if (!state) return result
    const { type, key, repo } = this.scoped(id, opts.workload)
    const workload = state.workloads.find((w) => w.type === (type ?? ''))
    const diagnostics = workload && (await this.workloadDiagnostics(repo, key, workload))
    return diagnostics ? { ...result, diagnostics } : result
  }

  private async waitForCondition(id: string, opts: WaitOptions): Promise<WaitResult> {
    if (!opts.contains && !opts.status && !opts.ready && !opts.http)
      throw new Error('wait needs at least one condition: contains, status, ready, or http')
    const wantStatus = opts.status?.toUpperCase()
    if (wantStatus && !WAIT_STATUSES.includes(wantStatus as RepoStatus))
      throw new Error('invalid wait status')
    if (opts.timeoutMs !== undefined && (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0))
      throw new Error('invalid wait timeoutMs')
    if (
      opts.http &&
      (typeof opts.http.path !== 'string' ||
        !opts.http.path.startsWith('/') ||
        opts.http.path.startsWith('//') ||
        /[?#\\]/.test(opts.http.path) ||
        (opts.http.status !== undefined &&
          (!Number.isInteger(opts.http.status) ||
            opts.http.status < 100 ||
            opts.http.status > 599)))
    )
      throw new Error('invalid wait http condition')
    const started = Date.now()
    const timeoutMs = Math.min(opts.timeoutMs ?? WAIT_TIMEOUT_DEFAULT_MS, WAIT_TIMEOUT_MAX_MS)
    const remaining = () => Math.max(0, timeoutMs - (Date.now() - started))
    const { type, key, repo } = this.scoped(id, opts.workload)
    const namespace = repo.namespace
    const relevant = (op: Operation) =>
      op.repo === id && op.workload === (type ?? '') && (!namespace || op.namespace === namespace)
    if (opts.operationId && !relevant(this.operations.get(opts.operationId)))
      throw new Error('invalid wait operation: workload or namespace mismatch')
    // Recovery receipts can predate this daemon's lifecycle tracking. Ignore
    // already-finished history unless a request in this daemon owns the receipt.
    const finishedBeforeWait = new Set(
      this.operations
        .list(id)
        .filter((op) => op.state !== 'active')
        .map((op) => op.id),
    )
    let cursor = opts.cursor
    let watching = !!cursor
    let httpStatus: number | undefined
    let lastError: string | undefined
    let crashes = new WaitCrashTracker(
      this.states.get(id)?.workloads.find((w) => w.type === (type ?? '')),
    )
    const result = (
      matched: boolean,
      reason: WaitResult['reason'],
      status?: RepoStatus,
    ): WaitResult => ({
      matched,
      reason,
      status,
      elapsedMs: Date.now() - started,
      cursor,
      httpStatus,
    })
    for (;;) {
      const ws = this.states.get(id)?.workloads.find((w) => w.type === (type ?? ''))
      const crashError = crashes.observe(
        ws,
        opts.contains && opts.source === 'container'
          ? this.pickPod(id, type)?.logContainer
          : undefined,
      )
      if (wantStatus && ws?.status === wantStatus) return result(true, 'status', ws.status)
      if (opts.ready && ws?.pods.some((p) => p.ready)) return result(true, 'ready', ws.status)
      // A later plain verb supersedes even a failure observed during this wait.
      const op = opts.operationId
        ? this.operations.get(opts.operationId)
        : this.operations
            .list(id)
            .filter(relevant)
            .filter((op) =>
              this.lifecycleOperations.has(key)
                ? op.id === this.lifecycleOperations.get(key)
                : !finishedBeforeWait.has(op.id),
            )
            .sort((a, b) => b.createdAt - a.createdAt)[0]
      const transitioning =
        this.transitions.has(key) ||
        !!(
          ws?.sessionDead &&
          ws.pods.length > 0 &&
          !this.pausedSessions.has(key) &&
          (this.reconnects.get(key)?.attempts ?? 0) < MAX_RECONNECT_ATTEMPTS
        )
      if (transitioning || op?.state === 'active') crashes = new WaitCrashTracker(ws)
      const blocked = waitBlocked(ws, { ...opts, status: wantStatus }, op, transitioning)
      if (blocked) return { ...result(false, blocked.reason, ws?.status), ...blocked }
      if (remaining() === 0) return { ...result(false, 'timeout', ws?.status), error: lastError }
      if (opts.contains && remaining() > 0) {
        try {
          const q = await this.queryLogs(id, {
            workload: opts.workload,
            source: opts.source,
            cursor,
            ...(!watching ? { tail: 0 } : {}),
            timeoutMs: Math.max(1, Math.min(30_000, remaining())),
          })
          cursor = q.cursor
          const hit = watching
            ? q.lines.find((line) => line.includes(opts.contains as string))
            : undefined
          watching = true
          if (hit) return { ...result(true, 'contains', ws?.status), line: hit }
        } catch (error) {
          if (!watching && opts.source === 'container') {
            cursor = encodeCursor({ kind: 'container', sinceTime: new Date(started).toISOString() })
            watching = true
          }
          lastError = error instanceof Error ? error.message : 'Log readiness query failed'
        }
      }
      if (opts.http && remaining() > 0) {
        if (
          !ws?.url &&
          ws &&
          !ws.unreachable &&
          op?.state !== 'active' &&
          !this.transitions.has(key) &&
          ((!opts.contains && !opts.ready && !opts.status) ||
            waitBlocked(
              ws,
              { contains: opts.contains, ready: opts.ready, status: wantStatus },
              op,
              this.transitions.has(key),
            ))
        )
          return {
            ...result(false, 'unreachable', ws.status),
            error: 'Workload has no ingress URL for HTTP readiness',
          }
        if (ws?.url) {
          const base = new URL(ws.url)
          const url = new URL(`${base.pathname.replace(/\/$/, '')}${opts.http.path}`, base.origin)
          try {
            const response = await fetch(url, {
              redirect: 'manual',
              signal: AbortSignal.timeout(Math.max(1, Math.min(5000, remaining()))),
            })
            httpStatus = response.status
            await response.body?.cancel()
            if (remaining() > 0 && httpStatus === (opts.http.status ?? 200))
              return result(true, 'http', ws.status)
            lastError = `HTTP readiness returned ${httpStatus}`
          } catch {
            lastError = 'HTTP readiness request failed or timed out'
          }
        }
      }
      if (
        crashError &&
        !transitioning &&
        op?.state !== 'active' &&
        (opts.ready || opts.http || opts.contains)
      )
        return { ...result(false, 'unreachable', ws?.status), error: crashError }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(opts.pollMs ?? WAIT_POLL_MS, remaining())),
      )
    }
  }

  private ensureTailer(id: string, workload?: string): void {
    const { repo, type, key } = this.scoped(id, workload)
    if (this.tailers.has(key)) return
    // A stale token would make the streamed `kubectl logs -f` spawn its own
    // kubelogin (browser tab included) outside the gate — wait for reconcile
    // to retry once auth is fresh.
    if (!this.auth.kubectlAllowed(['logs'])) return
    const state = this.states.get(id)
    const pods = type ? (state?.workloads.find((w) => w.type === type)?.pods ?? []) : state?.pods
    const pod = pods?.find((candidate) => candidate.ready)
    if (!pod) return
    const tailer = new LogTailer(this.streamSpawner, this.hubFor(key))
    tailer.start(repo, pod)
    // feed crash detection from new log lines only — the hub's backlog may
    // hold old pod logs and verb output that must not re-trigger alerts.
    const watcher = this.watcherFor(key)
    tailer.hub.subscribe(
      (line) => {
        const e = watcher.observeLog(pod.name, line)
        if (e) this.events.emit('crash', e)
      },
      { replay: false },
    )
    this.tailers.set(key, tailer)
  }

  // ---- terminal (spec §8) ----
  /**
   * Open a terminal for a workload.
   *
   * `kind: 'auto'` (the primary terminal) attaches the devdock tmux dev session
   * when one exists, else falls back to a `devspace enter` pod shell — the right
   * default for "show me what's running". `kind: 'shell'` always opens an
   * independent pod shell, even when a managed session exists, so the UI can
   * spawn extra terminals into the same pod alongside the dev session.
   */
  async openTerminal(
    id: string,
    mode: TermMode,
    cols?: number,
    rows?: number,
    workload?: string,
    kind: 'auto' | 'shell' = 'auto',
  ) {
    const { repo, type } = this.scoped(id, workload)
    if (kind === 'auto' && (await this.supervisor.hasSession(repo))) {
      return this.broker.open(repo, mode, cols, rows)
    }
    const state = this.states.get(id)
    const pods = (type ? state?.workloads.find((w) => w.type === type)?.pods : state?.pods) ?? []
    if (pods.length > 0) {
      return this.broker.openShell(repo, mode, cols, rows, pods[0]?.name)
    }
    throw new Error(`${id} has no running pod to open a shell into — start it first`)
  }

  // ---- registered terminals (spec §8 — the ONLY terminal surface) ----
  // Every terminal lives in the registry under an id: agents drive them
  // request/response (run/read), the web UI attaches to the same sessions
  // live. Opened wide (200x50) — an attaching viewer resizes to fit.

  /** Open a terminal and register it. `local` spawns a login shell on the
   *  devdock host; `auto`/`shell` open the workload's dev session / pod shell.
   *  `auto` is the workload's ONE primary terminal: concurrent and repeated
   *  opens return the existing terminal instead of racing a second attach
   *  into the same tmux session (whose write-lock the first one holds). */
  async openRegisteredTerminal(opts: {
    repo?: string
    workload?: string
    kind?: TermKind
    cwd?: string
  }): Promise<TermInfo> {
    const kind = opts.kind ?? (opts.repo ? 'auto' : 'local')
    if (kind === 'local') {
      const scope = opts.repo ? this.scoped(opts.repo, opts.workload) : undefined
      const session = await this.broker.openLocal('rw', 200, 50, opts.cwd ?? scope?.repo.path)
      return this.terms.add(
        { kind, attach: 'host', repo: opts.repo, workload: scope?.type },
        session,
      )
    }
    const repoId = opts.repo
    if (!repoId) throw new Error(`repo required for a ${kind} terminal`)
    await this.claimOwnership(this.scoped(repoId, opts.workload).repo)
    // Store the RESOLVED workload type so every client (UI picking 'api',
    // an agent omitting the default) lands on the same terminal identity.
    const { type, key } = this.scoped(repoId, opts.workload)
    if (kind !== 'auto') {
      return this.terms.add(
        { kind, repo: repoId, workload: type, attach: 'pod' },
        await this.openTerminal(repoId, 'rw', 200, 50, type, kind),
      )
    }
    const pending = this.pendingTermOpens.get(key)
    if (pending) return pending
    const p = this.openAutoTerminal(repoId, type, key).finally(() => {
      this.pendingTermOpens.delete(key)
    })
    this.pendingTermOpens.set(key, p)
    return p
  }

  /** The reuse-or-create path for a workload's primary terminal. A live auto
   *  terminal is reused only while it still points at the right target — a
   *  pod-shell fallback goes stale once a managed tmux session appears (and
   *  vice versa), in which case it's closed and replaced. */
  private async openAutoTerminal(repoId: string, type: string | undefined, key: string) {
    const { repo } = this.scoped(repoId, type)
    const attach = (await this.supervisor.hasSession(repo)) ? ('tmux' as const) : ('pod' as const)
    const existing = this.terms.findLive('auto', repoId, type)
    if (existing) {
      if (existing.attach === attach) return existing
      this.terms.close(existing.id)
    }
    const session = await this.openTerminal(repoId, 'rw', 200, 50, type, 'auto')
    return this.terms.add({ kind: 'auto', repo: repoId, workload: type, attach }, session)
  }

  /** Attach a live viewer (a web terminal socket) to a registered terminal:
   *  scrollback replay + live stream; per-viewer ro/rw. */
  attachTerminal(id: string, mode: TermMode, watcher: Parameters<TermRegistry['attach']>[2]) {
    return this.terms.attach(id, mode, watcher)
  }

  listTerminals(): TermInfo[] {
    return this.terms.list()
  }

  readTerminal(id: string, tail?: number): string {
    return this.terms.read(id, tail)
  }

  runInTerminal(id: string, command: string, timeoutMs?: number): Promise<RunOutcome> {
    return this.terms.run(id, command, timeoutMs)
  }

  closeTerminal(id: string): void {
    this.terms.close(id)
  }

  // ---- kubernetes auth (owned by AuthManager, surfaced over /auth) ----
  authState(): AuthState {
    const aws = this.awsCreds.status()
    return {
      ...this.auth.snapshot(),
      aws,
      awsLoginUrl: aws.state === 'pending' ? aws.loginUrl : undefined,
    }
  }

  /** Kick off one explicit login without holding the HTTP request open. The
   *  sign-in URL appears in later /auth polls; no browser is launched. */
  authLogin(): AuthState {
    void this.auth.login().catch(() => undefined)
    return this.authState()
  }

  authClearCache(): AuthState {
    this.auth.clearCache()
    return this.authState()
  }

  // ---- AWS credential (owned by AwsCreds, surfaced over /aws/credential) ----
  awsLogin(): AuthState {
    void this.awsCreds.login().catch(() => undefined)
    return this.authState()
  }

  /** Mint/serve the credential_process payload. Blocks through one silent
   *  refresh — or one shared browser sign-in — because the caller is an
   *  `aws` process that cannot proceed without it. */
  awsCredential(): Promise<{ ok: true; cred: AwsCredential } | { ok: false; message: string }> {
    return this.awsCreds.credential()
  }

  // ---- reconcile loop ----
  async startLoop(): Promise<void> {
    // Probe auth before the first reconcile so a stale token gates kubectl
    // from tick one instead of racing kubelogins at boot.
    await this.auth.init().catch(() => undefined)
    this.rescan()
    void this.testRuns.recover().catch((error: unknown) => console.error(error))
    await this.reconcileAll()
    this.stopped = false
    await this.sandboxes.recover()
    this.recoverOperations()
    await this.sandboxController.start()
    // Record ownership for already-running managed sessions after discovery.
    for (const state of this.list()) {
      for (const workload of state.workloads) {
        if (workload.hasSession) {
          await this.claimOwnership(
            this.scoped(state.repo.id, workload.type || undefined).repo,
          ).catch((error: unknown) => {
            this.hubFor(state.repo.id).push(
              error instanceof Error ? error.message : 'Ownership verification unavailable',
            )
          })
        }
      }
    }
    this.timer = setInterval(() => {
      void this.reconcileAll().catch(() => undefined)
      void this.sandboxes.recoverLeases().catch(() => undefined)
      this.terms.sweep() // reap idle/dead agent terminals alongside each pass
    }, this.opts.reconcileMs)
    this.authTimer = setInterval(() => {
      void this.auth.maintain().catch(() => undefined)
    }, AUTH_MAINTAIN_MS)
    void this.gcReplicas().catch(() => undefined)
    this.gcTimer = setInterval(() => {
      void this.gcReplicas().catch(() => undefined)
    }, REPLICA_GC_MS)
  }

  stopLoop(): void {
    this.stopped = true
    this.sandboxController.stop()
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    if (this.authTimer) clearInterval(this.authTimer)
    this.authTimer = undefined
    if (this.gcTimer) clearInterval(this.gcTimer)
    this.gcTimer = undefined
    for (const t of this.tailers.values()) t.stop()
    this.terms.closeAll()
  }
}

function publicReplica({ route, ...record }: ReplicaRecord): ReplicaInfo {
  return route ? { ...record, route: publicRoute(record.id, route) } : record
}

function nonEmptyLines(text: string): string[] {
  return text.split('\n').filter((l) => l.trim() !== '')
}

/** Per-workload key for logs/sessions/tailers. Single-workload repos (no
 *  `type`) key on the bare id, so their behaviour and on-disk paths are
 *  unchanged; multi-workload repos get `<id>::<type>`. */
function workloadKey(id: string, type?: string): string {
  return type ? `${id}::${type}` : id
}
