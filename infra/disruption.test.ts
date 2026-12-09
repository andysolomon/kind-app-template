import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AppConfig, appConfig } from './app.config.ts'
import { podDisruptionBudget } from './disruption.ts'
import { servingLabels } from './workload.ts'

function fixture(overrides: Partial<AppConfig>): AppConfig {
  return { ...appConfig, ...overrides }
}

describe('podDisruptionBudget', () => {
  it('emits nothing for one replica, since minAvailable 1 would block every drain', () => {
    assert.equal(podDisruptionBudget(fixture({ replicas: 1 }), 'kind-app'), undefined)
  })

  it('keeps one pod available for two replicas', () => {
    assert.equal(podDisruptionBudget(fixture({ replicas: 2 }), 'kind-app')?.spec.minAvailable, 1)
  })

  it('keeps two pods available for three replicas', () => {
    assert.equal(podDisruptionBudget(fixture({ replicas: 3 }), 'kind-app')?.spec.minAvailable, 2)
  })

  it('always allows exactly one eviction: never 0, never the full replica count', () => {
    for (const replicas of [2, 3, 5, 10]) {
      const minAvailable = podDisruptionBudget(fixture({ replicas }), 'kind-app')?.spec.minAvailable
      assert.equal(minAvailable, replicas - 1)
    }
  })

  it('is a policy/v1 PodDisruptionBudget named after the app in its namespace', () => {
    const pdb = podDisruptionBudget(fixture({ name: 'demo', replicas: 3 }), 'demo-ns')
    assert.equal(pdb?.apiVersion, 'policy/v1')
    assert.equal(pdb?.kind, 'PodDisruptionBudget')
    assert.deepEqual(pdb?.metadata, { name: 'demo', namespace: 'demo-ns' })
  })

  it('selects the serving pods by the labels the workload builder puts on them', () => {
    const config = fixture({ name: 'demo', replicas: 3 })
    const pdb = podDisruptionBudget(config, 'demo')
    assert.deepEqual(pdb?.spec.selector, { matchLabels: servingLabels(config) })
    assert.deepEqual(pdb?.spec.selector.matchLabels, { 'app.kubernetes.io/name': 'demo' })
  })

  it('passes the namespace through unchanged, so the stack can hand it an output', () => {
    const output = { kind: 'output' } as const
    assert.equal(podDisruptionBudget(fixture({ replicas: 2 }), output)?.metadata.namespace, output)
  })
})
