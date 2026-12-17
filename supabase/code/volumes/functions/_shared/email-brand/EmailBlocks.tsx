/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'
import { Link, Section, Text } from 'npm:@react-email/components@0.0.22'
import { EMAIL_COLORS, EMAIL_FONT, EMAIL_MONO_FONT } from './tokens.ts'

export const EmailText = ({
  children,
  muted = false,
  align = 'left',
  marginBottom = '16px',
}: {
  children: React.ReactNode
  muted?: boolean
  align?: 'left' | 'center'
  marginBottom?: string
}) => (
  <Text
    style={{
      fontFamily: EMAIL_FONT,
      fontSize: '15px',
      lineHeight: '1.65',
      color: muted ? EMAIL_COLORS.inkMuted : EMAIL_COLORS.inkBody,
      margin: `0 0 ${marginBottom}`,
      textAlign: align,
    }}
  >
    {children}
  </Text>
)

export const EmailLink = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <Link
    href={href}
    style={{
      color: EMAIL_COLORS.brandDark,
      textDecoration: 'underline',
      fontWeight: '600' as const,
    }}
  >
    {children}
  </Link>
)

export type CalloutTone = 'warm' | 'success' | 'warning' | 'danger' | 'info' | 'neutral'

const CALLOUT_STYLES: Record<
  CalloutTone,
  { bg: string; border: string; accent: string; ink: string }
> = {
  warm: {
    bg: EMAIL_COLORS.surfaceWarm,
    border: EMAIL_COLORS.borderWarm,
    accent: EMAIL_COLORS.brand,
    ink: EMAIL_COLORS.ink,
  },
  success: {
    bg: EMAIL_COLORS.surfaceSuccess,
    border: EMAIL_COLORS.borderSuccess,
    accent: EMAIL_COLORS.positive,
    ink: EMAIL_COLORS.positive,
  },
  warning: {
    bg: EMAIL_COLORS.surfaceWarning,
    border: EMAIL_COLORS.borderWarning,
    accent: '#D97706',
    ink: EMAIL_COLORS.warningInk,
  },
  danger: {
    bg: EMAIL_COLORS.surfaceDanger,
    border: EMAIL_COLORS.borderDanger,
    accent: EMAIL_COLORS.negative,
    ink: EMAIL_COLORS.dangerInk,
  },
  info: {
    bg: EMAIL_COLORS.surfaceInfo,
    border: EMAIL_COLORS.borderInfo,
    accent: '#2563EB',
    ink: EMAIL_COLORS.infoInk,
  },
  neutral: {
    bg: EMAIL_COLORS.surface,
    border: EMAIL_COLORS.border,
    accent: EMAIL_COLORS.inkMuted,
    ink: EMAIL_COLORS.inkBody,
  },
}

export const EmailCallout = ({
  tone = 'warm',
  title,
  children,
}: {
  tone?: CalloutTone
  title?: string
  children: React.ReactNode
}) => {
  const s = CALLOUT_STYLES[tone]
  return (
    <Section
      style={{
        backgroundColor: s.bg,
        border: `1px solid ${s.border}`,
        borderLeft: `4px solid ${s.accent}`,
        borderRadius: '10px',
        padding: '14px 18px',
        margin: '0 0 20px',
      }}
    >
      {title ? (
        <Text
          style={{
            fontFamily: EMAIL_FONT,
            fontSize: '13px',
            fontWeight: '700' as const,
            color: s.ink,
            margin: '0 0 4px',
            lineHeight: '1.4',
          }}
        >
          {title}
        </Text>
      ) : null}
      <Text
        style={{
          fontFamily: EMAIL_FONT,
          fontSize: '14px',
          color: s.ink,
          lineHeight: '1.55',
          margin: '0',
        }}
      >
        {children}
      </Text>
    </Section>
  )
}

