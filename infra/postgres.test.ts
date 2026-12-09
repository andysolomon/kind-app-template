import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { POSTGRES_APP_SECRET, postgresCluster } from './postgres.ts'

function keysDeep(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysDeep)
  if (typeof value !== 'object' || value === null) return []
  return Object.entries(value).flatMap(([key, child]) => [key, ...keysDeep(child)])
}

describe('postgresCluster', () => {
  it('emits one CNPG Cluster named postgres in the given namespace', () => {
    const cluster = postgresCluster('kind-app')
    assert.equal(cluster.apiVersion, 'postgresql.cnpg.io/v1')
    assert.equal(cluster.kind, 'Cluster')
    assert.deepEqual(cluster.metadata, { name: 'postgres', namespace: 'kind-app' })
  })

  it('runs one instance on 1Gi with database appdb owned by appuser', () => {
    assert.deepEqual(postgresCluster('kind-app').spec, {
      instances: 1,
      storage: { size: '1Gi' },
      bootstrap: { initdb: { database: 'appdb', owner: 'appuser' } },
    })
  })

  it('names no password or secret, so the operator generates postgres-app', () => {
    const cluster = postgresCluster('kind-app')
    const keys = keysDeep(cluster).map((key) => key.toLowerCase())
    for (const key of keys) {
      assert.equal(key.includes('password'), false, `unexpected key ${key}`)
      assert.equal(key.includes('secret'), false, `unexpected key ${key}`)
    }
    assert.equal(JSON.stringify(cluster).toLowerCase().includes('password'), false)
    assert.equal(POSTGRES_APP_SECRET, 'postgres-app')
  })

  it('passes the namespace through unchanged, so the stack can hand it an output', () => {
    const output = { kind: 'output' } as const
    assert.equal(postgresCluster(output).metadata.namespace, output)
  })
})
