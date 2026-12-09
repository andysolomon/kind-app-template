import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AppConfig, appConfig, type RolloutStrategy } from './app.config.ts'
import type { ImageSource } from './image-source.ts'
import { stageProfile } from './stage-profile.ts'
import { rollout, servingDeploymentManifest, servingServiceAccountManifest } from './workload.ts'

const strategies = ['Recreate', 'RollingUpdate'] as const satisfies readonly RolloutStrategy[]
// Fails typecheck when RolloutStrategy gains a value this test does not cover.
const coversEveryStrategy: [Exclude<RolloutStrategy, (typeof strategies)[number]>] extends [never]
  ? true
  : never = true

const recreate = { type: 'Recreate' }
const rollingUpdate = { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } }

function fixture(overrides: Partial<AppConfig>): AppConfig {
  return { ...appConfig, ...overrides }
}

describe('rollout', () => {
  it('covers every strategy AppConfig accepts', () => {
    assert.equal(coversEveryStrategy, true)
  })

  it('keeps Recreate as Recreate, with no rollingUpdate block', () => {
    assert.deepEqual(rollout(fixture({ strategy: 'Recreate' })), recreate)
  })

  it('never lets a rolling update drop below the serving count', () => {
    assert.deepEqual(rollout(fixture({ strategy: 'RollingUpdate' })), rollingUpdate)
  })

  it('returns only those two shapes, whatever the replica count', () => {
    for (const strategy of strategies) {
      for (const replicas of [1, 2, 3, 10]) {
        const result = rollout(fixture({ strategy, replicas }))
        assert.deepEqual(result, strategy === 'Recreate' ? recreate : rollingUpdate)
      }
    }
  })
})

const build: ImageSource = { kind: 'build' }
const external: ImageSource = { kind: 'external', image: 'ghcr.io/andysolomon/kind-app:abc123', pullSecret: undefined }
const privateExternal: ImageSource = { ...external, pullSecret: 'ghcr-pull' }
// A fixed name, so these tests still pass after scripts/init-app.mjs renames the app.
const config = fixture({ name: 'kind-app' })
const publisherAccount = `${config.name}-image`

describe('servingServiceAccountManifest', () => {
  it('mounts no token and carries no pull secret when the stack builds the image', () => {
    assert.deepEqual(servingServiceAccountManifest(config, 'kind-app', build), {
      apiVersion: 'v1',
      kind: 'ServiceAccount',
      metadata: { name: 'kind-app', namespace: 'kind-app', labels: { 'app.kubernetes.io/name': 'kind-app' } },
      automountServiceAccountToken: false,
    })
  })

  it('adds imagePullSecrets only for an external image that names one', () => {
    assert.equal('imagePullSecrets' in servingServiceAccountManifest(config, 'kind-app', external), false)
    assert.deepEqual(servingServiceAccountManifest(config, 'kind-app', privateExternal).imagePullSecrets, [
      { name: 'ghcr-pull' },
    ])
  })

  it('is the same account on both image paths, so switching prod does not replace it', () => {
    const { imagePullSecrets: _, ...withoutPullSecret } = servingServiceAccountManifest(
      config,
      'kind-app',
      privateExternal,
    )
    assert.deepEqual(withoutPullSecret, servingServiceAccountManifest(config, 'kind-app', build))
  })

  it('is not the publisher ServiceAccount on either path', () => {
    for (const source of [build, external]) {
      assert.notEqual(servingServiceAccountManifest(config, 'kind-app', source).metadata.name, publisherAccount)
    }
  })
})

describe('serving pod ServiceAccount', () => {
  for (const [label, source] of [
    ['build', build],
    ['external', external],
  ] as const) {
    it(`runs on the app's own account with no token (${label} image)`, () => {
      const account = servingServiceAccountManifest(config, 'kind-app', source)
      const { spec } = servingDeploymentManifest(config, stageProfile('live', config), {
        namespace: 'kind-app',
        labels: account.metadata.labels,
        serviceAccountName: account.metadata.name,
        image: 'localhost:5020/kind-app-image:abc123',
        appSecretName: undefined,
      }).spec.template

      assert.equal(spec.serviceAccountName, 'kind-app')
      assert.notEqual(spec.serviceAccountName, publisherAccount)
      assert.equal(spec.automountServiceAccountToken, false)
      assert.equal(account.automountServiceAccountToken, false)
    })
  }
})
