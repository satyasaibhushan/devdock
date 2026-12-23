import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { Supervisor, devspaceCommand } from './supervisor.js'
import type { Repo } from './types.js'
import {
  devdockConfigPath,
  guidelinesTemplate,
  markPullSecretRefreshed,
  prepareWorkloadConfig,
  workloadConfigPath,
} from './workloadConfig.js'
import { scopeRepo } from './workloads.js'

// Keep pull-secret stamps out of the real ~/.devdock.
process.env.DEVDOCK_STATE_DIR = mkdtempSync(join(tmpdir(), 'devdock-state-'))

const dirs: string[] = []
const deps = mkdtempSync(join(tmpdir(), 'devdock-deps-'))
process.env.DEVDOCK_DEVSPACE_DEPENDENCIES = deps
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function fixture(): Repo {
  const path = mkdtempSync(join(tmpdir(), 'devdock-workloads-'))
  dirs.push(path)
  execFileSync('git', ['init', '-q', path])
  writeFileSync(join(path, 'devspace.yaml'), 'version: v2beta1\nname: service\n')
  return {
    id: 'service',
    name: 'service',
    path,
    configPath: join(path, 'devspace.yaml'),
    ports: [],
    session: 'devdock-service',
  }
}
describe('workload config isolation', () => {
  it('uses distinct cache filenames without copying source or changing git status', () => {
    const base = fixture()
    const api = scopeRepo(base, 'api')
    const worker = scopeRepo(base, 'worker')
    const before = execFileSync('git', ['status', '--porcelain'], {
      cwd: base.path,
      encoding: 'utf8',
    })
    prepareWorkloadConfig(api)
    prepareWorkloadConfig(worker)
    prepareWorkloadConfig(api)
    expect(workloadConfigPath(api)).not.toEqual(workloadConfigPath(worker))
    expect(readlinkSync(workloadConfigPath(api))).toBe('devspace.yaml')
    writeFileSync(base.configPath, 'updated source')
    expect(readFileSync(workloadConfigPath(api), 'utf8')).toBe('updated source')
    expect(readFileSync(workloadConfigPath(worker), 'utf8')).toBe('updated source')
    expect(
      execFileSync('git', ['status', '--porcelain'], { cwd: base.path, encoding: 'utf8' }),
    ).toBe(before)
  })
  it('protects dev pod templates by default and honors a workload opt-out', () => {
    const repo = scopeRepo(fixture(), 'api')
    writeFileSync(
      repo.configPath,
      'version: v2beta1\nname: service\ndev:\n  api:\n    imageSelector: app\n',
    )
    prepareWorkloadConfig(repo)
    const alias = workloadConfigPath(repo)
    expect(parseYaml(readFileSync(alias, 'utf8')).profiles[0].patches).toContainEqual({
      op: 'add',
      path: 'dev.api[?(!@.patches)].patches',
      value: [
        expect.objectContaining({
          op: 'add',
          value: { 'cluster-autoscaler.kubernetes.io/safe-to-evict': 'false' },
        }),
      ],
    })
    const config = join(process.env.DEVDOCK_STATE_DIR as string, 'dev-pods.json')
    writeFileSync(config, JSON.stringify({ 'service-api': { safeToEvict: true } }))
    try {
      prepareWorkloadConfig(repo)
      expect(readlinkSync(alias)).toBe('devspace.yaml')
      expect(devspaceCommand(repo, 'dev')).not.toContain('-p devdock')
    } finally {
      rmSync(config)
    }
  })

  it('overrides only the resources configured for the scoped workload', () => {
    const repo = fixture()
    const source = `version: v2beta1
name: service
dev:
  common:
    imageSelector: app
    resources:
      requests: { cpu: 1, memory: 1Gi }
      limits: { cpu: 2, memory: 2Gi }
`
    writeFileSync(repo.configPath, source)
    const config = join(process.env.DEVDOCK_STATE_DIR as string, 'dev-pods.json')
    writeFileSync(
      config,
      JSON.stringify({
        'service-api': {
          safeToEvict: true,
          resources: { requests: { cpu: '1500m' }, limits: { memory: '4Gi' } },
        },
      }),
    )
    try {
      const api = scopeRepo(repo, 'api')
      const worker = scopeRepo(repo, 'worker')
      prepareWorkloadConfig(api)
      prepareWorkloadConfig(worker)
      const generated = (target: Repo) =>
        parseYaml(readFileSync(workloadConfigPath(target), 'utf8'))
      expect(devdockConfigPath(api)).toBe(workloadConfigPath(api))
      expect(devspaceCommand(api, 'dev')).toContain('-p devdock')
      expect(generated(api).profiles[0].merge.dev.common.resources).toEqual({
        requests: { cpu: '1500m' },
        limits: { memory: '4Gi' },
      })
      expect(generated(worker).profiles[0].merge).toBeUndefined()
      expect(generated(api).dev.common.resources).toEqual(parseYaml(source).dev.common.resources)
      expect(readFileSync(repo.configPath, 'utf8')).toBe(source)
    } finally {
      rmSync(config)
    }
  })

  it('refuses to overwrite an existing file', () => {
    const repo = scopeRepo(fixture(), 'api')
    writeFileSync(workloadConfigPath(repo), 'user file')
    expect(() => prepareWorkloadConfig(repo)).toThrow()
    expect(readFileSync(workloadConfigPath(repo), 'utf8')).toBe('user file')
  })
  it('leaves standalone configs untouched', () => {
    const repo = fixture()
    prepareWorkloadConfig(repo)
    expect(() => readlinkSync(workloadConfigPath(repo))).toThrow()
  })
})

