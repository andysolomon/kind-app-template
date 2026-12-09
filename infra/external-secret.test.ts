import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AppConfig, appConfig, PLATFORM_SECRET_STORE, validateAppConfig } from './app.config.ts'
import { renderArgocdTree } from './argocd.ts'
import { type AppObject, plannedObjects } from './deploy-mode.ts'
import {
  EXTERNAL_SECRETS_CRDS,
  externalSecretManifest,
  externalSecretPlanned,
  externalSecretStore,
  missingOperatorMessage,
} from './external-secret.ts'
import { crdsInstalled, type Kubectl, type KubectlResult } from './gateway.ts'
import type { ImageSource } from './image-source.ts'
import { appSecretName, envSecretKeys, resolvedAppSecretName } from './secrets.ts'
import { STAGES, stageProfile } from './stage-profile.ts'

const on: Partial<AppConfig> = {
  externalSecrets: { store: PLATFORM_SECRET_STORE },
  secretKeys: ['API_KEY', 'MAPBOX_TOKEN'],
}

function fixture(overrides: Partial<AppConfig>): AppConfig {
  return { ...appConfig, ...overrides }
}

const build: ImageSource = { kind: 'build' }

function plan(overrides: Partial<AppConfig>, stage = 'live'): AppObject[] {
  const config = fixture(overrides)
  return [...plannedObjects(config, stageProfile(stage, config), build)]
}

describe('externalSecrets gate', () => {
  it('is off by default', () => {
    assert.equal(appConfig.externalSecrets, false)
    assert.equal(externalSecretPlanned(appConfig), false)
    assert.equal(externalSecretStore(appConfig), undefined)
  })

  it('names the store platform will publish', () => {
    assert.equal(PLATFORM_SECRET_STORE, 'platform-infisical')
  })

  it('plans no ExternalSecret with the gate off, in either deploy mode and on every stage, even with secretKeys', () => {
    for (const deploy of ['alchemy', 'argocd'] as const) {
      for (const stage of STAGES) {
        assert.ok(!plan({ deploy, secretKeys: ['API_KEY'] }, stage).includes('ExternalSecret'), `${deploy}/${stage}`)
      }
    }
  })

  it('plans the ExternalSecret with the gate on, in both deploy modes (it is never Argo CD’s)', () => {
    for (const deploy of ['alchemy', 'argocd'] as const) {
      for (const stage of STAGES) {
        assert.ok(plan({ ...on, deploy }, stage).includes('ExternalSecret'), `${deploy}/${stage}`)
      }
    }
  })

  it('changes nothing else in the plan', () => {
    for (const deploy of ['alchemy', 'argocd'] as const) {
      const off = plan({ deploy, secretKeys: on.secretKeys })
      assert.deepEqual(
        plan({ ...on, deploy }).filter((object) => object !== 'ExternalSecret').sort(),
        [...off].sort(),
      )
    }
  })
})

describe('validateAppConfig externalSecrets', () => {
  it('accepts false and a store with keys', () => {
    assert.doesNotThrow(() => validateAppConfig(fixture({ externalSecrets: false })))
    assert.doesNotThrow(() => validateAppConfig(fixture(on)))
    assert.doesNotThrow(() => validateAppConfig(fixture({ ...on, externalSecrets: { store: 'infisical.platform' } })))
  })

  it('rejects the gate on with no secretKeys: there is nothing to pull', () => {
    assert.throws(
      () => validateAppConfig(fixture({ ...on, secretKeys: [] })),
      /^Error: externalSecrets is on but secretKeys is empty/,
    )
  })

  it('rejects a store name Kubernetes would reject', () => {
    for (const store of ['', 'Platform', 'platform_infisical', '-platform', 'a'.repeat(254)]) {
      assert.throws(
        () => validateAppConfig(fixture({ ...on, externalSecrets: { store } })),
        /externalSecrets\.store must be a ClusterSecretStore name/,
      )
    }
  })

  it('rejects anything that is not false or { store }', () => {
    for (const externalSecrets of [true, 'platform-infisical', null, [], {}] as unknown[]) {
      assert.throws(
        () => validateAppConfig(fixture({ ...on, externalSecrets } as Partial<AppConfig>)),
        /externalSecrets/,
      )
    }
  })
})

