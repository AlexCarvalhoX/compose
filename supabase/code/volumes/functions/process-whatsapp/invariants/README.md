# WhatsApp Invariants — Contrato de Não-Regressão

8 testes que blindam promessas inegociáveis do pipeline WhatsApp.
Quando um deles fica vermelho, **algo que estava funcionando deixou de funcionar**.

| # | Arquivo | Promessa |
|---|---|---|
| INV-01 | `inv_ai_first_for_batch_test.ts` | Detector regex de batch só dispara para lotes ≥3 (não pode baixar pra ≥2 sem PR explícita que mate este teste) |
| INV-02 | `inv_credits_debited_v3_test.ts` | Todo turno V3 que conclui termina passando por `increment_usage` no `index.ts` |
| INV-03 | `inv_smalltalk_reclassify_test.ts` | Classificador injeta `bot_ended_in_question` no envelope da IA (anti-leak Fix 56.16) |
| INV-04 | `inv_freechat_quota_consumed_test.ts` | Smalltalk via IA passa por `consumeFreeChat` (cota Fix 44/49) |
| INV-05 | `inv_no_silent_route_v3_to_v2_test.ts` | Passthrough V3→V2 só com `reason` whitelisted (`v3_lean_batch_preroute_to_v2`, `v3_execute_unsupported_delegates`) |
| INV-06 | `inv_field_catalog_in_prompt_test.ts` | Prompt da IA contém `<CAMPOS_DO_SISTEMA>` e `<CARTOES_DA_ORG>` (Fix 56.4) |
| INV-07 | `inv_no_expensive_models_test.ts` | (proxy) — cost-floor `gemini-2.5-flash-lite` em `_shared/__tests__/no-expensive-models.test.ts` |
| INV-08 | `inv_telemetry_single_source_test.ts` | Custo IA é registrado por UMA porta por callsite (ai-guard OU meterAiCost, nunca os dois) |

## Rodar

```bash
deno test --allow-read --allow-env supabase/functions/process-whatsapp/invariants/
```

## Regras

1. Nenhum invariante pode ser desabilitado sem PR que explique a substituição.
2. Adicionar invariante novo exige bump em `docs/whatsapp-system-map.md` e em `mem://architecture/whatsapp-system-map-invariants`.
3. Falha de invariante **não** se conserta no teste — se conserta no código.
