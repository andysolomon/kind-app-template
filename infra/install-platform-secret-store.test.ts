import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { PLATFORM_SECRET_STORE } from './app.config.ts'

const installer = fileURLToPath(new URL('../scripts/install-platform-secret-store.sh', import.meta.url))

function run(args: readonly string[], env: Record<string, string | undefined>) {
  return spawnSync('bash', [installer, ...args], { encoding: 'utf8', env })
}

/** A fake kubectl that knows one context and ESO's CRD, and logs every other call. */
function fakeKubectl(bin: string, marker: string) {
  writeFileSync(
    join(bin, 'kubectl'),
    `#!/bin/sh
case "$*" in
  *"config get-contexts"*) echo kind-demo ;;
  *"get crd clustersecretstores.external-secrets.io"*) exit 0 ;;
  *) echo "$*" >> '${marker}' ;;
esac
`,
  )
  chmodSync(join(bin, 'kubectl'), 0o755)
}

describe('install-platform-secret-store.sh', () => {
  it('publishes the store the app config names', () => {
    const script = readFileSync(installer, 'utf8')
    assert.match(script, new RegExp(`^STORE=${PLATFORM_SECRET_STORE}$`, 'm'))
    assert.match(script, /universalAuthCredentials:/)
    assert.doesNotMatch(script, /kubernetesAuthCredentials/)
  })

  it('refuses another app cluster on --stage prod before reading or applying anything', () => {
    const bin = mkdtempSync(join(tmpdir(), 'platform-store-test-'))
    try {
      const marker = join(bin, 'called')
      writeFileSync(join(bin, 'kubectl'), `#!/bin/sh\necho kubectl >> '${marker}'\n`)
      chmodSync(join(bin, 'kubectl'), 0o755)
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
      assert.equal(existsSync(marker), false, 'kubectl ran')
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('applies nothing without a complete credentials file', () => {
    const bin = mkdtempSync(join(tmpdir(), 'platform-store-test-'))
    try {
      const marker = join(bin, 'called')
      fakeKubectl(bin, marker)
      const partial = join(bin, 'kind-eso.env')
      writeFileSync(partial, 'INFISICAL_CLIENT_ID=abc\n')
      for (const [file, message] of [
        [join(bin, 'absent.env'), /missing or unreadable credentials file/],
        [partial, /must set INFISICAL_CLIENT_ID and INFISICAL_CLIENT_SECRET/],
      ] as const) {
        const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, INFISICAL_KIND_ESO_CREDS_FILE: file }
        const result = run(['--context', 'kind-demo'], env)
        assert.equal(result.status, 1, file)
        assert.match(result.stderr, message)
        assert.match(result.stderr, /Nothing was applied/)
      }
      assert.equal(existsSync(marker), false, 'kubectl applied something')
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('keeps the client secret out of kubectl arguments', () => {
    const bin = mkdtempSync(join(tmpdir(), 'platform-store-test-'))
    try {
      const marker = join(bin, 'called')
      fakeKubectl(bin, marker)
      const creds = join(bin, 'kind-eso.env')
      writeFileSync(creds, 'INFISICAL_CLIENT_ID=id-123\nINFISICAL_CLIENT_SECRET=very-secret-value\n')
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, INFISICAL_KIND_ESO_CREDS_FILE: creds }
      run(['--context', 'kind-demo'], env)
      const calls = readFileSync(marker, 'utf8')
      assert.match(calls, /create secret generic infisical-kind-eso/)
      assert.doesNotMatch(calls, /very-secret-value|id-123/)
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })
})
