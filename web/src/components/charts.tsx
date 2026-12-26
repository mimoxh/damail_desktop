import { Flex, Typography, theme } from 'antd';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { EmptyBlock } from './EmptyBlock';
import { useIsCoarsePointer, useIsMobile } from '../hooks/viewport';
import { t } from '../i18n';

/**
 * 轻量图表：柱状图、横向条形列表、热力图、指标卡。
 * 颜色取自经过色觉障碍校验的分类色板（浅色 / 深色各一套），文字一律用文本色，不用系列色。
 */

const LIGHT = { s1: '#2a78d6', s2: '#eb6834', s3: '#1baf7a', ramp: ['#cde2fb', '#9ec5f4', '#6da7ec', '#3987e5', '#256abf', '#184f95'] };
const DARK = { s1: '#3987e5', s2: '#d95926', s3: '#199e70', ramp: ['#1d2a3a', '#184f95', '#1c5cab', '#256abf', '#3987e5', '#6da7ec'] };

export function useChartColors() {
  const { token } = theme.useToken();
  // 深色算法下背景基色是黑色
  const dark = token.colorBgBase === '#000' || token.colorBgBase === '#000000';
  return { ...(dark ? DARK : LIGHT), dark, token };
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e!.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

function niceMax(v: number) {
  if (v <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

function formatTick(v: number): string {
  const abs = Math.abs(v);
  const fmt = (n: number, unit: string) => `${Number(n.toFixed(1))}${unit}`;
  if (abs >= 1e9) return fmt(v / 1e9, 'B');
  if (abs >= 1e6) return fmt(v / 1e6, 'M');
  if (abs >= 1e3) return fmt(v / 1e3, 'k');
  return String(v);
}

export function Legend({ items }: { items: Array<{ name: string; color: string }> }) {
  return (
    <Flex gap={14} wrap style={{ fontSize: 12 }}>
      {items.map((s) => (
        <Flex key={s.name} align="center" gap={6}>
          <span style={{ width: 10, height: 10, borderRadius: 3, background: s.color, display: 'inline-block' }} />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {s.name}
          </Typography.Text>
        </Flex>
      ))}
    </Flex>
  );
}

function Tooltip({ x, y, width, children }: { x: number; y: number; width: number; children: ReactNode }) {
  const { token } = theme.useToken();
  const padX = Math.min(88, width / 2);
  const left = Math.min(Math.max(x, padX), width - padX);
  return (
    <div
      className="chart-tooltip"
      style={{
        position: 'absolute',
        left,
        top: y,
        transform: 'translate(-50%, calc(-100% - 8px))',
        background: token.colorBgElevated,
        boxShadow: token.boxShadowSecondary,
        borderRadius: 6,
        padding: '6px 10px',
        fontSize: 12,
        pointerEvents: 'none',
        whiteSpace: 'nowrap',
        maxWidth: Math.max(120, width - 16),
        zIndex: 2,
      }}
    >
      {children}
    </div>
  );
}

export type ColumnDatum = { label: string; hint?: string; values: number[] };

/** 分组柱状图：一个 x 一组柱子，悬停或点击显示该组的所有数值 */
export function ColumnChart({ data, series, height = 200 }: { data: ColumnDatum[]; series: Array<{ name: string; color: string }>; height?: number }) {
  const { token } = useChartColors();
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const [pinned, setPinned] = useState<number | null>(null);
  const touchRef = useRef(false);

  useEffect(() => {
    if (pinned === null) return;
    const onOutside = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) {
        setPinned(null);
        setHover(null);
      }
    };
    document.addEventListener('pointerdown', onOutside);
    return () => document.removeEventListener('pointerdown', onOutside);
  }, [pinned, ref]);

  const rawActive = hover ?? pinned;
  const active = rawActive !== null && rawActive < data.length ? rawActive : null;
  const max = niceMax(Math.max(1, ...data.flatMap((d) => d.values)));
  const ticks = [0, max / 2, max];
  const tickLabels = ticks.map(formatTick);
  const maxTickLen = Math.max(...tickLabels.map((s) => s.length));
  const pad = { top: 8, right: 4, bottom: 22, left: Math.max(32, maxTickLen * 7 + 10) };
  const plotW = Math.max(0, width - pad.left - pad.right);
  const plotH = height - pad.top - pad.bottom;
  const band = data.length ? plotW / data.length : 0;
  const groupW = Math.min(band * 0.72, 18 * series.length + 2 * (series.length - 1));
  const barW = series.length ? (groupW - 2 * (series.length - 1)) / series.length : 0;
  // x 轴标签太密时隔几个显示一个
  const every = Math.max(1, Math.ceil(data.length / Math.max(1, Math.floor(plotW / 44))));
  const y = (v: number) => pad.top + plotH - (v / max) * plotH;

  return (
    <div
      ref={ref}
      className="chart-column"
      style={{ position: 'relative', width: '100%' }}
      onClick={() => {
        setPinned(null);
        setHover(null);
      }}
    >
      {series.length > 1 && (
        <div style={{ marginBottom: 8 }}>
          <Legend items={series} />
        </div>
      )}
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={series.map((s) => s.name).join('、')} onMouseLeave={() => setHover(null)}>
          {ticks.map((tick, idx) => (
            <g key={tick}>
              <line x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} stroke={token.colorSplit} strokeWidth={1} />
              <text x={pad.left - 6} y={y(tick)} dy="0.32em" textAnchor="end" fontSize={11} fill={token.colorTextTertiary}>
                {tickLabels[idx]}
              </text>
            </g>
          ))}
          {data.map((d, i) => {
            const x0 = pad.left + i * band + (band - groupW) / 2;
            return (
              <g key={`${d.label}-${i}`}>
                {active === i && <rect x={pad.left + i * band} y={pad.top} width={band} height={plotH} fill={token.colorFillQuaternary} />}
                {d.values.map((v, k) => {
                  const h = Math.max(0, (v / max) * plotH);
                  const x = x0 + k * (barW + 2);
                  const r = Math.min(4, barW / 2, h);
                  // 只圆角顶端，底部贴着基线
                  return v > 0 ? (
                    <path
                      key={k}
                      d={`M${x},${y(0)} V${y(v) + r} Q${x},${y(v)} ${x + r},${y(v)} H${x + barW - r} Q${x + barW},${y(v)} ${x + barW},${y(v) + r} V${y(0)} Z`}
                      fill={series[k]!.color}
                    />
                  ) : null;
                })}
                {i % every === 0 && (
                  <text x={pad.left + i * band + band / 2} y={height - 6} textAnchor="middle" fontSize={11} fill={token.colorTextTertiary}>
                    {d.label}
                  </text>
                )}
                {/* 整列都是悬停 / 点击热区，比柱子本身大 */}
                <rect
                  x={pad.left + i * band}
                  y={pad.top}
                  width={band}
                  height={plotH}
                  fill="transparent"
                  style={{ cursor: 'pointer' }}
                  onPointerDown={(e) => {
                    touchRef.current = e.pointerType !== 'mouse';
                  }}
                  onPointerEnter={(e) => {
                    if (e.pointerType === 'mouse') {
                      touchRef.current = false;
                      setHover(i);
                    }
                  }}
                  onMouseEnter={() => {
                    if (!touchRef.current) setHover(i);
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setHover(null);
                    setPinned((p) => (p === i ? null : i));
                  }}
                />
              </g>
            );
          })}
        </svg>
      )}
      {active !== null && data[active] && (
        <Tooltip x={pad.left + active * band + band / 2} y={y(Math.max(...data[active].values)) + (series.length > 1 ? 30 : 0)} width={width}>
          <div style={{ color: token.colorTextSecondary, marginBottom: 2 }}>{data[active].hint ?? data[active].label}</div>
          {series.map((s, k) => (
            <Flex key={s.name} align="center" gap={6}>
              <span style={{ width: 8, height: 8, borderRadius: 2, background: s.color }} />
              <span style={{ color: token.colorText }}>
                {s.name} <b>{data[active]!.values[k]}</b>
              </span>
            </Flex>
          ))}
        </Tooltip>
      )}
    </div>
  );
}

