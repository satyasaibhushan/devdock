// replicas — pure helpers for ephemeral branch-pinned parallel deployments.
// A replica is a git worktree of the parent repo with generated devspace
// configs (renamed workloads, own URL path, pinned image tag) so it deploys
// beside the parent in the same namespace without touching tracked files.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isMap, isScalar, parseDocument } from 'yaml'

/** Keep replica worktrees beside the parent checkout, not inside it. A nested
 * worktree falls under the parent's DevSpace sync root and recursively syncs
 * its own `.agents/replicas` directory. The hidden sibling preserves relative
 * paths to neighboring repositories such as `../ui-support`. */
export function replicaCheckoutPath(parentPath: string, replicaId: string): string {
  return join(dirname(parentPath), `.devdock-${replicaId}`)
}

/** Populate the new checkout's env without replacing a branch-provided file. */
export function copyReplicaEnv(parentPath: string, replicaPath: string): void {
  const target = join(replicaPath, '.env')
  if (existsSync(target)) return
  let env: Buffer
  try {
    env = readFileSync(join(parentPath, '.env'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  try {
    writeFileSync(target, env, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/** Smallest free `<parentId>-rN`. `isTaken` must answer for every claimant —
 *  registered repos, stored records, and leftover worktree dirs on disk — so
 *  an orphan from a crashed create can never be re-allocated. */
export function nextReplicaId(parentId: string, isTaken: (id: string) => boolean): string {
  for (let n = 1; ; n++) {
    const id = `${parentId}-r${n}`
    if (!isTaken(id)) return id
  }
}

export const CACHE_SEED_VAR = 'DEVDOCK_CACHE_SEED'
export const REPLICA_INGRESS_VAR = 'DEVDOCK_REPLICA_INGRESS'

export function replicaIngressHostPrefix(id: string): string {
  return `${id}.devdock.`
}

/** A replica's copy of one parent config: same document (comments and anchors
 *  preserved) with the project renamed — `<replicaId>-<type>` for a member
 *  config, plain `<replicaId>` for a single root config (the deployment/
 *  service/helm names and the `svc:` label all flow from `name:`) — and its
 *  own URL path. When `imageTag` is given it is pinned so the replica shares
 *  an existing image (the dev pipeline never builds; an unpinned tag would
 *  ImagePullBackOff); when it references the parent's tag the replica reuses
 *  the parent's image with branch code synced in, and an own-image replica
 *  pins a tag derived from its own name and builds it via deploy first. */
export function generateReplicaConfig(
  parentYaml: string,
  opts: {
    replicaId: string
    workloadType?: string
    imageTag?: string
    cacheSeed?: string
    preserveIngressPath?: boolean
    useGuidelinesEnv?: boolean
  },
): string {
  const doc = parseDocument(parentYaml)
  const parentName = doc.get('name')
  const replicaName = opts.workloadType ? `${opts.replicaId}-${opts.workloadType}` : opts.replicaId
  doc.setIn(['name'], replicaName)
  if (typeof parentName === 'string') {
    const path = ['vars', 'ENVS_S3_KEY']
    const key = doc.getIn(path)
    const setting = isMap(key) && key.has('value') ? 'value' : 'default'
    const defaultKey = isMap(key) ? key.get(setting) : key
    if (typeof defaultKey === 'string') {
      doc.setIn(
        isMap(key) ? [...path, setting] : path,
        defaultKey.replaceAll('${DEVSPACE_NAME}', parentName),
      )
    } else if (key === undefined && opts.useGuidelinesEnv) {
      doc.setIn(path, `\${TEAM_NAME}/uat-us/${parentName}/.env`)
    }
  }
  if (opts.preserveIngressPath) {
    // The shared service chart also sets VMOCK_OPS_APP_NAME from this path.
    // Freeze the checkout's project name inside the path, leaving other vars
    // for DevSpace to resolve under the selected workload and namespace.
    const path = doc.getIn(['vars', 'INGRESS_PATH'], true)
    const freezeName = (value: string) =>
      value.replaceAll('${DEVSPACE_NAME}', String(parentName ?? opts.replicaId))
    if (isMap(path)) {
      const fallback = path.get('default')
      if (typeof fallback === 'string') path.set('default', freezeName(fallback))
    } else {
      const configured = isScalar(path) ? path.value : undefined
      const value = typeof configured === 'string' ? configured : '${DEVSPACE_NAME}'
      doc.setIn(['vars', 'INGRESS_PATH'], freezeName(value))
    }
    doc.setIn(['vars', REPLICA_INGRESS_VAR], opts.replicaId)
  } else {
    doc.setIn(['vars', 'INGRESS_PATH'], opts.replicaId)
  }
  if (opts.imageTag !== undefined) doc.setIn(['vars', 'IMAGE_TAG'], opts.imageTag)
  // An own-image replica's first build seeds its layer cache from the parent's
  // (read by devdock's tuned overlay; an unused plain var otherwise).
  if (opts.cacheSeed !== undefined) doc.setIn(['vars', CACHE_SEED_VAR], opts.cacheSeed)

  // Some repositories interpolate WORKLOAD_NAME in their dev selector, while
  // older UI configs hardcode the project name. Retarget exact hardcoded
  // references so the replica cannot attach to and sync over the primary pod.
  const dev = doc.get('dev', true)
  if (typeof parentName === 'string' && isMap(dev)) {
    for (const targetPair of dev.items) {
      const target = targetPair.value
      if (!isMap(target)) continue
      if (target.get('container') === parentName) target.set('container', replicaName)
      const selector = target.get('labelSelector', true)
      if (!isMap(selector)) continue
      for (const labelPair of selector.items) {
        if (isScalar(labelPair.value) && labelPair.value.value === parentName) {
          labelPair.value.value = replicaName
        }
      }
    }
  }
  return doc.toString()
}

/** Why a replica's effective DevSpace config (`devspace print` output: imports
 *  merged, profiles applied, vars resolved) could reach workloads it does not
 *  own; empty when isolated. `devspace dev` replaces and syncs into whatever
 *  its dev selector matches, so a selector resolving to the parent's labels
 *  attaches to the parent's dev pod and two bidirectional syncs fight over one
 *  /app. Fails closed: anything not provably replica-owned is a problem. */
export function inspectReplicaConfig(
  effectiveYaml: string,
  replicaId: string,
): { problems: string[]; releases: string[] } {
  // Login shells may print noise before the config; it starts at `version:`.
  const start = effectiveYaml.search(/^version:/m)
  let config: unknown
  try {
    config = parseDocument(start > 0 ? effectiveYaml.slice(start) : effectiveYaml).toJS()
  } catch {
    config = undefined
  }
  if (!isRecord(config)) {
    return { problems: ['effective DevSpace config could not be read'], releases: [] }
  }

  const ownsLabel = (value: unknown) =>
    typeof value === 'string' && (value === replicaId || value.startsWith(`${replicaId}-`))
  // Image refs embed the name inside a tag (`repo:<ns>-<replicaId>-api`).
  const ownedImage = new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(replicaId)}($|-)`)
  const problems: string[] = []
  const releases: string[] = []
  for (const [name, target] of Object.entries(isRecord(config.dev) ? config.dev : {})) {
    if (!isRecord(target)) continue
    const labels = isRecord(target.labelSelector) ? target.labelSelector : undefined
    const image = target.imageSelector
    if (!labels && image === undefined) {
      problems.push(`dev.${name} has no labelSelector or imageSelector`)
      continue
    }
    // Labels are ANDed, so one replica-owned label confines the match.
    if (labels && !Object.values(labels).some(ownsLabel)) {
      const shown = Object.entries(labels)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(', ')
      problems.push(`dev.${name}.labelSelector {${shown}} matches pods the replica does not own`)
    }
    if (image !== undefined && !(typeof image === 'string' && ownedImage.test(image))) {
      problems.push(`dev.${name}.imageSelector ${String(image)} can match the parent's pods`)
    }
  }
  for (const [name, deployment] of Object.entries(
    isRecord(config.deployments) ? config.deployments : {},
  )) {
    if (!isRecord(deployment) || !isRecord(deployment.helm)) continue
    // DevSpace defaults the release name to the deployment key.
    const release = deployment.helm.releaseName ?? name
    if (typeof release === 'string' && ownsLabel(release)) releases.push(release)
    else problems.push(`deployments.${name} helm release ${String(release)} is not the replica's`)
  }
  return { problems, releases }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The URL path segment a config's chart-created ingress serves it under:
 *  `vars.INGRESS_PATH` (plain or `{ default: … }` form), else the project
 *  name. */
export function ingressPathOf(configYaml: string): string {
  let js: { name?: unknown; vars?: Record<string, unknown> } | undefined
  try {
    js = parseDocument(configYaml).toJS() as typeof js
  } catch {
    return ''
  }
  const raw = js?.vars?.INGRESS_PATH
  const path = typeof raw === 'string' ? raw : (raw as { default?: unknown } | undefined)?.default
  // A value with unresolved interpolation (e.g. `${DEVSPACE_NAME}`) can't be
  // used verbatim; fall back to the project name it resolves to in practice.
  const name = typeof js?.name === 'string' ? js.name : ''
  const resolved = typeof path === 'string' ? path.trim().replaceAll('${DEVSPACE_NAME}', name) : ''
  return resolved && !resolved.includes('${') ? resolved : name
}

/** Alias Ingress giving a replica its own URL path on the shared hostname.
 *  The app's routes carry the parent's hardcoded path prefix regardless of the
 *  rename, so nginx rewrites `/<id>/…` to `/<parent path>/…` before proxying
 *  to the replica's service (validated live). */
export function aliasIngressManifest(opts: {
  replicaId: string
  namespace: string
  host: string
  parentIngressPath: string
  serviceName: string
}): string {
  return `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: ${opts.replicaId}-alias
  namespace: ${opts.namespace}
  annotations:
    nginx.ingress.kubernetes.io/use-regex: "true"
    nginx.ingress.kubernetes.io/rewrite-target: /${opts.parentIngressPath}/$2
spec:
  ingressClassName: nginx
  rules:
    - host: ${opts.host}
      http:
        paths:
          - path: /${opts.replicaId}(/|$)(.*)
            pathType: ImplementationSpecific
            backend:
              service:
                name: ${opts.serviceName}
                port:
                  number: 80
`
}