describe('tuned overlay', () => {
  const uiConfig = `version: v2beta1
name: web
imports:
  - git: git@github.com:vmockinc/guidelines.git
    branch: master
    subPath: ./devspace/ui
`
  it('recognizes the shared guidelines templates only', () => {
    expect(guidelinesTemplate(uiConfig)).toBe('ui')
    expect(guidelinesTemplate(uiConfig.replace('/ui', '/non-ui'))).toBe('non-ui')
    expect(guidelinesTemplate(uiConfig.replace('vmockinc', 'someone'))).toBeUndefined()
    expect(guidelinesTemplate('name: x')).toBeUndefined()
  })
  it('writes the repo config with the devdock profile, replacing its old alias', () => {
    const repo = fixture()
    writeFileSync(repo.configPath, uiConfig)
    const alias = workloadConfigPath(repo)
    symlinkSync('devspace.yaml', alias)
    prepareWorkloadConfig(repo)
    expect(lstatSync(alias).isSymbolicLink()).toBe(false)
    const doc = parseYaml(readFileSync(alias, 'utf8'))
    // No local checkout of the guidelines: DevSpace keeps fetching it.
    expect(doc.imports[0].git).toBe('git@github.com:vmockinc/guidelines.git')
    expect(doc.name).toBe('web')
    expect(doc.profiles.map((p: { name: string }) => p.name)).toEqual(['devdock'])
    expect(doc.functions.docker_login_to_ecr).toContain('ecr-login.stamp')
    prepareWorkloadConfig(repo) // regenerating its own file is fine
    expect(devdockConfigPath(repo)).toBe(alias)
    expect(devspaceCommand(repo, 'deploy')).toContain(
      `DEVSPACE_CONFIG='${alias}' devspace deploy -p devdock`,
    )
    expect(devspaceCommand(repo, 'deploy -p persistent -p sandbox')).not.toContain('-p devdock')
  })
  it('uses the portable sed rewrite during the first env sync with no dependency directory', async () => {
    const repo = fixture()
    const cold = join(repo.path, 'cold')
    const original = process.env.DEVDOCK_DEVSPACE_DEPENDENCIES
    process.env.DEVDOCK_DEVSPACE_DEPENDENCIES = cold
    try {
      writeFileSync(repo.configPath, uiConfig)
      const supervisor = new Supervisor(async (cmd, args) => {
        if (cmd === 'git') {
          expect(args[0]).toBe('clone')
          const dir = join(args.at(-1) as string, 'devspace', 'ui')
          mkdirSync(dir, { recursive: true })
          writeFileSync(
            join(dir, 'devspace.yaml'),
            `version: v2beta1\nfunctions:\n  prepare_local_env: |-\n    sed -i '' 's/a/b/' "$1"\n`,
          )
        } else {
          expect(args[1]).toContain('run-pipeline sync-env')
          const doc = parseYaml(readFileSync(workloadConfigPath(repo), 'utf8'))
          const env = join(repo.path, '.env')
          writeFileSync(env, 'a')
          execFileSync('sh', ['-ec', doc.functions.prepare_local_env, 'test', env])
          expect(readFileSync(env, 'utf8')).toBe('b')
          expect(existsSync(`${env}.devdock-bak`)).toBe(false)
        }
        return { code: 0, stdout: '', stderr: '' }
      })
      expect(existsSync(cold)).toBe(false)
      expect((await supervisor.sandbox(repo, 'sync')).code).toBe(0)
    } finally {
      process.env.DEVDOCK_DEVSPACE_DEPENDENCIES = original
    }
  })

  it('shares one ECR docker login across concurrent deploys', async () => {
    const repo = fixture()
    writeFileSync(repo.configPath, uiConfig)
    prepareWorkloadConfig(repo)
    const doc = parseYaml(readFileSync(workloadConfigPath(repo), 'utf8'))
    const bin = join(repo.path, 'bin')
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'aws'),
      '#!/bin/sh\n[ "$1" = configure ] && exit 0\necho login >> "$HOME/aws-calls"\nsleep 0.2\necho password\n',
      { mode: 0o755 },
    )
    writeFileSync(
      join(bin, 'docker'),
      '#!/bin/sh\nread -r password\n[ "$password" = password ]\n',
      {
        mode: 0o755,
      },
    )
    const runLogin = () =>
      new Promise((resolve) => {
        const child = spawn('sh', ['-ec', doc.functions.docker_login_to_ecr], {
          env: {
            ...process.env,
            HOME: repo.path,
            PATH: `${bin}:${process.env.PATH}`,
            AWS_DEVSPACE_PROFILE_NAME: 'dev',
            AWS_REGION: 'us-east-1',
            AWS_ECR_DEVSPACE_REPO: 'example.test',
          },
        })
        child.once('close', resolve)
      })
    expect(await Promise.all([runLogin(), runLogin()])).toEqual([0, 0])
    expect(readFileSync(join(repo.path, 'aws-calls'), 'utf8')).toBe('login\n')
  })

  it('reads the guidelines from the local checkout when there is one', () => {
    const repo = fixture()
    writeFileSync(repo.configPath, uiConfig.replace('/ui', '/non-ui'))
    const local = join(deps, 'git-github-com-vmockinc-guidelines-git-master', 'devspace', 'non-ui')
    mkdirSync(local, { recursive: true })
    writeFileSync(
      join(local, 'devspace.yaml'),
      `version: v2beta1\nfunctions:\n  prepare_local_env: |-\n    file="$1"\n    sed -i '' -r "s~a~b~" $file\n`,
    )
    prepareWorkloadConfig(repo)
    const doc = parseYaml(readFileSync(workloadConfigPath(repo), 'utf8'))
    expect(doc.imports).toEqual([{ path: local }])
    // GNU-safe copy of the template's env rewrite (sandbox builds run sync-env).
    expect(doc.functions.prepare_local_env).toBe(
      'file="$1"\nsed -i.devdock-bak -r "s~a~b~" $file\nrm -f "$1.devdock-bak"',
    )
    expect(doc.profiles[0].patches).toContainEqual(
      expect.objectContaining({ path: 'dev.common[?(!@.patches)].patches' }),
    )
    expect(devspaceCommand(repo, 'dev')).toContain('-p devdock')
    expect(devspaceCommand(repo, 'dev')).toContain('DEVSPACE_CONFIG=')
  })
  it.skipIf(spawnSync('devspace', ['version']).status !== 0)(
    'loads an inherited dev target with its existing patches and partial resource overrides',
    () => {
      const repo = { ...fixture(), name: 'imported-api' }
      writeFileSync(repo.configPath, uiConfig.replace('/ui', '/non-ui'))
      const local = join(
        deps,
        'git-github-com-vmockinc-guidelines-git-master',
        'devspace',
        'non-ui',
      )
      mkdirSync(local, { recursive: true })
      writeFileSync(
        join(local, 'devspace.yaml'),
        `version: v2beta1
dev:
  common:
    imageSelector: app
    resources:
      requests: { cpu: "1", memory: 1Gi }
      limits: { cpu: "2", memory: 2Gi }
    patches:
      - op: add
        path: metadata.labels
        value: { app: api }
`,
      )
      const settings = join(process.env.DEVDOCK_STATE_DIR as string, 'dev-pods.json')
      writeFileSync(
        settings,
        JSON.stringify({
          'imported-api': { resources: { limits: { memory: '4Gi' } } },
        }),
      )
      const print = (config: string) => {
        const output = execFileSync(
          'devspace',
          ['print', '--skip-info', '-p', 'devdock', '--kubeconfig', '/dev/null'],
          {
            cwd: repo.path,
            env: { ...process.env, DEVSPACE_CONFIG: config },
            encoding: 'utf8',
          },
        )
        return parseYaml(output.slice(output.search(/^version:/m)))
      }
      try {
        prepareWorkloadConfig(repo)
        const common = print(workloadConfigPath(repo)).dev.common
        expect(common.resources).toEqual({
          requests: { cpu: '1', memory: '1Gi' },
          limits: { cpu: '2', memory: '4Gi' },
        })
        expect(common.patches[0].path).toBe('metadata.labels')
        writeFileSync(
          repo.configPath,
          'version: v2beta1\nname: standalone\ndev:\n  common:\n    imageSelector: app\n',
        )
        const standalone = { ...repo, preferNodes: ['node-a'] }
        prepareWorkloadConfig(standalone)
        expect(print(workloadConfigPath(standalone)).dev.common.patches).toEqual([
          common.patches[1],
          expect.objectContaining({ path: 'spec.affinity' }),
        ])
        const patch = common.patches[1]
        const key = 'cluster-autoscaler.kubernetes.io/safe-to-evict'
        // Exercise the generated pod-template patch against DevSpace's real
        // patch engine. Helm values let print carry the PodTemplateSpec shape.
        const podShape = join(repo.path, 'pod-shape.yaml')
        for (const annotations of [undefined, { other: 'existing' }, { [key]: 'true' }]) {
          writeFileSync(
            podShape,
            stringifyYaml({
              version: 'v2beta1',
              name: 'probe',
              deployments: {
                app: {
                  helm: {
                    chart: { name: './chart' },
                    values: { template: { metadata: { annotations } } },
                  },
                },
              },
              profiles: [
                {
                  name: 'devdock',
                  patches: [
                    { ...patch, path: `deployments.app.helm.values.template.${patch.path}` },
                  ],
                },
              ],
            }),
          )
          expect(print(podShape).deployments.app.helm.values.template.metadata.annotations).toEqual(
            {
              [key]: 'false',
              ...annotations,
            },
          )
        }
      } finally {
        rmSync(settings)
      }
    },
  )

  it('seeds an own-image replica build from the parent cache', () => {
    const repo = fixture()
    writeFileSync(repo.configPath, `${uiConfig}vars:\n  DEVDOCK_CACHE_SEED: ns-web\n`)
    prepareWorkloadConfig(repo)
    const doc = parseYaml(readFileSync(workloadConfigPath(repo), 'utf8'))
    const build = doc.profiles[0].patches.find(
      (p: { path: string }) => p.path === 'images.app.buildKit',
    )
    expect(build.value.args).toContain(
      '--cache-from=type=registry,ref=${AWS_ECR_DEVSPACE_REPO}:ns-web',
    )
  })
  it('isolates chart ingress hosts while leaving the app path on the parent prefix', () => {
    const repo = fixture()
    const config = uiConfig.replace('./devspace/ui', './devspace/non-ui')
    writeFileSync(
      repo.configPath,
      `${config}vars:\n  INGRESS_PATH: parent\n  DEVDOCK_REPLICA_INGRESS: parent-r1\n`,
    )
    prepareWorkloadConfig(repo)
    const overlay = parseYaml(readFileSync(workloadConfigPath(repo), 'utf8'))
    expect(overlay.vars.INGRESS_PATH).toBe('parent')
    const patches = overlay.profiles
      .find((p: { name: string }) => p.name === 'devdock')
      .patches.filter((p: { path: string }) => p.path.startsWith('deployments.'))
    expect(patches).toEqual([
      {
        op: 'replace',
        path: 'deployments.default.helm.values.service.ingress.host',
        value: 'parent-r1.devdock.${INGRESS_HOSTNAME}',
      },
      {
        op: 'replace',
        path: 'deployments.api.helm.values.service.ingress.host',
        value: 'parent-r1.devdock.${INGRESS_HOSTNAME}',
      },
    ])
  })

  it('never replaces a file it did not generate', () => {
    const repo = fixture()
    writeFileSync(repo.configPath, uiConfig)
    writeFileSync(workloadConfigPath(repo), 'user file')
    expect(() => prepareWorkloadConfig(repo)).toThrow()
    expect(readFileSync(workloadConfigPath(repo), 'utf8')).toBe('user file')
  })
  it('leaves untuned standalone repos on their own config', () => {
    const repo = fixture()
    expect(devdockConfigPath(repo)).toBeUndefined()
    expect(devspaceCommand(repo, 'deploy')).not.toContain('DEVSPACE_CONFIG')
  })
})

