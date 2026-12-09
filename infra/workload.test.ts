import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AppConfig, appConfig, type RolloutStrategy } from './app.config.ts'
import { rollout } from './workload.ts'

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
