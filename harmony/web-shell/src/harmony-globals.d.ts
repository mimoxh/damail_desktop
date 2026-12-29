declare const __APP_RELEASE__: {
  version: string;
  tag: string | null;
  commit: string | null;
  releases: Array<{
    tag: string;
    date: string;
    notes: unknown;
    commits: Array<{ sha: string; date: string; subject: string }>;
  }>;
  unreleased: Array<{ sha: string; date: string; subject: string }>;
};
declare const __DAMAIL_HARMONY_SHELL__: 'mobile' | 'desktop';

interface Window {
  dmNative?: {
    invoke?: (cmd: string, argsJson: string, requestId: string) => void;
    reportSummary?: (json: string) => void;
    ensureGatewayAlive?: (nextPath: string) => string;
    simulateGatewayDrop?: () => string;
    runAssetProbe?: () => string;
    enterProbeMode?: () => string;
    exitProbeMode?: () => string;
    quitApp?: () => void;
    startWindowDrag?: () => void;
    toggleWindowMaximize?: () => void;
    openExternal?: (url: string) => string;
  };
  __dmResolve?: (id: string, envelopeJson: string) => void;
  __dmEmit?: (event: string, payloadJson: string) => void;
  __dmPending?: Array<[string, string]>;
}
