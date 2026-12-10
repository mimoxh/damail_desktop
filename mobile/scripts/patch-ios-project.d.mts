export function patchIosInfoPlistXml(xml: string): string;
export function findGeneratedIosPlist(appleGenDir?: string): string | null;
export function patchIosProject(plistPath?: string): { plistPath: string };