describe('overlay speedups', () => {
  const template = `version: v2beta1
pullSecrets:
  ecr-secret:
    registry: r
deployments:
  default:
    helm:
      chart:
        git: git+ssh://git@github.com/vmockinc/helm-charts
  web:
    helm:
      chart:
        git: git+ssh://git@github.com/vmockinc/helm-charts
`
  function uiRepo(extra = ''): Repo {
    const repo = fixture()
    writeFileSync(
      repo.configPath,
      `version: v2beta1\nname: web\nimports:\n  - git: git@github.com:vmockinc/guidelines.git\n    branch: master\n    subPath: ./devspace/ui\n${extra}`,
    )
    const local = join(deps, 'git-github-com-vmockinc-guidelines-git-master', 'devspace', 'ui')
    mkdirSync(local, { recursive: true })
    writeFileSync(join(local, 'devspace.yaml'), template)
    const charts = join(deps, 'gitssh-git-github-com-vmockinc-helm-charts-master', 'service')
    mkdirSync(charts, { recursive: true })
    writeFileSync(join(charts, 'Chart.yaml'), 'name: service\n')
    return repo
  }
  const profile = (repo: Repo, name: string) =>
    parseYaml(readFileSync(workloadConfigPath(repo), 'utf8')).profiles.find(
      (p: { name: string }) => p.name === name,
    )

  it('uses the local chart for template deployments the repo does not redefine', () => {
    const repo = uiRepo('deployments:\n  web:\n    helm:\n      chart:\n        name: ./own\n')
    prepareWorkloadConfig(repo)
    const paths = profile(repo, 'devdock').patches.map((p: { path: string }) => p.path)
    expect(paths).toContain('deployments.default.helm.chart')
    expect(paths).not.toContain('deployments.web.helm.chart')
  })
  it('lets the UI shell open before the initial sync finishes', () => {
    const repo = uiRepo(
      'dev:\n  common:\n    sync:\n      - path: ./:/app\n      - path: ../x:/x\n',
    )
    prepareWorkloadConfig(repo)
    expect(profile(repo, 'devdock').patches).toEqual(
      expect.arrayContaining([
        { op: 'add', path: 'dev.common.sync[0].waitInitialSync', value: false },
        { op: 'add', path: 'dev.common.sync[1].waitInitialSync', value: false },
      ]),
    )
  })
  it('softly prefers nodes that already hold the image', () => {
    const podPatches = (repo: Repo) =>
      profile(repo, 'devdock').patches.filter((p: { path: string }) =>
        p.path.startsWith('dev.common['),
      )
    const repo = {
      ...uiRepo('dev:\n  common:\n    workingDir: /app\n'),
      preferNodes: ['node-a', 'node-a', 'node-b'],
    }
    prepareWorkloadConfig(repo)
    const appended = podPatches(repo).find(
      (p: { value: { path: string } }) => p.value.path === 'spec.affinity',
    )
    expect(
      appended.value.value.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution[0]
        .preference.matchExpressions[0].values,
    ).toEqual(['node-a', 'node-b'])
    expect(podPatches(repo).at(-1).value).toContainEqual(appended.value)
  })
  it('reuses the pull secret for dev and purge only after a recent deploy', () => {
    const repo = { ...uiRepo(), namespace: 'team' }
    prepareWorkloadConfig(repo)
    expect(profile(repo, 'devdock-cached-pull-secret').patches).toEqual([
      { op: 'replace', path: 'pullSecrets', value: {} },
    ])
    expect(devspaceCommand(repo, 'dev')).not.toContain('devdock-cached-pull-secret')
    markPullSecretRefreshed(repo)
    expect(devspaceCommand(repo, 'dev')).toContain('-p devdock-cached-pull-secret')
    expect(devspaceCommand(repo, 'purge')).toContain('-p devdock-cached-pull-secret')
    expect(devspaceCommand(repo, 'deploy')).not.toContain('devdock-cached-pull-secret')
    expect(devspaceCommand({ ...repo, namespace: 'other' }, 'dev')).not.toContain(
      'devdock-cached-pull-secret',
    )
  })
})
