// Thin client of the daemon's HTTP/WS API (spec §13). The web UI is a thin
// client of the same contract the MCP server and tray speak.

export type RepoStatus =
  | 'RUNNING_MANAGED'
  | 'RUNNING_EXTERNAL'
  | 'CRASHED'
  | 'STOPPED'
  | 'BUILDING'
  | 'DEPLOYED'
  | 'RESTARTING'

export interface PodInfo {
  name: string
  phase: string
  ready: boolean
  restartCount: number
}

export interface DeploymentInfo {
  name: string
  replicas: number
  readyReplicas: number
}

export interface Repo {
  id: string
  name: string
  path: string
  codeArea?: 'backend' | 'frontend'
  namespace?: string
  workload?: string
  ports: number[]
  /** Deployable workload types (`api`/`cron`/`worker`) when one config deploys
   *  several off a WORKLOAD_TYPE var. Absent for single-workload repos. */
  workloads?: string[]
  /** The workload acted on when none is chosen (the WORKLOAD_TYPE default). */
  defaultWorkload?: string
  /** A scalar WORKLOAD_TYPE on a single-config repo. */
  workloadType?: string
  /** Set on replicas: the repo this one was cloned from. */
  parentId?: string
  /** The branch a replica was created from (detached at its creation-time tip). */
  branch?: string
  session: string
}

/** One workload's reconciled view inside a (possibly multi-workload) repo. */
export interface WorkloadState {
  url?: string
  ownerInstanceId?: string
  ownershipKnown?: boolean
  instanceId?: string
  unavailable?: boolean
  /** Fresh local cluster observations when control through the owner is unavailable. */
  observationInstanceId?: string
  type: string
  status: RepoStatus
  pods: PodInfo[]
  deployments: DeploymentInfo[]
  hasSession: boolean
  actions: Verb[]
}

export interface RepoState {
  repo: Repo
  /** Aggregate status across workloads (the most attention-worthy). */
  status: RepoStatus
  /** Per-workload breakdown; always at least one entry. */
  workloads: WorkloadState[]
  pods: PodInfo[]
  deployments?: DeploymentInfo[]
  hasSession: boolean
  actions: Verb[]
  updatedAt: number
  /** Command auto-run in the `devspace dev` session once the pod is up. */
  startupCommand?: string
  /** Startup commands keyed by pod type (api/worker/cron/ui/etc.). */
  startupCommands?: Record<string, string>
}

export type Verb = 'start' | 'build' | 'build_start' | 'restart' | 'destroy'
export interface Operation {
  id: string
  repo: string
  workload: string
  namespace: string
  action: Verb | 'verify'
  state: 'active' | 'succeeded' | 'failed' | 'interrupted'
  stage:
    | 'checking'
    | 'waiting-for-aws-sign-in'
    | 'deploying'
    | 'starting'
    | 'stopping'
    | 'waiting'
    | 'verifying'
  createdAt: number
  updatedAt: number
  checks: CheckResult[]
  logs: { at: number; message: string }[]
}
export interface CheckResult {
  id: string
  label: string
  status: 'passed' | 'failed' | 'unknown'
  detail: string
}
export interface Checkout {
  machine: string
  path: string
  branch: string | null
  commit: string | null
  dirty: boolean | null
  checkedAt: number
}
async function workflowRequest<T>(path: string, instance: string, body?: object): Promise<T> {
  const response = await fetch(
    path,
    body
      ? {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }
      : undefined,
    instance,
  )
  if (!response.ok) {
    const error = (await response.json()) as { error?: string }
    throw new Error(error.error ?? 'Workflow request failed')
  }
  return response.json()
}
export const beginOperation = (
  repo: string,
  action: Verb | 'verify',
  workload: string | undefined,
  instance: string,
) =>
  workflowRequest<Operation>(`/repos/${encodeURIComponent(repo)}/operations`, instance, {
    action,
    workload,
  })
export const fetchOperations = (repo: string, instance: string) =>
  workflowRequest<Operation[]>(`/operations?repo=${encodeURIComponent(repo)}`, instance)
