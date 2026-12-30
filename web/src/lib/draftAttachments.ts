import type { DraftAttachment } from '../api';

/** 界面上列出的附件：引用原文里的内嵌图片跟着引用走，不列出来 */
export const visibleAttachments = (list: DraftAttachment[]) => list.filter((a) => !a.cid);

/** 按 path 指定要删的附件：连着删几个时下标会移位，按下标会删错。路由里的下标在带 path 时不起作用 */
export const removeAttachmentUrl = (draftId: number, path: string) => `/api/v1/drafts/${draftId}/attachments/0?path=${encodeURIComponent(path)}`;

export const withoutAttachment = (list: DraftAttachment[], path: string) => list.filter((a) => a.path !== path);
