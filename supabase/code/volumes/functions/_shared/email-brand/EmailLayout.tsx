/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'
import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Html,
  Img,
  Link,
  Preview,
  Section,
  Text,
} from 'npm:@react-email/components@0.0.22'
import {
  APP_STORE_BADGE_URL,
  EMAIL_COLORS,
  EMAIL_COMPANY_LINE,
  EMAIL_FONT,
  EMAIL_LOGO_URL,
  EMAIL_STORE_LINKS,
  EMAIL_URLS,
  GOOGLE_PLAY_BADGE_URL,
} from './tokens.ts'

export interface EmailCta {
  label: string
  href: string
  fallbackText?: string
}

export interface EmailLayoutProps {
  preview: string
  eyebrow?: string
  title: string
  subtitle?: React.ReactNode
  children: React.ReactNode
  cta?: EmailCta
  footerNote?: React.ReactNode
  variant?: 'customer' | 'internal'
}

export const EmailLayout = ({
  preview,
  eyebrow,
  title,
  subtitle,
  children,
  cta,
  footerNote,
  variant = 'customer',
}: EmailLayoutProps) => {
  const isInternal = variant === 'internal'

  return (
    <Html lang="pt-BR" dir="ltr">
      <Head />
      <Preview>{preview}</Preview>
      <Body style={bodyStyle}>
        <Container style={outerContainer}>
          <Section style={shellStyle}>
            {/* Faixa oficial da marca — fundo escuro próprio para evitar inversão no modo escuro */}
            <table
              width="100%"
              cellPadding="0"
              cellSpacing="0"
              style={headerTable}
            >
              <tbody>
                <tr>
                  <td align="center" style={headerCell}>
                    <Link href={EMAIL_URLS.app} style={{ textDecoration: 'none' }}>
                      <Img
                        src={EMAIL_LOGO_URL}
                        width="234"
                        height="58"
                        alt="Axia — Gestão Financeira Inteligente"
                        style={logoImg}
                      />
                    </Link>
                  </td>
                </tr>
              </tbody>
            </table>

            {/* Conteúdo principal */}
            <Section style={contentSection}>
              {eyebrow ? (
                <Text style={isInternal ? eyebrowInternal : eyebrowBrand}>
                  {eyebrow}
                </Text>
              ) : null}

              <Heading as="h1" style={h1Style}>
                {title}
              </Heading>

              {subtitle ? <Text style={subtitleStyle}>{subtitle}</Text> : null}

              {children}

              {cta ? (
                <Section style={{ margin: '24px 0 8px' }}>
                  <Button href={cta.href} style={buttonStyle}>
                    {cta.label}
                  </Button>
                  <Text style={fallbackLinkText}>
                    {cta.fallbackText || 'Se o botão não abrir, acesse:'}{' '}
                    <Link href={cta.href} style={fallbackAnchor}>
                      {cta.href.replace(/^https?:\/\//, '')}
                    </Link>
                  </Text>
                </Section>
              ) : null}

              {footerNote ? <Text style={footerNoteStyle}>{footerNote}</Text> : null}
            </Section>

            {/* Selos oficiais das lojas — apenas para e-mails de clientes */}
            {!isInternal ? (
              <Section style={storesBand}>
                <Text style={storesHeading}>Leve a Axia no bolso</Text>
                <Text style={storesSub}>
                  Acompanhe seus gastos, faturas e metas no aplicativo oficial para iPhone e Android.
                </Text>
                <table
                  align="center"
                  cellPadding="0"
                  cellSpacing="0"
                  style={{ margin: '0 auto', borderCollapse: 'collapse' as const }}
                >
                  <tbody>
                    <tr>
                      <td style={{ padding: '0 6px 6px' }}>
                        <Link
                          href={EMAIL_STORE_LINKS.appStore}
                          style={{ textDecoration: 'none', display: 'inline-block' }}
                        >
                          <Img
                            src={APP_STORE_BADGE_URL}
                            width="144"
                            height="44"
                            alt="Baixar na App Store"
                            style={{ display: 'block', border: '0' }}
                          />
                        </Link>
                      </td>
                      <td style={{ padding: '0 6px 6px' }}>
                        <Link
                          href={EMAIL_STORE_LINKS.googlePlay}
                          style={{ textDecoration: 'none', display: 'inline-block' }}
                        >
                          <Img
                            src={GOOGLE_PLAY_BADGE_URL}
                            width="148"
                            height="44"
                            alt="Disponível no Google Play"
                            style={{ display: 'block', border: '0' }}
                          />
                        </Link>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </Section>
            ) : null}

            {/* Rodapé editorial */}
            <Section style={footerSection}>
              <Text style={signatureStyle}>
                {isInternal ? 'Notificação interna automática · Axia' : 'Axia · sua gestão financeira'}
              </Text>
              {!isInternal ? (
                <Text style={footerLinksRow}>
                  <Link href={EMAIL_URLS.dashboard} style={footerNavLink}>Painel</Link>
                  {'  ·  '}
                  <Link href={EMAIL_URLS.settings} style={footerNavLink}>Configurações</Link>
                  {'  ·  '}
                  <Link href={EMAIL_URLS.dreams} style={footerNavLink}>Meus sonhos</Link>
                </Text>
              ) : null}
              <Text style={companyStyle}>{EMAIL_COMPANY_LINE}</Text>
            </Section>
          </Section>
        </Container>
      </Body>
    </Html>
  )
}

const bodyStyle = {
  backgroundColor: EMAIL_COLORS.pageBg,
  fontFamily: EMAIL_FONT,
  margin: '0',
  padding: '20px 12px',
}

const outerContainer = {
  maxWidth: '600px',
  margin: '0 auto',
  padding: '0',
}

const shellStyle = {
  backgroundColor: EMAIL_COLORS.cardBg,
  border: `1px solid ${EMAIL_COLORS.border}`,
  borderRadius: '16px',
  overflow: 'hidden' as const,
}

const headerTable = {
  backgroundColor: EMAIL_COLORS.headerBg,
  borderBottom: `3px solid ${EMAIL_COLORS.brand}`,
  borderCollapse: 'collapse' as const,
  width: '100%',
}

const headerCell = {
  backgroundColor: EMAIL_COLORS.headerBg,
  padding: '22px 24px 20px',
  textAlign: 'center' as const,
}

const logoImg = {
  display: 'block',
  margin: '0 auto',
  border: '0',
}

const contentSection = {
  padding: '32px 28px 24px',
  backgroundColor: EMAIL_COLORS.cardBg,
}

const eyebrowBrand = {
  fontFamily: EMAIL_FONT,
  fontSize: '11px',
  fontWeight: '700' as const,
  letterSpacing: '1.1px',
  textTransform: 'uppercase' as const,
  color: EMAIL_COLORS.brandDark,
  margin: '0 0 8px',
}

const eyebrowInternal = {
  fontFamily: EMAIL_FONT,
  fontSize: '11px',
  fontWeight: '700' as const,
  letterSpacing: '1.1px',
  textTransform: 'uppercase' as const,
  color: EMAIL_COLORS.inkMuted,
  margin: '0 0 8px',
}

const h1Style = {
  fontFamily: EMAIL_FONT,
  fontSize: '24px',
  fontWeight: '800' as const,
  letterSpacing: '-0.4px',
  lineHeight: '1.25',
  color: EMAIL_COLORS.ink,
  margin: '0 0 14px',
}

const subtitleStyle = {
  fontFamily: EMAIL_FONT,
  fontSize: '15px',
  lineHeight: '1.6',
  color: EMAIL_COLORS.inkMuted,
  margin: '0 0 22px',
}

const buttonStyle = {
  backgroundColor: EMAIL_COLORS.brand,
  color: EMAIL_COLORS.white,
  fontFamily: EMAIL_FONT,
  fontSize: '15px',
  fontWeight: '700' as const,
  borderRadius: '12px',
  padding: '15px 28px',
  textDecoration: 'none',
  display: 'block',
  textAlign: 'center' as const,
  margin: '0 0 10px',
}

const fallbackLinkText = {
  fontFamily: EMAIL_FONT,
  fontSize: '12px',
  color: EMAIL_COLORS.inkSubtle,
  textAlign: 'center' as const,
  margin: '0 0 12px',
  lineHeight: '1.5',
  wordBreak: 'break-all' as const,
}

const fallbackAnchor = {
  color: EMAIL_COLORS.inkMuted,
  textDecoration: 'underline',
}

const footerNoteStyle = {
  fontFamily: EMAIL_FONT,
  fontSize: '13px',
  color: EMAIL_COLORS.inkMuted,
  lineHeight: '1.55',
  margin: '20px 0 0',
  paddingTop: '16px',
  borderTop: `1px solid ${EMAIL_COLORS.borderLight}`,
}

const storesBand = {
  backgroundColor: EMAIL_COLORS.surface,
  borderTop: `1px solid ${EMAIL_COLORS.border}`,
  padding: '22px 24px 18px',
  textAlign: 'center' as const,
}

const storesHeading = {
  fontFamily: EMAIL_FONT,
  fontSize: '13px',
  fontWeight: '700' as const,
  color: EMAIL_COLORS.ink,
  margin: '0 0 4px',
}

const storesSub = {
  fontFamily: EMAIL_FONT,
  fontSize: '12px',
  color: EMAIL_COLORS.inkMuted,
  margin: '0 0 14px',
  lineHeight: '1.45',
}

const footerSection = {
  backgroundColor: EMAIL_COLORS.cardBg,
  borderTop: `1px solid ${EMAIL_COLORS.borderLight}`,
  padding: '18px 24px 22px',
  textAlign: 'center' as const,
}

const signatureStyle = {
  fontFamily: EMAIL_FONT,
  fontSize: '13px',
  fontWeight: '600' as const,
  color: EMAIL_COLORS.brandDark,
  margin: '0 0 8px',
}

const footerLinksRow = {
  fontFamily: EMAIL_FONT,
  fontSize: '12px',
  color: EMAIL_COLORS.inkSubtle,
  margin: '0 0 10px',
}

const footerNavLink = {
  color: EMAIL_COLORS.inkMuted,
  textDecoration: 'none',
  fontWeight: '500' as const,
}

const companyStyle = {
  fontFamily: EMAIL_FONT,
  fontSize: '11px',
  color: EMAIL_COLORS.inkSubtle,
  margin: '0',
  lineHeight: '1.4',
}