export const fetchCheckout = (repo: string, workload: string | undefined, instance: string) =>
  workflowRequest<Checkout>(
    `/repos/${encodeURIComponent(repo)}/checkout${workload ? `?workload=${encodeURIComponent(workload)}` : ''}`,
    instance,
  )
export const runPrerequisites = (repo: string, workload: string | undefined, instance: string) =>
  workflowRequest<CheckResult[]>(`/repos/${encodeURIComponent(repo)}/prerequisites`, instance, {
    action: 'verify',
    workload,
  })

/** The global namespace view — the kube context's current namespace plus every
 *  namespace devdock has learned (cluster-wide listing is RBAC-forbidden). */
export interface NamespaceInfo {
  current: string
  known: string[]
}

export const selectedInstance =
  new URLSearchParams(globalThis.location?.search ?? '').get('instance') ?? ''

export function instancePath(path: string, instance = selectedInstance): string {
  return instance ? `/instances/${encodeURIComponent(instance)}/api${path}` : path
}

function fetch(path: string, init?: RequestInit, instance = selectedInstance): Promise<Response> {
  return globalThis.fetch(instancePath(path, instance), init)
}

export interface InstanceView {
  id: string
  name: string
  local: boolean
  online: boolean
  error?: string
  terminals?: boolean
  auth?: AuthState
  aws?: { configured: boolean; fresh: boolean }
  repos: RepoState[]
}

export async function fetchInstances(): Promise<InstanceView[]> {
  const response = await globalThis.fetch('/instances')
  if (!response.ok) throw new Error('Cannot load instances')
  return response.json()
}

export async function stopSession(
  id: string,
  workload: string | undefined,
  instance: string,
): Promise<void> {
  const q = workload ? `?workload=${encodeURIComponent(workload)}` : ''
  const response = await fetch(
    `/repos/${encodeURIComponent(id)}/stop-session${q}`,
    { method: 'POST' },
    instance,
  )
  const result = (await response.json()) as { ok?: boolean; error?: string; stderr?: string }
  if (!response.ok || !result.ok)
    throw new Error(result.error ?? result.stderr ?? 'Could not stop session')
}

async function ownershipRequest(path: string, instance: string, body?: unknown): Promise<void> {
  const response = await fetch(
    path,
    body === undefined
      ? { method: 'POST' }
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
    instance,
  )
  const result = (await response.json()) as { ok?: boolean; error?: string; stderr?: string }
  if (!response.ok || !result.ok)
    throw new Error(result.error ?? result.stderr ?? 'Could not move the deployment')
}

/** Ask the owner to stop its dev session and drop its claim. */
export const releaseOwnership = (id: string, workload: string | undefined, instance: string) =>
  ownershipRequest(
    `/repos/${encodeURIComponent(id)}/release${workload ? `?workload=${encodeURIComponent(workload)}` : ''}`,
    instance,
  )

/** Claim a deployment on `instance` whose owner `from` cannot be reached. */
export const takeOverOwnership = (
  id: string,
  workload: string | undefined,
  from: string,
  instance: string,
) =>
  ownershipRequest(
    `/repos/${encodeURIComponent(id)}/take-over${workload ? `?workload=${encodeURIComponent(workload)}` : ''}`,
    instance,
    { from },
  )

export async function linkInstance(
  host: string,
  endpoint: string,
  terminals: boolean,
): Promise<void> {
  const response = await globalThis.fetch('/instances', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ host, endpoint, terminals }),
  })
  if (!response.ok) throw new Error(((await response.json()) as { error: string }).error)
}

