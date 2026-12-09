#!/usr/bin/env bash
# Publishes the platform's Infisical store into one kind cluster:
# ClusterSecretStore `platform-infisical` (PLATFORM_SECRET_STORE in
# infra/app.config.ts) and Secret `infisical-kind-eso` with its credentials,
# both for the External Secrets Operator. Run scripts/install-external-secrets.sh
# first.
#
#   scripts/install-platform-secret-store.sh [--stage live|prod] [--context NAME]
#
# The store signs in to Infisical Cloud as machine identity `kind-eso` with
# Universal Auth, and reads project `kind-apps`, environment `dev`, where each
# app keeps its keys in a folder named after the app (`/<name>/<KEY>`). The
# identity and project are the platform repo's (`secrets/README.md` there).
# Kubernetes Auth is not used: Infisical Cloud would have to reach the kind
# API server to review service account tokens, and that server is on loopback.
#
# The client ID and secret come from a local file, never from the command line:
# ${INFISICAL_KIND_ESO_CREDS_FILE:-~/.config/infisical/kind-eso.env}, which sets
# INFISICAL_CLIENT_ID and INFISICAL_CLIENT_SECRET (mode 600).
#
# Stage `live` (the default) targets this app's cluster, KUBE_CONTEXT in
# scripts/app.env, or the cluster named with --context.
# Stage `prod` targets only kube context kind-${PROD_KIND_CLUSTER:-prod}, the
# rule infra/prod-cluster.ts enforces for the deploy. --context and
# PROD_KUBE_CONTEXT may restate that context; any other name (kind-readaloud,
# kind-miniplan, ...) is refused before anything is read or applied.
#
# Every kubectl call passes --context. The current kubectl context is never used.
set -euo pipefail

STORE=platform-infisical
NAMESPACE=external-secrets
CREDENTIALS_SECRET=infisical-kind-eso
INFISICAL_API=https://app.infisical.com/api
INFISICAL_PROJECT=kind-apps
INFISICAL_ENVIRONMENT=dev

root=$(cd "$(dirname "$0")/.." && pwd)

usage() {
  echo "usage: scripts/install-platform-secret-store.sh [--stage live|prod] [--context NAME]" >&2
  exit 2
}

fail() {
  echo "install-platform-secret-store: $*" >&2
  exit 1
}

stage=live
context=
while [ $# -gt 0 ]; do
  case $1 in
    --stage)
      [ $# -ge 2 ] || usage
      stage=$2
      shift 2
      ;;
    --context)
      [ $# -ge 2 ] || usage
      context=$2
      shift 2
      ;;
    -h | --help) usage ;;
    *) usage ;;
  esac
done

# An exported but empty value is an error, as in infra/prod-cluster.ts.
env_value() {
  local name=$1 value
  if [ -z "${!name+set}" ]; then
    return 0
  fi
  value=${!name}
  value=${value#"${value%%[![:space:]]*}"}
  value=${value%"${value##*[![:space:]]}"}
  [ -n "$value" ] || fail "${name} is set but empty."
  printf '%s' "$value"
}

case $stage in
  prod)
    cluster=$(env_value PROD_KIND_CLUSTER)
    cluster=${cluster:-prod}
    [[ $cluster =~ ^[a-z0-9.-]+$ ]] ||
      fail "PROD_KIND_CLUSTER '${cluster}' is not a valid kind cluster name. kind accepts names matching /^[a-z0-9.-]+$/."
    expected="kind-${cluster}"
    env_context=$(env_value PROD_KUBE_CONTEXT)
    for candidate in "$env_context" "$context"; do
      [ -z "$candidate" ] || [ "$candidate" = "$expected" ] ||
        fail "Refusing kube context '${candidate}' for shared prod kind cluster '${cluster}'. kind names that cluster's context '${expected}'. Prod will not install into another app cluster such as kind-readaloud or kind-miniplan. Nothing was applied."
    done
    context=$expected
    ;;
  live)
    if [ -z "$context" ]; then
      # shellcheck disable=SC1091
      source "$root/scripts/app.env"
      context=$KUBE_CONTEXT
    fi
    ;;
  *) usage ;;
