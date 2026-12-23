// devdock MCP tools (spec §3, §14). Read tools are always exposed; write tools
// (verbs, exec, namespace/auth mutation, terminals) only when the server runs
// with rw scope — this is the "ro/rw via token scope" gate. Each tool is a
// thin call into the daemon client.
import { StringDecoder } from 'node:string_decoder'
import type {
  LogSource,
  PHP_TEST_PROFILES,
  RepoState,
  TestOutputStream,
  WorkflowAction,
} from '@devdock/core'
import { z } from 'zod'
import type { DaemonClient, MoveFollowUp, RepoVerb, VerbResult } from './client.js'
import { sandboxTools } from './sandboxTools.js'

// Keep @devdock/mcp runtime-free of @devdock/core so standalone pnpm deploy
// bundles do not need the core package at runtime.
export const MCP_PHP_TEST_PROFILES = [
  'php-7.1',
  'php-8.1',
  'php-8.5',
] as const satisfies typeof PHP_TEST_PROFILES

export type Scope = 'ro' | 'rw'

export interface ToolDef {
  name: string
  description: string
  scope: Scope
  inputSchema: z.ZodRawShape
  handler: (args: Record<string, unknown>) => Promise<string>
}

const repoArg = { repo: z.string().describe('repo id (its directory name)') }
const workloadArg = {
  workload: z
    .string()
    .optional()
    .describe('workload type (api/cron/worker) for multi-workload repos; omit for the default'),
}
const moveArgs = {
  ...repoArg,
  ...workloadArg,
  to: z.string().describe('target instance UUID, from devdock_instances'),
}
const tidArg = { terminal: z.string().describe('terminal id (from devdock_term_open)') }

function verbText(verb: string, repo: string, r: VerbResult): string {
  return r.ok ? `${verb} ${repo}: ok` : `${verb} ${repo}: exit ${r.code}\n${r.stderr}`.trim()
}

/** One line per repo; multi-workload repos get an indented per-workload breakdown. */
export function renderList(states: RepoState[]): string {
  return states
    .flatMap((s) => {
      const head = `${s.repo.id}\t${s.status}\t${s.pods.length} pod(s)`
      if (s.workloads.length <= 1 && !s.workloads[0]?.type) return [head]
      return [
        head,
        ...s.workloads.map((w) => `  - ${w.type}: ${w.status} (${w.pods.length} pod(s))`),
      ]
    })
    .join('\n')
}

const VERBS: Array<{ verb: RepoVerb; description: string }> = [
  { verb: 'start', description: 'Start dev mode for a workload (devspace dev in a tmux session).' },
  {
    verb: 'build',
    description: 'Deploy a stopped workload without entering dev mode.',
  },
  {
    verb: 'build-start',
    description: 'Deploy a stopped workload, then start its dev session.',
  },
  { verb: 'destroy', description: 'Purge a deployed workload and stop its dev session.' },
  {
    verb: 'restart',
    description:
      'Recycle a workload from any state without purging: drop the dev session, redeploy, then start dev.',
  },
  {
    verb: 'adopt',
    description:
      'Take over an externally-run dev session: release its holder, reconnect the dev pod here.',
  },
  {
    verb: 'clear',
    description: 'Reset a crashed dev pod without purge or rebuild (image stays as deployed).',
  },
]

function incompleteUtf8Bytes(bytes: Buffer): number {
  for (let i = bytes.length - 1; i >= Math.max(0, bytes.length - 3); i--) {
    if (((bytes[i] ?? 0) & 0xc0) !== 0x80) return bytes.length - i
  }
  return 0
}