export async function unlinkInstance(id: string): Promise<void> {
  const response = await globalThis.fetch(`/instances/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
  if (!response.ok) throw new Error('Cannot unlink instance')
}

/** Moving a deployment between linked machines. The local daemon drives the
 *  sequence (release or take-over, then an optional start on the target); the
 *  UI only previews the plan and confirms. Both routes answer 409 {error}. */
export interface CheckoutSummary {
  branch: string | null
  commit: string | null
  dirty: boolean | null
}
export type MoveFollowUp = 'start' | 'build_start' | 'none'
export interface MovePlan {
  repo: string
  workload?: string
  to: string
  owner?: string
  ownerOnline: boolean
  live: boolean
  from?: CheckoutSummary
  target: CheckoutSummary
  sameRevision: boolean
  followUp: MoveFollowUp
}
export interface MoveResult {
  plan: MovePlan
  claim: 'released' | 'taken_over' | 'unclaimed'
  startupCopied: Array<{ repo: string; podType: string }>
  operation?: Operation
}
async function moveRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await globalThis.fetch(path, init)
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `move → ${response.status}`)
  }
  return response.json()
}
export function fetchMovePlan(
  repo: string,
  workload: string | undefined,
  to: string,
): Promise<MovePlan> {
  const params = new URLSearchParams({ repo, to })
  if (workload) params.set('workload', workload)
  return moveRequest<MovePlan>(`/instances/move-plan?${params}`)
}
export function moveDeployment(
  repo: string,
  workload: string | undefined,
  to: string,
  followUp?: MoveFollowUp,
): Promise<MoveResult> {
  return moveRequest<MoveResult>('/instances/move', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo, workload, to, followUp }),
  })
}

export function selectInstance(id: string, repo?: string): void {
  const url = new URL(location.href)
  if (id) url.searchParams.set('instance', id)
  else url.searchParams.delete('instance')
  if (repo) url.searchParams.set('repo', repo)
  else url.searchParams.delete('repo')
  // A full navigation disposes every old terminal and pending request together.
  location.assign(url.toString())
}

export async function fetchNamespace(instance = selectedInstance): Promise<NamespaceInfo> {
  const res = await fetch('/namespace', undefined, instance)
  if (!res.ok) throw new Error(`GET /namespace → ${res.status}`)
  return res.json()
}

/** Switch the kube context's namespace (the UI face of the user's `kn` alias). */
export async function switchNamespace(
  namespace: string,
  instance = selectedInstance,
): Promise<NamespaceInfo> {
  const res = await fetch(
    '/namespace',
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ namespace }),
    },
    instance,
  )
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `PUT /namespace → ${res.status}`)
  }
  return res.json()
}

/** Kubernetes OIDC auth, owned by the daemon (one shared login for everything). */
export interface AuthState {
  /** false = this cluster doesn't use oidc-login; the banner never shows. */
  oidc: boolean
  phase: 'unknown' | 'ok' | 'login_required' | 'logging_in' | 'error'
  message?: string
  tokenExpiresAt?: number
  loginUrl?: string
  aws?: { state: 'ok' | 'required' | 'pending'; message?: string; loginUrl?: string }
  /** Pending AWS sign-in; shown even when kubernetes auth is ok. */
  awsLoginUrl?: string
  checkedAt: number
}

export async function fetchAuth(instance = selectedInstance): Promise<AuthState> {
  const res = await fetch('/auth', undefined, instance)
  if (!res.ok) throw new Error(`GET /auth → ${res.status}`)
  return res.json()
}

/** Kick off the (single-flight) interactive login; poll /auth for the outcome. */
export async function startAuthLogin(instance = selectedInstance): Promise<AuthState> {
  const res = await fetch('/auth/login', { method: 'POST' }, instance)
  if (!res.ok) throw new Error(`POST /auth/login → ${res.status}`)
  return res.json()
}

export async function startAwsLogin(instance = selectedInstance): Promise<AuthState> {
  const res = await fetch('/auth/aws/login', { method: 'POST' }, instance)
  if (!res.ok) throw new Error(`POST /auth/aws/login → ${res.status}`)
  return res.json()
}

/** The UI face of `rm -r ~/.kube/cache/oidc-login`. */
export async function clearAuthCache(instance = selectedInstance): Promise<AuthState> {
  const res = await fetch('/auth/clear', { method: 'POST' }, instance)
  if (!res.ok) throw new Error(`POST /auth/clear → ${res.status}`)
  return res.json()
}

export async function fetchRepos(): Promise<RepoState[]> {
  const res = await fetch('/repos')
  if (!res.ok) throw new Error(`GET /repos → ${res.status}`)
  return res.json()
}

export async function runVerb(
  id: string,
  verb: Verb,
  workload?: string,
  instance = selectedInstance,
): Promise<void> {
  const q = workload ? `?workload=${encodeURIComponent(workload)}` : ''
  const path = verb === 'build_start' ? 'build-start' : verb
  const res = await fetch(
    `/repos/${encodeURIComponent(id)}/${path}${q}`,
    { method: 'POST' },
    instance,
  )
  const body = (await res.json()) as { ok?: boolean; stderr?: string; error?: string }
  if (!res.ok) throw new Error(body.error ?? body.stderr ?? `${verb} ${id} → ${res.status}`)
  if (!body.ok) throw new Error(body.stderr ?? `${verb} failed`)
}

/** Adopt an externally-managed workload: purge it, then start a managed
 *  `devspace dev` session in its place. */
export async function adoptRepo(
  id: string,
  workload?: string,
  instance = selectedInstance,
): Promise<void> {
  const q = workload ? `?workload=${encodeURIComponent(workload)}` : ''
  const res = await fetch(
    `/repos/${encodeURIComponent(id)}/adopt${q}`,
    { method: 'POST' },
    instance,
  )
  if (!res.ok) throw new Error(`adopt ${id} → ${res.status}`)
}

/** Save (or clear, with an empty string) one pod type's startup command. */
export async function saveStartup(
  id: string,
  podType: string,
  command: string,
  instance = selectedInstance,
): Promise<void> {
  const res = await fetch(
    `/repos/${encodeURIComponent(id)}/startup`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command, workload: podType }),
    },
    instance,
  )
  if (!res.ok) throw new Error(`save startup ${id} → ${res.status}`)
}

// ---- replicas ----
// Ephemeral branch-pinned parallel deployments of a repo (worktree + renamed
// devspace configs + alias ingress). A replica's id behaves as a normal repo
// id everywhere else in this API.

export interface BranchInfo {
  name: string
  lastCommitAt: number
}

export interface ReplicaRecord {
  id: string
  parentId: string
  branch: string
  path: string
  createdAt: number
  namespace?: string
  ingressApplied?: boolean
  ownImage?: boolean
  operationId?: string
}

export async function fetchBranches(
  id: string,
  instance = selectedInstance,
): Promise<BranchInfo[]> {
  const res = await fetch(`/repos/${encodeURIComponent(id)}/branches`, undefined, instance)
  if (!res.ok) throw new Error(`GET branches ${id} → ${res.status}`)
  return res.json()
}

export async function createReplica(
  id: string,
  branch: string,
  ownImage = false,
  instance = selectedInstance,
): Promise<ReplicaRecord> {
  const res = await fetch(
    `/repos/${encodeURIComponent(id)}/replicas`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch, ownImage }),
    },
    instance,
  )
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `create replica → ${res.status}`)
  }
  return res.json()
}

export async function deleteReplica(id: string, instance = selectedInstance): Promise<void> {
  const res = await fetch(`/replicas/${encodeURIComponent(id)}`, { method: 'DELETE' }, instance)
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `delete replica → ${res.status}`)
  }
}

function wsUrl(path: string, instance = selectedInstance): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${location.host}${instancePath(path, instance)}`
}

export function openEvents(): WebSocket {
  // Directory refreshes belong to the serving daemon, not the default work target.
  return new WebSocket(wsUrl('/events', ''))
}

export function openLogs(id: string, workload?: string, instance = selectedInstance): WebSocket {
  const q = workload ? `?workload=${encodeURIComponent(workload)}` : ''
  return new WebSocket(wsUrl(`/repos/${encodeURIComponent(id)}/logs${q}`, instance))
}

// ---- terminals ----
// Terminals are daemon-owned, registered sessions (t1, t2, …) shared by every
// client — the UI, other browser windows, agents over MCP. The UI lists them,
// opens new ones over HTTP, and attaches to them as a live viewer over WS.

export interface TermInfo {
  id: string
  repo?: string
  workload?: string
  kind: 'auto' | 'shell' | 'local'
  /** What the PTY is connected to: tmux dev session, pod shell, host shell. */
  attach: 'tmux' | 'pod' | 'host'
  createdAt: number
  lastUsedAt: number
  alive: boolean
  /** Live viewers currently attached. */
  attached: number
}

export async function fetchTerminals(instance = selectedInstance): Promise<TermInfo[]> {
  const res = await fetch('/terminals', undefined, instance)
  if (!res.ok) throw new Error(`GET /terminals → ${res.status}`)
  return res.json()
}

/** Open (or, for kind 'auto', reuse) a registered terminal. */
export async function createTerminal(
  opts: {
    repo?: string
    workload?: string
    kind?: 'auto' | 'shell' | 'local'
  },
  instance = selectedInstance,
): Promise<TermInfo> {
  const res = await fetch(
    '/terminals',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(opts),
    },
    instance,
  )
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `POST /terminals → ${res.status}`)
  }
  return res.json()
}

