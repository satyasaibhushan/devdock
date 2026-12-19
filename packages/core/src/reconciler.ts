// reconciler — state comes from the cluster, never from memory (spec §6).
// Queries kubectl for pod + deployment reality, checks the tmux session,
// derives status.
import { type RunResult, run } from './exec.js'
import { parseIngressUrls } from './ingressUrl.js'
import { lifecycleActions } from './lifecycle.js'
import { replicaIngressHostPrefix } from './replicas.js'
import type {
  DeploymentInfo,
  PodInfo,
  Repo,
  RepoState,
  RepoStatus,
  WorkloadState,
} from './types.js'
import { assembleState } from './workloads.js'

type Runner = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number },
) => Promise<RunResult>

/** Cap on one cluster read. A hung API server (VPN down, cluster gone) must
 *  fail the read, not leave kubectl processes piling up behind every tick. */
export const CLUSTER_READ_TIMEOUT_MS = 15_000

/** Derive a repo's lifecycle status from observed pods + session (spec §6 table). */
export function deriveStatus(
  pods: PodInfo[],
  hasSession: boolean,
  hasDeployment = false,
  sessionDead = false,
  opts: { deployedWhenRunning?: boolean } = {},
): RepoStatus {
  // A managed dev session whose process exited (pane held open by
  // remain-on-exit) is a crash to surface — not a silent demotion to
  // RUNNING_EXTERNAL just because `devspace dev` is no longer running.
  if (sessionDead) return 'CRASHED'

  const crashed = pods.some((p) => p.crashing || p.phase === 'Failed')
  if (crashed) return 'CRASHED'

  const anyReady = pods.some((p) => p.ready)
  const hasDevspacePod = pods.some((p) => p.name.includes('-devspace'))
  if (opts.deployedWhenRunning && hasDeployment && !hasSession && !hasDevspacePod) {
    return 'DEPLOYED'
  }
  if (anyReady) return hasSession ? 'RUNNING_MANAGED' : 'RUNNING_EXTERNAL'

  // An accepted deployment can still be pending. Without a dev session it
  // must remain startable and purgeable instead of appearing busy forever.
  if (pods.length > 0) return hasDeployment && !hasSession ? 'DEPLOYED' : 'BUILDING'

  // No pods. A live session means devspace dev is mid-build/deploy.
  if (hasSession) return 'BUILDING'

  // No pods, no session — but deployment objects in the cluster mean the repo
  // was deployed and is merely scaled down, not absent.
  return hasDeployment ? 'DEPLOYED' : 'STOPPED'
}

/** Name-prefix attribution shared by pods and deployments: devspace names both
 *  `<project>-...` / `<project>-devspace-...`. An empty/whitespace name matches
 *  nothing (can't attribute). Longest known name wins: an item claimed by a
 *  longer sibling name (e.g. replica `svc-r1` under parent `svc`) is not also
 *  attributed to the shorter prefix. */
function matchByName<T extends { name: string }>(
  items: T[],
  name: string,
  knownNames: string[] = [],
): T[] {
  const n = name.trim()
  if (!n) return []
  const shadows = knownNames.filter((o) => o !== n && o.startsWith(`${n}-`))
  return items.filter(
    (i) =>
      (i.name === n || i.name.startsWith(`${n}-`)) &&
      !shadows.some((s) => i.name === s || i.name.startsWith(`${s}-`)),
  )
}

/** Keep only pods that belong to this repo by devspace's naming convention.
 *  Without this, an unscoped namespace query attributes every pod (e.g. a
 *  crashed `registry`) to every repo. */
export function matchPods(pods: PodInfo[], name: string, knownNames: string[] = []): PodInfo[] {
  return matchByName(pods, name, knownNames)
}

/** Keep only deployment objects that belong to this repo, same convention. */
export function matchDeployments(
  deployments: DeploymentInfo[],
  name: string,
  knownNames: string[] = [],
): DeploymentInfo[] {
  return matchByName(deployments, name, knownNames)
}

