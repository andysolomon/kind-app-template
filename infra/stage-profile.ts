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
 * `eks` names GatewayClass `alb` (infra/eks-gatewayclass.yaml, applied by
 * hand), so the AWS Load Balancer Controller turns the same Gateway and
 * HTTPRoute into an ALB. Replicas and strategy still come from app.config.ts,
 * and there is no hostname: the route answers on the ALB's own DNS name.
 *
 * Any other stage throws. The stack resolves the profile before it touches a
 * cluster, so an unknown stage stops there instead of falling through to
 * infra/cluster.ts, which treats every stage other than `prod` and `eks` as
 * `live`.
 */

export const STAGES = ['live', 'prod', 'eks'] as const
export type StageName = (typeof STAGES)[number]

/** The class infra/eks-gatewayclass.yaml defines for the AWS Load Balancer Controller. */
export const EKS_GATEWAY_CLASS_NAME = 'alb'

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
  eks: eksProfile,
}

function kindProfile(config: AppConfig): StageProfile {
  return {
    gatewayClassName: config.gatewayClassName,
    replicas: config.replicas,
    strategy: config.strategy,
    hostname: undefined,
  }
}

function eksProfile(config: AppConfig): StageProfile {
  return { ...kindProfile(config), gatewayClassName: EKS_GATEWAY_CLASS_NAME }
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