/** Close a terminal for ALL clients (the PTY dies, scrollback is dropped). */
export async function deleteTerminal(tid: string, instance = selectedInstance): Promise<void> {
  const res = await fetch(`/terminals/${encodeURIComponent(tid)}`, { method: 'DELETE' }, instance)
  if (!res.ok) throw new Error(`DELETE /terminals/${tid} → ${res.status}`)
}

/** Attach as a live viewer: scrollback replays first, then bytes stream. */
export function attachTerminal(
  tid: string,
  mode: 'ro' | 'rw',
  cols?: number,
  rows?: number,
  replay = true,
  instance = selectedInstance,
): WebSocket {
  const size = cols && rows ? `&cols=${cols}&rows=${rows}` : ''
  const replayParam = replay ? '' : '&replay=0'
  return new WebSocket(
    wsUrl(
      `/terminals/${encodeURIComponent(tid)}/attach?mode=${mode}${size}${replayParam}`,
      instance,
    ),
  )
}

/** Control-frame prefix on the terminal socket: anything else is raw keystrokes. */
export const TERM_CTL = '\x01'

/** Tell the daemon-side PTY the terminal's new size so tmux redraws to fit. */
export function sendResize(ws: WebSocket, cols: number, rows: number): void {
  ws.send(`${TERM_CTL}${JSON.stringify({ type: 'resize', cols, rows })}`)
}

