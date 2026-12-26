import { Typography } from 'antd';

/** 报告摘要：全是列表行时渲染成列表，否则按原文分行 */
export function Summary({ text }: { text: string }) {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const bullets = lines.every((l) => /^[-*•]\s/.test(l));
  if (!bullets) return <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{text}</Typography.Paragraph>;
  return (
    <ul style={{ margin: 0, paddingInlineStart: 20, lineHeight: 1.8 }}>
      {lines.map((l, i) => (
        <li key={i}>{l.replace(/^[-*•]\s+/, '')}</li>
      ))}
    </ul>
  );
}
