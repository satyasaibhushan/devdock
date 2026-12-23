import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import {
  aliasIngressManifest,
  generateReplicaConfig,
  ingressPathOf,
  inspectReplicaConfig,
  nextReplicaId,
  replicaCheckoutPath,
} from './replicas.js'

// Verbatim excerpt of a real member config (career-service-agents-api) — the
// generator must round-trip everything it doesn't touch, comments included.
const MEMBER_CONFIG = `version: v2beta1
name: career-service-agents-api

imports:
  - git: git@github.com:vmockinc/guidelines.git
    branch: master
    subPath: ./devspace/non-ui

vars:
  DEVSPACE_BINARY_DIR:
    source: env
    default: ./../../
  WORKLOAD_TYPE: api
  WORKLOAD_NAME: \${DEVSPACE_NAME}
  TEAM_NAME: cmc
  INGRESS_HOSTNAME: api-\${ENVIRONMENT_NAME}-\${TEAM_NAME}.\${ROOT_DOMAIN}
  INGRESS_PATH: career-service-agents
  WORKING_DIR: /app

# This is a list of dev containers based on the deployment's containers
dev:
  common:
    labelSelector:
      svc: \${WORKLOAD_NAME}
    container: \${WORKLOAD_NAME}
`

describe('nextReplicaId', () => {
  it('allocates the smallest free rN', () => {
    const taken = new Set(['svc-r1', 'svc-r3'])
    expect(nextReplicaId('svc', (id) => taken.has(id))).toBe('svc-r2')
  })
  it('starts at r1 when nothing is taken', () => {
    expect(nextReplicaId('svc', () => false)).toBe('svc-r1')
  })
})

describe('replicaCheckoutPath', () => {
  it('places the worktree in a hidden sibling outside the parent sync root', () => {
    expect(replicaCheckoutPath('/Code/frontend/career-service-ui', 'career-service-ui-r1')).toBe(
      '/Code/frontend/.devdock-career-service-ui-r1',
    )
  })
})

describe('generateReplicaConfig', () => {
  const out = generateReplicaConfig(MEMBER_CONFIG, {
    replicaId: 'career-service-agents-r1',
    workloadType: 'api',
    imageTag: 'saibhushan-career-service-agents-api',
  })
  const js = parseYaml(out)

  it('renames the workload and pins path + image tag', () => {
    expect(js.name).toBe('career-service-agents-r1-api')
    expect(js.vars.INGRESS_PATH).toBe('career-service-agents-r1')
    expect(js.vars.IMAGE_TAG).toBe('saibhushan-career-service-agents-api')
  })

  it('syncs env using the parent DevSpace name for the imported S3 key', () => {
    const config = parseYaml(
      generateReplicaConfig(MEMBER_CONFIG, {
        replicaId: 'career-service-agents-r1',
        workloadType: 'api',
        useGuidelinesEnv: true,
      }),
    )
    expect(config.name).toBe('career-service-agents-r1-api')
    expect(config.vars.ENVS_S3_KEY).toBe('${TEAM_NAME}/uat-us/career-service-agents-api/.env')
  })

  it('preserves a custom env key and replaces its source name only', () => {
    const input = MEMBER_CONFIG.replace(
      '  TEAM_NAME:',
      '  ENVS_S3_KEY:\n    value: custom/${DEVSPACE_NAME}/.env\n  TEAM_NAME:',
    )
    const config = parseYaml(generateReplicaConfig(input, { replicaId: 'copy' }))
    expect(config.vars.ENVS_S3_KEY).toEqual({ value: 'custom/career-service-agents-api/.env' })
  })

  it('leaves everything else untouched, comments included', () => {
    expect(js.vars.WORKLOAD_TYPE).toBe('api')
    expect(js.vars.DEVSPACE_BINARY_DIR).toEqual({ source: 'env', default: './../../' })
    expect(js.dev.common.labelSelector.svc).toBe('${WORKLOAD_NAME}')
    expect(js.imports).toEqual(parseYaml(MEMBER_CONFIG).imports)
    expect(out).toContain('# This is a list of dev containers')
  })

  it('uses the bare replica id as the name when no workloadType is given', () => {
    const single = parseYaml(
      generateReplicaConfig(MEMBER_CONFIG, { replicaId: 'svc-r1', imageTag: 'ns-svc-api' }),
    )
    expect(single.name).toBe('svc-r1')
    expect(single.vars.INGRESS_PATH).toBe('svc-r1')
    expect(single.vars.IMAGE_TAG).toBe('ns-svc-api')
  })

  it('leaves IMAGE_TAG alone when no imageTag is given', () => {
    const untagged = parseYaml(generateReplicaConfig(MEMBER_CONFIG, { replicaId: 'svc-r1' }))
    expect(untagged.vars.IMAGE_TAG).toBeUndefined()
  })

  it('retargets hardcoded dev selectors and containers to the replica', () => {
    const generated = parseYaml(
      generateReplicaConfig(
        `name: career-service-ui
dev:
  common:
    labelSelector:
      svc: career-service-ui
      tier: frontend
    container: career-service-ui
`,
        { replicaId: 'career-service-ui-r1' },
      ),
    )

    expect(generated.dev.common.labelSelector).toEqual({
      svc: 'career-service-ui-r1',
      tier: 'frontend',
    })
    expect(generated.dev.common.container).toBe('career-service-ui-r1')
  })
})

