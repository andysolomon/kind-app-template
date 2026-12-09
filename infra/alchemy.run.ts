/**
 * One app. Stage `live` is its own kind cluster. Stage `prod` joins one
 * shared kind cluster (context `kind-prod` by default) and does not create
 * another node.
 *
 *   namespace
 *     ├─ image Deployment (scaled to zero; builds and pushes the image),
 *     │  or, on prod with PROD_IMAGE, a ServiceAccount and no build
 *     ├─ serving Deployment / Service
 *     ├─ HPA (RollingUpdate only) / PodDisruptionBudget (a floor of 2+ pods)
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
 * pieces: cluster, secrets, workload, exposure, gateway. image-source.ts
 * decides between building the image and running PROD_IMAGE. stage-profile.ts
 * holds the per-stage values; a stage without a profile fails the deploy.
 */
import * as Kubernetes from '@alchemy.run/kubernetes'
import * as Alchemy from 'alchemy'
import * as Effect from 'effect/Effect'
import { appConfig } from './app.config.ts'
import { horizontalPodAutoscaler, replicaFloor } from './autoscale.ts'
import { kubeContextName, provideCluster } from './cluster.ts'
import { podDisruptionBudget } from './disruption.ts'
import { loadLocalEnv, stageFromArgv, usesLocalEnv } from './env.ts'
import { provideExposure } from './exposure.ts'
import { provideGateway } from './gateway.ts'
import { resolveImageSource } from './image-source.ts'
import { postgresCluster } from './postgres.ts'
import { provideSecrets } from './secrets.ts'
import { stageProfile } from './stage-profile.ts'
import { provideWorkload } from './workload.ts'

// Only live reads .env; prod and eks take values from the shell (infra/env.ts).
if (usesLocalEnv(stageFromArgv())) loadLocalEnv()

export default Alchemy.Stack(
  appConfig.stackName,
  {
    providers: Kubernetes.providers(),
    state: Alchemy.localState(),
    secrets: ({ stage }) => (usesLocalEnv(stage) ? [Alchemy.Secrets.DotEnv()] : []),
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage
    // Fails closed on a stage with no profile, before any cluster is touched.
    const profile = yield* Effect.try({
      try: () => stageProfile(stage, appConfig),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orDie)
    // PROD_IMAGE from the shell (only live loads .env); an invalid ref fails here too.
    const imageSource = yield* Effect.try({
      try: () => resolveImageSource(stage, process.env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orDie)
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
    const workload = yield* provideWorkload(cluster, appConfig.name, appConfig, profile, secrets, imageSource)
    yield* provideExposure(cluster, appConfig.name, appConfig, workload, secrets)
    const gateway = yield* provideGateway(cluster, namespace, appConfig, profile, workload.serviceName)

    // HorizontalPodAutoscaler (infra/autoscale.ts): only with RollingUpdate.
    const hpa = horizontalPodAutoscaler(appConfig, profile, namespace.name)
    if (hpa !== undefined) {
      yield* Kubernetes.Manifest('HorizontalPodAutoscaler', { cluster, manifest: hpa })
    }

    // PodDisruptionBudget (infra/disruption.ts): only at a floor of 2+ replicas.
    // With an HPA the floor is its minReplicas, so a drain is never blocked.
    const pdb = podDisruptionBudget(appConfig, { replicas: replicaFloor(profile) }, namespace.name)
    if (pdb !== undefined) {
      yield* Kubernetes.Manifest('PodDisruptionBudget', { cluster, manifest: pdb })
    }

    // Opt-in Postgres (infra/postgres.ts). Needs the CNPG operator on this
    // cluster (scripts/install-cnpg.sh). The operator writes Secret postgres-app.
    if (appConfig.postgres) {
      yield* Kubernetes.Manifest('Postgres', { cluster, manifest: postgresCluster(namespace.name, profile) })
    }

    return {
      // The loopback host ports are extraPortMappings on the per-app live
      // cluster only. Neither prod nor eks has them; on eks the Gateway's
      // address is the ALB's DNS name, which the controller sets later.
      ...(stage === 'live' ? { local: `http://127.0.0.1:${appConfig.hostPort}` } : {}),
      ...(stage === 'live' && gateway.applied ? { gateway: `http://127.0.0.1:${appConfig.gatewayHostPort}` } : {}),
      publish: appConfig.publish,
      kubeContext: kubeContextName(cluster),
      namespace: appConfig.name,
      image: workload.imageUri,
    }
  }),
)
