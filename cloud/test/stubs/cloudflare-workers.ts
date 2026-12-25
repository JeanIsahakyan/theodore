// `cloudflare:workers` outside workerd: the OAuth provider only checks
// whether a handler class extends `WorkerEntrypoint` (ours are objects);
// `@cloudflare/containers` extends both classes at import time (the
// SpaceContainer DOs themselves are tested through src/cloud/space.ts).
export class WorkerEntrypoint {
  constructor(
    readonly ctx?: unknown,
    readonly env?: unknown,
  ) {}
}
export class DurableObject {
  constructor(
    readonly ctx?: unknown,
    readonly env?: unknown,
  ) {}
}
