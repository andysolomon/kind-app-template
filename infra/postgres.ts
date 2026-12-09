/**
 * One CloudNativePG `Cluster`: a single Postgres instance on a 1Gi PVC, with
 * database `appdb` owned by `appuser`.
 *
 * The spec names no password and no Secret. On bootstrap the operator
 * generates the owner's password and writes Secret `postgres-app` (keys
 * include `username`, `password`, `host`, `port`, `dbname`, `uri`) in the
 * same namespace. The data lives on the instance's PVC, so deleting pod
 * `postgres-1` keeps it.
 *
 * The CRD comes from the operator (`scripts/install-cnpg.sh`), which has to
 * be installed on the cluster before the stack applies this.
 */

export const POSTGRES_CLUSTER_NAME = 'postgres'
export const POSTGRES_DATABASE = 'appdb'
export const POSTGRES_OWNER = 'appuser'
/** CNPG names the owner's credentials Secret `<cluster>-app`. */
export const POSTGRES_APP_SECRET = `${POSTGRES_CLUSTER_NAME}-app`

export type PostgresClusterManifest<Namespace> = {
  readonly apiVersion: 'postgresql.cnpg.io/v1'
  readonly kind: 'Cluster'
  readonly metadata: { readonly name: string; readonly namespace: Namespace }
  readonly spec: {
    readonly instances: number
    readonly storage: { readonly size: string }
    readonly bootstrap: {
      readonly initdb: { readonly database: string; readonly owner: string }
    }
  }
}

/**
 * `namespace` is a plain name in tests and the Namespace resource's output in
 * the stack, so the Cluster is applied after its namespace exists.
 */
export function postgresCluster<Namespace = string>(
  namespace: Namespace,
): PostgresClusterManifest<Namespace> {
  return {
    apiVersion: 'postgresql.cnpg.io/v1',
    kind: 'Cluster',
    metadata: { name: POSTGRES_CLUSTER_NAME, namespace },
    spec: {
      instances: 1,
      storage: { size: '1Gi' },
      bootstrap: {
        initdb: { database: POSTGRES_DATABASE, owner: POSTGRES_OWNER },
      },
    },
  }
}
