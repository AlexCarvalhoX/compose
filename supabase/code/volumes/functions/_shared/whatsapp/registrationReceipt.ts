/**
 * Recibo de Registro Canônico (Fix 22) — fonte ÚNICA de verdade pra todo
 * recibo de despesa/receita/parcela/pagamento de fatura via WhatsApp.
 *
 * @see docs/whatsapp-ux-standard.md §"Recibo de registro (canonical)"
 *
 * REGRA INVIOLÁVEL: nenhum render handler deve montar um recibo de registro
 * fora desta função. Se você precisa de um campo novo, adiciona aqui — não
 * cria um novo helper paralelo. O teste `receipt_uniformity_test.ts` quebra
 * o build se isso for violado.
 *
 * Layout canônico (modo único):
 *   *FACEBK* · *R$ 12,55*
 *   📂 Servicos › Software
 *   💳 Inter · fatura maio/26
 *   📅 vence 25/04 · pendente
 *
 * Layout canônico (modo batch — mesmo bloco com bullet):
 *   1️⃣ *Lovable* · *R$ 622,95*
 *      📂 Servicos › Software
 *      💳 Inter · fatura maio/26
 *      📅 vence 25/05 · pendente
 *
 * Hierarquia:
 *   - L1: descrição (identidade primária) + valor (qualifier inline)
 *   - L2: classificação resolvida (display name, com › pra subcategoria)
 *   - L3: cartão + fatura inline (quando aplicável)
 *   - L4: data + status (quando aplicável)
 *   - L5+: parcela / total / recorrência / assumptions (opcionais)
 *
 * Proibido (anti-padrões eliminados):
 *   ❌ "💸 Despesa registrada" como header redundante
 *   ❌ "Despesa · R$ X" como linha redundante (tipo+valor já no header acima)
 *   ❌ "📝 Descrição: X" em linha separada (descrição vai no L1)
 *   ❌ "📁 Subcategoria: Y" em linha separada (vai inline com › no L2)
 *   ❌ "✅ Status: Pendente" em linha separada (vai inline no L4)
 */

import {
  formatBRL,
  formatBillingMonth,
  formatShortDate,
  formatClassificationLabel,
  type RegistrationPayload,
} from '../messages.ts'
import { humanizeTaxonomyLabel, polishObservation, clipObservation } from './textPolish.ts'
import { isNeutralTitle } from './neutralTitle.ts'


const NUM_EMOJI = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟']

