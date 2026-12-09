import * as Kubernetes from '@alchemy.run/kubernetes'
import * as Effect from 'effect/Effect'
import type { AppConfig } from './app.config.ts'
import type { AppCluster } from './cluster.ts'
import { crdsInstalled, gatewayProbeTarget, type Kubectl, runKubectl } from './gateway.ts'
import { appSecretName } from './secrets.ts'

/**
 * The app Secret from Infisical, through the External Secrets Operator (PRD
 * B-20), when `externalSecrets` is set in infra/app.config.ts. Off by default.
 *
 * One ExternalSecret in the app namespace reads every key in `secretKeys`
 * through the ClusterSecretStore `externalSecrets.store` and writes them into
 * Secret `<name>-env`, the one the serving Deployment already loads with
 * `envFrom` (infra/workload.ts) and Argo CD's rendered Deployment names
 * (infra/argocd.ts). ESO owns that Secret (`creationPolicy: Owner`), so
 * infra/secrets.ts stops writing it from `.env`: one writer per Secret.
 *
 * The store (scripts/install-platform-secret-store.sh) picks the Infisical
 * project and environment. Each app keeps its keys in its own folder named
 * after the app, so a remote key is the absolute path `/<name>/<KEY>`
 * (ESO's Infisical provider reads a leading `/` as a folder path).
 *
 * The stack installs neither ESO nor the store. Unlike the Gateway door
 * (infra/gateway.ts), a missing CRD fails the deploy instead of skipping:
 * without the ExternalSecret the Deployment's `envFrom` names a Secret nobody
 * writes, so the pods would never start.
 */

/** Served by ESO since 0.17; the only version ESO 2.x serves. */
export const EXTERNAL_SECRETS_API_VERSION = 'external-secrets.io/v1'

/** What the stack needs from ESO: the kind it applies and the store kind it names. */
export const EXTERNAL_SECRETS_CRDS = [
  'externalsecrets.external-secrets.io',
  'clustersecretstores.external-secrets.io',
] as const

/**
 * How often ESO re-reads the store. A changed value reaches the Secret within
 * this interval; running pods keep the old env until they restart.
 */
export const EXTERNAL_SECRET_REFRESH_INTERVAL = '1h'

/** The store name when `externalSecrets` is on, otherwise undefined. */
export function externalSecretStore(config: Pick<AppConfig, 'externalSecrets'>): string | undefined {
  return config.externalSecrets === false ? undefined : config.externalSecrets.store
}

/** Whether the stack plans the ExternalSecret (and leaves the app Secret to ESO). */
export function externalSecretPlanned(config: Pick<AppConfig, 'externalSecrets'>): boolean {
  return externalSecretStore(config) !== undefined
}

/** Where a key lives in the store: folder `/<name>`, secret `<KEY>`. */
export function externalSecretRemoteKey(config: Pick<AppConfig, 'name'>, key: string): string {
  return `/${config.name}/${key}`
}

/**
 * The ExternalSecret. `namespace` is a string in tests and the Namespace
 * resource's `name` output in the stack. Throws when `externalSecrets` is off.
 */
export function externalSecretManifest<Namespace = string>(
  config: Pick<AppConfig, 'name' | 'externalSecrets' | 'secretKeys'>,
  namespace: Namespace,
) {
  const store = externalSecretStore(config)
  if (store === undefined) throw new Error('externalSecrets is off; there is no ExternalSecret to build')
  const name = appSecretName(config)
  return {
    apiVersion: EXTERNAL_SECRETS_API_VERSION,
    kind: 'ExternalSecret',
    metadata: { name, namespace },
    spec: {
      refreshInterval: EXTERNAL_SECRET_REFRESH_INTERVAL,
      secretStoreRef: { kind: 'ClusterSecretStore', name: store },
      target: { name, creationPolicy: 'Owner' },
      data: config.secretKeys.map((key) => ({ secretKey: key, remoteRef: { key: externalSecretRemoteKey(config, key) } })),
    },
  }
}

export const provideExternalSecret = (
  cluster: AppCluster,
  namespace: Kubernetes.Manifest,
  config: AppConfig,
  kubectl: Kubectl = runKubectl,
) =>
  Effect.gen(function* () {
    const store = externalSecretStore(config)
    const target = gatewayProbeTarget(cluster, config)
    const installed = yield* Effect.try({
      try: () => crdsInstalled(kubectl, target, EXTERNAL_SECRETS_CRDS, "the External Secrets Operator's CRDs"),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orDie)

    if (!installed) {
      return yield* Effect.die(new Error(missingOperatorMessage(target.context, store ?? '')))
    }

    yield* Kubernetes.Manifest('ExternalSecret', {
      cluster,
      manifest: externalSecretManifest(config, namespace.name),
    })
  })

/** Why the deploy stops when `externalSecrets` is on and ESO is not on the cluster. */
export function missingOperatorMessage(context: string, store: string): string {
  return (
    `externalSecrets is on, but the External Secrets Operator's CRDs (${EXTERNAL_SECRETS_CRDS.join(', ')}) ` +
    `are not on '${context}' (or that context does not exist yet). The stack does not install ESO. ` +
    `Create the cluster with externalSecrets: false, install ESO and ClusterSecretStore '${store}' ` +
    '(README, External Secrets), then deploy again. Nothing was applied.'
  )
}
