import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const installer = fileURLToPath(new URL('../scripts/install-external-secrets.sh', import.meta.url))

function run(args: readonly string[], env: Record<string, string | undefined>) {
  return spawnSync('bash', [installer, ...args], { encoding: 'utf8', env })
}

describe('install-external-secrets.sh', () => {
  it('pins a release and its sha256', () => {
    const script = readFileSync(installer, 'utf8')
    assert.match(script, /^VERSION=v\d+\.\d+\.\d+$/m)
    assert.match(script, /^MANIFEST_SHA256=[0-9a-f]{64}$/m)
  })

  it('refuses another app cluster on --stage prod before downloading or applying anything', () => {
    const bin = mkdtempSync(join(tmpdir(), 'external-secrets-test-'))
    try {
      const marker = join(bin, 'called')
      for (const tool of ['kubectl', 'curl']) {
        writeFileSync(join(bin, tool), `#!/bin/sh\necho ${tool} >> '${marker}'\n`)
        chmodSync(join(bin, tool), 0o755)
      }
      for (const [args, extra] of [
        [['--stage', 'prod'], { PROD_KUBE_CONTEXT: 'kind-miniplan' }],
        [['--stage', 'prod', '--context', 'kind-readaloud'], {}],
      ] as const) {
        const env: Record<string, string | undefined> = { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...extra }
        delete env.PROD_KIND_CLUSTER
        if (!('PROD_KUBE_CONTEXT' in extra)) delete env.PROD_KUBE_CONTEXT
        const result = run(args, env)
        assert.equal(result.status, 1, args.join(' '))
        assert.match(result.stderr, /Refusing kube context 'kind-(miniplan|readaloud)'/)
        assert.match(result.stderr, /Nothing was applied/)
      }
      assert.equal(existsSync(marker), false, 'kubectl or curl ran')
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })
})