esac

[[ $context =~ ^[^[:space:]]+$ ]] || fail "--context must be a single kube context name."

command -v kubectl >/dev/null 2>&1 || fail "kubectl is not on PATH."

kubectl config get-contexts -o name 2>/dev/null | grep -Fxq -- "$context" ||
  fail "Kube context '${context}' is not in your kubeconfig. Create the cluster first; this script does not create one or fall back to another context."

kubectl --context "$context" get crd clustersecretstores.external-secrets.io >/dev/null 2>&1 ||
  fail "The External Secrets Operator is not on '${context}'. Run scripts/install-external-secrets.sh first. Nothing was applied."

creds=${INFISICAL_KIND_ESO_CREDS_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/infisical/kind-eso.env}
[ -f "$creds" ] && [ -r "$creds" ] ||
  fail "missing or unreadable credentials file: ${creds}. It must set INFISICAL_CLIENT_ID and INFISICAL_CLIENT_SECRET for identity kind-eso (platform repo, secrets/README.md). Nothing was applied."

set +x
client_id=$(set -a; INFISICAL_CLIENT_ID=; . "$creds"; printf '%s' "$INFISICAL_CLIENT_ID")
client_secret=$(set -a; INFISICAL_CLIENT_SECRET=; . "$creds"; printf '%s' "$INFISICAL_CLIENT_SECRET")
[ -n "$client_id" ] && [ -n "$client_secret" ] ||
  fail "${creds} must set INFISICAL_CLIENT_ID and INFISICAL_CLIENT_SECRET. Nothing was applied."

# The values go to kubectl as files in a private directory, so they never
# appear in argv (ps) or in the applied YAML on disk outside it.
workdir=$(umask 077 && mktemp -d)
trap 'rm -rf "$workdir"' EXIT
printf '%s' "$client_id" >"$workdir/clientId"
printf '%s' "$client_secret" >"$workdir/clientSecret"
unset client_id client_secret

echo "ClusterSecretStore ${STORE} -> ${context} (Infisical ${INFISICAL_PROJECT}/${INFISICAL_ENVIRONMENT}, identity kind-eso)"
kubectl --context "$context" -n "$NAMESPACE" create secret generic "$CREDENTIALS_SECRET" \
  --from-file=clientId="$workdir/clientId" --from-file=clientSecret="$workdir/clientSecret" \
  --dry-run=client -o yaml |
  kubectl --context "$context" apply -f -

kubectl --context "$context" apply -f - <<EOF
apiVersion: external-secrets.io/v1
kind: ClusterSecretStore
metadata:
  name: ${STORE}
spec:
  provider:
    infisical:
      hostAPI: ${INFISICAL_API}
      auth:
        universalAuthCredentials:
          clientId:
            name: ${CREDENTIALS_SECRET}
            namespace: ${NAMESPACE}
            key: clientId
          clientSecret:
            name: ${CREDENTIALS_SECRET}
            namespace: ${NAMESPACE}
            key: clientSecret
      secretsScope:
        projectSlug: ${INFISICAL_PROJECT}
        environmentSlug: ${INFISICAL_ENVIRONMENT}
        secretsPath: /
EOF

# Ready means ESO signed in to Infisical with these credentials.
kubectl --context "$context" wait --for=condition=Ready --timeout=60s "clustersecretstore/${STORE}" ||
  fail "ClusterSecretStore ${STORE} is not Ready; see kubectl --context ${context} describe clustersecretstore ${STORE}."

echo "ClusterSecretStore ${STORE} is Ready on ${context}."
echo "Next: put each key in Infisical ${INFISICAL_PROJECT}/${INFISICAL_ENVIRONMENT} under /<name>/, then externalSecrets in infra/app.config.ts."