/** All tool definitions, regardless of scope. */
export function allTools(client: DaemonClient): ToolDef[] {
  return [
    ...sandboxTools(client),
    {
      name: 'devdock_operation_start',
      scope: 'rw',
      description:
        'Start durable background work and return its operation ID immediately. Repeated active requests reuse the operation. Poll devdock_operation_status. verify deploys if stopped, starts dev if needed, waits for readiness, then checks the machine-configured URL. Never replay interrupted work automatically.',
      inputSchema: {
        ...repoArg,
        ...workloadArg,
        action: z.enum(['build', 'build_start', 'start', 'restart', 'destroy', 'verify']),
      },
      handler: async (a) => {
        if (!client.beginOperation) throw new Error('Daemon client does not support operations')
        return JSON.stringify(
          await client.beginOperation(
            a.repo as string,
            a.action as WorkflowAction,
            a.workload as string | undefined,
          ),
        )
      },
    },
    {
      name: 'devdock_operation_status',
      scope: 'ro',
      description:
        'Read a durable operation, its stage, prerequisite results and activity log. No deployment is started.',
      inputSchema: { operation: z.string() },
      handler: async (a) => {
        if (!client.operation) throw new Error('Operations unsupported')
        return JSON.stringify(await client.operation(a.operation as string))
      },
    },
    {
      name: 'devdock_operations',
      scope: 'ro',
      description:
        'List active and recent operations on this instance; recover IDs after an agent disconnect.',
      inputSchema: { repo: z.string().optional() },
      handler: async (a) => {
        if (!client.operations) throw new Error('Operations unsupported')
        return JSON.stringify(await client.operations(a.repo as string | undefined))
      },
    },
    {
      name: 'devdock_prerequisites',
      scope: 'rw',
      description:
        'Run only the prerequisite commands configured locally by this machine owner. Commands and their output are not exposed; returns passed, failed or unknown. Includes the running daemon build and any warning about drift from main.',
      inputSchema: {
        ...repoArg,
        ...workloadArg,
        action: z.enum(['build', 'build_start', 'start', 'restart', 'destroy', 'verify']),
      },
      handler: async (a) => {
        if (!client.prerequisites) throw new Error('Prerequisites unsupported')
        return JSON.stringify(
          await client.prerequisites(
            a.repo as string,
            a.action as WorkflowAction,
            a.workload as string | undefined,
          ),
        )
      },
    },
    {
      name: 'devdock_checkout',
      scope: 'ro',
      description:
        'Read machine, checkout path, branch, commit and dirty status. Checkout metadata is not proof of pod sync.',
      inputSchema: { ...repoArg, ...workloadArg },
      handler: async (a) => {
        if (!client.checkout) throw new Error('Checkout metadata unsupported')
        return JSON.stringify(
          await client.checkout(a.repo as string, a.workload as string | undefined),
        )
      },
    },
    {
      name: 'devdock_list',
      description:
        'List all known repos with their reconciled status, including per-workload breakdowns.',
      scope: 'ro',
      inputSchema: {},
      handler: async () => {
        const states = await client.list()
        return states.length ? renderList(states) : 'No repos found.'
      },
    },
    {
      name: 'devdock_status',
      description:
        'Get repo and workload status, replica Service routes and their owners, pod diagnostics when unhealthy, and the running daemon build.',
      scope: 'ro',
      inputSchema: repoArg,
      handler: async (a) => JSON.stringify(await client.status(a.repo as string), null, 2),
    },
    {
      name: 'devdock_test_result',
      description:
        'Read an isolated test run and exit code. Select stdout or stderr to read an output page, and use nextOffset to continue.',
      scope: 'ro',
      inputSchema: {
        run: z.string().uuid(),
        stream: z.enum(['stdout', 'stderr']).optional(),
        offset: z.number().int().nonnegative().optional(),
      },
      handler: async (a) => {
        const id = a.run as string
        const status = await client.testStatus(id)
        if (a.stream === undefined) return JSON.stringify(status, null, 2)
        const page = await client.testOutput(
          id,
          a.stream as TestOutputStream,
          a.offset as number | undefined,
        )
        const bytes = Buffer.from(page.data, 'base64')
        const decoder = new StringDecoder('utf8')
        const output = page.eof ? decoder.end(bytes) : decoder.write(bytes)
        // Request any unfinished UTF-8 code point again with the next page.
        const tail = decoder.end()
        const nextOffset = page.nextOffset - (tail ? incompleteUtf8Bytes(bytes) : 0)
        return JSON.stringify({ ...status, output, nextOffset, eof: page.eof }, null, 2)
      },
    },
    {
      name: 'devdock_logs',
      description:
        "Read a workload's logs by source with cursor-based resume. source=application is the app's real stdout (the devspace dev pane); container is kubectl logs; devdock is devdock's own verb activity; auto (default) prefers application. Pass the returned cursor back to get only NEW lines since the last read.",
      scope: 'ro',
      inputSchema: {
        ...repoArg,
        ...workloadArg,
        sandbox: z.string().optional(),
        source: z.enum(['auto', 'application', 'container', 'devdock']).optional(),
        cursor: z.string().optional().describe('cursor from a previous devdock_logs/devdock_wait'),
        tail: z.number().int().positive().max(2000).optional(),
        contains: z.string().optional().describe('only lines containing this substring'),
      },
      handler: async (a) => {
        const r = await client.queryLogs(a.repo as string, {
          workload: a.workload as string | undefined,
          ...(a.sandbox !== undefined ? { sandbox: a.sandbox as string } : {}),
          source: a.source as LogSource | undefined,
          cursor: a.cursor as string | undefined,
          tail: a.tail as number | undefined,
          contains: a.contains as string | undefined,
        })
        const flags = [
          r.resync ? 'resync=true (cursor was stale; restarted from the tail)' : '',
          r.dropped ? 'dropped=true (some lines were lost before this read)' : '',
        ].filter(Boolean)
        const head = `[source=${r.source}${r.pod ? ` pod=${r.pod}` : ''} nextCursor=${r.cursor}${
          flags.length ? ` ${flags.join(' ')}` : ''
        }]`
        return r.lines.length ? `${head}\n${r.lines.join('\n')}` : `${head}\n(no new lines)`
      },
    },
    {
      name: 'devdock_wait',
      description:
        'Wait for readiness instead of running sleep: ready=pod Ready, http={path,status}=HTTP status on the workload ingress path (default 200), contains=new log marker, or status=workload status. Conditions are ORed. Returns immediately if an operation failed or the target needs a lifecycle action. Pass operationId to follow a specific operation. Log watching starts now unless a cursor is given. Readiness probes share timeoutMs. Unhealthy workloads include pod diagnostics when available.',
      scope: 'ro',
      inputSchema: {
        ...repoArg,
        ...workloadArg,
        operationId: z.string().optional().describe('durable operation this wait depends on'),
        http: z
          .object({
            path: z
              .string()
              .startsWith('/')
              .describe('path appended to the workload ingress prefix'),
            status: z.number().int().min(100).max(599).optional(),
          })
          .optional(),
        contains: z.string().optional().describe('log substring to wait for'),
        source: z.enum(['auto', 'application', 'container', 'devdock']).optional(),
        cursor: z.string().optional().describe('watch from this cursor instead of from now'),
        status: z
          .enum([
            'STOPPED',
            'DEPLOYED',
            'RUNNING_MANAGED',
            'RUNNING_EXTERNAL',
            'BUILDING',
            'RESTARTING',
            'CRASHED',
            'stopped',
            'deployed',
            'running_managed',
            'running_external',
            'building',
            'restarting',
            'crashed',
          ])
          .optional()
          .describe('workload status to wait for'),
        ready: z.boolean().optional().describe('wait for a ready pod'),
        timeoutMs: z.number().int().positive().max(120_000).optional(),
      },
      handler: async (a) => {
        const r = await client.wait(a.repo as string, {
          operationId: a.operationId as string | undefined,
          http: a.http as { path: string; status?: number } | undefined,
          workload: a.workload as string | undefined,
          contains: a.contains as string | undefined,
          source: a.source as LogSource | undefined,
          cursor: a.cursor as string | undefined,
          status: a.status as string | undefined,
          ready: a.ready as boolean | undefined,
          timeoutMs: a.timeoutMs as number | undefined,
        })
        const tail = `${r.status ? ` status=${r.status}` : ''} elapsedMs=${r.elapsedMs}${
          r.cursor ? ` nextCursor=${r.cursor}` : ''
        }${r.diagnostics ? `\n${JSON.stringify(r.diagnostics, null, 2)}` : ''}`
        if (r.matched) {
          return `matched: ${r.reason}${r.line ? ` — ${r.line}` : ''}${tail}`
        }
        if (r.reason === 'timeout')
          return `timeout: condition not met within the window${r.error ? `: ${r.error}` : ''}${tail}`
        return `${r.reason}:${r.operationId ? ` operation=${r.operationId}` : ''} ${r.error ?? 'condition cannot be reached'}${tail}`
      },
    },
    {
      name: 'devdock_branch_list',
      description:
        "List a repo's local branches, most recently committed first — the choices for devdock_replica_create.",
      scope: 'ro',
      inputSchema: repoArg,
      handler: async (a) => {
        const branches = await client.branches(a.repo as string)
        if (!branches.length) return 'No local branches.'
        return branches
          .map((b) => `${b.name}\t${new Date(b.lastCommitAt).toISOString().slice(0, 10)}`)
          .join('\n')
      },
    },
    {
      name: 'devdock_replica_list',
      description:
        'List replicas (ephemeral branch-pinned parallel deployments): id, parent repo, branch, age, URL path, and Service route owner. Replicas older than 2 days are garbage-collected automatically.',
      scope: 'ro',
      inputSchema: {},
      handler: async () => {
        const replicas = await client.replicaList()
        if (!replicas.length) return 'No replicas.'
        return replicas
          .map((r) => {
            const ageH = Math.floor((Date.now() - r.createdAt) / 3_600_000)
            const age = ageH >= 24 ? `${Math.floor(ageH / 24)}d${ageH % 24}h` : `${ageH}h`
            return `${r.id}\tparent=${r.parentId}\tbranch=${r.branch}\tage=${age}\turl=/${r.id}/${
              r.ingressApplied ? '' : ' (url pending — appears once pods run)'
            }${r.route ? `\troute=${r.route.state} owner=${r.route.owner} service=${r.route.namespace}/${r.route.service}${r.route.error ? ` (${r.route.error})` : ''}` : ''}`
          })
          .join('\n')
      },
    },
    {
      name: 'devdock_namespace',
      description: 'Show the kube context’s current namespace and the selectable known list.',
      scope: 'ro',
      inputSchema: {},
      handler: async () => JSON.stringify(await client.namespace(), null, 2),
    },
    {
      name: 'devdock_auth_status',
      description:
        'Kubernetes OIDC auth state (phase, token expiry, sign-in URL) plus AWS sign-in status (ok, required, pending), reason, login URL and expiry. AWS expiry and remaining minutes are included when session metadata is available. Neither sign-in opens a browser: hand the URL to the user. Poll this after devdock_auth_login or devdock_aws_login.',
      scope: 'ro',
      inputSchema: {},
      handler: async () => JSON.stringify(await client.auth(), null, 2),
    },
    {
      name: 'devdock_term_list',
      description: 'List open registered terminals (id, repo, kind, liveness).',
      scope: 'ro',
      inputSchema: {},
      handler: async () => {
        const terms = await client.termList()
        if (!terms.length) return 'No open terminals.'
        return terms
          .map(
            (t) =>
              `${t.id}\t${t.kind}${t.repo ? `\t${t.repo}${t.workload ? `/${t.workload}` : ''}` : ''}\t${
                t.alive ? 'alive' : 'exited'
              }`,
          )
          .join('\n')
      },
    },
    {
      name: 'devdock_term_read',
      description:
        'Read the recent scrollback of a registered terminal — use after a devdock_term_run that timed out, or to watch a long-running command.',
      scope: 'ro',
      inputSchema: { ...tidArg, tail: z.number().int().positive().max(2000).optional() },
      handler: async (a) =>
        (await client.termRead(a.terminal as string, a.tail as number | undefined)) ||
        '(no output)',
    },
    ...VERBS.map(
      ({ verb, description }): ToolDef => ({
        name: `devdock_${verb.replace('-', '_')}`,
        description: ['adopt', 'clear'].includes(verb)
          ? description
          : `${description} Returns a durable operation ID immediately. Poll devdock_operation_status; a receipt is not completion.`,
        scope: 'rw',
        inputSchema: { ...repoArg, ...workloadArg },
        handler: async (a) => {
          if (client.beginOperation && !['adopt', 'clear'].includes(verb))
            return JSON.stringify(
              await client.beginOperation(
                a.repo as string,
                verb.replace('-', '_') as WorkflowAction,
                a.workload as string | undefined,
              ),
            )
          return verbText(
            verb,
            a.repo as string,
            await client.verb(verb, a.repo as string, a.workload as string | undefined),
          )
        },
      }),
    ),
    {
      name: 'devdock_replica_create',
      description:
        "Deploy a second copy of a repo pinned to a branch, beside the original in the same namespace (own pods, own /<replica-id>/ URL path, primary checkout untouched). Returns immediately with the replica id; the deploy runs in the background — use devdock_wait with the id (e.g. status=running_managed) to know when it's up, then every devdock tool works on the id like a normal repo. By default the replica reuses the parent's deployed image with the branch's code synced in (fast, but changes needing a rebuilt image — new system deps, Dockerfile edits — won't take effect); set ownImage=true to build the replica's own image from the branch first (slower: a full image build runs before the deploy).",
      scope: 'rw',
      inputSchema: {
        ...repoArg,
        branch: z.string().min(1).describe('local branch to pin the replica to'),
        route: z
          .boolean()
          .optional()
          .describe(
            "Temporarily route the parent's default workload Service to this replica once ready",
          ),
        requestId: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,128}$/)
          .optional()
          .describe('Reuse this request id on retries after timeouts to return the same replica'),
        ownImage: z
          .boolean()
          .optional()
          .describe(
            "build the replica's own image from the branch instead of reusing the parent's (needed when the branch changes Dockerfiles or system deps)",
          ),
      },
      handler: async (a) => {
        const r = await client.replicaCreate(
          a.repo as string,
          a.branch as string,
          a.ownImage as boolean | undefined,
          a.requestId as string | undefined,
          a.route as boolean | undefined,
        )
        const how = r.ownImage ? 'building its own image, then deploying' : 'deploying'
        const receipt = r.operationId ? ` with operationId=${r.operationId}` : ''
        const routeHint = r.route ? `; check devdock_status ${r.id} for route activation` : ''
        return [
          `created ${r.id} from ${r.branch} — ${how} in the background; poll devdock_wait ${r.id}${receipt}${routeHint}`,
          ...(r.warnings ?? []),
        ].join('\n')
      },
    },
    {
      name: 'devdock_replica_release_route',
      description:
        'Restore the parent Service selector and keep the replica running on its own URL.',
      scope: 'rw',
      inputSchema: { replica: z.string().describe('replica id (from devdock_replica_list)') },
      handler: async (a) => {
        await client.replicaReleaseRoute(a.replica as string)
        return `released route for ${a.replica}`
      },
    },
    {
      name: 'devdock_replica_delete',
      description:
        'Tear down a replica: its pods, URL alias, and worktree. The parent repo and the branch itself are untouched.',
      scope: 'rw',
      inputSchema: { replica: z.string().describe('replica id (from devdock_replica_list)') },
      handler: async (a) => {
        await client.replicaDelete(a.replica as string)
        return `deleted ${a.replica}`
      },
    },
    {
      name: 'devdock_test',
      description:
        'Run a PHP suite in a disposable Docker container on the daemon host. Returns a run id immediately. Use devdock_test_result for the exit code and full output. The source is HEAD by default. The suite runs without network access.',
      scope: 'rw',
      inputSchema: {
        ...repoArg,
        ref: z.string().min(1).optional().describe('Git ref on the daemon host'),
        worktree: z
          .string()
          .min(1)
          .optional()
          .describe('Absolute path to a worktree of this repo on the daemon host'),
        profile: z.enum(MCP_PHP_TEST_PROFILES).optional(),
        command: z
          .string()
          .min(1)
          .max(8192)
          .optional()
          .describe('Shell command in the test container; defaults to PHPUnit'),
        timeoutMs: z.number().int().positive().max(3_600_000).optional(),
      },
      handler: async (a) =>
        JSON.stringify(
          await client.startTest(a.repo as string, {
            ref: a.ref as string | undefined,
            worktree: a.worktree as string | undefined,
            profile: a.profile as string | undefined,
            command: a.command as string | undefined,
            timeoutMs: a.timeoutMs as number | undefined,
          }),
        ),
    },
    {
      name: 'devdock_run',
      description:
        "Run a one-shot command inside the workload's pod and get its REAL exit code, stdout, and stderr (kubectl exec). Use this for tests/lint/checks in an edit→verify loop. infraError set means devdock/cluster plumbing failed (no pod, auth, connectivity) — NOT the command; fix that first instead of treating it as a test failure.",
      scope: 'rw',
      inputSchema: {
        ...repoArg,
        ...workloadArg,
        command: z.string().min(1).describe('shell command to run in the pod (sh -c)'),
        timeoutMs: z.number().int().positive().max(600_000).optional(),
      },
      handler: async (a) => {
        const r = await client.runIn(a.repo as string, a.command as string, {
          workload: a.workload as string | undefined,
          timeoutMs: a.timeoutMs as number | undefined,
        })
        if (r.infraError) return `INFRA ERROR (command did not run to completion): ${r.infraError}`
        const head = `exit ${r.exitCode}${r.pod ? ` (pod ${r.pod})` : ''}${
          r.timedOut ? ' — TIMED OUT, output below is partial' : ''
        }${r.truncated ? ' — output truncated to the tail' : ''}`
        const body = [
          r.stdout.trimEnd(),
          r.stderr.trimEnd() ? `--- stderr ---\n${r.stderr.trimEnd()}` : '',
        ]
          .filter(Boolean)
          .join('\n')
        return body ? `${head}\n${body}` : `${head}\n(no output)`
      },
    },
    {
      name: 'devdock_exec',
      description:
        "Type a one-off command into a workload's dev session (tmux send-keys — fire-and-forget, output stays in the session). For a real exit code and captured output use devdock_run; for an interactive shell use devdock_term_run.",
      scope: 'rw',
      inputSchema: {
        ...repoArg,
        ...workloadArg,
        sandbox: z.string().optional(),
        actor: z.string().trim().min(1).optional(),
        command: z.string().min(1).describe('shell command to run'),
      },
      handler: async (a) =>
        verbText(
          'exec',
          a.repo as string,
          await client.exec(
            a.repo as string,
            a.command as string,
            a.workload as string | undefined,
            ...(a.sandbox !== undefined ? ([a.sandbox as string, a.actor as string] as const) : []),
          ),
        ),
    },
    {
      name: 'devdock_set_startup',
      description:
        "Save the command auto-run once a pod type's dev session is up (empty string clears it). Use workload for distinct api/worker/cron/ui commands; omit it for the repo default.",
      scope: 'rw',
      inputSchema: {
        ...repoArg,
        ...workloadArg,
        command: z.string().describe('startup command; "" to clear'),
      },
      handler: async (a) => {
        const workload = a.workload as string | undefined
        await client.setStartup(a.repo as string, a.command as string, workload)
        const target = `${a.repo}${workload ? `/${workload}` : ''}`
        return (a.command as string).trim()
          ? `startup command saved for ${target}`
          : `startup command cleared for ${target}`
      },
    },
    {
      name: 'devdock_set_namespace',
      description:
        'Switch the kube context’s namespace (the `kn` alias). Running sessions keep their pinned namespace.',
      scope: 'rw',
      inputSchema: { namespace: z.string().min(1).describe('kubernetes namespace to switch to') },
      handler: async (a) => JSON.stringify(await client.setNamespace(a.namespace as string)),
    },
    {
      name: 'devdock_auth_login',
      description:
        'Explicitly start one kubernetes OIDC login without opening a browser. Poll devdock_auth_status for the sign-in URL and outcome.',
      scope: 'rw',
      inputSchema: {},
      handler: async () => JSON.stringify(await client.authLogin()),
    },
    {
      name: 'devdock_aws_login',
      description:
        'Explicitly start one AWS sign-in without opening a browser, bypassing the retry cooldown. Poll devdock_auth_status for the sign-in URL and outcome.',
      scope: 'rw',
      inputSchema: {},
      handler: async () => JSON.stringify(await client.awsLogin()),
    },
    {
      name: 'devdock_auth_clear',
      description:
        'Clear the kubernetes OIDC token cache and failed-login state. A new login starts only after devdock_auth_login is called.',
      scope: 'rw',
      inputSchema: {},
      handler: async () => JSON.stringify(await client.authClear()),
    },
    {
      name: 'devdock_term_open',
      description:
        'Open a registered terminal and return its id (scope-qualified, e.g. my-repo:t1 or host:t1). kind=local: a login shell on the host (default when no repo given). kind=auto: the workload’s ONE primary terminal (dev session, falling back to a pod shell) — reused if already open, shared live with the web UI. kind=shell: always a fresh pod shell.',
      scope: 'rw',
      inputSchema: {
        repo: z.string().optional().describe('repo id; omit for a local host shell'),
        ...workloadArg,
        kind: z.enum(['auto', 'shell', 'local']).optional(),
        cwd: z.string().optional().describe('working directory for a local shell'),
      },
      handler: async (a) => {
        const t = await client.termOpen({
          repo: a.repo as string | undefined,
          workload: a.workload as string | undefined,
          kind: a.kind as 'auto' | 'shell' | 'local' | undefined,
          cwd: a.cwd as string | undefined,
        })
        return `opened ${t.id} (${t.kind}${t.repo ? ` on ${t.repo}` : ''})`
      },
    },
    {
      name: 'devdock_term_run',
      description:
        'Type a command into a registered terminal and return the output once it goes quiet. If it reports timedOut, the command is still running — poll devdock_term_read.',
      scope: 'rw',
      inputSchema: {
        ...tidArg,
        command: z.string().min(1).describe('shell command to run'),
        timeoutMs: z.number().int().positive().max(120_000).optional(),
      },
      handler: async (a) => {
        const r = await client.termRun(
          a.terminal as string,
          a.command as string,
          a.timeoutMs as number | undefined,
        )
        const body = r.output || '(no output)'
        return r.timedOut
          ? `${body}\n\n[still running after timeout — poll devdock_term_read for more]`
          : body
      },
    },
    {
      name: 'devdock_term_close',
      description: 'Close a registered terminal and discard its scrollback.',
      scope: 'rw',
      inputSchema: tidArg,
      handler: async (a) => {
        await client.termClose(a.terminal as string)
        return `closed ${a.terminal}`
      },
    },
  ]
}

