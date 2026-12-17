/**
 * FRENTE 1 — RECEPÇÃO (Fix 24, passo 12 — isolamento físico real)
 *
 * Domínio: dado bruto (texto/áudio/imagem) → lançamento financeiro.
 * Saída obrigatória: recibo Invariante 11 (categoria, subcategoria, cartão,
 * fatura, vencimento, valor, descrição).
 *
 * Capabilities:
 *   • finance.expense_register  → executeExpense
 *   • finance.income_register   → executeIncome
 *   • finance.batch_register    → devolve `unsupported` (caminho legacy de revisão)
 *
 * ⚠️ FRONTEIRAS (validadas por front_isolation_test.ts):
 *   PODE importar de:  ../../../_shared/**, ../../contracts/**,
 *                       ./_helpers/**, ./index.ts (manifesto)
 *   NÃO PODE importar: ./edit.ts, ./interaction.ts
 *
 * @see docs/whatsapp-taxonomy.md §"Frente 1 — Recepção"
 */

import type {
  Intent,
  ExpenseIntent,
  IncomeIntent,
  BatchIntent,
  ConsolidateBatchIntent,
} from '../../contracts/intent.ts'
import type { ExecuteInput, ExecuteOutput } from './_helpers/types.ts'
import { BUILD_VERSION } from './_helpers/types.ts'
import { addMonths, validateDateSoft } from './_helpers/dates.ts'
import { insertAuditTransaction } from './_helpers/audit.ts'

/**
 * Higiene de taxonomia: as camadas de resolução devolvem ora slug
 * ("supermercado"), ora nome de exibição ("Supermercado", "Uber/Táxi").
 * Gravar os dois formatos quebra agrupamento e orçamento. Aqui é o ÚNICO
 * ponto antes do INSERT — sempre slug canônico.
 */
