import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AppConfig, appConfig, validateAppConfig } from './app.config.ts'

function fixture(overrides: Partial<AppConfig>): AppConfig {
  return { ...appConfig, ...overrides }
}

describe('appConfig gateway fields', () => {
  it('defaults to class nginx on host 4280 and node port 30280', () => {
    assert.equal(appConfig.gatewayClassName, 'nginx')
    assert.equal(appConfig.gatewayHostPort, 4280)
    assert.equal(appConfig.gatewayNodePort, 30280)
    assert.equal(appConfig.gatewayHostPort, appConfig.hostPort + 80)
    assert.equal(appConfig.gatewayNodePort, appConfig.hostPort + 26080)
    assert.doesNotThrow(() => validateAppConfig(appConfig))
  })

  it('rejects a gateway node port outside 30000-32767', () => {
    for (const gatewayNodePort of [29999, 32768, 80, 30280.5]) {
      assert.throws(
        () => validateAppConfig(fixture({ gatewayNodePort })),
        new RegExp(`^Error: gatewayNodePort must be 30000-32767, got ${gatewayNodePort}$`),
      )
    }
  })

  it('accepts the ends of the node port range', () => {
    for (const gatewayNodePort of [30000, 32767]) {
      assert.doesNotThrow(() => validateAppConfig(fixture({ gatewayNodePort })))
    }
  })

  it('rejects a gateway host port outside 1-65535', () => {
    assert.throws(() => validateAppConfig(fixture({ gatewayHostPort: 0 })), /gatewayHostPort is out of range: 0/)
    assert.throws(
      () => validateAppConfig(fixture({ gatewayHostPort: 65536 })),
      /gatewayHostPort is out of range: 65536/,
    )
  })

  it('rejects gateway ports that collide with the app ports', () => {
    assert.throws(
      () => validateAppConfig(fixture({ gatewayHostPort: appConfig.hostPort })),
      /hostPort, registryPort, and gatewayHostPort must differ/,
    )
    assert.throws(
      () => validateAppConfig(fixture({ gatewayNodePort: appConfig.nodePort })),
      /nodePort and gatewayNodePort must differ/,
    )
  })

  it('rejects a gateway class name that is not a DNS label', () => {
    for (const gatewayClassName of ['', 'NGINX', 'nginx_class', '-nginx']) {
      assert.throws(
        () => validateAppConfig(fixture({ gatewayClassName })),
        /gatewayClassName must be a DNS label/,
      )
    }
  })

  it('still rejects an app node port outside 30000-32767', () => {
    assert.throws(() => validateAppConfig(fixture({ nodePort: 4200 })), /nodePort must be 30000-32767, got 4200/)
  })
})
