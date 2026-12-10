import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { LatestRelease, UpdateStatus } from '@web/api';
import type { ReleaseNotes } from '@web/lib/release';
import { parseNotes } from '../../../web/scripts/release-notes.mjs';
import { hasNativeRuntime, mobileApi } from '../mobile-api';
import { MOBILE_REPO, RELEASES_URL } from './about-mobile';
import type { MobileUpdateInfo } from '../types';

const KEY = ['mobile-updates'];

export type NewRelease = LatestRelease & {
  notes: { zh: ReleaseNotes; en: ReleaseNotes } | null;
};

export interface MobileUpdateQueryResult extends UpdateStatus {
  hasUpdate: boolean;
  currentVersion: string;
  raw?: MobileUpdateInfo;
}

function toUpdateQueryResult(info: MobileUpdateInfo): MobileUpdateQueryResult {
  const latest: LatestRelease | null = info.latestVersion
    ? {
        tag: info.latestVersion,
        name: info.latestVersion,
        url: info.releaseUrl || RELEASES_URL,
        publishedAt: info.publishedAt ?? null,
        body: info.releaseNotes ?? '',
      }
    : null;
  return {
    enabled: true,
    repo: info.repo || MOBILE_REPO,
    latest,
    checkedAt: new Date().toISOString(),
    error: info.error ?? null,
    hasUpdate: info.hasUpdate,
    currentVersion: info.currentVersion,
    raw: info,
  };
}

export function useUpdateStatus() {
  return useQuery<MobileUpdateQueryResult>({
    queryKey: KEY,
    queryFn: async () => {
      if (!hasNativeRuntime()) {
        return {
          enabled: true,
          repo: MOBILE_REPO,
          latest: null,
          checkedAt: new Date().toISOString(),
          error: null,
          hasUpdate: false,
          currentVersion: __APP_RELEASE__.version,
        };
      }
      const info = await mobileApi.checkUpdates();
      return toUpdateQueryResult(info);
    },
    staleTime: 60 * 60_000,
    refetchInterval: 60 * 60_000,
    retry: false,
  });
}

export function useNewRelease(): NewRelease | null {
  const { data } = useUpdateStatus();
  return useMemo(() => {
    if (!data?.hasUpdate || !data.latest) return null;
    const notes = data.latest.body ? parseNotes(data.latest.tag, data.latest.body) : null;
    return { ...data.latest, notes };
  }, [data]);
}

export function useCheckUpdates() {
  const qc = useQueryClient();
  return async (): Promise<MobileUpdateQueryResult> => {
    const info = await mobileApi.checkUpdates();
    const mapped = toUpdateQueryResult(info);
    qc.setQueryData(KEY, mapped);
    return mapped;
  };
}