describe('externalSecretManifest', () => {
  const config = fixture({ ...on, name: 'demo' })
  const manifest = externalSecretManifest(config, 'demo')

  it('is an external-secrets.io/v1 ExternalSecret in the app namespace', () => {
    assert.equal(manifest.apiVersion, 'external-secrets.io/v1')
    assert.equal(manifest.kind, 'ExternalSecret')
    assert.deepEqual(manifest.metadata, { name: 'demo-env', namespace: 'demo' })
  })

  it('reads through the ClusterSecretStore from the config', () => {
    assert.deepEqual(manifest.spec.secretStoreRef, { kind: 'ClusterSecretStore', name: 'platform-infisical' })
    const other = externalSecretManifest({ ...config, externalSecrets: { store: 'elsewhere' } }, 'demo')
    assert.equal(other.spec.secretStoreRef.name, 'elsewhere')
  })

  it('owns the Secret the Deployment already loads with envFrom', () => {
    assert.deepEqual(manifest.spec.target, { name: appSecretName(config), creationPolicy: 'Owner' })
    assert.equal(manifest.spec.target.name, resolvedAppSecretName(config, 0))
  })

  it("pulls each secretKey from the app's own folder, in order, and nothing else", () => {
    assert.deepEqual(manifest.spec.data, [
      { secretKey: 'API_KEY', remoteRef: { key: '/demo/API_KEY' } },
      { secretKey: 'MAPBOX_TOKEN', remoteRef: { key: '/demo/MAPBOX_TOKEN' } },
    ])
    assert.ok(!('dataFrom' in manifest.spec))
  })

  it('refreshes hourly', () => {
    assert.equal(manifest.spec.refreshInterval, '1h')
  })

  it('refuses to build with the gate off', () => {
    assert.throws(() => externalSecretManifest(fixture({ secretKeys: ['API_KEY'] }), 'demo'), /externalSecrets is off/)
  })
})

describe('the app Secret with the gate on', () => {
  it('reads no key from .env, so infra/secrets.ts plans no AppSecret', () => {
    assert.deepEqual(envSecretKeys(fixture(on)), [])
    assert.deepEqual(envSecretKeys(fixture({ secretKeys: ['API_KEY'] })), ['API_KEY'])
  })

  it('still names <name>-env for envFrom, even though .env supplied nothing', () => {
    assert.equal(resolvedAppSecretName(fixture(on), 0), 'kind-app-env')
  })

  it('is unchanged with the gate off: named only when .env supplied a key', () => {
    assert.equal(resolvedAppSecretName(appConfig, 0), undefined)
    assert.equal(resolvedAppSecretName(appConfig, 1), 'kind-app-env')
  })

  it('leaves the Argo CD tree unchanged: its Deployment already names <name>-env for any secretKeys', () => {
    const source = {
      repoURL: 'https://github.com/o/kind-app.git',
      targetRevision: 'main',
      imageTag: 'a'.repeat(40),
    }
    const keys = { secretKeys: on.secretKeys }
    assert.deepEqual(renderArgocdTree(fixture({ ...on, deploy: 'argocd' }), source), renderArgocdTree(fixture({ ...keys, deploy: 'argocd' }), source))
  })
})

describe('missing ESO CRDs', () => {
  const ok = (stdout: string): KubectlResult => ({ status: 0, stdout, stderr: '' })
  const notFound: KubectlResult = {
    status: 1,
    stdout: '',
    stderr:
      'Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io "externalsecrets.external-secrets.io" not found',
  }

  it('asks the target context for both ESO CRDs and is false when one is NotFound', () => {
    const calls: (readonly string[])[] = []
    const kubectl: Kubectl = (args) => {
      calls.push(args)
      return args.includes('get-contexts') ? ok('kind-demo\n') : notFound
    }
    assert.equal(crdsInstalled(kubectl, { context: 'kind-demo' }, EXTERNAL_SECRETS_CRDS, 'ESO'), false)
    const crdCall = calls[1] ?? []
    assert.deepEqual(crdCall.slice(0, 2), ['--context', 'kind-demo'])
    for (const crd of EXTERNAL_SECRETS_CRDS) assert.ok(crdCall.includes(crd))
  })

  it('names the label in an unexpected kubectl error', () => {
    const kubectl: Kubectl = (args) =>
      args.includes('get-contexts') ? ok('kind-demo\n') : { status: 1, stdout: '', stderr: 'connection refused' }
    assert.throws(
      () => crdsInstalled(kubectl, { context: 'kind-demo' }, EXTERNAL_SECRETS_CRDS, "the External Secrets Operator's CRDs"),
      /Could not check for the External Secrets Operator's CRDs on 'kind-demo': connection refused/,
    )
  })

  it('fails the deploy with a message that says what to install and that nothing was applied', () => {
    const message = missingOperatorMessage('kind-demo', 'platform-infisical')
    assert.match(message, /not on 'kind-demo'/)
    assert.match(message, /does not install ESO/)
    assert.match(message, /ClusterSecretStore 'platform-infisical'/)
    assert.match(message, /Nothing was applied/)
  })
})
