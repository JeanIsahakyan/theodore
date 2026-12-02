/**
 * The platform under a SpaceContainer, small enough to fake: start a
 * container with an env, signal it, read its state. The Durable Object
 * (src/cloud/space-container.ts) adapts `@cloudflare/containers`'
 * `Container` to it; tests use a FakeContainerRuntime.
 *
 * ```text
 * SpaceLifecycle ─▶ ContainerRuntime.start(env, labels) ─▶ Container.start ─▶ onStart ─▶ lifecycle.onStart
 *                ─▶ ContainerRuntime.stop(SIGTERM | SIGKILL)                ─▶ onStop  ─▶ lifecycle.onStop
 * ```
 */

/** As `@cloudflare/containers` reports it. */
export type RuntimeState =
  'running' | 'healthy' | 'stopping' | 'stopped' | 'stopped_with_code';

export type RuntimeSignal = 'SIGTERM' | 'SIGKILL';

export interface ContainerRuntime {
  /**
   * Starts the container with `env` (its whole environment: never logged,
   * never stored). Resolves once the start was issued.
   */
  start(
    env: Record<string, string>,
    labels: Record<string, string>,
  ): Promise<void>;
  /** Sends a signal; SIGKILL destroys it. */
  stop(signal: RuntimeSignal): Promise<void>;
  state(): Promise<RuntimeState>;
}

/** Up, in the platform's words. */
export const isUp = (s: RuntimeState) =>
  s === 'running' || s === 'healthy' || s === 'stopping';

/**
 * When the lifecycle wants its next tick (the DO alarm). One pending tick
 * at a time: `set` replaces it.
 */
export interface Ticker {
  set(atMs: number): Promise<void>;
  clear(): Promise<void>;
}