/** Parse `kubectl get pods -o json` into PodInfo[]. Defensive against junk. */
export function parsePods(json: string): PodInfo[] {
  let doc: unknown
  try {
    doc = JSON.parse(json)
  } catch {
    return []
  }
  const items = (doc as { items?: unknown })?.items
  if (!Array.isArray(items)) return []

  const pods: PodInfo[] = []
  for (const item of items) {
    const meta = (item as { metadata?: { name?: string; deletionTimestamp?: string | null } })
      .metadata
    // Lost nodes can retain ready container statuses after eviction begins.
    if (meta?.deletionTimestamp != null) continue
    const status = (item as { status?: Record<string, unknown> }).status ?? {}
    type ContainerStatus = {
      ready?: boolean
      name: string
      imageID?: string
      restartCount?: number
      state?: {
        waiting?: { reason?: string }
        terminated?: { exitCode?: number; reason?: string }
      }
      lastState?: { terminated?: { exitCode?: number; reason?: string } }
    }
    const containers = (status.containerStatuses as ContainerStatus[] | undefined) ?? []
    const initContainers = (status.initContainerStatuses as ContainerStatus[] | undefined) ?? []
    const crashing = [...containers, ...initContainers].find(
      (c) =>
        !c.ready &&
        ([
          'CrashLoopBackOff',
          'RunContainerError',
          'CreateContainerError',
          'ImagePullBackOff',
          'ErrImagePull',
          'CreateContainerConfigError',
        ].includes(c.state?.waiting?.reason ?? '') ||
          (typeof c.state?.terminated?.exitCode === 'number' && c.state.terminated.exitCode !== 0)),
    )
    const termination = crashing?.state?.terminated ?? crashing?.lastState?.terminated
    const failureReason = [
      crashing?.state?.waiting?.reason,
      termination?.reason,
      typeof termination?.exitCode === 'number' ? `exit ${termination.exitCode}` : undefined,
    ]
      .filter(Boolean)
      .join(': ')
    const restartCount = containers.reduce((sum, c) => sum + (c.restartCount ?? 0), 0)
    const ready = containers.length > 0 && containers.every((c) => c.ready === true)
    const spec = (item as { spec?: { nodeName?: string } }).spec
    const scheduled = spec?.nodeName !== undefined ? !!spec.nodeName : undefined
    const imagePulled =
      containers.length > 0 &&
      containers.every((c) => typeof c.imageID === 'string' && c.imageID.length > 0)
    pods.push({
      ...(scheduled !== undefined ? { scheduled } : {}),
      ...(spec?.nodeName ? { node: spec.nodeName } : {}),
      ...(imagePulled ? { imagePulled: true } : {}),
      name: meta?.name ?? '<unknown>',
      phase: typeof status.phase === 'string' ? status.phase : 'Unknown',
      ready,
      restartCount,
      logContainer:
        (meta as { annotations?: Record<string, string> } | undefined)?.annotations?.[
          'kubectl.kubernetes.io/default-container'
        ] ?? containers[0]?.name,
      containers: [
        ...containers.map((c) => ({ ...c, init: false })),
        ...initContainers.map((c) => ({ ...c, init: true })),
      ].map((c) => ({
        name: c.name,
        restartCount: c.restartCount ?? 0,
        ready: c.ready === true,
        init: c.init,
      })),
      ...(crashing ? { crashing: true } : {}),
      ...(failureReason ? { failureReason } : {}),
    })
  }
  return pods
}

/** Parse `kubectl get deployments -o json` into DeploymentInfo[]. Defensive against junk. */
export function parseDeployments(json: string): DeploymentInfo[] {
  let doc: unknown
  try {
    doc = JSON.parse(json)
  } catch {
    return []
  }
  const items = (doc as { items?: unknown })?.items
  if (!Array.isArray(items)) return []

  const out: DeploymentInfo[] = []
  for (const item of items) {
    const meta = (item as { metadata?: { name?: string } }).metadata
    const spec = (item as { spec?: { replicas?: unknown } }).spec
    const status = (item as { status?: { readyReplicas?: unknown } }).status
    out.push({
      name: meta?.name ?? '<unknown>',
      replicas: typeof spec?.replicas === 'number' ? spec.replicas : 0,
      readyReplicas: typeof status?.readyReplicas === 'number' ? status.readyReplicas : 0,
    })
  }
  return out
}

/** One reconcile pass's worth of kubectl list results, keyed by query shape.
 *  Repos sharing a namespace share the answer — a 47-repo pass costs one
 *  `get pods`, `get deployments`, and `get ingress` per namespace.
 *  Make a fresh cache per pass; a single-repo reconcile after a verb uses its
 *  own so it never sees pre-verb data. `null` records a query that FAILED —
 *  "couldn't ask" is cached too (don't re-ask a broken kubectl 47 times) but
 *  stays distinguishable from a genuine empty result. */
export interface ClusterCache {
  pods: Map<string, PodInfo[] | null>
  deployments: Map<string, DeploymentInfo[] | null>
  ingresses: Map<string, Map<string, string>>
  /** Set once a read times out: the cluster isn't answering, so every further
   *  read this pass fails fast instead of waiting out its own timeout. */
  unreachable?: boolean
  /** Every name that can claim pods/deployments this pass (repo, member, and
   *  workload-scoped names) — lets attribution give the longest name priority. */
  knownNames?: string[]
}

export function newClusterCache(): ClusterCache {
  return { pods: new Map(), deployments: new Map(), ingresses: new Map() }
}

export class Reconciler {
  constructor(private readonly runner: Runner = run) {}

  /** `undefined` = the read failed or was skipped because the cluster already
   *  timed out this pass. */
  private async read(args: string[], cache: ClusterCache): Promise<RunResult | undefined> {
    if (cache.unreachable) return undefined
    const r = await this.runner('kubectl', args, { timeoutMs: CLUSTER_READ_TIMEOUT_MS }).catch(
      () => undefined,
    )
    if (r?.timedOut) cache.unreachable = true
    return r
  }

