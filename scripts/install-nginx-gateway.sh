#!/usr/bin/env bash
# Install NGINX Gateway Fabric (NGF) v2.6.3: the Gateway API CRDs from that
# ref, NGF's own CRDs, and the NodePort deploy. Every kubectl call carries an
# explicit --context; the current kubectl context is never used.
#
#   scripts/install-nginx-gateway.sh live   # run by `pnpm infra:up`
#   scripts/install-nginx-gateway.sh prod   # once, by hand, on the shared kind cluster
#   scripts/install-nginx-gateway.sh        # same as prod
#
# live: context kind-<name> from infra/app.config.ts. The data plane's listener
#   port 80 is pinned to gatewayNodePort through the class's NginxProxy, and a
#   Gateway with no routes is applied in the app namespace, so
#   http://127.0.0.1:<gatewayHostPort> answers with NGINX's 404.
# prod: the context must be exactly kind-${PROD_KIND_CLUSTER:-prod}, checked by
#   infra/prod-cluster.ts (the rule `pnpm infra:prod` uses) before anything is
#   fetched or applied. kind-readaloud, kind-miniplan, and every other context
#   are refused. No node port is pinned there: the shared cluster maps no host
#   ports, and one class-wide pin would collide across apps.
set -euo pipefail

NGF_VERSION=v2.6.3
NGF_NAMESPACE=nginx-gateway
NGF_CLASS=nginx
NGF_PROXY=nginx-gateway-proxy-config

root=$(cd "$(dirname "$0")/.." && pwd)

usage() {
  echo "usage: scripts/install-nginx-gateway.sh [live|prod]" >&2
  exit 2
}

[ $# -le 1 ] || usage
stage=${1:-prod}
case $stage in
  live | prod) ;;
  *) usage ;;
esac

command -v node >/dev/null 2>&1 || {
  echo "node is not on PATH" >&2
  exit 1
}

# Resolve the target with the stack's own modules. A refused context exits
# here, before kubectl runs.
resolver=$(
  cat <<'JS'
const [prodModule, configModule] = process.argv.slice(1)
const prod = await import(prodModule)
const { existsSync, readFileSync } = await import('node:fs')
const { homedir } = await import('node:os')
const stage = process.env.INSTALL_STAGE
try {
  const { appConfig } = await import(configModule)
  if (appConfig.gatewayClassName !== process.env.NGF_CLASS) {
    throw new Error(
      `gatewayClassName is '${appConfig.gatewayClassName}', but this installer provides class '${process.env.NGF_CLASS}'.`,
    )
  }
  let context
  let kubeconfig = ''
  if (stage === 'prod') {
    const resolved = prod.resolveProdKubeConfig(process.env, {
      home: homedir(),
      exists: existsSync,
      readFile: (path) => readFileSync(path, 'utf8'),
    })
    context = resolved.context
    kubeconfig = resolved.path
  } else {
    context = prod.kindContextForCluster(appConfig.name)
    const prodName = process.env.PROD_KIND_CLUSTER?.trim() || prod.DEFAULT_PROD_KIND_CLUSTER
    if (context === prod.kindContextForCluster(prodName)) {
      throw new Error(`Refusing live install into '${context}': that is the shared prod cluster's context.`)
    }
  }
  console.log([context, kubeconfig, appConfig.name, appConfig.gatewayNodePort, appConfig.gatewayHostPort].join('\n'))
} catch (cause) {
  console.error(`install-nginx-gateway: ${cause instanceof Error ? cause.message : String(cause)}`)
  process.exit(1)
}
JS
)
target=$(INSTALL_STAGE=$stage NGF_CLASS=$NGF_CLASS node --input-type=module -e "$resolver" \
  "$root/infra/prod-cluster.ts" "$root/infra/app.config.ts")
mapfile -t fields <<<"$target"
context=${fields[0]}
kubeconfig=${fields[1]}
app=${fields[2]}
gateway_node_port=${fields[3]}
gateway_host_port=${fields[4]}

