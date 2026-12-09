import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { LatestRelease, UpdateStatus } from '@web/api';
import type { ReleaseNotes } from '@web/lib/release';
import { parseNotes } from '../../../web/scripts/release-notes.mjs';
import { desktopApi, hasTauri } from '../desktop-api';
import { DESKTOP_REPO, RELEASES_URL } from './about-desktop';
import type { DesktopUpdateInfo } from '../types';

const KEY = ['desktop-updates'];

export type NewRelease = LatestRelease & {
  notes: { zh: ReleaseNotes; en: ReleaseNotes } | null;
};

export interface DesktopUpdateQueryResult extends UpdateStatus {
  hasUpdate: boolean;
  currentVersion: string;
  raw?: DesktopUpdateInfo;
}

function toUpdateQueryResult(info: DesktopUpdateInfo): DesktopUpdateQueryResult {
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
    repo: info.repo || DESKTOP_REPO,
    latest,
    checkedAt: new Date().toISOString(),
    error: info.error,
    hasUpdate: info.hasUpdate,
    currentVersion: info.currentVersion,
    raw: info,
  };
}

/**
 * Desktop-scoped replacement for `@web/hooks/updates`.
 * Checks `mimoxh/damail_desktop` releases via the native desktop updater (`updates.rs`)
 * instead of comparing against the connected server's Docker release feed.
 */
export function useUpdateStatus() {
  return useQuery<DesktopUpdateQueryResult>({
    queryKey: KEY,
    queryFn: async () => {
      if (!hasTauri()) {
        return {
          enabled: true,
          repo: DESKTOP_REPO,
          latest: null,
          checkedAt: new Date().toISOString(),
          error: null,
          hasUpdate: false,
          currentVersion: __APP_RELEASE__.version,
        };
      }
      const info = await desktopApi.checkUpdates();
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
  return async (): Promise<DesktopUpdateQueryResult> => {
    const info = await desktopApi.checkUpdates();
    const mapped = toUpdateQueryResult(info);
    qc.setQueryData(KEY, mapped);
    return mapped;
  };
}
