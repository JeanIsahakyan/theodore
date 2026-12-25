// Local dev only: a shard token for a container run by hand against
// `wrangler dev` (scripts/dev-container.sh). Signed with the dev
// CLOUD_SHARD_SECRET from .dev.vars; never point it at a deployed Worker.
//
//   node --experimental-strip-types scripts/mint-shard-token.ts \
//     <secret> <user> <org> <space> <device> [ttl_ms]
import { mintShardToken, SHARD_TOKEN_TTL_MS } from '../src/cloud/contract.ts';

const [secret, user, org, space, device, ttl] = process.argv.slice(2);
if (!secret || !user || !org || !space || !device) {
  console.error(
    'usage: mint-shard-token.ts <secret> <user> <org> <space> <device> [ttl_ms]',
  );
  process.exit(2);
}
const token = await mintShardToken(secret, {
  v: 1,
  user,
  org,
  space,
  device,
  exp_ms: Date.now() + (ttl ? Number(ttl) : SHARD_TOKEN_TTL_MS),
});
console.log(token);
