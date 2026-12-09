#!/usr/bin/env bash
# Installs the External Secrets Operator (external-secrets/external-secrets)
# into one kind cluster, from the pinned release manifest, in namespace
# external-secrets. The app stack never installs ESO; with `externalSecrets`
# on in infra/app.config.ts it fails until ESO's CRDs exist.
#
# It installs the operator only. The ClusterSecretStore (Infisical) and its
# credentials are the platform repo's (README, External Secrets).
#
#   scripts/install-external-secrets.sh [--stage live|prod] [--context NAME]
#
# Stage `live` (the default) targets this app's cluster, KUBE_CONTEXT in
# scripts/app.env, or the cluster named with --context.
# Stage `prod` targets only kube context kind-${PROD_KIND_CLUSTER:-prod}, the
# rule infra/prod-cluster.ts enforces for the deploy. --context and
# PROD_KUBE_CONTEXT may restate that context; any other name (kind-readaloud,
# kind-miniplan, ...) is refused before anything is downloaded or applied.
#
# Every kubectl call passes --context. The current kubectl context is never used.
set -euo pipefail

VERSION=v2.15.0
MANIFEST_URL="https://github.com/external-secrets/external-secrets/releases/download/${VERSION}/external-secrets.yaml"
# sha256 of external-secrets.yaml as published on the ${VERSION} release.
MANIFEST_SHA256=34cf25e951da2aeefe465e6767036272a1db1f713b9be6a1b7bc811ae9a739c2
# The release manifest is rendered for namespace `default`; it is rewritten to
# this one after the checksum passes.
NAMESPACE=external-secrets
DEPLOYMENTS=(external-secrets external-secrets-cert-controller external-secrets-webhook)

root=$(cd "$(dirname "$0")/.." && pwd)

usage() {
  echo "usage: scripts/install-external-secrets.sh [--stage live|prod] [--context NAME]" >&2
  exit 2
}

fail() {
  echo "install-external-secrets: $*" >&2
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
command -v curl >/dev/null 2>&1 || fail "curl is not on PATH."
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is not on PATH."

kubectl config get-contexts -o name 2>/dev/null | grep -Fxq -- "$context" ||
  fail "Kube context '${context}' is not in your kubeconfig. Create the cluster first; this script does not create one or fall back to another context."

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
published="$workdir/external-secrets.yaml"
manifest="$workdir/external-secrets.${NAMESPACE}.yaml"

echo "External Secrets Operator ${VERSION} -> ${context} (namespace ${NAMESPACE})"
curl --silent --show-error --fail --location --max-time 120 --output "$published" "$MANIFEST_URL"
echo "${MANIFEST_SHA256}  ${published}" | sha256sum --check --quiet - ||
  fail "external-secrets.yaml does not match the pinned sha256 for ${VERSION}. Nothing was applied."

# Exactly these three spellings of `default` name the install namespace in
# this release (16 + 2 + 1 lines). Anything else left over means the manifest
# is not the one this rewrite was written for.
sed -e "s/^\( *namespace: \)default\$/\1${NAMESPACE}/" \
  -e "s/--\(service\|secret\)-namespace=default\$/--\1-namespace=${NAMESPACE}/" \
  -e "s/external-secrets-webhook\.default\.svc/external-secrets-webhook.${NAMESPACE}.svc/" \
  "$published" >"$manifest"
[ "$(grep -c "namespace: ${NAMESPACE}\$" "$manifest")" -eq 16 ] &&
  [ "$(grep -c -- "-namespace=${NAMESPACE}\$" "$manifest")" -eq 2 ] &&
  [ "$(grep -c "external-secrets-webhook\.${NAMESPACE}\.svc" "$manifest")" -eq 1 ] &&
  ! grep -q "namespace: default\$\|-namespace=default\$\|\.default\.svc" "$manifest" ||
  fail "could not move the ${VERSION} manifest to namespace ${NAMESPACE}. Nothing was applied."

kubectl --context "$context" create namespace "$NAMESPACE" --dry-run=client -o yaml |
  kubectl --context "$context" apply -f -
# Server-side: the CRDs are too large for client-side apply's annotation.
kubectl --context "$context" apply --server-side --force-conflicts -f "$manifest"
for deployment in "${DEPLOYMENTS[@]}"; do
  kubectl --context "$context" -n "$NAMESPACE" rollout status "deployment/${deployment}" --timeout=180s
done
kubectl --context "$context" wait --for=condition=Established --timeout=60s \
  crd/externalsecrets.external-secrets.io crd/clustersecretstores.external-secrets.io

echo "External Secrets Operator ${VERSION} is running on ${context}."
echo "Next: the ClusterSecretStore from the platform repo, then externalSecrets in infra/app.config.ts."
