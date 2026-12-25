/**
 * Calls between the Worker and the automation's Durable Objects: a method
 * name and JSON arguments in, the JSON value (or the error's status and
 * code) out. Only the Worker and the DOs hold the bindings, so nothing
 * here is reachable from the internet.
 *
 * ```text
 * remote<T>(stub, path).method(...args) ─POST path {method, args}─▶ serve(target, allowed)
 *   ◀── {value} │ {error: {status, code, message}} ─▶ CloudError
 * ```
 */
import { CloudError } from '../errors';

/** A Durable Object stub, or anything that answers like one. */
export interface FetchTarget {
  fetch(request: Request): Promise<Response>;
}

/** `T`'s methods, each answering a promise (called over a stub). */
export type Remote<T> = {
  [K in keyof T]: T[K] extends (...a: infer A) => infer R
    ? (...a: A) => Promise<Awaited<R>>
    : never;
};

/** Thrown by a served method: answered as `{status, code}`. */
export interface CodedError {
  status?: number;
  code: string;
  message: string;
}

/** A client for `path` on `target`; `headers` go with every call. */
export function remote<T extends object>(
  target: FetchTarget,
  path: string,
  headers: Record<string, string> = {},
): Remote<T> {
  return new Proxy({} as Remote<T>, {
    get: (_t, method) => {
      if (typeof method !== 'string' || method === 'then') return undefined;
      return async (...args: unknown[]) => {
        const res = await target.fetch(
          new Request(`https://automation.internal${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify({ method, args }),
          }),
        );
        let body: { value?: unknown; error?: CodedError };
        try {
          body = (await res.json()) as typeof body;
        } catch {
          throw new CloudError(502, 'cloud.internal', 'automation failed');
        }
        if (body.error) {
          throw new CloudError(
            body.error.status ?? 500,
            body.error.code,
            body.error.message,
          );
        }
        return body.value ?? null;
      };
    },
  });
}

/** Answers one call of `remote` on `target`, if `method` is in `allowed`. */
export async function serve(
  target: object,
  allowed: readonly string[],
  request: Request,
): Promise<Response> {
  let call: { method?: unknown; args?: unknown };
  try {
    call = (await request.json()) as typeof call;
  } catch {
    return failure({
      status: 400,
      code: 'cloud.bad_request',
      message: 'not JSON',
    });
  }
  const method = call.method;
  const args = Array.isArray(call.args) ? call.args : [];
  if (typeof method !== 'string' || !allowed.includes(method)) {
    return failure({
      status: 404,
      code: 'cloud.not_found',
      message: 'no such call',
    });
  }
  const fn = (target as Record<string, unknown>)[method];
  if (typeof fn !== 'function') {
    return failure({
      status: 404,
      code: 'cloud.not_found',
      message: 'no such call',
    });
  }
  try {
    const value: unknown = await (fn as (...a: unknown[]) => unknown).apply(
      target,
      args,
    );
    return Response.json({ value: value ?? null });
  } catch (e) {
    if (e instanceof CloudError) {
      return failure({ status: e.status, code: e.code, message: e.message });
    }
    if (
      e &&
      typeof e === 'object' &&
      'code' in e &&
      typeof e.code === 'string'
    ) {
      return failure({
        status: 409,
        code: e.code,
        message: e instanceof Error ? e.message : e.code,
      });
    }
    console.error('automation.rpc', e instanceof Error ? e.name : typeof e);
    return failure({
      status: 500,
      code: 'cloud.internal',
      message: 'internal error',
    });
  }
}

function failure(e: CodedError & { status: number }): Response {
  return Response.json({ error: e }, { status: 200 });
}