export const EmailHeroStat = ({
  label,
  value,
  caption,
  tone = 'neutral',
}: {
  label: string
  value: string
  caption?: string
  tone?: 'positive' | 'negative' | 'brand' | 'neutral'
}) => {
  const valueColor =
    tone === 'positive'
      ? EMAIL_COLORS.positive
      : tone === 'negative'
        ? EMAIL_COLORS.negative
        : tone === 'brand'
          ? EMAIL_COLORS.brandDark
          : EMAIL_COLORS.ink

  return (
    <Section
      style={{
        backgroundColor: EMAIL_COLORS.surface,
        border: `1px solid ${EMAIL_COLORS.border}`,
        borderRadius: '12px',
        padding: '20px 22px',
        margin: '0 0 20px',
      }}
    >
      <Text
        style={{
          fontFamily: EMAIL_FONT,
          fontSize: '11px',
          fontWeight: '700' as const,
          letterSpacing: '0.9px',
          textTransform: 'uppercase' as const,
          color: EMAIL_COLORS.inkMuted,
          margin: '0 0 6px',
        }}
      >
        {label}
      </Text>
      <Text
        style={{
          fontFamily: EMAIL_FONT,
          fontSize: '30px',
          fontWeight: '800' as const,
          letterSpacing: '-0.6px',
          color: valueColor,
          margin: '0',
          lineHeight: '1.15',
          fontVariantNumeric: 'tabular-nums' as const,
        }}
      >
        {value}
      </Text>
      {caption ? (
        <Text
          style={{
            fontFamily: EMAIL_FONT,
            fontSize: '13px',
            color: EMAIL_COLORS.inkBody,
            margin: '8px 0 0',
            lineHeight: '1.5',
          }}
        >
          {caption}
        </Text>
      ) : null}
    </Section>
  )
}

export interface MetricRowItem {
  label: string
  value: string
  color?: string
  bold?: boolean
  dividerTop?: boolean
  mono?: boolean
}

