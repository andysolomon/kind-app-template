/**
 * One app. Stage `live` is its own kind cluster. Stage `prod` joins one
 * shared kind cluster (context `kind-prod` by default) and does not create
 * another node.
 *
 *   namespace
 *     ├─ image Deployment (scaled to zero; builds and pushes the image)
 *     ├─ serving Deployment / Service
 *     ├─ Gateway / HTTPRoute (once the Gateway API CRDs are installed)
 *     ├─ optional cloudflared tunnel
 *     └─ optional CloudNativePG Cluster `postgres` (`postgres: true`)
 *
 *   pnpm infra:up        create or update the per-app cluster, NGF, and the Gateway
 *   pnpm infra:plan      show what would change on that cluster
 *   pnpm infra:down      tear that cluster down
 *   pnpm infra:prod      deploy into the shared kind cluster
 *   pnpm infra:prod:down remove this app from that cluster
 *   pnpm url             print the local address, and the quick-tunnel address
 *
 * Change the app in app.config.ts. The modules next to this file are the
 * pieces: cluster, secrets, workload, exposure, gateway.
 */
import * as Kubernetes from '@alchemy.run/kubernetes'
import * as Alchemy from 'alchemy'
import * as Effect from 'effect/Effect'
import { appConfig } from './app.config.ts'
import { kubeContextName, provideCluster } from './cluster.ts'
import { podDisruptionBudget } from './disruption.ts'
import { loadLocalEnv, stageFromArgv } from './env.ts'
import { provideExposure } from './exposure.ts'
import { provideGateway } from './gateway.ts'
import { postgresCluster } from './postgres.ts'
import { provideSecrets } from './secrets.ts'
import { provideWorkload } from './workload.ts'

if (stageFromArgv() !== 'prod') loadLocalEnv()

export default Alchemy.Stack(
  appConfig.stackName,
  {
    providers: Kubernetes.providers(),
    state: Alchemy.localState(),
    secrets: ({ stage }) => (stage === 'prod' ? [] : [Alchemy.Secrets.DotEnv()]),
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage
    const cluster = yield* provideCluster(appConfig)
    const namespace = yield* Kubernetes.Manifest('Namespace', {
      cluster,
      manifest: {
        apiVersion: 'v1',
        kind: 'Namespace',
        metadata: { name: appConfig.name },
      },
    })

    const secrets = yield* provideSecrets(cluster, appConfig.name, appConfig)
    const workload = yield* provideWorkload(cluster, appConfig.name, appConfig, secrets)
    yield* provideExposure(cluster, appConfig.name, appConfig, workload, secrets)
    const gateway = yield* provideGateway(cluster, namespace, appConfig, workload.serviceName)

    // PodDisruptionBudget (infra/disruption.ts): only at 2+ replicas.
    const pdb = podDisruptionBudget(appConfig, namespace.name)
    if (pdb !== undefined) {
      yield* Kubernetes.Manifest('PodDisruptionBudget', { cluster, manifest: pdb })
    }

    // Opt-in Postgres (infra/postgres.ts). Needs the CNPG operator on this
    // cluster (scripts/install-cnpg.sh). The operator writes Secret postgres-app.
    if (appConfig.postgres) {
      yield* Kubernetes.Manifest('Postgres', { cluster, manifest: postgresCluster(namespace.name) })
    }

    return {
      // The loopback host port is an extraPortMapping on the per-app live
      // cluster. The shared prod cluster is not given that mapping.
      ...(stage === 'prod' ? {} : { local: `http://127.0.0.1:${appConfig.hostPort}` }),
      ...(stage !== 'prod' && gateway.applied ? { gateway: `http://127.0.0.1:${appConfig.gatewayHostPort}` } : {}),
      publish: appConfig.publish,
      kubeContext: kubeContextName(cluster),
      namespace: appConfig.name,
      image: workload.imageUri,
    }
  }),
)
