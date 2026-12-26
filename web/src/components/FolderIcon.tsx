import { ContainerOutlined, DeleteOutlined, FileTextOutlined, FolderOutlined, InboxOutlined, MailOutlined, SendOutlined, StarOutlined, WarningOutlined } from '@ant-design/icons';
import type { ReactNode } from 'react';

const ICONS: Record<string, ReactNode> = {
  '\\Inbox': <InboxOutlined className="inbox-icon" />,
  '\\Sent': <SendOutlined />,
  '\\Drafts': <FileTextOutlined />,
  '\\Archive': <ContainerOutlined />,
  '\\All': <MailOutlined />,
  '\\Flagged': <StarOutlined />,
  '\\Junk': <WarningOutlined />,
  '\\Trash': <DeleteOutlined />,
};

/** 系统文件夹按用途显示图标，其他的都是普通文件夹 */
export function FolderIcon({ folder }: { folder: { path: string; specialUse: string | null } | null }) {
  const use = folder?.path.toUpperCase() === 'INBOX' ? '\\Inbox' : folder?.specialUse;
  return (use && ICONS[use]) || <FolderOutlined />;
}
