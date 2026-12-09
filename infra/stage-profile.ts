import type { AppConfig, RolloutStrategy } from './app.config.ts'

/**
 * The values that differ per Alchemy stage, in one record. The Gateway
 * (infra/gateway.ts) and the serving Deployment (infra/workload.ts) read them
 * from here, not from `appConfig`, so every stage shares one set of builders.
 * It stands in for the kind and EKS overlays of a kustomize layout.
 *
 * `live` and `prod` both run NGINX Gateway Fabric on kind, so both take the
 * class, replica count and strategy from app.config.ts and set no hostname.
 * The HTTPRoute then matches any Host.
 *
 * Any other stage throws. The stack resolves the profile before it touches a
 * cluster, so an unknown stage stops there instead of falling through to
 * infra/cluster.ts, which treats every stage other than `prod` as `live`.
 */

export const STAGES = ['live', 'prod'] as const
export type StageName = (typeof STAGES)[number]

export interface StageProfile {
  readonly gatewayClassName: string
  readonly replicas: number
  readonly strategy: RolloutStrategy
  /** Set on the HTTPRoute as its only hostname. `undefined` matches any Host. */
  readonly hostname: string | undefined
}

const profiles: Record<StageName, (config: AppConfig) => StageProfile> = {
  live: kindProfile,
  prod: kindProfile,
}

function kindProfile(config: AppConfig): StageProfile {
  return {
    gatewayClassName: config.gatewayClassName,
    replicas: config.replicas,
    strategy: config.strategy,
    hostname: undefined,
  }
}

export function isStageName(stage: string): stage is StageName {
  return (STAGES as readonly string[]).includes(stage)
}

export function stageProfile(stage: string, config: AppConfig): StageProfile {
  if (!isStageName(stage)) {
    throw new Error(`Unknown stage '${stage}'. This stack has a profile for: ${STAGES.join(', ')}.`)
  }
  return profiles[stage](config)
}