export type BarItem = { key: string; label: ReactNode; value: number; hint?: string; onClick?: () => void };

/** 横向条形列表：标签 + 条 + 数值，适合分类、发件人这类排名 */
export function BarList({ items, color, total, empty }: { items: BarItem[]; color?: string; total?: number; empty?: string }) {
  const c = useChartColors();
  const max = Math.max(1, ...items.map((i) => i.value));
  if (!items.length) return <EmptyBlock description={empty ?? t.dashboard.noData} minHeight={120} />;
  return (
    <Flex vertical gap={8}>
      {items.map((i) => (
        <div
          key={i.key}
          title={i.hint}
          onClick={i.onClick}
          style={{ cursor: i.onClick ? 'pointer' : undefined, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', columnGap: 10, rowGap: 3 }}
        >
          <Typography.Text ellipsis style={{ fontSize: 13 }}>
            {i.label}
          </Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>
            {i.value}
            {total ? ` · ${Math.round((i.value / total) * 100)}%` : ''}
          </Typography.Text>
          <div style={{ gridColumn: '1 / -1', height: 6, borderRadius: 3, background: c.token.colorFillTertiary }}>
            <div style={{ width: `${(i.value / max) * 100}%`, minWidth: i.value ? 4 : 0, height: '100%', borderRadius: 3, background: color ?? c.s1 }} />
          </div>
        </div>
      ))}
    </Flex>
  );
}

/** 热力图：行 × 列的格子，单色由浅到深表示数量，支持悬停与点击查看 */
export function Heatmap({
  rows,
  cols,
  values,
  format,
}: {
  rows: string[];
  cols: string[];
  values: number[][];
  format: (r: number, c: number, v: number) => string;
}) {
  const c = useChartColors();
  const isCoarsePointer = useIsCoarsePointer();
  const isMobile = useIsMobile();
  const isTouch = isCoarsePointer || isMobile;
  const max = Math.max(1, ...values.flat());
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ r: number; c: number } | null>(null);
  const [pinned, setPinned] = useState<{ r: number; c: number } | null>(null);
  const touchRef = useRef(false);

  useEffect(() => {
    if (!pinned) return;
    const onOutside = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) {
        setPinned(null);
        setHover(null);
      }
    };
    document.addEventListener('pointerdown', onOutside);
    return () => document.removeEventListener('pointerdown', onOutside);
  }, [pinned]);

  const rawActive = hover ?? pinned;
  const active = rawActive && values[rawActive.r]?.[rawActive.c] !== undefined ? rawActive : null;
  const colorOf = (v: number) => (v === 0 ? c.token.colorFillQuaternary : c.ramp[Math.min(c.ramp.length - 1, Math.floor((v / max) * (c.ramp.length - 0.001)))]);
  return (
    <div
      ref={wrapRef}
      className="chart-heatmap"
      onClick={() => {
        setPinned(null);
        setHover(null);
      }}
    >
      <div className="chart-heatmap-scroll">
        <div
          className="chart-heatmap-grid"
          style={{ display: 'grid', gridTemplateColumns: `28px repeat(${cols.length}, minmax(0, 1fr))`, gap: 2, alignItems: 'center' }}
        >
          <span />
          {cols.map((col, i) => (
            <Typography.Text
              key={col}
              type="secondary"
              style={{ fontSize: 10, textAlign: 'center', whiteSpace: 'nowrap', visibility: i % 3 === 0 ? 'visible' : 'hidden' }}
            >
              {col}
            </Typography.Text>
          ))}
          {rows.map((row, r) => (
            <FragmentRow key={row}>
              <Typography.Text type="secondary" style={{ fontSize: 11, whiteSpace: 'nowrap' }}>
                {row}
              </Typography.Text>
              {cols.map((col, k) => (
                <div
                  key={col}
                  role="button"
                  tabIndex={0}
                  aria-label={format(r, k, values[r]![k]!)}
                  onPointerDown={(e) => {
                    touchRef.current = e.pointerType !== 'mouse';
                  }}
                  onPointerEnter={(e) => {
                    if (e.pointerType === 'mouse') {
                      touchRef.current = false;
                      setHover({ r, c: k });
                    }
                  }}
                  onMouseEnter={() => {
                    if (!touchRef.current) setHover({ r, c: k });
                  }}
                  onMouseLeave={() => setHover(null)}
                  onClick={(e) => {
                    e.stopPropagation();
                    setHover(null);
                    setPinned((p) => (p && p.r === r && p.c === k ? null : { r, c: k }));
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      e.stopPropagation();
                      setPinned((p) => (p && p.r === r && p.c === k ? null : { r, c: k }));
                    }
                  }}
                  style={{
                    height: 16,
                    borderRadius: 3,
                    cursor: 'pointer',
                    background: colorOf(values[r]![k]!),
                    outline: active?.r === r && active?.c === k ? `2px solid ${c.token.colorText}` : undefined,
                  }}
                />
              ))}
            </FragmentRow>
          ))}
        </div>
      </div>
      <Flex justify="space-between" align="center" wrap gap={8} className="chart-heatmap-foot" style={{ marginTop: 8, minHeight: 20 }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {active ? format(active.r, active.c, values[active.r]![active.c]!) : isTouch ? t.dashboard.tapHint : t.dashboard.hoverHint}
        </Typography.Text>
        <Flex align="center" gap={4} style={{ flex: 'none' }}>
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            {t.dashboard.less}
          </Typography.Text>
          {[c.token.colorFillQuaternary, ...c.ramp].map((col) => (
            <span key={col} style={{ width: 12, height: 12, borderRadius: 2, background: col }} />
          ))}
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            {t.dashboard.moreLabel}
          </Typography.Text>
        </Flex>
      </Flex>
    </div>
  );
}

