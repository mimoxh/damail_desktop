export const NETWORK_SECURITY_CONFIG_XML: string;
export function patchAndroidManifestXml(xml: string): string;
export function patchAndroidProject(androidMainDir?: string): {
  nscTargetPath: string;
  manifestPath: string;
};
