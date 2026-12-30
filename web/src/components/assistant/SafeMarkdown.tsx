import XMarkdown, { type XMarkdownProps } from '@ant-design/x-markdown';
import { t } from '../../i18n';
import { NO_AUTOLOAD, textImages } from './blockImages';

// 定义在模块顶层，引用不变，流式输出时不会反复重建解析器
const CONFIG = textImages((alt) => t.assistant.image(alt));

/** 渲染模型写的 Markdown 一律用它，不要直接用 XMarkdown（见 blockImages.ts） */
export function SafeMarkdown(props: Omit<XMarkdownProps, 'config' | 'dompurifyConfig' | 'escapeRawHtml'>) {
  return <XMarkdown {...props} config={CONFIG} dompurifyConfig={NO_AUTOLOAD} escapeRawHtml />;
}
