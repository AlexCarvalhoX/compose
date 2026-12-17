# Contrato Gemini ↔ Zod — Fonte única (Onda Zero, 30/06/2026)

## Problema histórico

Erros recorrentes "rejeitado por Zod" / "rejeitado por Zod 3x" no pipeline
WhatsApp tinham raiz comum: **o tool JSON enviado ao Gemini não estava em
paridade com o `IntentSchema` Zod que valida a resposta**.

Sintomas em produção (traces reais auditados em 30/06/2026):
- `9fc27404…` ("Meu saldo") → 3x `zod_invalid` HTTP 200.
- `794bb14b…` ("CLT") → 3x `zod_invalid` HTTP 200.
- `449a243a…` ("Mercado 48 reais") → primary `zod_invalid`, retry recuperou.

Quando isso acontece, o turno custa ~60s de latência + 3 chamadas pagas de
IA pra entregar um fallback offline ("anotando aqui…"). Inaceitável.

## Arquitetura

```text
┌──────────────────────────────────────────────────────────────────────┐
│ supabase/functions/process-whatsapp/contracts/intent.ts              │
│                                                                      │
│   IntentSchema (Zod, fonte única)                                    │
│     ├── ExpenseIntentSchema                                          │
│     ├── IncomeIntentSchema                                           │
│     ├── BatchIntentSchema                                            │
│     ├── QueryIntentSchema       (topic enum)                         │
│     ├── ActionIntentSchema      (action enum)                        │
│     ├── SmalltalkIntentSchema   (subtype enum)                       │
│     ├── ClarificationIntentSchema                                    │
│     ├── ResolveClarificationIntentSchema                             │
│     ├── EditLastEntryIntentSchema                                    │
│     ├── GoalIntentSchema                                             │
│     ├── BudgetIntentSchema                                           │
│     └── ConsolidateBatchIntentSchema                                 │
│                                                                      │
│   Exports derivados (CONSUMIDOS PELO TESTE DE PARIDADE):             │
│     CONTRACT_INTENT_TYPES                                            │
│     CONTRACT_QUERY_TOPICS                                            │
│     CONTRACT_ACTION_NAMES                                            │
│     CONTRACT_SMALLTALK_SUBTYPES                                      │
└──────────────────────────────────────────────────────────────────────┘
                              │
                              │ parity check (CI gate)
                              ▼
┌──────────────────────────────────────────────────────────────────────┐
│ intent_contract_parity_test.ts                                       │
│   FALHA O BUILD se o tool unificado for SUBCONJUNTO do Zod.          │
└──────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌──────────────────────────────────────────────────────────────────────┐
│ supabase/functions/process-whatsapp/prompts/intent-prompt.ts         │
│   INTENT_TOOL_UNIFIED_RECENT_BATCH                                   │
│     - type enum                                                      │
│     - topic enum                                                     │
│     - action enum                                                    │
│     - subtype enum                                                   │
└──────────────────────────────────────────────────────────────────────┘
                              │
                              │ enviado ao Gemini via tool_call
                              ▼
                       (Gemini responde JSON)
                              │
                              ▼
┌──────────────────────────────────────────────────────────────────────┐
│ normalizeIntentShape (em contracts/intent.ts)                        │
│   - alias sintático: gratitude→thanks, farewell→goodbye, etc.        │
│   - alias type: edit→edit_last_entry, register→expense               │
│   - promove smalltalk_prefix.subtype→raiz                            │
│   - promove query.action/kind/query_topic→topic                      │
│  (NUNCA inventa intent — só renomeia valor canônico óbvio)           │
└──────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
                  IntentSchema.safeParse(normalized)
                              │
              ┌───────────────┴───────────────┐
              ▼                               ▼
           success                         failure
              │                               │
              │                               ▼
              │                  validation.issues (ZodIssueLite[])
              │                  → ai_cost_turns.zod_failed_fields
              │                  → view v_zod_failures_24h
              ▼
        intent canonical
```

## Regras invioláveis

1. **Adicionou enum no Zod?** Adicione no `INTENT_TOOL_UNIFIED_RECENT_BATCH`
   no mesmo PR. O teste de paridade falha o CI.
2. **Adicionou alias sintático?** Vai no `SMALLTALK_SUBTYPE_SYNONYMS` /
   `INTENT_TYPE_SYNONYMS` em `contracts/intent.ts`. Nunca em handler ad-hoc.
3. **Telemetria de falha Zod** sempre via `validation.issues` (estruturado);
   nunca via regex sobre o string de erro.
4. **Retry estrutural duplicado** (primary+retry mesmo path/received) NÃO
   dispara secondary — economiza 1 RTT + 1 chamada IA por turno.

## Como auditar

```sql
SELECT path, received, count(*)
FROM v_zod_failures_24h
GROUP BY path, received
ORDER BY count DESC;
```

Esperado: zero linhas estruturais (path raiz `type` / `topic` / `action`).
Apenas ruído eventual em campos opcionais é tolerável.
