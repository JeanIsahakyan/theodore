/**
 * Where cloud spaces keep what outlives a container, in R2 (`CLOUD_STATE`,
 * docs/cloud-spaces.md "Persistence"):
 *
 * | Key | What | Cap |
 * | --- | --- | --- |
 * | `cloud-state/<org>/<user>/<rs_…>.tar.zst` | the host's store and the agent's session | 512 MiB |
 * | `cloud-cache/<org>/<owner>/<repo>.bundle` | a `git bundle` of the default branch | 2 GiB |
 */

export const STATE_PREFIX = 'cloud-state/';
export const CACHE_PREFIX = 'cloud-cache/';
export const STATE_MAX_BYTES = 512 * 1024 * 1024;
export const CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** The part of `R2Bucket` the state and cache routes use (a fake in tests). */
export type StateBucket = Pick<R2Bucket, 'get' | 'put' | 'delete' | 'list'>;

export const stateKey = (org: string, user: string, space: string) =>
  `${STATE_PREFIX}${org}/${user}/${space}.tar.zst`;

export const cacheKey = (org: string, owner: string, repo: string) =>
  `${CACHE_PREFIX}${org}/${owner.toLowerCase()}/${repo.toLowerCase()}.bundle`;

/**
 * Account deletion (docs/cloud.md "Account deletion"): every state bundle
 * of `user` in `org`. Clone caches are the org's and stay (they hold only
 * what GitHub serves the org anyway; their lifecycle rule drops them).
 * Returns how many objects went.
 */
export async function purgeCloudState(
  bucket: Pick<R2Bucket, 'list' | 'delete'>,
  org: string,
  user: string,
): Promise<number> {
  if (!org || !user || org.includes('/') || user.includes('/')) return 0;
  const prefix = `${STATE_PREFIX}${org}/${user}/`;
  let deleted = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    const keys = page.objects.map((o) => o.key);
    if (keys.length > 0) {
      await bucket.delete(keys);
      deleted += keys.length;
    }
    if (!page.truncated) break;
    cursor = page.cursor;
  }
  return deleted;
}
