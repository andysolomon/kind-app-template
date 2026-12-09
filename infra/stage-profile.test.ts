import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AppConfig, appConfig } from './app.config.ts'
import { EKS_GATEWAY_CLASS_NAME, isStageName, STAGES, stageProfile } from './stage-profile.ts'

describe('stageProfile', () => {
  it('resolves live to class nginx, the template replicas and strategy, and no hostname', () => {
    assert.deepEqual(stageProfile('live', appConfig), {
      gatewayClassName: 'nginx',
      replicas: 1,
      strategy: 'Recreate',
      hostname: undefined,
    })
  })

  it('resolves prod to the same values: shared prod is also kind with NGINX Gateway Fabric', () => {
    assert.deepEqual(stageProfile('prod', appConfig), stageProfile('live', appConfig))
  })

  it('follows app.config.ts on live and prod', () => {
    const stateless: AppConfig = { ...appConfig, gatewayClassName: 'edge', replicas: 3, strategy: 'RollingUpdate' }
    for (const stage of ['live', 'prod']) {
      assert.deepEqual(stageProfile(stage, stateless), {
        gatewayClassName: 'edge',
        replicas: 3,
        strategy: 'RollingUpdate',
        hostname: undefined,
      })
    }
  })

  it('resolves eks to class alb, the template replicas and strategy, and no hostname', () => {
    assert.equal(EKS_GATEWAY_CLASS_NAME, 'alb')
    assert.deepEqual(stageProfile('eks', appConfig), {
      gatewayClassName: 'alb',
      replicas: 1,
      strategy: 'Recreate',
      hostname: undefined,
    })
  })

  it("takes eks's replicas and strategy from app.config.ts but never its class", () => {
    const stateless: AppConfig = { ...appConfig, gatewayClassName: 'edge', replicas: 3, strategy: 'RollingUpdate' }
    assert.deepEqual(stageProfile('eks', stateless), {
      gatewayClassName: 'alb',
      replicas: 3,
      strategy: 'RollingUpdate',
      hostname: undefined,
    })
  })

  it('has profiles for live, prod and eks only', () => {
    assert.deepEqual([...STAGES], ['live', 'prod', 'eks'])
    for (const stage of STAGES) assert.equal(isStageName(stage), true)
  })

  it('fails closed on any other stage', () => {
    for (const stage of ['dev', 'staging', 'Live', 'PROD', 'EKS', ' eks', 'eks-dev', ' live', '', 'dev_andy']) {
      assert.equal(isStageName(stage), false)
      assert.throws(
        () => stageProfile(stage, appConfig),
        (error: unknown) =>
          error instanceof Error &&
          error.message === `Unknown stage '${stage}'. This stack has a profile for: live, prod, eks.`,
      )
    }
  })
})