// ---- sandboxes ----
// Ticket sandboxes: a suffix leased inside the personal namespace, a set of members (one
// repo workload each, built from an agent worktree or the repo's registered
// checkout, uncommitted files included), woken and slept as a unit. The personal sandbox is the kube context's own namespace,
// listed first. A successful build records a snapshot: the images each member
// showed, restorable after expiry without a rebuild.

export interface SandboxMemberInput {
  repo: string
  workload: string
  /** Absolute path of an agent worktree; omitted builds the repo's registered checkout. */
  path?: string
}
/** Display only: the PR gh found for the built branch. */
export interface SandboxPr {
  number: number
  url: string
}
export interface SandboxMember extends SandboxMemberInput {
  mode: 'built' | 'dev'
  /** Branch checked out at the last build; absent when detached. */
  branch?: string
  pr?: SandboxPr
  deployedSha?: string
  /** Paths baked beyond deployedSha: the checkout's uncommitted changes. */
  dirtyFiles?: string[]
  image?: string
  build: {
    state: 'idle' | 'queued' | 'building' | 'failed'
    instanceId?: string
    startedAt?: number
    error?: string
  }
}
export interface SandboxSnapshotMember {
  repo: string
  workload: string
  sha: string
  dirtyFiles: string[]
  image: string
  branch?: string
  pr?: SandboxPr
}
export interface SandboxSnapshot {
  slot?: string
  at: number
  actor: string
  members: SandboxSnapshotMember[]
}
export interface SandboxActivity {
  at: number
  actor: string
  action: string
  detail?: string
}
export type SandboxState = 'creating' | 'active' | 'expired' | 'failed'
export type SandboxPower = 'awake' | 'asleep' | 'partial' | 'unknown'
export interface Sandbox {
  retainedSlot?: string
  key: string
  title?: string
  slot?: string
  state: SandboxState
  createdAt: number
  lastUsedAt: number
  members: SandboxMember[]
  activity: SandboxActivity[]
  snapshot?: SandboxSnapshot
  expiredAt?: number
  /** Why the last operation failed, cleared when the next one starts. */
  error?: string
}
export type SandboxRibbon = SandboxPower | 'building' | 'failed' | 'expired' | 'expired restorable'
export interface SandboxView extends Sandbox {
  memberUrls: Record<string, string>
  power: SandboxPower
  healthy: boolean
  ribbon: SandboxRibbon
  urls: string[]
  /** The daemon's stable per-ticket link; it wakes or restores on visit. */
  link: string
  /** PR-body block describing what the sandbox shows. */
  markdown: string
  expiresAt: number
  personal?: boolean
  pool: { slot: string; key?: string }[]
  /** Asleep sandbox a restore may evict; present only while the pool is full. */
  evictionCandidate?: string
}
/** The `sandbox` WS event: a changed record, or a tombstone after delete. */
export type SandboxEvent = Sandbox | { key: string; deleted: true }
export interface SandboxControllerStatus {
  holder: string | null
  isLeader: boolean
  lastPollAt: number | null
  lastError: string | null
}
export interface SandboxOperation {
  operationId: string
}
export type SandboxAction = 'wake' | 'sleep' | 'expire' | 'delete'