export const EmailMetricTable = ({
  rows,
  tone = 'surface',
}: {
  rows: MetricRowItem[]
  tone?: 'surface' | 'warm' | 'danger' | 'success'
}) => {
  const bg =
    tone === 'warm'
      ? EMAIL_COLORS.surfaceWarm
      : tone === 'danger'
        ? EMAIL_COLORS.surfaceDanger
        : tone === 'success'
          ? EMAIL_COLORS.surfaceSuccess
          : EMAIL_COLORS.surface
  const border =
    tone === 'warm'
      ? EMAIL_COLORS.borderWarm
      : tone === 'danger'
        ? EMAIL_COLORS.borderDanger
        : tone === 'success'
          ? EMAIL_COLORS.borderSuccess
          : EMAIL_COLORS.border

  return (
    <Section
      style={{
        backgroundColor: bg,
        border: `1px solid ${border}`,
        borderRadius: '12px',
        padding: '16px 20px',
        margin: '0 0 20px',
      }}
    >
      <table width="100%" cellPadding="0" cellSpacing="0" style={{ borderCollapse: 'collapse' as const }}>
        <tbody>
          {rows.map((r, i) => (
            <tr key={`${r.label}-${i}`}>
              <td
                style={{
                  fontFamily: EMAIL_FONT,
                  fontSize: '14px',
                  color: EMAIL_COLORS.inkMuted,
                  padding: r.dividerTop ? '12px 8px 6px 0' : '6px 8px 6px 0',
                  borderTop: r.dividerTop ? `1px solid ${border}` : 'none',
                  verticalAlign: 'top' as const,
                }}
              >
                {r.label}
              </td>
              <td
                align="right"
                style={{
                  fontFamily: r.mono ? EMAIL_MONO_FONT : EMAIL_FONT,
                  fontSize: r.mono ? '12px' : '15px',
                  fontWeight: r.bold ? ('700' as const) : ('600' as const),
                  color: r.color || EMAIL_COLORS.ink,
                  padding: r.dividerTop ? '12px 0 6px 8px' : '6px 0 6px 8px',
                  borderTop: r.dividerTop ? `1px solid ${border}` : 'none',
                  textAlign: 'right' as const,
                  fontVariantNumeric: 'tabular-nums' as const,
                  whiteSpace: r.mono ? ('normal' as const) : ('nowrap' as const),
                  wordBreak: r.mono ? ('break-all' as const) : ('normal' as const),
                  verticalAlign: 'top' as const,
                }}
              >
                {r.value}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  )
}

export const EmailRatioBar = ({
  leftLabel,
  rightLabel,
  leftValue,
  rightValue,
}: {
  leftLabel: string
  rightLabel: string
  leftValue: number
  rightValue: number
}) => {
  const total = Math.max(0, leftValue) + Math.max(0, rightValue)
  if (total <= 0) return null
  const leftPct = Math.round((Math.max(0, leftValue) / total) * 100)
  const rightPct = 100 - leftPct

  return (
    <Section style={{ margin: '0 0 22px' }}>
      <table width="100%" cellPadding="0" cellSpacing="0" style={{ borderCollapse: 'collapse' as const }}>
        <tbody>
          <tr>
            <td
              style={{
                fontFamily: EMAIL_FONT,
                fontSize: '12px',
                fontWeight: '600' as const,
                color: EMAIL_COLORS.positive,
                paddingBottom: '6px',
              }}
            >
              {leftLabel} ({leftPct}%)
            </td>
            <td
              align="right"
              style={{
                fontFamily: EMAIL_FONT,
                fontSize: '12px',
                fontWeight: '600' as const,
                color: EMAIL_COLORS.negative,
                paddingBottom: '6px',
                textAlign: 'right' as const,
              }}
            >
              {rightLabel} ({rightPct}%)
            </td>
          </tr>
        </tbody>
      </table>
      <table
        width="100%"
        cellPadding="0"
        cellSpacing="0"
        style={{
          borderCollapse: 'collapse' as const,
          backgroundColor: EMAIL_COLORS.borderLight,
          borderRadius: '999px',
          overflow: 'hidden' as const,
        }}
      >
        <tbody>
          <tr>
            {leftPct > 0 ? (
              <td
                width={`${leftPct}%`}
                height="10"
                style={{
                  backgroundColor: EMAIL_COLORS.positive,
                  height: '10px',
                  fontSize: '1px',
                  lineHeight: '1px',
                }}
              >
                &nbsp;
              </td>
            ) : null}
            {rightPct > 0 ? (
              <td
                width={`${rightPct}%`}
                height="10"
                style={{
                  backgroundColor: EMAIL_COLORS.negative,
                  height: '10px',
                  fontSize: '1px',
                  lineHeight: '1px',
                }}
              >
                &nbsp;
              </td>
            ) : null}
          </tr>
        </tbody>
      </table>
    </Section>
  )
}

export interface FeatureItem {
  icon: string
  title: string
  description?: string
}

export const EmailFeatureList = ({ items }: { items: FeatureItem[] }) => (
  <Section
    style={{
      backgroundColor: EMAIL_COLORS.surface,
      border: `1px solid ${EMAIL_COLORS.border}`,
      borderRadius: '12px',
      padding: '16px 20px',
      margin: '0 0 22px',
    }}
  >
    <table width="100%" cellPadding="0" cellSpacing="0" style={{ borderCollapse: 'collapse' as const }}>
      <tbody>
        {items.map((item, idx) => (
          <tr key={`${item.title}-${idx}`}>
            <td
              width="30"
              valign="top"
              style={{
                fontSize: '17px',
                lineHeight: '1.4',
                paddingTop: idx === 0 ? '2px' : '12px',
                paddingRight: '8px',
              }}
            >
              {item.icon}
            </td>
            <td
              valign="top"
              style={{
                fontFamily: EMAIL_FONT,
                fontSize: '14px',
                lineHeight: '1.55',
                color: EMAIL_COLORS.inkBody,
                paddingTop: idx === 0 ? '0' : '12px',
                borderTop: idx === 0 ? 'none' : `1px solid ${EMAIL_COLORS.borderLight}`,
              }}
            >
              <strong style={{ color: EMAIL_COLORS.ink }}>{item.title}</strong>
              {item.description ? (
                <div style={{ color: EMAIL_COLORS.inkMuted, marginTop: '2px' }}>{item.description}</div>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </Section>
)

export const EmailCodeBox = ({
  code,
  hint,
}: {
  code: string
  hint?: string
}) => (
  <Section
    style={{
      backgroundColor: EMAIL_COLORS.surfaceWarm,
      border: `1px dashed ${EMAIL_COLORS.borderWarm}`,
      borderRadius: '14px',
      padding: '22px 18px',
      margin: '0 0 22px',
      textAlign: 'center' as const,
    }}
  >
    <Text
      style={{
        fontFamily: EMAIL_MONO_FONT,
        fontSize: '32px',
        fontWeight: '800' as const,
        letterSpacing: '6px',
        color: EMAIL_COLORS.ink,
        margin: '0',
        lineHeight: '1.2',
      }}
    >
      {code}
    </Text>
    {hint ? (
      <Text
        style={{
          fontFamily: EMAIL_FONT,
          fontSize: '12px',
          color: EMAIL_COLORS.inkMuted,
          margin: '8px 0 0',
        }}
      >
        {hint}
      </Text>
    ) : null}
  </Section>
)