function toCanonicalSlug(value: string | null | undefined): string | null {
  const raw = (value ?? '').trim()
  if (!raw) return null
  const slug = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .trim()
    .replace(/[\s-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 40)
  return slug || null
}

import { recordLastEntry, readRecentBatchContext } from '../../../_shared/whatsappInterceptor.ts'
import { resolveCardDueDate } from '../../../_shared/cardDueDate.ts'
import { getOrgCategories } from '../../../_shared/categories.ts'
import { normalizeToOrgSlug } from '../../../_shared/categoryNormalization.ts'
import { lookupClassificationRule } from '../../../_shared/classificationLookup.ts'
import { reinforceFromSuccessfulWrite } from '../../../_shared/learnClassificationRule.ts'
import { getOrgCards, findCardInText, resolveCardFromText, detectIssuer, extractMentionedLast4, type CardMatchResult } from '../../../_shared/whatsapp/orgCards.ts'
import { autoResolveSubcategory } from '../../../_shared/whatsapp/subcategoryAutoResolve.ts'
// Fix 43.6 — fallback semântico (synonym/fuzzy + AI classifier) ANTES de cair em "outros"
import { findClosestCategoryOrSubcategory } from '../../../_shared/categoryFuzzyMatch.ts'
import { classifyCategoryWithAI } from '../../../_shared/categoryAIClassifier.ts'
// Fix order-of-burst (Frente 3+4) — sanitiza descrição antes de persistir:
// (1) rejeita "Nubank card ending in 6478" como descrição (era nome do plástico
//     no lugar do estabelecimento); (2) Title-Case quando vem tudo em lowercase
//     (transcrição de áudio: "carro novo" → "Carro Novo").
import { sanitizeDescription } from './_helpers/description.ts'
// Fix 56.29 — Amount Grounding Guard: bloqueia alucinação de valor quando
// o `intent.amount` exigido pelo schema não está presente no texto bruto.
import { buildAmountConfirmationQuestion, buildAmountMissingQuestion, buildInstallmentsUngroundedQuestion, checkInstallmentsSourceText, extractHydratableAmount } from './_helpers/amountGrounding.ts'
// PR-3 (Locale Isolation): dispatcher que troca BR↔INTL apenas quando
// `AXIA_INTL_DISPATCH_ENABLED=1` e o usuário está em locale='intl'. BR
// segue byte-idêntico ao snapshot congelado — parsers/br.ts re-exporta
// exatamente a função frozen.
import { assertAmountGroundedByLocale as assertAmountGrounded } from '../../../_shared/locale/dispatch.ts'

export const FRONT_ID = 'reception' as const

/**
 * Fix 61 — decide se uma descrição pode virar regra `auto_reinforce`.
 * Bloqueia termos de movimento bancário puros e descrições ultra-curtas
 * (≤1 token real), que foi o vetor da regra envenenada
 * "transferencia → moradia›financiamento" (source: auto_reinforce, criada
 * a partir de 1 alucinação do Gemini com confidence 0.95). Termos com
 * conteúdo real ("gasolina", "netflix", "mercado extra") continuam
 * reforçando normalmente.
 */
const REINFORCE_BLOCKLIST = new Set([
  'transferencia', 'transferência',
  'pix', 'ted', 'doc',
  'pagamento', 'pagar', 'paguei',
  'deposito', 'depósito',
  'boleto', 'compra', 'compras',
  'lancamento', 'lançamento', 'lancamentos', 'lançamentos',
  'despesa', 'despesas', 'receita', 'receitas',
  'conta', 'contas', 'saque', 'saldo',
  'estorno', 'reembolso', 'movimento',
])
export function shouldReinforceDescription(desc: string | null | undefined): boolean {
  if (!desc) return false
  const norm = String(desc).trim().toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  if (!norm) return false
  const tokens = norm.split(/[\s\-_/]+/).filter((t) => t.length > 0)
  if (tokens.length === 0) return false
  // 1 token só = risco alto de virar regra genérica; bloqueia.
  if (tokens.length === 1) return false
  // Qualquer token na blocklist domina o significado → bloqueia.
  if (tokens.some((t) => REINFORCE_BLOCKLIST.has(t))) return false
  return true
}

/** Quais intents pertencem à Recepção. */
export function isReceptionIntent(intent: Intent): boolean {
  return intent.type === 'expense'
    || intent.type === 'income'
    || intent.type === 'batch'
    || intent.type === 'consolidate_batch'
}

// ────────────────────────────────────────────────────────────────────────────
// executeExpense — single + parcelado, com cartão e Invariante 11
// ────────────────────────────────────────────────────────────────────────────

// PR-3e Fix 2 — Descrições genéricas que não rastreiam (sem merchant nem
// categoria). Se vier "lançamento", "registro", "despesa", "conta" e o
// usuário NÃO ofereceu categoria nem cartão explícito, o executor pede
// microergunta ou herda do last_topic recente quando bater o valor.
const GENERIC_DESCRIPTIONS = new Set([
  'lancamento', 'lançamento', 'lancamentos', 'lançamentos',
  'registro', 'registros', 'despesa', 'despesas', 'conta', 'contas',
  'pagamento', 'pagamentos', 'cobranca', 'cobrança', 'cobrancas', 'cobranças',
  'um lancamento', 'um lançamento', 'uma despesa', 'uma conta',
  'gasto', 'gastos',
])

function normalizeForGenericCheck(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
}

function isGenericDescription(desc: string | null | undefined): boolean {
  if (!desc) return true
  const n = normalizeForGenericCheck(String(desc))
  if (n.length === 0) return true
  return GENERIC_DESCRIPTIONS.has(n)
}

export async function executeExpense(input: ExecuteInput, intent: ExpenseIntent): Promise<ExecuteOutput> {
  const { supabase, organization_id, user_id, phone } = input

  // ── PR-3e Fix 2 — Guard anti-descrição-genérica ──────────────────────────
  // "Apenas um lançamento valor 272,12" virava expense com desc="Lançamento" —
  // ilegível. Tenta herdar contexto recente (mesmo valor ≈) ou pede um nome.
  if (isGenericDescription(intent.description) && !intent.category && !intent.subcategory && !intent.card) {
    try {
      const { readLastTopic } = await import('../../../_shared/whatsappInterceptor.ts')
      const topic = phone ? await readLastTopic(supabase, phone) : null
      const ctx = (topic?.context ?? {}) as Record<string, unknown>
      const ctxAmount = Number(ctx.amount ?? 0)
      const ctxDesc = typeof ctx.description === 'string' ? ctx.description.trim() : ''
      const ctxCategory = typeof ctx.category === 'string' ? ctx.category : null
      const ctxSubcategory = typeof ctx.subcategory === 'string' ? ctx.subcategory : null
      const amountMatches = ctxAmount > 0 && Math.abs(ctxAmount - intent.amount) < 0.01
      if (amountMatches && ctxDesc && !isGenericDescription(ctxDesc)) {
        console.info('[anti_generic_description_guard]', JSON.stringify({
          mode: 'inherited', amount: intent.amount, from_topic: topic?.topic, inherited_desc: ctxDesc,
        }))
        intent = { ...intent, description: ctxDesc, category: intent.category ?? ctxCategory ?? undefined, subcategory: intent.subcategory ?? ctxSubcategory ?? undefined } as any
      } else {
        const valorFmt = intent.amount.toFixed(2).replace('.', ',')
        console.info('[anti_generic_description_guard]', JSON.stringify({
          mode: 'clarified', amount: intent.amount,
        }))
        return {
          ok: true,
          kind: 'clarification',
          data: {
            action: 'expense_generic_description_clarify',
            question: `Esse R$ ${valorFmt} foi com o quê? Me manda uma palavra que descreva (ex: _fatura DAE_, _aluguel_, _uber_) e eu já registro. 🧡`,
          },
        }
      }
    } catch (e) {
      console.warn('[anti_generic_description_guard_failed]', (e as Error).message)
      // Em caso de erro, segue gravando — não bloqueia o usuário.
    }
  }

  // ── Fix 62 PR-B — Re-hidratação de amount pós cache_hot ─────────────────
  // O intent_cache_hot strippa `amount` como turn-scoped. Quando reception
  // recebe intent com amount ausente/0, tenta injetar UM valor claro do raw.
  // Sem isso, o guard 56.29 aborta com `amount_missing` (regressão do
  // "Transferência 30.00" → cache_hot → clarification).
  if (!intent.amount || !Number.isFinite(intent.amount) || intent.amount <= 0) {
    const hydrated = extractHydratableAmount(input.raw_message)
    if (hydrated && hydrated > 0) {
      console.info('[cache_amount_reinjected]', JSON.stringify({
        front: 'expense',
        raw_preview: (input.raw_message ?? '').slice(0, 80),
        hydrated_amount: hydrated,
      }))
      intent = { ...intent, amount: hydrated } as ExpenseIntent
    }
  }

  // ── Fix 56.29 — Guard anti-alucinação de valor ──────────────────────────
  // Quando o usuário não digitou nenhum número (ex: "freelance"), o schema
  // força a IA a inventar um amount. Bloqueia ANTES de gravar e pede o valor.
  {
    const proposedInstallments = intent.installments && intent.installments > 1 ? intent.installments : 1
    const installmentSource = checkInstallmentsSourceText({
      rawMessage: input.raw_message,
      installments: proposedInstallments,
      installmentsSourceText: (intent as { installments_source_text?: string }).installments_source_text ?? null,
    })
    if (installmentSource.status === 'absent' || installmentSource.status === 'invalid') {
      console.warn('[hallucinated_installments_blocked]', JSON.stringify({
        front: 'expense',
        proposed_installments: proposedInstallments,
        amount: intent.amount,
        installments_source_text: (intent as { installments_source_text?: string }).installments_source_text ?? null,
        reason: installmentSource.status,
        raw_preview: (input.raw_message ?? '').slice(0, 120),
      }))
      return {
        ok: true,
        kind: 'clarification',
        data: {
          action: 'expense_installments_ungrounded_clarify',
          awaiting_field: 'amount',
          field_hint: 'valor exato (e parcelamento, se houver)',
          question: buildInstallmentsUngroundedQuestion({ description: intent.description }),
        },
      }
    }

    const grounding = assertAmountGrounded({
      rawMessage: input.raw_message,
      canonicalMessage: (input as { canonical_message?: string | null }).canonical_message ?? null,
      amount: intent.amount,
      installments: intent.installments ?? null,
      amountSourceText: (intent as { amount_source_text?: string }).amount_source_text ?? null,
    })
    if (grounding.grounded && grounding.reason === 'source_text_verified') {
      console.info('[amount_source_verified]', JSON.stringify({
        front: 'expense',
        amount: intent.amount,
        source_text: (intent as { amount_source_text?: string }).amount_source_text ?? null,
      }))
    }
    if (!grounding.grounded) {
      const evidence = (grounding as { evidence?: 'strong' | 'weak' | 'none' }).evidence ?? 'none'
      console.info('[hallucinated_amount_blocked]', JSON.stringify({
        front: 'expense',
        proposed_amount: intent.amount,
        installments: intent.installments ?? null,
        reason: grounding.reason,
        evidence,
        numbers_in_text: grounding.found_numbers,
        raw_preview: (input.raw_message ?? '').slice(0, 120),
      }))
      const question = evidence === 'weak'
        ? buildAmountConfirmationQuestion({
          description: intent.description ?? null,
          entryType: 'expense',
          candidates: grounding.found_numbers,
        })
        : buildAmountMissingQuestion({
          description: intent.description ?? null,
          entryType: 'expense',
          hasActiveLastEntry: input.has_active_last_entry === true,
        })
      return {
        ok: true,
        kind: 'clarification',
        data: {
          action: 'expense_amount_missing_clarify',
          awaiting_field: 'amount',
          question,
          telemetry: { reason: grounding.reason, evidence, numbers_in_text: grounding.found_numbers },
        },
      }
    }
  }

  const dateValidation = validateDateSoft(intent.date, input.raw_message)
  const dateStr = dateValidation.dateStr
  const installments = intent.installments && intent.installments > 1 ? intent.installments : 1
  const installmentSource = checkInstallmentsSourceText({
    rawMessage: input.raw_message,
    installments,
    installmentsSourceText: (intent as { installments_source_text?: string }).installments_source_text ?? null,
  })
  if (installmentSource.status === 'absent' || installmentSource.status === 'invalid') {
    console.warn('[hallucinated_installments_blocked]', JSON.stringify({
      front: 'expense',
      proposed_installments: installments,
      amount: intent.amount,
      installments_source_text: (intent as { installments_source_text?: string }).installments_source_text ?? null,
      reason: installmentSource.status,
      raw_preview: (input.raw_message ?? '').slice(0, 120),
    }))
    return {
      ok: true,
      kind: 'clarification',
      data: {
        action: 'expense_installments_ungrounded_clarify',
        awaiting_field: 'amount',
        field_hint: 'valor exato (e parcelamento, se houver)',
        question: buildInstallmentsUngroundedQuestion({ description: intent.description }),
      },
    }
  }
  const perInstallment = +(intent.amount / installments).toFixed(2)
  const groupId = installments > 1 ? crypto.randomUUID() : null

  // Resolve cartão (closing_day + due_day + credit_limit + last_four_digits
  // pra calcular vencimento real, alertas e Invariante 11 do recibo).
  let credit_card_id: string | null = null
  let cardName: string | null = null
  let cardLastFour: string | null = null
  let closingDay: number | null = null
  let dueDay: number | null = null
  let creditLimit: number | null = null

  // Fix 56.14 — metadata da resolução de cartão (alimenta o recibo p/ transparência)
  let cardMatchReason: CardMatchResult['reason'] | null = null
  let cardMatchInferredIssuer: string | null = null
  let cardMatchMentionedLast4: string | null = null
  let cardMatchDetectedBrand: string | null = null
  let cardMatchAmbiguousCandidates: Array<{ id: string; name: string; last_four_digits: string | null }> = []

  // Fix 56.31 — Cartão é resolvido EXCLUSIVAMENTE contra o raw_message do turno.
  // NUNCA misturar intent.card ou intent.description no haystack:
  //   • intent.card pode vir contaminado do cache (turno antigo gravou "Nubank"
  //     em "Transferência 30.00" → cache serve pra sempre).
  //   • intent.description pode ter sido enriquecida pelo Gemini com nome de
  //     cartão que o usuário nunca digitou.
  // Regra única: só o que o usuário digitou AGORA vincula cartão.
  //   - last4 no texto → match exato (mesmo com 2+ cartões do issuer)
  //   - nome/emissor + 1 candidato → atribui
  //   - nome/emissor + 2+ candidatos → ambíguo (pergunta)
  //   - sem sinal de cartão → miss (registra sem cartão)
  const haystack = input.raw_message ?? ''

  let resolvedCard: CardMatchResult = { card: null, reason: 'miss' }
  try {
    const orgCards = await getOrgCards(supabase, organization_id)
    if (orgCards.length > 0) {
      resolvedCard = resolveCardFromText(haystack, orgCards)
      cardMatchReason = resolvedCard.reason
      cardMatchInferredIssuer = resolvedCard.inferredIssuer ?? detectIssuer(haystack) ?? null
      cardMatchMentionedLast4 = resolvedCard.mentionedLast4MissingMatch ?? extractMentionedLast4(haystack) ?? null

      cardMatchDetectedBrand = resolvedCard.detectedBrand ?? null

      if ((resolvedCard.reason === 'by_issuer_ambiguous' || resolvedCard.reason === 'brand_only') && resolvedCard.candidates) {
        cardMatchAmbiguousCandidates = resolvedCard.candidates.map((c) => ({
          id: c.id, name: c.name, last_four_digits: c.last_four_digits,
        }))
      }

      // Telemetria estruturada
      console.log('[execute][card_match]', {
        reason: cardMatchReason,
        matched_card: resolvedCard.card?.name ?? null,
        matched_last4: resolvedCard.card?.last_four_digits ?? null,
        inferred_issuer: cardMatchInferredIssuer,
        mentioned_last4: cardMatchMentionedLast4,
        ambiguous_count: cardMatchAmbiguousCandidates.length,
        intent_card_raw: intent.card ?? null,
      })

      if (resolvedCard.card) {
        // Hidrata closing/due/credit_limit do banco (resolveCardFromText devolve só o lite)
        const { data: full } = await supabase
          .from('credit_cards')
          .select('id, name, closing_day, due_day, credit_limit, last_four_digits')
          .eq('id', resolvedCard.card.id)
          .maybeSingle()
        if (full) {
          credit_card_id = full.id
          cardName = full.name
          cardLastFour = full.last_four_digits ?? resolvedCard.card.last_four_digits ?? null
          closingDay = full.closing_day ?? null
          dueDay = full.due_day ?? null
          creditLimit = full.credit_limit != null ? Number(full.credit_limit) : null
        }
      }
    }
  } catch (e) {
    console.warn('[execute] card resolution failed:', (e as Error).message)
  }

  // ── Frente 3+4 — Sanitiza descrição ANTES de persistir.
  // Casos cobertos:
  //  • Imagem de notificação Nubank gravava `descricao = "Nubank card ending
  //    in 6478"` (era o nome do plástico extraído pelo OCR, não o
  //    estabelecimento) → vira "Compra Nubank".
  //  • Áudio "trinta mil reais carro novo" gravava `descricao = "carro novo"`
  //    (lowercase cru da transcrição) → vira "Carro Novo".
  // `source` vem do input quando disponível pra telemetria.
  try {
    const sanitized = sanitizeDescription(intent.description, {
      source: (input as any)?.source ?? (input as any)?.media_type ?? null,
      cardName,
      inferredIssuer: cardMatchInferredIssuer,
      traceId: (input as any)?.ctx?.trace_id ?? null,
    })
    if (sanitized && sanitized !== intent.description) {
      intent = { ...intent, description: sanitized } as ExpenseIntent
    }
  } catch (e) {
    console.warn('[execute] description sanitize failed (non-fatal):', (e as Error).message)
  }


  // Lookup determinístico: regra do usuário tem prioridade ABSOLUTA sobre IA.
  // Resolve gasolina→transporte (Elcio) e qualquer preferência aprendida.
  let resolvedCategory = intent.category ?? null
  let resolvedSubcategory = intent.subcategory ?? null
  let classificationSource: 'rule' | 'ai' | 'ai_classifier' | 'synonym_map' | 'fallback' = resolvedCategory ? 'ai' : 'fallback'
  let categoryWasInferred = false  // pra render mostrar "estimei pelo nome"
  const ruleHitExpense = await lookupClassificationRule(supabase, organization_id, intent.description, 'pagar')
  if (ruleHitExpense) {
    resolvedCategory = ruleHitExpense.categoria
    resolvedSubcategory = ruleHitExpense.subcategoria ?? resolvedSubcategory
    classificationSource = 'rule'
    console.log('[execute][rule-hit][expense]', {
      keyword: ruleHitExpense.keyword,
      categoria: ruleHitExpense.categoria,
      correction_count: ruleHitExpense.correction_count,
      ai_had: intent.category ?? null,
    })
  }

  // Carrega catálogo do org UMA VEZ (usado em fuzzy + AI classifier + normalize)
  let orgCats: Awaited<ReturnType<typeof getOrgCategories>> | null = null
  try {
    orgCats = await getOrgCategories(supabase, organization_id)
  } catch (e) {
    console.warn('[execute] getOrgCategories failed:', (e as Error).message)
  }

  // Fix 43.6 — Fallback SEMÂNTICO antes de cair em "outros".
  // Só dispara quando: (a) Gemini não inferiu categoria E (b) regra do usuário não casou.
  // Sequência: synonym/fuzzy contra categorias + subcategorias do org → AI classifier (Gemini Flash)
  const fromTurnResolver = (input as any)?.__turn_resolver_classified === true
    || (input as any)?.ctx?.metadata?.intent_source === 'turn_resolver'
  if (!resolvedCategory && orgCats && intent.description && !fromTurnResolver) {
    try {
      const subsLite = Object.values(orgCats.subcategoriesByCategory).flat().map((s) => ({
        nome: s.nome,
        categoria: s.categoria,
        slug: s.slug,
      }))
      const catsLite = orgCats.expenseCategories.map((c) => ({ nome: c.nome, slug: c.slug }))

      // Quebra a descrição em tokens e tenta cada um (ex.: "RV SPORT" → ["rv", "sport"])
      const tokens = intent.description
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .split(/[\s\-_/&|,.]+/)
        .filter((t) => t.length >= 3)
        .slice(0, 6)
      const candidatesToTry = [intent.description, ...tokens]

      // Fix 43.7 + IA-first hardening — varrer subcategorias do org.
      // Subcategoria cadastrada pelo usuário é "verdade do usuário" e deve
      // vencer fuzzy genérico de categoria-pai. Mas exigimos AMBOS os lados
      // ≥4 chars normalizados pra impedir colisões tipo "gas" (Moradia › Gás)
      // sequestrarem "gasolina" (Transporte › Combustível). Subcategoria
      // curta cai no classifier IA/semântico, como manda o IA-first.
      let bestMatch: ReturnType<typeof findClosestCategoryOrSubcategory> | null = null
      const subPrematch = (() => {
        for (const s of subsLite) {
          const normSub = s.nome
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
          if (normSub.length < 4) continue
          for (const tok of tokens) {
            if (tok.length < 4) continue
            if (normSub === tok || normSub.includes(tok) || tok.includes(normSub)) {
              const parent = catsLite.find((c) =>
                c.nome.toLowerCase() === s.categoria.toLowerCase() ||
                c.slug.toLowerCase() === s.categoria.toLowerCase(),
              )
              if (parent) {
                console.log('[reception][token_match_subcategory]', JSON.stringify({
                  token: tok, sub: s.nome, parent: parent.nome,
                }))
                return {
                  score: 0.92,
                  matched_category_name: parent.nome,
                  matched_category_slug: parent.slug,
                  matched_subcategory_name: s.nome,
                  via: 'subcategory_substring' as const,
                }
              }
            }
          }
        }
        return null
      })()
      if (subPrematch) bestMatch = subPrematch


      // Se pré-passo não casou, segue o loop original (synonym → fuzzy → AI)
      if (!bestMatch) {
        for (const cand of candidatesToTry) {
          const m = findClosestCategoryOrSubcategory(cand, catsLite, subsLite)
          if (m.via !== 'none' && (m.via === 'synonym' || m.via === 'exact_subcategory' || m.via === 'subcategory_substring')) {
            bestMatch = m
            break
          }
          if (m.via !== 'none' && (!bestMatch || m.score > (bestMatch?.score ?? 0))) {
            bestMatch = m
          }
        }
      }

      if (bestMatch && bestMatch.via !== 'none' && bestMatch.score >= 0.85) {
        resolvedCategory = bestMatch.matched_category_slug
        if (bestMatch.matched_subcategory_name) {
          resolvedSubcategory = bestMatch.matched_subcategory_name
        }
        classificationSource = 'synonym_map'
        categoryWasInferred = true
        console.log('[execute][semantic-fallback][synonym]', JSON.stringify({
          desc: intent.description,
          matched_via: bestMatch.via,
          score: bestMatch.score,
          category: bestMatch.matched_category_name,
          subcategory: bestMatch.matched_subcategory_name,
        }))
      } else {
        // Synonym/fuzzy não foi suficiente → tenta AI classifier (custo: ~1 crédito)
        const aiResult = await classifyCategoryWithAI(
          intent.description,
          organization_id,
          catsLite.map((c) => ({ nome: c.nome, slug: c.slug })),
          subsLite,
          { supabase, phone: input.phone ?? null, trace_id: (input as any)?.ctx?.trace_id ?? null },
        )
        if (aiResult && aiResult.confidence >= 0.7) {
          // Encontra slug correspondente
          const matchedCat = catsLite.find((c) => c.nome.toLowerCase() === aiResult.category_name.toLowerCase())
          if (matchedCat) {
            resolvedCategory = matchedCat.slug
            if (aiResult.subcategory_name) resolvedSubcategory = aiResult.subcategory_name
            classificationSource = 'ai_classifier'
            categoryWasInferred = true
            console.log('[execute][semantic-fallback][ai]', JSON.stringify({
              desc: intent.description,
              category: aiResult.category_name,
              subcategory: aiResult.subcategory_name,
              confidence: aiResult.confidence,
              reason: aiResult.reason,
            }))
          }
        } else {
          // AI classifier retornou baixa confiança OU não retornou.
          // Marca como inferida pra recibo exibir convite explícito de correção
          // ("Usei minha melhor sugestão pra categoria. Se for outra, me diz...").
          // Sem sub, o render usa "Categoria › a definir" e o Fix 56.4 (edit_last_entry)
          // captura "põe em manutenção" / "isso é gás" na próxima mensagem.
          categoryWasInferred = true
          console.log('[execute][semantic-fallback][ai-low-confidence]', JSON.stringify({
            desc: intent.description,
            ai_returned: !!aiResult,
            confidence: aiResult?.confidence ?? null,
            category: aiResult?.category_name ?? null,
            subcategory: aiResult?.subcategory_name ?? null,
          }))
        }
      }
    } catch (e) {
      console.warn('[execute] semantic fallback failed:', (e as Error).message)
    }
  }

  // Normaliza pra slugs do org (fonte única — filtros UI casam)
  let resolvedCategoryDisplay: string | null = null
  let resolvedSubcategoryDisplay: string | null = null
  try {
    if (orgCats) {
      const norm = normalizeToOrgSlug(resolvedCategory, resolvedSubcategory, orgCats, 'expense')
      resolvedCategory = norm.categoria
      resolvedSubcategory = norm.subcategoria
      resolvedCategoryDisplay = norm.categoryDisplayName
      resolvedSubcategoryDisplay = norm.subcategoryDisplayName
    }
  } catch (e) {
    console.warn('[execute] expense slug normalization failed:', (e as Error).message)
  }

  // ── Camada 0 (Fix 61): Memória de descrição → subcategoria ──────────────
  // ANTES de aceitar o chute zero-shot da IA, consulta o histórico de 90d
  // da org com a MESMA descrição. Se ≥2 lançamentos e ≥60% pra mesma sub,
  // trava nessa sub. Sem isso, "carro" virava manutencao_mecanica num turno
  // e Financiamento no outro — mesma descrição, sub diferente.
  let subWasDescriptionMemory = false
  if (resolvedCategory && intent.description) {
    try {
      const { resolveSubcategoryByDescription } = await import('../../../_shared/whatsapp/descriptionMemory.ts')
      const memory = await resolveSubcategoryByDescription({
        supabase,
        organizationId: organization_id,
        description: intent.description,
        type: 'expense',
        currentCategorySlug: resolvedCategory,
      })
      if (memory && memory.subcategorySlug && memory.subcategorySlug !== resolvedSubcategory) {
        console.info('[description_memory_bind]', JSON.stringify({
          description: intent.description,
          category: resolvedCategory,
          sub_winner: memory.subcategorySlug,
          sub_count: memory.subCount,
          total_count: memory.totalCount,
          previous_ai_sub: resolvedSubcategory,
        }))
        resolvedSubcategory = memory.subcategorySlug
        resolvedSubcategoryDisplay = null // será resolvido downstream
        subWasDescriptionMemory = true
      }
    } catch (e) {
      console.warn('[execute] descriptionMemory failed:', (e as Error).message)
    }
  }

  // Invariante 11: subcategoria SEMPRE preenchida quando há categoria.
  // Cascata Fix 43.10: Camada 1 (rules+token-match) → 3 (IA) → 4 (auto-create) → 5 (fallback "Geral").
  let subWasAutoCreated = false
  let subWasFallbackGeneric = false
  let subWasMostUsedFallback = false
  if (!resolvedSubcategory && resolvedCategory) {
    // ── Camada 1+2: classification_rules + token-match (determinístico, custo zero)
    try {
      const auto = await autoResolveSubcategory(supabase, organization_id, {
        description: intent.description,
        categorySlug: resolvedCategory,
        aiSubcategory: null,
      })
      if (auto.subcategorySlug && auto.confidence >= 0.7) {
        resolvedSubcategory = auto.subcategorySlug
        resolvedSubcategoryDisplay = auto.subcategoryDisplayName ?? resolvedSubcategoryDisplay
        console.log('[execute][autoresolve-sub]', {
          desc: intent.description, cat: resolvedCategory,
          sub: auto.subcategorySlug, confidence: auto.confidence, source: auto.source,
        })
      }
    } catch (e) {
      console.warn('[execute] subcategoryAutoResolve failed:', (e as Error).message)
    }

    // ── Camada 2.9: sugestão vinda da passada única de IA (turnResolver)
    // O modelo já leu tudo e disse qual sub deveria existir. Não repetimos
    // uma segunda chamada de IA só pra redescobrir isso: cria/reaproveita
    // sob as MESMAS regras de auto-create (anti-genérico + rate limit).
    const suggestionFromTurn = String((intent as any)?.subcategory_suggestion ?? '').trim()
    if (!resolvedSubcategory && suggestionFromTurn && orgCats) {
      try {
        const { autoCreateSubcategoryIfMissing } = await import('../../../_shared/whatsapp/subcategoryAutoCreate.ts')
        const created = await autoCreateSubcategoryIfMissing({
          supabase, organization_id, user_id,
          category_slug: resolvedCategory,
          raw_name: suggestionFromTurn,
          source: 'ai_suggested',
          ai_confidence: 0.9,
          batch_id: (input as any)?.__batch_id ?? null,
        })
        if (created.ok && created.slug) {
          resolvedSubcategory = created.slug
          resolvedSubcategoryDisplay = created.display_name || suggestionFromTurn
          subWasAutoCreated = !!created.created_now
          console.log('[execute][sub-from-turn-suggestion]', {
            desc: intent.description, cat: resolvedCategory, sub: created.slug,
          })
        } else {
          console.warn('[execute] turn suggestion auto-create blocked:', created.reason)
        }
      } catch (e) {
        console.warn('[execute] turn subcategory suggestion failed:', (e as Error).message)
      }
    }

    // ── Camada 3: IA Gemini Flash classifica/sugere sub
    // TurnResolver é soberano: no caminho NLP-first vivo, nunca chama uma
    // segunda IA por item. Só catálogo, regra aprendida, sugestão do plano e
    // fallback honesto permanecem depois da passada única.
    if (!resolvedSubcategory && orgCats && !(input as any).__batch_model_classified && !fromTurnResolver) {
      try {
        const { classifySubcategoryWithAI } = await import('../../../_shared/whatsapp/subcategoryAIClassifier.ts')
        const subsOfCat = (orgCats.subcategoriesByCategory[resolvedCategory] || []).map((s: any) => s.nome)
        const aiSub = await classifySubcategoryWithAI(
          intent.description || '',
          resolvedCategoryDisplay || resolvedCategory,
          subsOfCat,
          organization_id,
          { supabase, phone: input.phone ?? null, trace_id: (input as any)?.ctx?.trace_id ?? null },
        )
        if (aiSub && aiSub.confidence >= 0.7) {
          if (!aiSub.is_new) {
            // IA escolheu sub existente — usa direto
            resolvedSubcategory = aiSub.subcategory_name
            resolvedSubcategoryDisplay = aiSub.subcategory_name
            console.log('[execute][autoresolve-sub-ai]', {
              desc: intent.description, cat: resolvedCategory,
              sub: aiSub.subcategory_name, confidence: aiSub.confidence,
            })
          } else {
            // ── Camada 4: auto-create da sub sugerida (rate-limited 5/dia)
            // Fix 45: gate Confirm-First (anti-genérico + min_confidence=0.85).
            // Se bloqueado, cai pra Camada 5 ("Geral") e o recibo já pede
            // a correção do user via microergunta natural.
            const { autoCreateSubcategoryIfMissing } = await import('../../../_shared/whatsapp/subcategoryAutoCreate.ts')
            const created = await autoCreateSubcategoryIfMissing({
              supabase, organization_id, user_id,
              category_slug: resolvedCategory,
              raw_name: aiSub.subcategory_name,
              source: 'ai_suggested',
              ai_confidence: aiSub.confidence,
              batch_id: (input as any)?.__batch_id ?? null,
            })
            if (created.ok && created.slug) {
              resolvedSubcategory = created.slug
              resolvedSubcategoryDisplay = created.display_name || aiSub.subcategory_name
              subWasAutoCreated = !!created.created_now
              console.log('[execute][sub-auto-created]', {
                desc: intent.description, cat: resolvedCategory,
                sub: created.slug, created_now: created.created_now,
              })
            } else {
              console.warn('[execute] sub auto-create blocked:', created.reason)
              // Fix 45: blocked_generic / low_confidence → cai na Camada 5 abaixo
            }
          }
        }
      } catch (e) {
        console.warn('[execute] subcategory AI classification failed:', (e as Error).message)
      }
    }

    // ── Camada 4.5: subcategoria MAIS USADA pelo user nessa categoria (Fix 56.20)
    // Fix 66: só vale com AFINIDADE entre a descrição e o nome da sub. Sem
    // afinidade, `getMostUsedSubcategory` devolve null e caímos na Camada 5
    // ("Geral") — vazio honesto em vez de chute ("Boné" → "Assinaturas").
    // subWasMostUsedFallback declarada no escopo externo (linha ~301)
    if (!resolvedSubcategory) {
      try {
        const { getMostUsedSubcategory } = await import('../../../_shared/whatsapp/subcategoryMostUsed.ts')
        const mostUsed = await getMostUsedSubcategory(supabase, organization_id, {
          categorySlug: resolvedCategory,
          tipo: 'pagar',
          description: intent.description || '',
        })

        if (mostUsed) {
          resolvedSubcategory = mostUsed.subcategorySlug
          resolvedSubcategoryDisplay = mostUsed.subcategoryDisplayName
          subWasMostUsedFallback = true
          console.log('[execute][sub-most-used]', {
            desc: intent.description, cat: resolvedCategory,
            sub: mostUsed.subcategorySlug, hits: mostUsed.hits,
          })
        }
      } catch (e) {
        console.warn('[execute] getMostUsedSubcategory failed:', (e as Error).message)
      }
    }

    // ── Camada 5: fallback "Geral" — Invariante 11 nunca deixa subcategoria NULL
    if (!resolvedSubcategory) {
      try {
        const { ensureFallbackSubcategory } = await import('../../../_shared/whatsapp/subcategoryAutoCreate.ts')
        const fb = await ensureFallbackSubcategory(supabase, organization_id, user_id, resolvedCategory)
        resolvedSubcategory = fb.slug
        resolvedSubcategoryDisplay = fb.display_name
        subWasFallbackGeneric = true
        console.log('[execute][sub-fallback-generic]', {
          desc: intent.description, cat: resolvedCategory, sub: fb.slug, created_now: fb.created_now,
        })
      } catch (e) {
        console.warn('[execute] ensureFallbackSubcategory failed:', (e as Error).message)
      }
    }
  }

  // Defesa: log invariant violation se MESMO ASSIM ficou sem sub (não bloqueia o registro).
  if (resolvedCategory && !resolvedSubcategory) {
    console.error('[execute][invariant-11-violation]', JSON.stringify({
      reason: 'subcategory_missing_after_full_cascade',
      desc: intent.description, cat: resolvedCategory,
      build_version: BUILD_VERSION,
    }))
  }

  // Expõe os flags pro caller renderizar o nudge correto no recibo.
  ;(input as any).__subWasAutoCreated = subWasAutoCreated
  ;(input as any).__subWasFallbackGeneric = subWasFallbackGeneric
  ;(input as any).__subWasMostUsedFallback = subWasMostUsedFallback

  resolvedCategory = toCanonicalSlug(resolvedCategory)
  resolvedSubcategory = toCanonicalSlug(resolvedSubcategory)

  // Aviso de conflito preferência × pedido de "pago" (preenchido no loop).
  let statusPrefNotice = ''
  const rows = []

  for (let i = 0; i < installments; i++) {
    // data_compra FIXA na data real da compra (contábil/UX correto).
    // Só billing_month/vencimento avançam — usamos uma data de referência mensal
    // APENAS para calcular o vencimento de cada parcela.
    const compraDate = dateStr
    const billingRefDate = i === 0 ? dateStr : addMonths(dateStr, i)
    // FONTE ÚNICA: resolveCardDueDate (pipeline V2 + legacy compartilham)
    const resolved = resolveCardDueDate({
      purchaseDate: billingRefDate,
      closingDay,
      dueDay,
    })
    const billingMonth = credit_card_id ? resolved.billing_month : null
    const venc = credit_card_id ? resolved.data_vencimento : billingRefDate

    console.log('[execute][card-due]', JSON.stringify({
      installment: i + 1,
      card_match: cardName,
      credit_card_id,
      closingDay,
      dueDay,
      compraDate,
      billingMonth,
      computed_venc: venc,
    }))

    // PR-2 Fix #2 — composição "lançar + pago":
    // Só vale pra despesa à vista (1 parcela, sem cartão de crédito). Em parcelas
    // ou compra no crédito, "pago" não tem semântica única — mantemos pendente.
    //
    // 03/08/2026 — A PREFERÊNCIA DA ORGANIZAÇÃO É ABSOLUTA. A inferência da IA
    // (`mark_paid_immediately`) e até um pedido literal do usuário NÃO flipam
    // o status. Quando há conflito, avisamos e mostramos onde configurar.
    const intentAsksPaid = (intent as any).mark_paid_immediately === true
    const statusEligible = installments === 1 && !credit_card_id
    const { resolveWaStatus, buildStatusPreferenceNotice } =
      await import('../../../_shared/whatsapp/waStatusResolution.ts')
    const statusRes = await resolveWaStatus(
      supabase, organization_id, 'expense', intentAsksPaid, statusEligible,
      typeof venc === 'string' ? venc : null,
    )
    if (statusRes.conflict) {
      statusPrefNotice = await buildStatusPreferenceNotice(supabase, {
        organization_id,
        phone: (input as any)?.phone ?? null,
        direction: 'expense',
      })
    }
    const markPaidNow = statusRes.markPaid

    const paidAt = markPaidNow ? ((intent as any).paid_at || dateStr) : null

    rows.push({
      user_id,
      organization_id,
      descricao: intent.description,
      // PR-C — observação/justificativa separada da descrição (renderizada com 📝)
      observacoes: (intent as any).observation ?? null,
      valor: perInstallment,
      data_vencimento: venc,
      data_compra: compraDate,
      categoria: resolvedCategory,
      subcategoria: resolvedSubcategory,
      credit_card_id,
      billing_month: billingMonth,
      forma_pagamento: credit_card_id ? 'credito' : null,
      parcela_atual: installments > 1 ? i + 1 : null,
      total_parcelas: installments > 1 ? installments : null,
      recurrence_group_id: groupId,
      recorrente: installments > 1 ? true : false,
      recurrence_frequency: installments > 1 ? 'mensal' : null,
      status: markPaidNow ? 'pago' : 'pendente',
      ...(markPaidNow ? { data_pagamento: paidAt } : {}),
      classification_source: input.needs_review ? 'auto' : 'ai',
      auto_generated: false,
      source_message_id: input.inbound_message_id ?? null,
    })
  }

  // INVARIANTE: cartão presente → billing_month OBRIGATÓRIO.
  const invariantViolations = rows.filter(r => r.credit_card_id && !r.billing_month)
  if (invariantViolations.length > 0) {
    console.error('[execute][invariant-violation]', JSON.stringify({
      reason: 'card_without_billing_month',
      affected: invariantViolations.length,
      cardName,
      credit_card_id,
      closingDay,
      dueDay,
      build_version: BUILD_VERSION,
    }))
    return {
      ok: false,
      kind: 'error',
      error: 'card_without_billing_month — INSERT abortado pra evitar lançamento órfão',
    }
  }

  // 1) PRIMEIRO insere a transação de auditoria pra obter o id
  const originTxId = await insertAuditTransaction(input, {
    amount: intent.amount,
    description: intent.description,
    category: resolvedCategory,
    subcategory: resolvedSubcategory,
    direction: 'expense',
    // Fix 28: usa o nome do estabelecimento/fornecedor extraído pela IA quando disponível,
    // senão a própria description (ex.: "Lovable", "FACEBK", "Uber") como contraparte.
    counterparty_name: (intent as any).counterparty_name || (intent as any).fornecedor || intent.description,
  })

  // 2) Carimba origin_transaction_id em TODAS as parcelas (mesmo id pra todas)
  if (originTxId) {
    for (const r of rows) (r as any).origin_transaction_id = originTxId
  }

  // 3) Insere as parcelas em contas_pagar
  const __obs = await (async () => {
    try { return await import('../../../_shared/observability/mark.ts') } catch { return null }
  })()
  const __traceCtx = { trace_id: (input as any)?.ctx?.trace_id ?? null }
  const __insT0 = Date.now()
  const { data, error } = await supabase
    .from('contas_pagar')
    .insert(rows)
    .select('id, valor, data_vencimento, parcela_atual, total_parcelas, billing_month')
  __obs?.mark(__traceCtx as any, 'execute.reception.expense.persist', {
    latency_ms: Date.now() - __insT0,
    rows: rows.length,
    error_kind: error ? 'db_error' : 'ok',
  })


  if (error) return { ok: false, kind: 'error', error: error.message }

  // Reforço pós-write (NLP-first): se a IA classificou com alta confiança,
  // promove silenciosamente o termo a regra `auto_reinforce` da org. Após
  // 2 reforços do mesmo termo, lookupClassificationRule passa a vencer a IA
  // — termos repetitivos do usuário viram mapeamento determinístico sem
  // depender de correção manual. Fire-and-forget (best-effort).
  //
  // Fix 61 — guard anti-ciclo: descrições curtas/genéricas (≤1 token real ou
  // termo de movimento bancário puro) NÃO viram regra. Foi assim que
  // "transferencia → moradia›financiamento" virou regra permanente após 1
  // alucinação do Gemini. Termos com conteúdo real ("gasolina", "netflix",
  // "mercado extra") continuam reforçando normalmente.
  try {
    const conf = typeof (intent as any).confidence === 'number' ? (intent as any).confidence : 0
    if (conf >= 0.85 && resolvedCategory && shouldReinforceDescription(intent.description)) {
      reinforceFromSuccessfulWrite({
        supabase,
        orgId: organization_id,
        userId: user_id,
        fornecedor: (intent as any).counterparty_name ?? (intent as any).fornecedor ?? null,
        description: intent.description ?? null,
        categoria: resolvedCategory,
        subcategoria: resolvedSubcategory,
        tipo: 'pagar',
        confidence: conf,
      }).catch(() => { /* best-effort */ })
    } else if (conf >= 0.85 && resolvedCategory) {
      console.info('[reinforce_skipped_generic]', JSON.stringify({
        description: intent.description ?? null,
        categoria: resolvedCategory,
        subcategoria: resolvedSubcategory,
      }))
    }
  } catch { /* nunca quebra o write */ }

  // Registra last_entry pra habilitar menu [1] Editar / [2] Cancelar / [3] Categoria / [4] Subcategoria
  if (input.phone && data && data.length > 0) {
    try {
      const lastRow = data[0]
      await recordLastEntry(supabase, input.phone, organization_id, {
        id: lastRow.id,
        table: 'contas_pagar',
        snapshot: {
          descricao: intent.description,
          valor: perInstallment,
          categoria: resolvedCategory,
          subcategoria: resolvedSubcategory,
          credit_card_id,
          card_name: cardName,
          billing_month: lastRow.billing_month,
          parcela_atual: lastRow.parcela_atual,
          total_parcelas: lastRow.total_parcelas,
          user_id,
          created_at: new Date().toISOString(),
        },
      })
    } catch (e) {
      console.warn('[execute] recordLastEntry (expense) failed:', (e as Error).message)
    }
  }

  // Contexto leve pra variar a confirmação (anti-fadiga Nubank)
  let expense_context: { nthOfCategoryThisMonth?: number; avgLast90?: number; countLast10min?: number } | undefined
  let milestone: string | null = null
  try {
    const monthStart = dateStr.slice(0, 7) + '-01'
    const ninetyAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const [monthCat, last90, recent, mResp] = await Promise.all([
      resolvedCategory ? supabase.from('contas_pagar').select('id').eq('organization_id', organization_id).neq('status', 'cancelado').ilike('categoria', resolvedCategory).gte('data_vencimento', monthStart) : Promise.resolve({ data: [] }),
      resolvedCategory ? supabase.from('contas_pagar').select('valor').eq('organization_id', organization_id).neq('status', 'cancelado').ilike('categoria', resolvedCategory).gte('data_vencimento', ninetyAgo) : Promise.resolve({ data: [] }),
      supabase.from('contas_pagar').select('id').eq('organization_id', organization_id).gte('created_at', tenMinAgo),
      supabase.rpc('is_milestone', { p_org_id: organization_id }),
    ])
    const monthCount = (monthCat.data || []).length
    const sum90 = (last90.data || []).reduce((s: number, r: any) => s + Number(r.valor || 0), 0)
    const cnt90 = (last90.data || []).length
    expense_context = {
      nthOfCategoryThisMonth: monthCount,
      avgLast90: cnt90 > 0 ? sum90 / cnt90 : undefined,
      countLast10min: (recent.data || []).length,
    }
    milestone = (mResp as any)?.data ?? null
  } catch (e) {
    console.warn('[execute] expense_context calc failed:', (e as Error).message)
  }

  // Fix 43.9 — Honestidade no fallback "Outros":
  // sinaliza ao render quando todas as tentativas (regra/synonym/fuzzy/AI) falharam
  // e o sistema gravou em "outros" sem confiança real.
  const isOutrosFallback = (
    classificationSource === 'fallback' ||
    (typeof resolvedCategory === 'string' && resolvedCategory.toLowerCase() === 'outros')
  )

  // ── Telemetria de ORIGEM da subcategoria (auditoria 02/08/2026) ──────────
  // Trace 5989b0e6 gravou "136 lazer" com subcategoria "Presente" sem nenhuma
  // base textual. Antes de mudar comportamento, medimos: de onde veio a
  // subcategoria e se o termo aparece na fala do usuário.
  try {
    const normalize = (v: string) =>
      v.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    const subName = String(resolvedSubcategory ?? '').trim()
    const spoken = normalize(String(intent.description ?? ''))
    console.info('[subcategory_origin]', JSON.stringify({
      trace_id: (input as any)?.ctx?.trace_id ?? null,
      classification_source: classificationSource,
      category: resolvedCategory ?? null,
      subcategory: subName || null,
      grounded_in_text: subName ? spoken.includes(normalize(subName)) : null,
      most_used_fallback: subWasMostUsedFallback,
      generic_fallback: subWasFallbackGeneric,
      description_preview: String(intent.description ?? '').slice(0, 60),
    }))
  } catch (_e) { /* telemetria nunca quebra o fluxo */ }


  if (installments > 1) {
    return {
      ok: true,
      kind: 'batch_recorded',
      data: {
        total_amount: intent.amount,
        installments,
        per_installment: perInstallment,
        description: intent.description,
        category: resolvedCategory,
        subcategory: resolvedSubcategory,
        category_display: resolvedCategoryDisplay,
        subcategory_display: resolvedSubcategoryDisplay,
        card: cardName,
        card_last_four: cardLastFour,
        credit_card_id,
        credit_limit: creditLimit,
        billing_month: data?.[0]?.billing_month ?? null,
        first_due: data?.[0]?.data_vencimento ?? dateStr,
        purchase_date: dateStr,
        ids: data?.map((r: any) => r.id) ?? [],
        expense_context,
        milestone,
        // Fix 43.6 — flag pra render avisar "estimei pelo nome"
        category_inferred: categoryWasInferred,
        classification_source: classificationSource,
        // Fix 43.9 — aviso amigável "não consegui identificar"
        category_fallback_outros: isOutrosFallback,
        // Fix 56.20 — flags de fallback de SUBcategoria pra render decidir o tom
        subcategory_was_most_used_fallback: subWasMostUsedFallback,
        subcategory_was_generic_fallback: subWasFallbackGeneric,
        // Fix 56.14 — metadata de match de cartão pra recibo transparente
        card_match_reason: cardMatchReason,
        card_match_inferred_issuer: cardMatchInferredIssuer,
        card_match_mentioned_last4: cardMatchMentionedLast4,
        card_match_ambiguous_candidates: cardMatchAmbiguousCandidates,
        card_match_detected_brand: cardMatchDetectedBrand,
      },
      date_anomaly: dateValidation.anomaly,
    }
  }

  return {
    ok: true,
    kind: 'expense_recorded',
    data: {
      status_pref_notice: statusPrefNotice || null,
      id: data?.[0]?.id,

      amount: intent.amount,
      description: intent.description,
      category: resolvedCategory,
      subcategory: resolvedSubcategory,
      category_display: resolvedCategoryDisplay,
      subcategory_display: resolvedSubcategoryDisplay,
      card: cardName,
      card_last_four: cardLastFour,
      credit_card_id,
      credit_limit: creditLimit,
      billing_month: data?.[0]?.billing_month ?? null,
      due_date: data?.[0]?.data_vencimento ?? dateStr,
      purchase_date: dateStr,
      is_paid: false,
      expense_context,
      milestone,
      // Fix 43.6 — flag pra render avisar "estimei pelo nome"
      category_inferred: categoryWasInferred,
      classification_source: classificationSource,
      // Fix 43.9 — aviso amigável "não consegui identificar"
      category_fallback_outros: isOutrosFallback,
      // Fix 56.20 — flags de fallback de SUBcategoria pra render decidir o tom
      subcategory_was_most_used_fallback: subWasMostUsedFallback,
      subcategory_was_generic_fallback: subWasFallbackGeneric,
      // Fix 56.14 — metadata de match de cartão pra recibo transparente
      card_match_reason: cardMatchReason,
      card_match_inferred_issuer: cardMatchInferredIssuer,
      card_match_mentioned_last4: cardMatchMentionedLast4,
      card_match_ambiguous_candidates: cardMatchAmbiguousCandidates,
      card_match_detected_brand: cardMatchDetectedBrand,
    },
    date_anomaly: dateValidation.anomaly,
  }
}

// ────────────────────────────────────────────────────────────────────────────
// executeIncome — single + parcelado
// ────────────────────────────────────────────────────────────────────────────
export async function executeIncome(input: ExecuteInput, intent: IncomeIntent): Promise<ExecuteOutput> {
  const { supabase, organization_id, user_id } = input

  // ── Fix 62 PR-B — Re-hidratação de amount pós cache_hot (income) ────────
  if (!intent.amount || !Number.isFinite(intent.amount) || intent.amount <= 0) {
    const hydrated = extractHydratableAmount(input.raw_message)
    if (hydrated && hydrated > 0) {
      console.info('[cache_amount_reinjected]', JSON.stringify({
        front: 'income',
        raw_preview: (input.raw_message ?? '').slice(0, 80),
        hydrated_amount: hydrated,
      }))
      intent = { ...intent, amount: hydrated } as IncomeIntent
    }
  }

  // ── Fix 56.29 — Guard anti-alucinação de valor (Income) ────────────────
  // Caso "freelance" (sem dígito) virava Receita Freelance R$ 1.000 (intent
  // forçado pelo schema). Aqui paramos antes da persistência e perguntamos.
  {
    const proposedInstallments = intent.installments && intent.installments > 1 ? intent.installments : 1
    const installmentSource = checkInstallmentsSourceText({
      rawMessage: input.raw_message,
      installments: proposedInstallments,
      installmentsSourceText: (intent as { installments_source_text?: string }).installments_source_text ?? null,
    })
    if (installmentSource.status === 'absent' || installmentSource.status === 'invalid') {
      console.warn('[hallucinated_installments_blocked]', JSON.stringify({
        front: 'income',
        proposed_installments: proposedInstallments,
        amount: intent.amount,
        installments_source_text: (intent as { installments_source_text?: string }).installments_source_text ?? null,
        reason: installmentSource.status,
        raw_preview: (input.raw_message ?? '').slice(0, 120),
      }))
      return {
        ok: true,
        kind: 'clarification',
        data: {
          action: 'income_installments_ungrounded_clarify',
          awaiting_field: 'amount',
          field_hint: 'valor exato (e parcelamento, se houver)',
          question: buildInstallmentsUngroundedQuestion({ description: intent.description }),
        },
      }
    }

    const grounding = assertAmountGrounded({
      rawMessage: input.raw_message,
      canonicalMessage: (input as { canonical_message?: string | null }).canonical_message ?? null,
      amount: intent.amount,
      installments: intent.installments ?? null,
      amountSourceText: (intent as { amount_source_text?: string }).amount_source_text ?? null,
    })
    if (grounding.grounded && grounding.reason === 'source_text_verified') {
      console.info('[amount_source_verified]', JSON.stringify({
        front: 'income',
        amount: intent.amount,
        source_text: (intent as { amount_source_text?: string }).amount_source_text ?? null,
      }))
    }
    if (!grounding.grounded) {
      const evidence = (grounding as { evidence?: 'strong' | 'weak' | 'none' }).evidence ?? 'none'
      console.info('[hallucinated_amount_blocked]', JSON.stringify({
        front: 'income',
        proposed_amount: intent.amount,
        installments: intent.installments ?? null,
        reason: grounding.reason,
        evidence,
        numbers_in_text: grounding.found_numbers,
        raw_preview: (input.raw_message ?? '').slice(0, 120),
      }))
      const question = evidence === 'weak'
        ? buildAmountConfirmationQuestion({
          description: intent.description ?? null,
          entryType: 'income',
          candidates: grounding.found_numbers,
        })
        : buildAmountMissingQuestion({
          description: intent.description ?? null,
          entryType: 'income',
          hasActiveLastEntry: input.has_active_last_entry === true,
        })
      return {
        ok: true,
        kind: 'clarification',
        data: {
          action: 'income_amount_missing_clarify',
          awaiting_field: 'amount',
          question,
          telemetry: { reason: grounding.reason, evidence, numbers_in_text: grounding.found_numbers },
        },
      }
    }
  }

  const dateValidation = validateDateSoft(intent.date, input.raw_message)
  const dateStr = dateValidation.dateStr
  const installments = intent.installments && intent.installments > 1 ? intent.installments : 1
  const installmentSource = checkInstallmentsSourceText({
    rawMessage: input.raw_message,
    installments,
    installmentsSourceText: (intent as { installments_source_text?: string }).installments_source_text ?? null,
  })
  if (installmentSource.status === 'absent' || installmentSource.status === 'invalid') {
    console.warn('[hallucinated_installments_blocked]', JSON.stringify({
      front: 'income',
      proposed_installments: installments,
      amount: intent.amount,
      installments_source_text: (intent as { installments_source_text?: string }).installments_source_text ?? null,
      reason: installmentSource.status,
      raw_preview: (input.raw_message ?? '').slice(0, 120),
    }))
    return {
      ok: true,
      kind: 'clarification',
      data: {
        action: 'income_installments_ungrounded_clarify',
        awaiting_field: 'amount',
        field_hint: 'valor exato (e parcelamento, se houver)',
        question: buildInstallmentsUngroundedQuestion({ description: intent.description }),
      },
    }
  }
  const perInstallment = +(intent.amount / installments).toFixed(2)
  const groupId = installments > 1 ? crypto.randomUUID() : null

  // ── Frente 4 — Title-Case na descrição (espelha o que executeExpense faz)
  try {
    const sanitized = sanitizeDescription(intent.description, {
      source: (input as any)?.source ?? (input as any)?.media_type ?? null,
      traceId: (input as any)?.ctx?.trace_id ?? null,
    })
    if (sanitized && sanitized !== intent.description) {
      intent = { ...intent, description: sanitized } as IncomeIntent
    }
  } catch (e) {
    console.warn('[execute] description sanitize (income) failed:', (e as Error).message)
  }

  // Lookup determinístico tem prioridade ABSOLUTA sobre a IA
  let resolvedCategory = intent.category ?? null
  let resolvedSubcategory = (intent as any).subcategory ?? null
  const ruleHitIncome = await lookupClassificationRule(supabase, organization_id, intent.description, 'receber')
  if (ruleHitIncome) {
    resolvedCategory = ruleHitIncome.categoria
    resolvedSubcategory = ruleHitIncome.subcategoria ?? resolvedSubcategory
    console.log('[execute][rule-hit][income]', {
      keyword: ruleHitIncome.keyword,
      categoria: ruleHitIncome.categoria,
      correction_count: ruleHitIncome.correction_count,
    })
  }

  // Carrega catálogo do org UMA VEZ (Fix 43.6)
  let orgCatsIncome: Awaited<ReturnType<typeof getOrgCategories>> | null = null
  try {
    orgCatsIncome = await getOrgCategories(supabase, organization_id)
  } catch (e) {
    console.warn('[execute] getOrgCategories (income) failed:', (e as Error).message)
  }

  // Fix 43.6 — Fallback semântico pra receitas (synonym/fuzzy + AI classifier)
  if (!resolvedCategory && orgCatsIncome && intent.description) {
    try {
      const incomeSubsLite = Object.values(orgCatsIncome.subcategoriesByCategory).flat().map((s) => ({
        nome: s.nome,
        categoria: s.categoria,
        slug: s.slug,
      }))
      const incomeCatsLite = orgCatsIncome.incomeCategories.map((c) => ({ nome: c.nome, slug: c.slug }))
      const m = findClosestCategoryOrSubcategory(intent.description, incomeCatsLite, incomeSubsLite)
      if (m.via !== 'none' && m.score >= 0.85) {
        resolvedCategory = m.matched_category_slug
        if (m.matched_subcategory_name) resolvedSubcategory = m.matched_subcategory_name
        console.log('[execute][semantic-fallback][income-synonym]', JSON.stringify({
          desc: intent.description, via: m.via, score: m.score,
        }))
      } else {
        const aiResult = await classifyCategoryWithAI(
          intent.description,
          organization_id,
          incomeCatsLite,
          incomeSubsLite,
          { supabase, phone: input.phone ?? null, trace_id: (input as any)?.ctx?.trace_id ?? null },
        )
        if (aiResult && aiResult.confidence >= 0.7) {
          const matchedCat = incomeCatsLite.find((c) => c.nome.toLowerCase() === aiResult.category_name.toLowerCase())
          if (matchedCat) {
            resolvedCategory = matchedCat.slug
            if (aiResult.subcategory_name) resolvedSubcategory = aiResult.subcategory_name
            console.log('[execute][semantic-fallback][income-ai]', JSON.stringify({
              desc: intent.description, category: aiResult.category_name, conf: aiResult.confidence,
            }))
          }
        }
      }
    } catch (e) {
      console.warn('[execute] income semantic fallback failed:', (e as Error).message)
    }
  }

  // Normaliza pra slugs do org
  let resolvedSubcategoryDisplayIncome: string | null = null
  try {
    if (orgCatsIncome) {
      const norm = normalizeToOrgSlug(resolvedCategory, resolvedSubcategory, orgCatsIncome, 'income')
      resolvedCategory = norm.categoria
      resolvedSubcategory = norm.subcategoria
      resolvedSubcategoryDisplayIncome = norm.subcategoryDisplayName
    }
  } catch (e) {
    console.warn('[execute] income slug normalization failed:', (e as Error).message)
  }

  // ── Camada 0 (Fix 61): Memória de descrição → subcategoria (Income parity) ──
  if (resolvedCategory && intent.description) {
    try {
      const { resolveSubcategoryByDescription } = await import('../../../_shared/whatsapp/descriptionMemory.ts')
      const memory = await resolveSubcategoryByDescription({
        supabase,
        organizationId: organization_id,
        description: intent.description,
        type: 'income',
        currentCategorySlug: resolvedCategory,
      })
      if (memory && memory.subcategorySlug && memory.subcategorySlug !== resolvedSubcategory) {
        console.info('[description_memory_bind][income]', JSON.stringify({
          description: intent.description,
          category: resolvedCategory,
          sub_winner: memory.subcategorySlug,
          sub_count: memory.subCount,
          total_count: memory.totalCount,
          previous_ai_sub: resolvedSubcategory,
        }))
        resolvedSubcategory = memory.subcategorySlug
        resolvedSubcategoryDisplayIncome = null
      }
    } catch (e) {
      console.warn('[execute] descriptionMemory (income) failed:', (e as Error).message)
    }
  }

  // ── Invariante 11 (Income parity): subcategoria SEMPRE preenchida ──────
  // Cascata espelhada de executeExpense — Camadas 1+2 → 3 → 4 → 4.5 → 5.
  let subIncomeAutoCreated = false
  let subIncomeFallbackGeneric = false
  let subIncomeMostUsedFallback = false
  if (!resolvedSubcategory && resolvedCategory) {
    // Camada 1+2: classification_rules + token-match (tipo=receber)
    try {
      const auto = await autoResolveSubcategory(supabase, organization_id, {
        description: intent.description,
        categorySlug: resolvedCategory,
        aiSubcategory: null,
        tipo: 'receber',
      } as any)
      if (auto.subcategorySlug && auto.confidence >= 0.7) {
        resolvedSubcategory = auto.subcategorySlug
        resolvedSubcategoryDisplayIncome = auto.subcategoryDisplayName ?? resolvedSubcategoryDisplayIncome
        console.log('[execute][autoresolve-sub][income]', {
          desc: intent.description, cat: resolvedCategory,
          sub: auto.subcategorySlug, confidence: auto.confidence, source: auto.source,
        })
      }
    } catch (e) {
      console.warn('[execute] subcategoryAutoResolve (income) failed:', (e as Error).message)
    }

    // Camada 3: IA Gemini classifica/sugere sub dentro do catálogo da categoria
    // Paridade com executeExpense: item já classificado pelo parser do lote
    // não paga uma segunda chamada de IA.
    if (!resolvedSubcategory && orgCatsIncome && !(input as any).__batch_model_classified) {
      try {
        const { classifySubcategoryWithAI } = await import('../../../_shared/whatsapp/subcategoryAIClassifier.ts')
        const subsOfCat = (orgCatsIncome.subcategoriesByCategory[resolvedCategory] || []).map((s: any) => s.nome)
        const catDisplay = orgCatsIncome.incomeCategories.find((c) => c.slug === resolvedCategory)?.nome || resolvedCategory
        const aiSub = await classifySubcategoryWithAI(
          intent.description || '',
          catDisplay,
          subsOfCat,
          organization_id,
          { supabase, phone: input.phone ?? null, trace_id: (input as any)?.ctx?.trace_id ?? null },
        )
        if (aiSub && aiSub.confidence >= 0.7) {
          if (!aiSub.is_new) {
            resolvedSubcategory = aiSub.subcategory_name
            resolvedSubcategoryDisplayIncome = aiSub.subcategory_name
            console.log('[execute][autoresolve-sub-ai][income]', {
              desc: intent.description, cat: resolvedCategory,
              sub: aiSub.subcategory_name, confidence: aiSub.confidence,
            })
          } else {
            // Camada 4: auto-create (rate-limited; gate Confirm-First/Fix 45)
            const { autoCreateSubcategoryIfMissing } = await import('../../../_shared/whatsapp/subcategoryAutoCreate.ts')
            const created = await autoCreateSubcategoryIfMissing({
              supabase, organization_id, user_id,
              category_slug: resolvedCategory,
              raw_name: aiSub.subcategory_name,
              source: 'ai_suggested',
              ai_confidence: aiSub.confidence,
              batch_id: (input as any)?.__batch_id ?? null,
            })
            if (created.ok && created.slug) {
              resolvedSubcategory = created.slug
              resolvedSubcategoryDisplayIncome = created.display_name || aiSub.subcategory_name
              subIncomeAutoCreated = !!created.created_now
              console.log('[execute][sub-auto-created][income]', {
                desc: intent.description, cat: resolvedCategory,
                sub: created.slug, created_now: created.created_now,
              })
            } else {
              console.warn('[execute] sub auto-create (income) blocked:', created.reason)
            }
          }
        }
      } catch (e) {
        console.warn('[execute] subcategory AI classification (income) failed:', (e as Error).message)
      }
    }

    // Camada 4.5: subcategoria MAIS USADA pelo user nessa categoria (tipo=receber)
    // Fix 66 — exige afinidade com a descrição (paridade com executeExpense).
    if (!resolvedSubcategory) {
      try {
        const { getMostUsedSubcategory } = await import('../../../_shared/whatsapp/subcategoryMostUsed.ts')
        const mostUsed = await getMostUsedSubcategory(supabase, organization_id, {
          categorySlug: resolvedCategory,
          tipo: 'receber',
          description: intent.description || '',
        })

        if (mostUsed) {
          resolvedSubcategory = mostUsed.subcategorySlug
          resolvedSubcategoryDisplayIncome = mostUsed.subcategoryDisplayName
          subIncomeMostUsedFallback = true
          console.log('[execute][sub-most-used][income]', {
            desc: intent.description, cat: resolvedCategory,
            sub: mostUsed.subcategorySlug, hits: mostUsed.hits,
          })
        }
      } catch (e) {
        console.warn('[execute] getMostUsedSubcategory (income) failed:', (e as Error).message)
      }
    }

    // Camada 5: fallback "Geral" — Invariante 11 nunca deixa NULL
    if (!resolvedSubcategory) {
      try {
        const { ensureFallbackSubcategory } = await import('../../../_shared/whatsapp/subcategoryAutoCreate.ts')
        const fb = await ensureFallbackSubcategory(supabase, organization_id, user_id, resolvedCategory)
        resolvedSubcategory = fb.slug
        resolvedSubcategoryDisplayIncome = fb.display_name
        subIncomeFallbackGeneric = true
        console.log('[execute][sub-fallback-generic][income]', {
          desc: intent.description, cat: resolvedCategory, sub: fb.slug, created_now: fb.created_now,
        })
      } catch (e) {
        console.warn('[execute] ensureFallbackSubcategory (income) failed:', (e as Error).message)
      }
    }
  }

  if (resolvedCategory && !resolvedSubcategory) {
    console.error('[execute][invariant-11-violation][income]', JSON.stringify({
      reason: 'subcategory_missing_after_full_cascade',
      desc: intent.description, cat: resolvedCategory,
      build_version: BUILD_VERSION,
    }))
  }

  ;(input as any).__subIncomeAutoCreated = subIncomeAutoCreated
  ;(input as any).__subIncomeFallbackGeneric = subIncomeFallbackGeneric
  ;(input as any).__subIncomeMostUsedFallback = subIncomeMostUsedFallback



  // 1) PRIMEIRO insere a transação de auditoria
  const originTxId = await insertAuditTransaction(input, {
    amount: intent.amount,
    description: intent.description,
    category: resolvedCategory,
    subcategory: resolvedSubcategory,
    direction: 'income',
    // Fix 28: cliente/pagador é a contraparte de receita.
    counterparty_name: (intent as any).counterparty_name || (intent as any).cliente || intent.description,
  })

  // 2) Monta as N parcelas (ou 1 linha single-shot)
  //
  // Paridade com executeExpense: 03/08/2026 a PREFERÊNCIA DA ORGANIZAÇÃO É
  // ABSOLUTA — nem a inferência da IA ("caiu", "recebi") nem pedido literal
  // flipam o status. Havendo conflito, avisamos com o link de configuração.
  // Recebido em parcelas mantém 'pendente' (mesmo racional da despesa).
  const intentAsksPaidI = (intent as any).mark_paid_immediately === true
  const {
    resolveWaStatus: resolveWaStatusI,
    buildStatusPreferenceNotice: buildStatusNoticeI,
  } = await import('../../../_shared/whatsapp/waStatusResolution.ts')
  const statusResI = await resolveWaStatusI(
    supabase, organization_id, 'income', intentAsksPaidI, installments === 1,
  )
  const statusPrefNoticeI = statusResI.conflict
    ? await buildStatusNoticeI(supabase, {
        organization_id,
        phone: (input as any)?.phone ?? null,
        direction: 'income',
      })
    : ''
  const markPaidNowI = statusResI.markPaid
  const paidAtI = markPaidNowI ? ((intent as any).paid_at || dateStr) : null


  resolvedCategory = toCanonicalSlug(resolvedCategory)
  resolvedSubcategory = toCanonicalSlug(resolvedSubcategory)

  const rows: Record<string, unknown>[] = []
  for (let i = 0; i < installments; i++) {
    const venc = i === 0 ? dateStr : addMonths(dateStr, i)
    rows.push({
      user_id,
      organization_id,
      descricao: intent.description,
      // PR-C — observação/justificativa (ex: "adiantamento", "13º").
      observacoes: (intent as any).observation ?? null,
      valor: perInstallment,
      data_vencimento: venc,
      categoria: resolvedCategory,
      subcategoria: resolvedSubcategory,
      parcela_atual: installments > 1 ? i + 1 : null,
      total_parcelas: installments > 1 ? installments : null,
      recurrence_group_id: groupId,
      recorrente: installments > 1 ? true : false,
      recurrence_frequency: installments > 1 ? 'mensal' : null,
      status: markPaidNowI ? 'pago' : 'pendente',
      // `contas_receber` NÃO tem `data_pagamento` — a coluna é `data_recebimento`.
      ...(markPaidNowI ? { data_recebimento: paidAtI } : {}),

      classification_source: input.needs_review ? 'auto' : 'ai',
      auto_generated: false,
      origin_transaction_id: originTxId,
      source_message_id: input.inbound_message_id ?? null,
    })
  }

  // 3) INSERT em contas_receber
  const __obsI = await (async () => {
    try { return await import('../../../_shared/observability/mark.ts') } catch { return null }
  })()
  const __traceCtxI = { trace_id: (input as any)?.ctx?.trace_id ?? null }
  const __insIT0 = Date.now()
  const { data, error } = await supabase
    .from('contas_receber')
    .insert(rows)
    .select('id, valor, data_vencimento, parcela_atual, total_parcelas')
  __obsI?.mark(__traceCtxI as any, 'execute.reception.income.persist', {
    latency_ms: Date.now() - __insIT0,
    rows: rows.length,
    error_kind: error ? 'db_error' : 'ok',
  })


  if (error) return { ok: false, kind: 'error', error: error.message }

  // Reforço pós-write para receita (NLP-first; ver expense acima; Fix 61 guard).
  try {
    const conf = typeof (intent as any).confidence === 'number' ? (intent as any).confidence : 0
    if (conf >= 0.85 && resolvedCategory && shouldReinforceDescription(intent.description)) {
      reinforceFromSuccessfulWrite({
        supabase,
        orgId: organization_id,
        userId: user_id,
        fornecedor: (intent as any).counterparty_name ?? (intent as any).fornecedor ?? null,
        description: intent.description ?? null,
        categoria: resolvedCategory,
        subcategoria: resolvedSubcategory,
        tipo: 'receber',
        confidence: conf,
      }).catch(() => { /* best-effort */ })
    } else if (conf >= 0.85 && resolvedCategory) {
      console.info('[reinforce_skipped_generic][income]', JSON.stringify({
        description: intent.description ?? null,
        categoria: resolvedCategory,
        subcategoria: resolvedSubcategory,
      }))
    }
  } catch { /* nunca quebra o write */ }

  // Registra last_entry pra habilitar menu numerado [1]/[2]/[3]
  if (input.phone && data && data.length > 0) {
    try {
      const lastRow = data[0]
      await recordLastEntry(supabase, input.phone, organization_id, {
        id: lastRow.id,
        table: 'contas_receber',
        snapshot: {
          descricao: intent.description,
          valor: perInstallment,
          categoria: resolvedCategory,
          subcategoria: resolvedSubcategory,
          parcela_atual: lastRow.parcela_atual,
          total_parcelas: lastRow.total_parcelas,
          user_id,
          created_at: new Date().toISOString(),
        },
      })
    } catch (e) {
      console.warn('[execute] recordLastEntry (income) failed:', (e as Error).message)
    }
  }

  // Paridade com executeExpense — mesma telemetria de origem da subcategoria.
  try {
    const normalize = (v: string) =>
      v.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    const subName = String(resolvedSubcategory ?? '').trim()
    const spoken = normalize(String(intent.description ?? ''))
    console.info('[subcategory_origin]', JSON.stringify({
      trace_id: (input as any)?.ctx?.trace_id ?? null,
      entity: 'income',
      category: resolvedCategory ?? null,
      subcategory: subName || null,
      grounded_in_text: subName ? spoken.includes(normalize(subName)) : null,
      description_preview: String(intent.description ?? '').slice(0, 60),
    }))
  } catch (_e) { /* telemetria nunca quebra o fluxo */ }

  if (installments > 1) {

    return {
      ok: true,
      kind: 'income_batch_recorded',
      data: {
        total_amount: intent.amount,
        installments,
        per_installment: perInstallment,
        description: intent.description,
        category: resolvedCategory,
        subcategory: resolvedSubcategory,
        first_due: data?.[0]?.data_vencimento ?? dateStr,
        ids: data?.map((r: any) => r.id) ?? [],
      },
      date_anomaly: dateValidation.anomaly,
    }
  }

  return {
    ok: true,
    kind: 'income_recorded',
    data: {
      status_pref_notice: statusPrefNoticeI || null,
      id: data?.[0]?.id,

      amount: intent.amount,
      description: intent.description,
      category: resolvedCategory,
      subcategory: resolvedSubcategory,
      due_date: dateStr,
      is_paid: markPaidNowI,

    },
    date_anomaly: dateValidation.anomaly,
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Dispatcher da frente
// ────────────────────────────────────────────────────────────────────────────
export async function executeReception(input: ExecuteInput, intent: Intent): Promise<ExecuteOutput> {
  switch (intent.type) {
    case 'expense':
      return await executeExpense(input, intent as ExpenseIntent)
    case 'income':
      return await executeIncome(input, intent as IncomeIntent)
    case 'batch':
      // Batch register continua passando pelo caminho legacy de revisão
      // (a IA gera lista, o usuário aprova item-a-item).
      return {
        ok: false,
        kind: 'unsupported',
        error: 'batch_requires_review',
        data: { item_count: (intent as BatchIntent).items.length },
      }
    case 'consolidate_batch':
      return await executeConsolidateBatch(input, intent as ConsolidateBatchIntent)
    default:
      return { ok: false, kind: 'unsupported', error: `not_a_reception_intent:${(intent as Intent).type}` }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// PR-3b — executeConsolidateBatch
// ────────────────────────────────────────────────────────────────────────────
/**
 * Cancela N itens de um lote recente (via `recent_batch_context` ou `ids[]`)
 * e grava UM lançamento substituto reusando `executeExpense`/`executeIncome`.
 *
 * Fluxo:
 *   1. Resolve alvos (recent_batch_context OU intent.ids[] tipados via tabela).
 *   2. Loop: UPDATE status='cancelado' por item, com `deletion_audit_log`.
 *   3. Dispatch pro executor canônico (expense/income) com `intent.replacement`.
 *   4. Augmenta output.data com `consolidated_from` (count + ids + tables).
 *
 * NÃO usa transação SQL (mantém paridade com `cancel_last` do edit.ts que
 * também loopa updates). Falha parcial: itens cancelados ficam cancelados,
 * o substituto pode falhar isolado — devolve `kind: 'error'`.
 */
export async function executeConsolidateBatch(
  input: ExecuteInput,
  intent: ConsolidateBatchIntent,
): Promise<ExecuteOutput> {
  const { supabase, organization_id, user_id, phone } = input

  // 1. Resolve alvos: [{ id, table }, ...]
  type Target = { id: string; table: 'contas_pagar' | 'contas_receber' }
  const targets: Target[] = []

  if (intent.target_batch_ref === 'recent_batch') {
    if (!phone) {
      return { ok: false, kind: 'error', error: 'consolidate_batch_requires_phone' }
    }
    const ctx = await readRecentBatchContext(supabase, phone)
    if (!ctx || ctx.items.length === 0) {
      return { ok: false, kind: 'error', error: 'consolidate_batch_no_recent_context' }
    }
    for (const it of ctx.items) {
      if (it.persisted_id && (it.persisted_table === 'contas_pagar' || it.persisted_table === 'contas_receber')) {
        targets.push({ id: it.persisted_id, table: it.persisted_table })
      }
    }
  }

  if (intent.ids && intent.ids.length > 0) {
    // IDs explícitos: inferir tabela via SELECT por id (1 query por tabela).
    const known = new Set(targets.map((t) => t.id))
    const pending = intent.ids.filter((id) => !known.has(id))
    if (pending.length > 0) {
      const { data: cpRows } = await supabase
        .from('contas_pagar')
        .select('id')
        .eq('organization_id', organization_id)
        .in('id', pending)
      const cpIds = new Set((cpRows ?? []).map((r: any) => r.id))
      for (const id of pending) if (cpIds.has(id)) targets.push({ id, table: 'contas_pagar' })

      const remaining = pending.filter((id) => !cpIds.has(id))
      if (remaining.length > 0) {
        const { data: crRows } = await supabase
          .from('contas_receber')
          .select('id')
          .eq('organization_id', organization_id)
          .in('id', remaining)
        const crIds = new Set((crRows ?? []).map((r: any) => r.id))
        for (const id of remaining) if (crIds.has(id)) targets.push({ id, table: 'contas_receber' })
      }
    }
  }

  if (targets.length === 0) {
    return { ok: false, kind: 'error', error: 'consolidate_batch_no_targets_resolved' }
  }

  // 2. Cancela cada alvo + audit log.
  const cancelled: Array<{ id: string; table: string }> = []
  for (const t of targets) {
    try {
      const { data: row } = await supabase
        .from(t.table)
        .select('*')
        .eq('id', t.id)
        .eq('organization_id', organization_id)
        .maybeSingle()
      if (!row) continue
      const { data: updated } = await supabase
        .from(t.table)
        .update({ status: 'cancelado' })
        .eq('id', t.id)
        .eq('organization_id', organization_id)
        .neq('status', 'cancelado')
        .select('id')
      if (updated && updated.length > 0) {
        cancelled.push({ id: t.id, table: t.table })
        try {
          await supabase.from('deletion_audit_log').insert({
            organization_id,
            user_id,
            table_name: t.table,
            record_id: t.id,
            record_data: row,
            reason: 'whatsapp_consolidate_batch',
          })
        } catch (_e) { /* non-fatal */ }
      }
    } catch (e) {
      console.warn('[executeConsolidateBatch] cancel item failed:', t.id, (e as Error).message)
    }
  }

  if (cancelled.length === 0) {
    return { ok: false, kind: 'error', error: 'consolidate_batch_nothing_cancelled' }
  }

  // 3. Grava o substituto via executor canônico (reutiliza Invariante 11,
  //    resolução de cartão, classificação, recordLastEntry e tudo mais).
  const r = intent.replacement
  const replacementSmalltalk = intent.smalltalk_prefix
  let replacementOutput: ExecuteOutput
  if (r.type === 'expense') {
    const syntheticExpense: ExpenseIntent = {
      type: 'expense',
      amount: r.amount,
      amount_source_text: r.amount_source_text,
      description: r.description,
      category: r.category,
      subcategory: r.subcategory,
      card: r.card,
      installments: r.installments,
      installments_source_text: r.installments_source_text,
      date: r.date,
      mark_paid_immediately: r.mark_paid_immediately,
      paid_at: r.paid_at,
      confidence: intent.confidence ?? 0.8,
      smalltalk_prefix: replacementSmalltalk,
    }
    replacementOutput = await executeExpense(input, syntheticExpense)
  } else {
    const syntheticIncome: IncomeIntent = {
      type: 'income',
      amount: r.amount,
      amount_source_text: r.amount_source_text,
      description: r.description,
      category: r.category,
      installments: r.installments,
      installments_source_text: r.installments_source_text,
      date: r.date,
      mark_paid_immediately: r.mark_paid_immediately,
      paid_at: r.paid_at,
      confidence: intent.confidence ?? 0.8,
      smalltalk_prefix: replacementSmalltalk,
    }
    replacementOutput = await executeIncome(input, syntheticIncome)
  }

  // 4. Augmenta data com rastro da consolidação.
  if (replacementOutput.ok && replacementOutput.data) {
    replacementOutput.data = {
      ...replacementOutput.data,
      consolidated_from: {
        count: cancelled.length,
        cancelled_ids: cancelled.map((c) => c.id),
        cancelled_tables: cancelled.map((c) => c.table),
        reason: intent.reason ?? null,
        source: intent.target_batch_ref === 'recent_batch' ? 'recent_batch' : 'explicit_ids',
      },
    }
    console.info('[executeConsolidateBatch] done', JSON.stringify({
      organization_id,
      cancelled: cancelled.length,
      replacement_kind: replacementOutput.kind,
      build: BUILD_VERSION,
    }))
  }
  return replacementOutput
}
