/**
 * The org's plan and usage from the cloud (`GET /v1/plan`): null while it
 * loads, when the cloud has no plans (404) or can't say; the Plan section
 * is hidden then. Re-read when the account or organization changes.
 */
import { useEffect, useState } from 'react';
import { config } from '../../config';
import { fetchPlan, type Api, type Entitlements } from '../../plans/plan';
import { useServices } from '../../services';
import { useAuthState } from '../../shell/AppProviders';

export function usePlanApi(): Api {
  const { auth } = useServices();
  return {
    baseUrl: config.cloudUrl,
    fetch: (url, init) => fetch(url, init),
    token: () => auth.accessToken(),
  };
}

export function usePlan(): Entitlements | null {
  const api = usePlanApi();
  const { session } = useAuthState();
  const key = `${session?.userId ?? ''}/${session?.organizationId ?? ''}`;
  const [found, setFound] = useState<{
    key: string;
    plan: Entitlements | null;
  } | null>(null);
  useEffect(() => {
    let live = true;
    if (!session?.organizationId) return undefined;
    fetchPlan(api)
      .then((plan) => live && setFound({ key, plan }))
      .catch(() => live && setFound({ key, plan: null }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return found && found.key === key ? found.plan : null;
}