function normForObsDedup(s: string | null | undefined): string {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function isObservationRedundantWithTitle(title: string | null | undefined, obs: string): boolean {
  const nt = normForObsDedup(title)
  const no = normForObsDedup(obs)
  return Boolean(nt && no && nt.includes(no))
}

export interface RegistrationReceiptOpts {
  /** Display name resolvido pra categoria (preferido sobre slug do payload). */
  categoryDisplay?: string | null
  /** Display name resolvido pra subcategoria. */
  subcategoryDisplay?: string | null
  /** Índice 0-based no batch — quando definido, prefixa bullet 1️⃣/2️⃣/… e indenta L2+. */
  bulletIndex?: number | null
  /** Assumptions herdadas do parser (ex: "Assumi 200000 como valor total"). */
  assumptions?: string[] | null
  /** Marca o item como "categoria fraca" (Outros) — adiciona ⚠️ inline na L2. */
  weakCategory?: boolean
  /**
   * Fix 42 — Origem da classificação. Quando o usuário pediu explicitamente
   * (caption global, bulk edit, edição direta), mostra um sufixo discreto
   * pra deixar claro que foi vontade dele, não palpite da IA.
   */
  categoryOrigin?: 'user_explicit' | 'caption_global' | 'history_match' | 'ai_auto' | 'rule_match' | null
  /** Fix 42 — Categoria foi criada agora (auto-create). Adiciona "✨ categoria nova". */
  categoryCreatedNow?: boolean
  /**
   * Batch render — prefixa emoji do tipo (💸/💰/📈/🎯) logo após o bullet
   * numérico, pra que cada item do lote indique visualmente se é despesa
   * ou receita. Só faz efeito quando `bulletIndex` está definido.
   */
  inlineTypeBadge?: boolean
  /**
   * Suprime a linha L0 ("💰 Receita") no modo único. Usada quando quem chama
   * já imprimiu um cabeçalho equivalente ("💰 *Receita registrada*") e a L0
   * viraria repetição.
   */
  suppressTypeLine?: boolean
}

function getTypeEmoji(type: RegistrationPayload['type']): string {
  if (type === 'income') return '💰'
  if (type === 'investment') return '📈'
  if (type === 'goal_contribution') return '🎯'
  return '💸'
}

/**
 * Label legível do tipo, exibida na L0 do recibo (modo único). Dá visibilidade
 * imediata ao usuário sobre como o sistema interpretou o lançamento e habilita
 * a correção natural ("isso é receita") via fluxo de flip.
 */
function getTypeLabel(type: RegistrationPayload['type']): string {
  if (type === 'income') return 'Receita'
  if (type === 'investment') return 'Investimento'
  if (type === 'goal_contribution') return 'Aporte em meta'
  return 'Despesa'
}

function getDateLabel(p: RegistrationPayload): string {
  // Nada de abreviação técnica ("receb") — o recibo é texto pro usuário final.
  // Quando o lançamento JÁ entra quitado (preferência da org = pago), dizer
  // "vence em" é mentira operacional: não há nada a vencer. A data passa a ser
  // a data do pagamento/recebimento.
  if (p.isPaid === true) return p.type === 'income' ? 'recebido em' : 'pago em'
  if (p.type === 'income') return 'recebimento em'
  if (p.type === 'investment') return 'data'
  if (p.type === 'goal_contribution') return 'data'
  // Despesa com cartão e data de compra → "compra em"; senão → "vence em"
  if (p.cardName && p.purchaseDate) return 'compra em'
  return 'vence em'
}

function getStatusLabel(p: RegistrationPayload): string | null {
  if (typeof p.isPaid !== 'boolean') return null
  // Já pago: o rótulo da data ("pago em 04/08") já comunica o status.
  // Repetir "· pago" na mesma linha é ruído.
  if (p.isPaid) return null
  return 'pendente'
}

/**
 * Formatação canônica de data + status para recibos de registro e edição.
 * Fonte única: elimina divergências como "vence em 04/12 · pago".
 */
export function formatEntryDateStatus(args: {
  isIncome: boolean
  status?: string | null
  dueDate?: string | null
  paymentDate?: string | null
  purchaseDate?: string | null
  hasCard?: boolean
}): string | null {
  const statusNorm = String(args.status ?? '').trim().toLowerCase()
  const isPaid = statusNorm === 'pago' || statusNorm === 'recebido'
  if (isPaid) {
    const dateVal = args.paymentDate || args.dueDate
    const verb = args.isIncome || statusNorm === 'recebido' ? 'recebido em' : 'pago em'
    return dateVal ? `${verb} ${formatShortDate(dateVal)}` : (args.isIncome ? 'recebido' : 'pago')
  }
  const bits: string[] = []
  if (!args.isIncome && args.hasCard && args.purchaseDate) {
    bits.push(`compra em ${formatShortDate(args.purchaseDate)}`)
  } else if (args.dueDate) {
    const label = args.isIncome ? 'recebimento em' : 'vence em'
    bits.push(`${label} ${formatShortDate(args.dueDate)}`)
  }
  if (statusNorm) bits.push(statusNorm)
  return bits.length ? bits.join(' · ') : null
}


/**
 * Renderiza UM recibo de registro no layout canônico.
 *
 * Modo único (sem `bulletIndex`): emoji do tipo no início.
 * Modo batch (com `bulletIndex`): bullet numérico + indentação `   ` em L2+.
 */
export function renderRegistrationReceipt(
  p: RegistrationPayload,
  opts?: RegistrationReceiptOpts,
): string {
  // Título neutro ("Gasto sem detalhe") não é identidade: é a AUSÊNCIA dela.
  // Repetir isso na L1 e ainda mostrar "Outros › Sem detalhe informado" na L2
  // é dizer a mesma coisa duas vezes. Sem objeto dito, a L1 fica só o valor.
  const rawDesc = (p.description || '').trim()
  const desc = isNeutralTitle(rawDesc) ? '' : rawDesc

  const valueStr = `*${formatBRL(p.amount)}*`
  const typeEmoji = getTypeEmoji(p.type)

  // ─── L1: identidade primária ─────────────────────────────────────────────
  // Modo batch: "1️⃣ *FACEBK* · *R$ 12,55*"
  // Modo único: "💸 *FACEBK* · *R$ 12,55*"  (ou "💸 *R$ 12,55*" se sem desc)
  let l1: string
  let l0: string | null = null
  if (typeof opts?.bulletIndex === 'number') {
    const bullet = opts.bulletIndex < NUM_EMOJI.length
      ? NUM_EMOJI[opts.bulletIndex]
      : `${opts.bulletIndex + 1}.`
    const badge = opts?.inlineTypeBadge ? `${typeEmoji} ` : ''
    l1 = desc ? `${bullet} ${badge}*${desc}* · ${valueStr}` : `${bullet} ${badge}${valueStr}`
  } else {
    // Modo único: L0 explícita com tipo + L1 com identidade primária.
    // L0 dá ao usuário visibilidade do tipo inferido pra que ele possa
    // corrigir via flip natural ("isso é receita") sem dúvida.
    l0 = opts?.suppressTypeLine ? null : `${typeEmoji} ${getTypeLabel(p.type)}`
    l1 = desc ? `*${desc}* · ${valueStr}` : valueStr
  }

  // Linhas L2+ (indentadas em modo batch)
  const indent = typeof opts?.bulletIndex === 'number' ? '   ' : ''
  const tail: string[] = []

  // ─── L2: classificação ───────────────────────────────────────────────────
  // Frente 5 — fallback obrigatório: TODA linha tem 📂. Quando categoria
  // faltar (ex: pagamento de fatura sem classificação), mostra "Outros ⚠️"
  // pra usuário enxergar e poder corrigir via NLP.
  //
  // PR-3 Fix #7 ampliado: ⚠️ só dispara quando a classificação é REALMENTE
  // fraca — L1=Outros E L2 ausente/genérica ("sem categoria"). Em casos como
  // "Outros › Eletrônicos" ou "Outros › Transporte" a L2 é informativa e o
  // ⚠️ + texto longo "Não consegui identificar a categoria" virava ruído em
  // todo recibo (prints da Driane 21/06).
  // Slug técnico nunca vaza pro recibo: `manutencao_sistema_lovable_` sai como
  // "Manutenção Sistema Lovable".
  const cat = humanizeTaxonomyLabel((opts?.categoryDisplay ?? p.category ?? '').toString()) || 'Outros'
  const sub = humanizeTaxonomyLabel((opts?.subcategoryDisplay ?? p.subcategory ?? '').toString())
  {
    let classificationLine = `📂 ${formatClassificationLabel(cat, sub || null)}`
    const catIsOutros = /^outros?$|^outras?$/i.test(cat)
    const subIsWeak = !sub || /sem categoria|sem subcategoria|geral$/i.test(sub)
    if (opts?.weakCategory || (catIsOutros && subIsWeak)) {
      classificationLine += ' ⚠️'
    }
    // Fix 42 Parte G — sufixo de origem (transparência sobre quem decidiu).
    const originSuffix = (() => {
      if (opts?.categoryCreatedNow) return ' ✨ _categoria nova_'
      switch (opts?.categoryOrigin) {
        case 'user_explicit':
        case 'caption_global':
          return ' · _conforme você pediu_'
        case 'history_match':
          return ' · _padrão habitual_'
        case 'rule_match':
          return ' · _via regra_'
        default:
          return ''
      }
    })()
    classificationLine += originSuffix
    tail.push(`${indent}${classificationLine}`)
  }

  // ─── L3: cartão + final 4 + fatura inline ────────────────────────────────
  // Invariante 11: recibo é prova de auditoria — exige descrição, valor,
  // categoria, subcategoria, cartão+final 4, fatura, data, status.
  if (p.cardName) {
    const last4 = p.cardLastFour ? ` final ${p.cardLastFour}` : ''
    const inv = p.billingMonth ? ` · fatura ${formatBillingMonth(p.billingMonth)}` : ''
    tail.push(`${indent}💳 ${p.cardName}${last4}${inv}`)
  } else if (p.billingMonth) {
    tail.push(`${indent}🧾 fatura ${formatBillingMonth(p.billingMonth)}`)
  }

  // ─── L4: data + status inline ────────────────────────────────────────────
  const primaryDate = (p.cardName && p.purchaseDate) ? p.purchaseDate : p.dueDate
  const status = getStatusLabel(p)
  const dateBits: string[] = []
  if (primaryDate) {
    dateBits.push(`${getDateLabel(p)} ${formatShortDate(primaryDate)}`)
  }
  if (status) dateBits.push(status)
  if (p.isRecurring) dateBits.push('recorrente')
  if (dateBits.length > 0) {
    tail.push(`${indent}📅 ${dateBits.join(' · ')}`)
  }

  // ─── L5: parcela (quando aplicável) ──────────────────────────────────────
  if (p.installment && p.installment.total > 1) {
    const cur = Math.max(1, p.installment.current || 1)
    const total = p.installment.total
    const per = p.installment.amountPerInstallment
    const totalAmt = p.installment.amountTotal
    const remaining = Math.max(0, total - cur)
    let parcelaLine = `🔄 parcela ${cur}/${total}`
    if (cur > 1 && per != null) {
      parcelaLine += ` · restam ${remaining} de ${formatBRL(per)}`
      if (totalAmt != null) {
        const remainingTotal = Number((per * remaining).toFixed(2))
        parcelaLine += ` (total ${formatBRL(remainingTotal)})`
      }
    } else if (per != null && totalAmt != null) {
      parcelaLine += ` · ${total}× de ${formatBRL(per)} (total ${formatBRL(totalAmt)})`
    }
    tail.push(`${indent}${parcelaLine}`)
  }

  // ─── L6: observação (PR 2) ───────────────────────────────────────────────
  // Quando o usuário expressou contexto além da descrição (motivo, multa,
  // "pra quem", "do quê"), o parser separa em `observation`. Aqui aparece
  // como 📝 _texto_ — distinto das `assumptions` (decisões internas do parser).
  if (p.observation && p.observation.trim().length > 0) {
    // Polimento é de FORMA (maiúscula inicial, espaços, linha única). Nenhuma
    // palavra nova entra aqui — observação inventada é alucinação.
    const obs = polishObservation(p.observation)
    if (obs && !isObservationRedundantWithTitle(p.description, obs)) {
      const clipped = clipObservation(obs, 120)
      tail.push(`${indent}📝 _${clipped}_`)
    }
  }


  // ─── Assumptions do parser (max 2) ───────────────────────────────────────
  const assumptions = (opts?.assumptions || []).filter((a) => !!a && a.trim().length > 0)
  for (const a of assumptions.slice(0, 2)) {
    tail.push(`${indent}ℹ️ _${a.trim()}_`)
  }

  return [l0, l1, ...tail].filter((s): s is string => !!s).join('\n')
}