  /** Reconcile one repo against the cluster + its tmux session. A single-workload
   *  view; multi-workload repos reconcile each workload's scoped clone and
   *  assemble the parts themselves (see Service.reconcileOne). */
  async reconcile(
    repo: Repo,
    hasSession: boolean,
    cache: ClusterCache = newClusterCache(),
  ): Promise<RepoState> {
    const ws = await this.reconcileWorkload(repo, hasSession, cache, repo.defaultWorkload ?? '')
    return assembleState(repo, [ws], nowMs())
  }

  /** Reconcile a single (already workload-scoped) repo into one WorkloadState.
   *  `repo.name` carries the workload suffix for a scoped clone, so the same
   *  name-prefix matching isolates that workload's pods and deployments. */
  async reconcileWorkload(
    repo: Repo,
    hasSession: boolean,
    cache: ClusterCache,
    type: string,
    sessionDead = false,
  ): Promise<WorkloadState> {
    const rawPods = await this.fetchPods(repo, cache)
    const rawDeployments = await this.fetchDeployments(repo, cache)
    const pods = rawPods ?? []
    const deployments = matchDeployments(rawDeployments ?? [], repo.name, cache.knownNames)
    const ingresses = await this.fetchIngresses(repo, cache)
    // Replica aliases use a rewrite regex; their public entry point is /<id>/.
    const aliasUrl = repo.parentId
      ? ingresses.get(`${repo.id}-alias`)?.replace(`/${repo.id}(/|$)(.*)`, `/${repo.id}/`)
      : undefined
    // Prefix matching can attribute a sandbox's `<name>-sb1-…` deployment to this
    // repo, so the ingress named exactly after the repo wins.
    const chartUrl =
      ingresses.get(repo.name) ??
      deployments.map((d) => ingresses.get(d.name.replace(/-devspace$/, ''))).find(Boolean)
    const url =
      aliasUrl ??
      (repo.parentId && chartUrl?.startsWith(`https://${replicaIngressHostPrefix(repo.id)}`)
        ? undefined
        : chartUrl)
    const ws: WorkloadState = {
      type,
      ...(url ? { url } : {}),
      // A deploy-only Helm pod (no session, no DevSpace pod) is DEPLOYED for
      // backends too; reporting it as external made `start` unavailable after
      // `build`, so purge → deploy → dev could only run as one restart.
      status: deriveStatus(pods, hasSession, deployments.length > 0, sessionDead, {
        deployedWhenRunning: true,
      }),
      pods,
      deployments,
      hasSession,
      ...(sessionDead ? { sessionDead: true } : {}),
      actions: [],
    }
    ws.actions = lifecycleActions(ws.status)
    // A failed query means the cluster view is unknown, not empty — flag it so
    // the service can hold the last known status and skip retire decisions.
    if (rawPods === null || rawDeployments === null) ws.unreachable = true
    return ws
  }

  private async fetchIngresses(repo: Repo, cache: ClusterCache): Promise<Map<string, string>> {
    const key = repo.namespace ?? ''
    let ingresses = cache.ingresses.get(key)
    if (ingresses === undefined) {
      const args = ['get', 'ingress', '-o', 'json']
      if (repo.namespace) args.push('-n', repo.namespace)
      const r = await this.read(args, cache)
      // Links are optional; a failed read must not affect lifecycle decisions.
      ingresses = !r || r.code !== 0 ? new Map() : parseIngressUrls(r.stdout)
      cache.ingresses.set(key, ingresses)
    }
    return ingresses
  }

  /** `null` = the query failed (cluster unreachable / bad credentials), which
   *  is NOT the same as an empty pod list. */
  private async fetchPods(repo: Repo, cache: ClusterCache): Promise<PodInfo[] | null> {
    const key = `${repo.namespace ?? ''}|${repo.selector ?? ''}`
    let pods = cache.pods.get(key)
    if (pods === undefined) {
      const args = ['get', 'pods', '-o', 'json']
      if (repo.namespace) args.push('-n', repo.namespace)
      if (repo.selector) args.push('-l', repo.selector)
      const r = await this.read(args, cache)
      pods = !r || r.code !== 0 ? null : parsePods(r.stdout)
      cache.pods.set(key, pods)
    }
    if (pods === null) return null
    // Attribute pods to this repo by name (devspace names pods after the
    // project) unless an explicit label selector already scoped the query.
    return repo.selector ? pods : matchPods(pods, repo.name, cache.knownNames)
  }

  /** Namespace-wide deployment objects; the caller attributes by name. No label
   *  selector here — deployments follow the same naming convention as pods.
   *  `null` = the query failed, distinguishable from "no deployments". */
  private async fetchDeployments(
    repo: Repo,
    cache: ClusterCache,
  ): Promise<DeploymentInfo[] | null> {
    const key = repo.namespace ?? ''
    let deployments = cache.deployments.get(key)
    if (deployments === undefined) {
      const args = ['get', 'deployments', '-o', 'json']
      if (repo.namespace) args.push('-n', repo.namespace)
      const r = await this.read(args, cache)
      deployments = !r || r.code !== 0 ? null : parseDeployments(r.stdout)
      cache.deployments.set(key, deployments)
    }
    return deployments
  }
}

function nowMs(): number {
  return Date.now()
}