/** Every UI mutation is attributed to the `ui` actor in the activity feed. */
const UI_ACTOR = 'ui'

async function sandboxRequest<T>(
  path: string,
  instance: string,
  method = 'GET',
  body?: object,
): Promise<T> {
  const response = await fetch(
    path,
    body
      ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : { method },
    instance,
  )
  if (!response.ok) {
    const result = (await response.json().catch(() => null)) as { error?: string } | null
    throw new Error(result?.error ?? `${method} ${path} → ${response.status}`)
  }
  return response.json()
}
const sandboxPath = (key: string) => `/sandboxes/${encodeURIComponent(key)}`

export const fetchSandboxes = (instance: string) =>
  sandboxRequest<SandboxView[]>('/sandboxes', instance)
export const fetchSandbox = (key: string, instance: string) =>
  sandboxRequest<SandboxView>(sandboxPath(key), instance)
export const fetchSandboxController = (instance: string) =>
  sandboxRequest<SandboxControllerStatus>('/sandboxes/controller', instance)
export const createSandbox = (
  input: { key: string; title?: string; members: SandboxMemberInput[]; wake?: boolean },
  instance: string,
) => sandboxRequest<SandboxOperation>('/sandboxes', instance, 'POST', { ...input, actor: UI_ACTOR })
export const updateSandbox = (
  key: string,
  input: { add?: SandboxMemberInput[]; remove?: { repo: string; workload: string }[] },
  instance: string,
) =>
  sandboxRequest<SandboxOperation>(sandboxPath(key), instance, 'PATCH', {
    ...input,
    actor: UI_ACTOR,
  })
/** Rebuild every member, or one repo's, from its checkout's current files. */
export const buildSandbox = (key: string, input: { repo?: string }, instance: string) =>
  sandboxRequest<SandboxOperation>(`${sandboxPath(key)}/build`, instance, 'POST', {
    ...input,
    actor: UI_ACTOR,
  })
/** `evict` lets a restore into a full pool expire the daemon's eviction candidate. */
export const sandboxAction = (
  key: string,
  action: SandboxAction,
  instance: string,
  options: { evict?: boolean } = {},
) =>
  sandboxRequest<SandboxOperation>(
    action === 'delete' ? sandboxPath(key) : `${sandboxPath(key)}/${action}`,
    instance,
    action === 'delete' ? 'DELETE' : 'POST',
    { ...options, actor: UI_ACTOR },
  )

/** One page of a member's container logs. Pass the returned cursor back to
 *  read only what arrived since; omit it to start from the tail. */
export interface SandboxLogPage {
  lines: string[]
  cursor: string
  resync?: boolean
}
export const fetchSandboxLogs = (
  key: string,
  member: { repo: string; workload: string },
  instance: string,
  cursor?: string,
  tail = 200,
) => {
  const params = new URLSearchParams({
    sandbox: key,
    workload: member.workload,
    source: 'container',
  })
  if (cursor) params.set('cursor', cursor)
  else params.set('tail', String(tail))
  return sandboxRequest<SandboxLogPage>(
    `/repos/${encodeURIComponent(member.repo)}/logs/query?${params}`,
    instance,
  )
}
