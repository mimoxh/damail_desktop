export function mobileReleaseInfo(): {
  version: string;
  tag: string | null;
  commit: string | null;
  releases: { tag: string; date: string; body: string }[];
  unreleased: { sha: string; subject: string }[];
};