function FragmentRow({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

/** 指标卡：大数字 + 与上一周期的变化 */
export function StatTile({
  title,
  value,
  prev,
  suffix,
  hint,
  format = (v) => v.toLocaleString('zh-CN'),
}: {
  title: string;
  value: number;
  prev?: number;
  suffix?: string;
  hint?: string;
  format?: (v: number) => string;
}) {
  const { token } = theme.useToken();
  const delta = useMemo(() => {
    if (prev === undefined) return null;
    const diff = value - prev;
    if (diff === 0) return { text: t.dashboard.flat, color: token.colorTextTertiary };
    const pct = prev > 0 ? `${Math.round((Math.abs(diff) / prev) * 100)}%` : '';
    return { text: `${diff > 0 ? '↑' : '↓'} ${format(Math.abs(diff))}${pct ? t.dashboard.pct(pct) : ''}`, color: token.colorTextSecondary };
  }, [value, prev, token, format]);
  return (
    <div className="stat-tile" title={hint} style={{ padding: '12px 16px', border: `1px solid ${token.colorBorderSecondary}`, borderRadius: token.borderRadiusLG, minWidth: 0 }}>
      <Typography.Text type="secondary" style={{ fontSize: 13 }}>
        {title}
      </Typography.Text>
      <div style={{ fontSize: 26, fontWeight: 600, lineHeight: 1.3, fontVariantNumeric: 'tabular-nums', color: token.colorText }}>
        {format(value)}
        {suffix && <span style={{ fontSize: 14, fontWeight: 400, marginLeft: 2 }}>{suffix}</span>}
      </div>
      {delta && <div style={{ fontSize: 12, color: delta.color }}>{delta.text}</div>}
    </div>
  );
}
