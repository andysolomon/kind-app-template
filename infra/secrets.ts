import * as Kubernetes from '@alchemy.run/kubernetes'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import type { AppConfig } from './app.config.ts'
import type { AppCluster } from './cluster.ts'

export interface ResolvedSecrets {
  /**
   * Set when at least one configured key was present, or always with
   * `externalSecrets` on, where ESO writes the Secret (infra/external-secret.ts).
   */
  readonly appSecretName: string | undefined
  /** Set only for `publish: "named"`. */
  readonly tunnelSecretName: string | undefined
}

/** The app Secret's name. Argo CD's rendered Deployment (infra/argocd.ts) names it too. */
export function appSecretName(config: Pick<AppConfig, 'name'>): string {
  return `${config.name}-env`
}

/** The keys copied from `.env` into the app Secret: none when ESO writes it (`externalSecrets`). */
export function envSecretKeys(config: Pick<AppConfig, 'externalSecrets' | 'secretKeys'>): readonly string[] {
  return config.externalSecrets === false ? config.secretKeys : []
}

/**
 * The Secret the serving Deployment loads with `envFrom`, given how many keys
 * `.env` supplied: `<name>-env` when ESO writes it or a key was found, else none.
 */
export function resolvedAppSecretName(
  config: Pick<AppConfig, 'name' | 'externalSecrets'>,
  envKeysFound: number,
): string | undefined {
  return config.externalSecrets !== false || envKeysFound > 0 ? appSecretName(config) : undefined
}

/**
 * Copy opted-in keys from the local environment into a Kubernetes Secret.
 * Missing keys are skipped, so a checkout with no `.env` still deploys.
 * Values are `Redacted`: the applier unwraps them on the wire and state,
 * logs, and errors keep the placeholder.
 *
 * With `externalSecrets` on, ESO writes the app Secret from the platform's
 * store (infra/external-secret.ts), so nothing is read from `.env` for it and
 * no `AppSecret` is planned; the Deployment still loads it by name.
 *
 * A named tunnel reads `CLOUDFLARE_TUNNEL_TOKEN` into its own Secret, which
 * is not mounted into the app.
 */
export const provideSecrets = (
  cluster: AppCluster,
  namespace: string,
  config: AppConfig,
) =>
  Effect.gen(function* () {
    const pairs: Array<readonly [string, Redacted.Redacted<string>]> = []
    for (const key of envSecretKeys(config)) {
      const value = yield* Config.option(Config.Redacted(key))
      if (Option.isNone(value)) continue
      if (Redacted.value(value.value).length === 0) continue
      pairs.push([key, value.value])
    }

    const secretName = resolvedAppSecretName(config, pairs.length)
    if (pairs.length > 0) {
      yield* Kubernetes.Manifest('AppSecret', {
        cluster,
        manifest: {
          apiVersion: 'v1',
          kind: 'Secret',
          metadata: { name: appSecretName(config), namespace },
          type: 'Opaque',
          stringData: Object.fromEntries(pairs),
        },
      })
    }

    if (config.publish !== 'named') {
      return { appSecretName: secretName, tunnelSecretName: undefined } satisfies ResolvedSecrets
    }

    const token = yield* Config.Redacted('CLOUDFLARE_TUNNEL_TOKEN')
    if (Redacted.value(token).length === 0) {
      return yield* Effect.die(new Error('CLOUDFLARE_TUNNEL_TOKEN is empty'))
    }
    const tunnelSecretName = `${config.name}-tunnel`
    yield* Kubernetes.Manifest('TunnelSecret', {
      cluster,
      manifest: {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name: tunnelSecretName, namespace },
        type: 'Opaque',
        stringData: { CLOUDFLARE_TUNNEL_TOKEN: token },
      },
    })
    return { appSecretName: secretName, tunnelSecretName } satisfies ResolvedSecrets
  })