for tool in kubectl curl; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "$tool is not on PATH" >&2
    exit 1
  }
done

kube=(kubectl --context "$context")
if [ -n "$kubeconfig" ]; then
  kube=(kubectl --kubeconfig "$kubeconfig" --context "$context")
fi

if ! "${kube[@]}" config get-contexts -o name | grep -qxF "$context"; then
  echo "install-nginx-gateway: kube context '${context}' does not exist. Run pnpm infra:up first." >&2
  exit 1
fi

echo "NGINX Gateway Fabric ${NGF_VERSION} -> ${context} (stage ${stage})"

# Fetch every manifest before applying any of them.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
kubectl kustomize "https://github.com/nginx/nginx-gateway-fabric/config/crd/gateway-api/standard?ref=${NGF_VERSION}" \
  >"$work/gateway-api-crds.yaml"
base="https://raw.githubusercontent.com/nginx/nginx-gateway-fabric/${NGF_VERSION}/deploy"
curl --silent --show-error --fail --location -o "$work/crds.yaml" "$base/crds.yaml"
curl --silent --show-error --fail --location -o "$work/deploy.yaml" "$base/nodeport/deploy.yaml"

"${kube[@]}" apply --server-side -f "$work/gateway-api-crds.yaml"
"${kube[@]}" apply --server-side -f "$work/crds.yaml"
"${kube[@]}" wait --for=condition=Established --timeout=60s \
  crd/gatewayclasses.gateway.networking.k8s.io crd/gateways.gateway.networking.k8s.io crd/nginxproxies.gateway.nginx.org
"${kube[@]}" apply -f "$work/deploy.yaml"
"${kube[@]}" -n "$NGF_NAMESPACE" rollout status deploy/nginx-gateway --timeout=300s
"${kube[@]}" wait --for=condition=Accepted --timeout=120s "gatewayclass/${NGF_CLASS}"

if [ "$stage" = "prod" ]; then
  echo "GatewayClass ${NGF_CLASS} is Accepted on ${context}. No node port pinned and no Gateway applied on prod."
  exit 0
fi

# Pin listener port 80 to the node port kind maps to 127.0.0.1:<gatewayHostPort>.
# The data-plane Service is created per Gateway, so this comes first.
"${kube[@]}" -n "$NGF_NAMESPACE" patch nginxproxy "$NGF_PROXY" --type=merge \
  -p "{\"spec\":{\"kubernetes\":{\"service\":{\"nodePorts\":[{\"port\":${gateway_node_port},\"listenerPort\":80}]}}}}"

# A Gateway with no routes: NGINX answers 404 until an HTTPRoute attaches.
"${kube[@]}" apply -f - <<EOF_GATEWAY
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: ${app}
  namespace: ${app}
spec:
  gatewayClassName: ${NGF_CLASS}
  listeners:
    - name: http
      port: 80
      protocol: HTTP
      allowedRoutes:
        namespaces:
          from: Same
EOF_GATEWAY
"${kube[@]}" -n "$app" wait --for=condition=Programmed --timeout=180s "gateway/${app}"

selector="gateway.networking.k8s.io/gateway-name=${app}"
for _ in $(seq 1 60); do
  if [ -n "$("${kube[@]}" -n "$app" get deploy -l "$selector" -o name 2>/dev/null)" ]; then
    break
  fi
  sleep 2
done
"${kube[@]}" -n "$app" wait --for=condition=Available --timeout=180s deploy -l "$selector"

node_port=$("${kube[@]}" -n "$app" get svc -l "$selector" \
  -o jsonpath='{.items[0].spec.ports[?(@.port==80)].nodePort}')
if [ "$node_port" != "$gateway_node_port" ]; then
  echo "install-nginx-gateway: data-plane Service node port is '${node_port}', not ${gateway_node_port}" >&2
  exit 1
fi

echo "Gateway: http://127.0.0.1:${gateway_host_port} (gateway node port ${gateway_node_port})"