/** Tools visible at the given scope: ro hides the write verbs. */
export function toolsForScope(client: DaemonClient, scope: Scope): ToolDef[] {
  const tools = allTools(client).map(
    (tool): ToolDef => ({
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        instance: z
          .string()
          .optional()
          .describe(
            'Connected instance UUID. Omit for this machine. Use devdock_instances to discover targets.',
          ),
      },
      handler: async (args) => {
        if (
          tool.name === 'devdock_replica_create' &&
          typeof args.instance !== 'string' &&
          client.instances
        ) {
          const online = (await client.instances()).filter(
            (item) =>
              typeof item === 'object' && item !== null && 'online' in item && item.online === true,
          )
          if (online.length > 1)
            throw new Error(
              'Choose an explicit instance UUID from devdock_instances before creating a replica',
            )
        }
        if (typeof args.instance !== 'string') return tool.handler(args)
        if (!client.forInstance) throw new Error('Instance routing unavailable')
        const target = allTools(client.forInstance(args.instance)).find(
          (candidate) => candidate.name === tool.name,
        )
        if (!target) throw new Error('Unknown instance operation')
        return target.handler(args)
      },
    }),
  )
  if (client.instances)
    tools.push({
      name: 'devdock_instances',
      description:
        'List this daemon and linked instances, authentication status and deployments. Offline instances retain their identity.',
      scope: 'ro',
      inputSchema: {},
      handler: async () => JSON.stringify(await client.instances?.()),
    })
  if (client.movePlan)
    tools.push({
      name: 'devdock_move_plan',
      description:
        'Preview moving a deployment to another linked machine: current owner, whether it is reachable and running, both checkouts (branch, commit, dirty) and the follow-up the move would run.',
      scope: 'ro',
      inputSchema: moveArgs,
      handler: async (args) =>
        JSON.stringify(
          await client.movePlan?.(
            args.repo as string,
            args.to as string,
            args.workload as string | undefined,
          ),
        ),
    })
  if (client.move)
    tools.push({
      name: 'devdock_move',
      description:
        'Move a deployment to another linked machine. A reachable owner releases it (its dev session stops, the deployment stays); an unreachable owner is taken over. A live session then restarts on the target, with build + start when the checkouts are at different commits. Check devdock_move_plan first.',
      scope: 'rw',
      inputSchema: {
        ...moveArgs,
        followUp: z
          .enum(['start', 'build_start', 'none'])
          .optional()
          .describe(
            "Override what runs on the target after the move. Omit to use the plan's choice.",
          ),
      },
      handler: async (args) =>
        JSON.stringify(
          await client.move?.(
            args.repo as string,
            args.to as string,
            args.workload as string | undefined,
            args.followUp as MoveFollowUp | undefined,
          ),
        ),
    })
  if (client.linkInstance)
    tools.push({
      name: 'devdock_instance_link',
      description:
        'Link an existing DevDock daemon through an authenticated SSH alias. Terminal access grants the remote OS account authority; disabled by default.',
      scope: 'rw',
      inputSchema: { host: z.string(), endpoint: z.string(), terminals: z.boolean().optional() },
      handler: async (args) =>
        JSON.stringify(
          await client.linkInstance?.(
            args.host as string,
            args.endpoint as string,
            args.terminals === true,
          ),
        ),
    })
  if (client.unlinkInstance)
    tools.push({
      name: 'devdock_instance_unlink',
      description:
        'Disconnect an instance without stopping its deployments or releasing ownership.',
      scope: 'rw',
      inputSchema: { instance: z.string() },
      handler: async (args) => {
        await client.unlinkInstance?.(args.instance as string)
        return 'Instance unlinked; deployments unchanged'
      },
    })
  return tools.filter((t) => scope === 'rw' || t.scope === 'ro')
}
