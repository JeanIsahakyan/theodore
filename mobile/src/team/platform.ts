/**
 * The app's team client and storage: the platform's `fetch` against the
 * configured cloud, the data storage the saved spaces use. No React Native
 * here (Node tests import the account hooks that use `teamData`).
 */
import type { HttpFetch } from '../auth/workos';
import { config } from '../config';
import { createDataStorage, type DataStorage } from '../fleet/data';
import { createTeamApi, type TeamApi } from './client';

const httpFetch: HttpFetch = async (url, init) => {
  const res = await fetch(url, init);
  return { status: res.status, text: () => res.text() };
};

let data: DataStorage | null = null;
export function teamData(): DataStorage {
  data ??= createDataStorage();
  return data;
}

let api: TeamApi | null = null;
export function teamApi(): TeamApi {
  api ??= createTeamApi(config.cloudUrl, httpFetch);
  return api;
}