describe('inspectReplicaConfig', () => {
  const effective = (dev: string, deployments = '') =>
    `version: v2beta1\nname: career-service-ui-r1\ndev:\n${dev}${deployments}`

  it('accepts selectors and releases the replica owns', () => {
    const ui = effective(
      '  common:\n    labelSelector:\n      svc: career-service-ui-r1\n',
      'deployments:\n  web:\n    helm:\n      releaseName: career-service-ui-r1\n',
    )
    expect(inspectReplicaConfig(ui, 'career-service-ui-r1').problems).toEqual([])
    // Backend workloads carry the type suffix (`${DEVSPACE_NAME}-api`).
    const api = effective('  common:\n    labelSelector:\n      svc: svc-r1-api\n')
    expect(inspectReplicaConfig(api, 'svc-r1').problems).toEqual([])
  })

  it("flags a selector that resolves to the parent's pods (the career-service-ui incident)", () => {
    const yaml = effective(
      '  common:\n    labelSelector:\n      svc: career-service-ui\n    container: career-service-ui\n',
    )
    expect(inspectReplicaConfig(yaml, 'career-service-ui-r1').problems).toEqual([
      'dev.common.labelSelector {svc=career-service-ui} matches pods the replica does not own',
    ])
  })

  it('treats one owned label as enough, since labels are ANDed', () => {
    const yaml = effective('  common:\n    labelSelector:\n      tier: web\n      svc: svc-r1\n')
    expect(inspectReplicaConfig(yaml, 'svc-r1').problems).toEqual([])
  })

  it('does not mistake a sibling replica or the parent for an owner', () => {
    for (const svc of ['svc-r10', 'svc', 'svc-r', 'x-svc-r1']) {
      const yaml = effective(`  common:\n    labelSelector:\n      svc: ${svc}\n`)
      expect(inspectReplicaConfig(yaml, 'svc-r1').problems).toHaveLength(1)
    }
  })

  it("flags an imageSelector on the parent's image and a target with no selector", () => {
    const yaml = effective(
      '  web:\n    imageSelector: ecr/devspace:ns-svc\n  worker:\n    container: svc\n',
    )
    expect(inspectReplicaConfig(yaml, 'svc-r1').problems).toEqual([
      "dev.web.imageSelector ecr/devspace:ns-svc can match the parent's pods",
      'dev.worker has no labelSelector or imageSelector',
    ])
    const own = effective('  web:\n    imageSelector: ecr/devspace:ns-svc-r1-api\n')
    expect(inspectReplicaConfig(own, 'svc-r1').problems).toEqual([])
  })

  it("flags a helm release that is the parent's, including the key-name default", () => {
    const yaml = effective(
      '  common:\n    labelSelector:\n      svc: svc-r1\n',
      'deployments:\n  app:\n    helm:\n      releaseName: svc\n  web:\n    helm: {}\n',
    )
    expect(inspectReplicaConfig(yaml, 'svc-r1').problems).toEqual([
      "deployments.app helm release svc is not the replica's",
      "deployments.web helm release web is not the replica's",
    ])
  })

  it('skips login-shell noise before the config and fails closed on junk', () => {
    const noisy = `motd line\n${effective('  common:\n    labelSelector:\n      svc: svc-r1\n')}`
    expect(inspectReplicaConfig(noisy, 'svc-r1').problems).toEqual([])
    expect(inspectReplicaConfig('', 'svc-r1').problems).toEqual([
      'effective DevSpace config could not be read',
    ])
  })
})

describe('ingressPathOf', () => {
  it('keeps the upstream project prefix in a shared chart replica', () => {
    const parent = 'name: parent\nvars:\n  INGRESS_PATH: ${DEVSPACE_NAME}-api\n'
    const generated = generateReplicaConfig(parent, {
      replicaId: 'parent-r1',
      preserveIngressPath: true,
    })
    expect(ingressPathOf(generated)).toBe('parent-api')
    expect(parseYaml(generated).vars.DEVDOCK_REPLICA_INGRESS).toBe('parent-r1')
  })

  it('reads vars.INGRESS_PATH', () => {
    expect(ingressPathOf(MEMBER_CONFIG)).toBe('career-service-agents')
  })
  it('reads the { default } var form', () => {
    expect(ingressPathOf('name: x\nvars:\n  INGRESS_PATH:\n    default: y\n')).toBe('y')
  })
  it('falls back to the project name, and to empty on junk', () => {
    expect(ingressPathOf('name: svc\nvars: {}\n')).toBe('svc')
    expect(ingressPathOf(': not yaml :')).toBe('')
  })
  it('falls back to the name when the path has unresolved interpolation', () => {
    const yaml = 'name: svc\nvars:\n  INGRESS_PATH: ${DEVSPACE_NAME}\n'
    expect(ingressPathOf(yaml)).toBe('svc')
  })
})

describe('aliasIngressManifest', () => {
  const manifest = aliasIngressManifest({
    replicaId: 'career-service-agents-r1',
    namespace: 'saibhushan',
    host: 'api-saibhushan-cmc.vmock.dev',
    parentIngressPath: 'career-service-agents',
    serviceName: 'career-service-agents-r1-api',
  })
  const js = parseYaml(manifest)

  it('routes /<id>/ to the replica service, rewriting to the parent path', () => {
    expect(js.metadata.name).toBe('career-service-agents-r1-alias')
    expect(js.metadata.namespace).toBe('saibhushan')
    expect(js.metadata.annotations['nginx.ingress.kubernetes.io/use-regex']).toBe('true')
    expect(js.metadata.annotations['nginx.ingress.kubernetes.io/rewrite-target']).toBe(
      '/career-service-agents/$2',
    )
    const rule = js.spec.rules[0]
    expect(rule.host).toBe('api-saibhushan-cmc.vmock.dev')
    expect(rule.http.paths[0].path).toBe('/career-service-agents-r1(/|$)(.*)')
    expect(rule.http.paths[0].backend.service).toEqual({
      name: 'career-service-agents-r1-api',
      port: { number: 80 },
    })
  })
})
