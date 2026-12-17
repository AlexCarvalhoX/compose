# Padrão de formatação dos prompts WhatsApp

> **Sub-documento de formatação.** O documento canônico de UX do WhatsApp é
> [`docs/whatsapp-ux-standard.md`](../../../docs/whatsapp-ux-standard.md) —
> esse arquivo aqui detalha apenas o estilo visual (separadores, símbolos,
> helpers obrigatórios, anatomia das mensagens). Para fluxo, contrato com
> Gemini, recovery menu e políticas de UX, consulte o canônico.

> Esse documento é a **fonte única** do estilo dos textos enviados pelo bot
> WhatsApp da Axia. Antes de criar ou alterar qualquer mensagem em
> `messages.ts`, `whatsappInterceptor.ts`, `process-whatsapp/pipeline/render.ts`
> ou em qualquer edge function que escreva no WhatsApp — leia isso primeiro.
>
> Mudar o padrão sem atualizar esse arquivo + os helpers compartilhados
> quebra a consistência visual e força o usuário a aprender dois "dialetos"
> dentro do mesmo turno de conversa.

---

## 1. Princípios

1. **Consistência intra-turno.** O recibo, o menu, a confirmação de regra e
   a mensagem de erro que aparecem em sequência precisam parecer escritos
   pela mesma pessoa, com os mesmos símbolos no mesmo papel.
2. **Hierarquia por símbolo, não por rótulo.** `Categoria › Subcategoria` é
   melhor que `Categoria: X / Subcategoria: Y`. A posição relativa ao
   separador já carrega a informação — rótulos verbosos viram ruído.
3. **Cada símbolo tem um único significado.** Nunca reaproveite `›` pra
   ação, nunca reaproveite `→` pra hierarquia. Veja a tabela em §2.
4. **Sempre via helper compartilhado.** Não monte `${cat} › ${sub}` na mão
   em lugar nenhum — chame `formatClassificationLabel` (ou outro helper
   listado em §4). Se a string aparece em dois lugares, ela diverge no
   primeiro PR que esquecer um lado.
5. **Tom: parceira financeira próxima.** Calorosa, 1ª pessoa, 1 emoji por
   mensagem, sem "bora" / "rapidinho" / "concierge". Detalhes de tom estão
   no JSDoc do topo de `messages.ts`.

---

## 2. Tabela de separadores e símbolos

| Símbolo | Significado | Quando usar | Quando NÃO usar |
|---|---|---|---|
| `›`  | **Hierarquia** (pai → filho) | `Alimentação › Restaurante`, `Cartão › fatura abr/26` | Nunca pra indicar mudança/ação |
| `→`  | **Ação / transição** (antes → depois) | `R$ 50 → R$ 80` em diff de edição, `pendente → pago` | Nunca pra indicar pertencimento |
| `·`  | **Separador inline neutro** entre metadados curtos do mesmo nível | `Nubank · fatura abril/26`, `R$ 47 · ontem` | Pra hierarquia (use `›`) |
| `—`  | **Ligadura** entre item e seu valor agregado | `Alimentação — R$ 1.082,20 (38%)` | Em listas de hierarquia (use `›`) |
| `━━━━━━━━━━━━━━━` | **Régua de seção** antes de um menu/CTA | Sempre antes de blocos `*[N]*` | No meio de texto corrido |
| `*texto*` | **Negrito WhatsApp** — destaque do dado principal | Valor, categoria, nome do cartão, opção de menu | Pra texto inteiro (vira ruído) |
| `_texto_` | **Itálico WhatsApp** — instrução secundária / metadado | `_Responda com o número._`, `_há 2 dias_` | Pra dados primários |
| `*[N]*` | **Opção numerada de menu** | `*[1]* Editar`, `*[S]* Sim` | Sem os colchetes ou sem o negrito |

### Regra mnemônica

- **`›` é onde o item *está*.**
- **`→` é pra onde o item *vai*.**

---

## 3. Hierarquia `Categoria › Subcategoria`

**Sempre** que precisar mostrar uma classificação financeira no WhatsApp:

```ts
import { formatClassificationLabel } from './messages.ts'

// Com subcategoria → "alimentação › restaurante"
formatClassificationLabel('alimentação', 'restaurante')

// Sem subcategoria → "alimentação"  (omitido o `›` automaticamente)
formatClassificationLabel('alimentação', null)
formatClassificationLabel('alimentação', '')      // string vazia conta como null
formatClassificationLabel('alimentação', '   ')   // só whitespace conta como null
```

O helper já trata os casos de `null`, `undefined`, string vazia e whitespace
puro de forma consistente com o contrato de `normalizeSubcategoria` em
`correctionHistory.ts`. Não reescreva essa lógica.

### Ícone padrão

Quando a hierarquia aparece num bloco visual (recibo, preview), prefixe com
🏷️ e aplique negrito nas duas pontas:

```
🏷️ *Alimentação* › *Supermercado*
```

O negrito separado em cada lado do `›` é proposital — destaca os dois nomes
sem precisar repetir o ícone.

---

## 4. Helpers compartilhados (use em vez de montar string na mão)

| Helper | Onde mora | Pra que serve |
|---|---|---|
| `formatBRL(n)` | `messages.ts` | Toda exibição monetária — `R$ 1.234,56` |
| `formatClassificationLabel(cat, sub)` | `messages.ts` | Hierarquia `Categoria › Subcategoria` (ver §3) |
| `formatEntryPreview(entry)` | `messages.ts` | Preview de lançamento antes de agir (cancelar, editar) |
| `formatRegistrationConfirmation(p)` | `messages.ts` | Recibo completo após registro novo (despesa/receita/meta) |
| `formatBatchRegistrationConfirmation(items)` | `messages.ts` | Recibo de batch (importação de fatura, OCR de cupom) |
| `formatRuleConflictPrompt(args)` | `messages.ts` | Conflito de regra de classificação ("antes era X, agora Y?") |
| `formatEditDiff(before, patch)` | `messages.ts` | Diff `antes → depois` antes de aplicar edição livre |
| `formatLastEntriesList(entries)` | `messages.ts` | Lista A–E de últimos lançamentos pra escolha |
| `formatEditMenu()` | `messages.ts` | Submenu vertical de edição (`✏️ O que você quer editar?`) |
| `quickActionsHint(kind, opts)` | `messages.ts` | Hint colado no recibo (`*[1]* Editar  *[2]* Cancelar  ...`) |
| `formatBillingMonth(ym)` | `messages.ts` | `2026-04` → `abril/26` |
| `formatRelativeDate(d)` | `messages.ts` | Datas próximas: `hoje`, `amanhã`, `ontem`, `em 3 dias` |
| `getRandomError(type)` | `messages.ts` | Erros técnicos com 3 variações anti-bordão |
| `normalizeSubcategoria(sub)` | `_shared/correctionHistory.ts` | Whitespace/`""`/`null` → `null` (chame antes de gravar) |

Se você precisa de um formato que não tem helper, **crie um novo helper em
`messages.ts`** em vez de inlinear. Mensagem inline não dá pra reusar e
quase sempre diverge do padrão na próxima alteração.

---

## 5. Anatomia padrão de uma mensagem

A maioria das mensagens do bot segue esse esqueleto de 3 blocos, sempre
nessa ordem:

```
[BLOCO 1: status / cabeçalho]      ← 1 linha com emoji + título em negrito
                                     vazio
[BLOCO 2: dados]                    ← linhas com 1 emoji por dado, valor em *negrito*

━━━━━━━━━━━━━━━                    ← régua só se há menu/CTA depois
[BLOCO 3: ação / menu]              ← *[N]* Opção  *[N]* Opção
                                     vazio
_Responda com o número._            ← instrução em itálico
```

### Exemplo canônico — item financeiro detalhado

```
1️⃣ *Despesa* · *R$ 79,65*
📅 Venc: 20/04
📝 Descrição: STOK CENTER 95
📂 Categoria: Alimentação
📁 Subcategoria: Supermercado
💳 Cartão: Nubank | 🧾 Fatura: abril/26
🔄 Parcela: 1/3
   _3× de R$ 26,55 · total R$ 79,65_
```

Use esse bloco como base para:

- recibo individual;
- itens dentro de lote salvo;
- itens dentro de lote pendente de revisão.

Regras do bloco:

- primeira linha sempre `índice opcional + tipo + valor`;
- segunda linha com data (`Venc:` para despesa, `Receb:` para receita);
- descrição sempre em linha própria;
- `Categoria` e `Subcategoria` explícitas em linhas separadas quando existirem;
- `Cartão` e `Fatura` na mesma linha quando ambos existirem;
- `Parcela` só aparece quando `total > 1`.

### Exemplo canônico — recibo de despesa

```
💸 *Despesa registrada*

*Despesa* · *R$ 79,65*
📅 Venc: 20/04
📝 Descrição: STOK CENTER 95
📂 Categoria: Alimentação
📁 Subcategoria: Supermercado
💳 Cartão: Nubank | 🧾 Fatura: abril/26


━━━━━━━━━━━━━━━
_Quer ajustar?_
*[1]* Editar
*[2]* Cancelar
*[3]* Mudar categoria
*[4]* Mudar subcategoria

_Responda com o número._
```

### Exemplo canônico — preview em lote

```text
💸 *Despesa registrada 3 lançamentos*

1️⃣ *Despesa* · *R$ 300.000,00*
📅 Venc: 20/05
📝 Descrição: Casa nova
📂 Categoria: Moradia
📁 Subcategoria: Reforma
💳 Cartão: Nubank | 🧾 Fatura: maio/26
🔄 Parcela: 1/10
_(assumi R$ 300.000,00 como valor total)_

━━━━━━━━━━━━━━━
_Quer ajustar algum dado?_
*[1]* Confirmar e Salvar Tudo
*[2]* Editar um lançamento específico
*[3]* Cancelar operação

_Responda com o número._
```

No batch preview, o negrito deve ficar só nos dados que precisam saltar aos
olhos: tipo, cartão, valor, vencimento e classificação. Parcelamento e avisos
de suposição podem existir, mas sem competir com o valor principal.

### Exemplo canônico — lote pendente com auto-confirmação

```text
⏳ *Seu lote está aguardando sua confirmação*

Separei esses lançamentos pra você revisar com calma.
Se estiver tudo certo, eu posso confirmar tudo por você automaticamente em instantes.

━━━━━━━━━━━━━━━
*[1]* Confirmar e Salvar Tudo
*[2]* Editar um lançamento específico
*[3]* Cancelar esse lote

_Se você não responder, eu finalizo isso pra não deixar pendente._
```

Se o usuário trocar de assunto enquanto existir um batch em `awaiting_batch_confirm`,
o bot deve bloquear a continuidade com a mesma estrutura visual e priorizar a
resolução do lote anterior antes de seguir.

### Exemplo canônico — conflito de regra

```
━━━━━━━━━━━━━━━
🧠 *Atualizar regra?*

Antes "uber" era *transporte › app*.
Agora você marcou como *alimentação › delivery*.

Aplicar essa nova classificação aos próximos lançamentos com "uber"?

*[S]* Sim, sempre usar a nova
*[N]* Não, só nesse lançamento

_Responda S ou N._
```

Note que o conflito reusa **exatamente** a mesma hierarquia `›` do recibo
(via `formatClassificationLabel`) — o usuário lê o mesmo formato em todos
os pontos do turno.

### Exemplo canônico — diff de edição

```
📝 *Vou ajustar:*

• Valor: R$ 50,00 → *R$ 80,00*
• Categoria: alimentação → *transporte*

*[S]* Confirma  *[N]* Deixa pra lá
```

Aqui o `→` aparece corretamente no papel de **transição** (antes → depois).
Não é hierarquia.

### Exemplo canônico — imagem ambígua com contexto pendente

```text
🧡 *Peguei o contexto daqui*

A imagem pode ter relação com o lançamento de *R$ 58,90* de *Farmácia* ou pode ser um novo lançamento.

━━━━━━━━━━━━━━━
*[1]* Ajustar o último lançamento
*[2]* Deixar esse de lado e lançar um novo
*[3]* Me explicar em uma frase

_Responda com o número._
```

Quando existir conflito entre retomar um ajuste anterior e interpretar uma nova
imagem financeira, **nunca** responder com ack seco (“Vi sua tela”). O padrão
correto é: reconhecer o contexto, dar 2–3 caminhos objetivos e persistir um
menu válido para a próxima resposta numérica.

---

## 6. Interação padrão vs fallback numérico

- **Padrão**: depois de um registro claro, a Axia responde com linguagem natural
  e exemplos de ajuste por frase livre, sem árvore numérica como identidade do fluxo.
- Use algo como:
  `• "muda a categoria para alimentação"`
  `• "troca a subcategoria para supermercado"`
  `• "cancela esse lançamento"`
- Se houver cartão, pode incluir:
  `• "joga pra próxima fatura"`
- **Lotes até 3 itens**: priorize validação visual no próprio WhatsApp. O usuário
  deve conseguir bater o olho, entender o que foi separado e só então reagir se
  discordar de algo.
- **Revisão por link**: use quando houver discordância explícita do usuário,
  pedido de edição/revisão, ou quando o lote tiver **mais de 3 itens** / complexidade
  suficiente para ficar pesado no WhatsApp.
- **Fallback numérico** fica restrito a ambiguidade operacional real:
  seleção entre vários itens, lotes, confirmação binária, ou recuperação de
  contexto legado.
- Quando existir fallback numérico, aí sim usar `*[N]*` com colchetes,
  régua `━━━━━━━━━━━━━━━` e `_Responda com o número._`.

---

## 7. Erros técnicos

Use `getRandomError(type)` — nunca escreva mensagem de erro inline.
Existem 3 variações por tipo pra evitar bordão. Tipos disponíveis estão
listados em `errorVariants` no topo de `messages.ts`.

```ts
import { getRandomError } from './messages.ts'

return { handled: true, reply: getRandomError('db_error') }
```

Tom dos erros: empático e curto. "Tive um tropeço aqui 😅 Tenta de novo?"
em vez de "ERROR: failed to update entry".

---

## 8. Paridade web ↔ WhatsApp

Quando uma mesma classificação é exibida tanto na UI web quanto no
WhatsApp, os dois lados devem chegar no mesmo estado de banco — mas o
**texto** pode (e deve) ser diferente:

- **Web**: usa `getCategoryLabel()` pra traduzir slug pra label PT-BR
  amigável (`alimentacao` → `Alimentação`). Componentes shadcn (`Dialog`,
  `Badge`, etc.).
- **WhatsApp**: usa o slug raw em negrito + `›`. Sem tradução de label
  porque o texto entra no fluxo de conversa e quebra de linha custa caro.

A paridade que importa é de **estado** (`correction_count`,
`correction_history`, detector de ambiguidade) — coberta pelos testes
`src/test/learnRule.parity.test.ts` e
`src/test/correctionHistory.parity.test.ts`. O texto exibido é livre dentro
do estilo de cada superfície.

---

## 9. Checklist antes de fazer PR num prompt WhatsApp

- [ ] Usei `formatClassificationLabel` em vez de `${cat} › ${sub}` na mão?
- [ ] `›` só aparece pra hierarquia, `→` só aparece pra ação?
- [ ] Negrito (`*...*`) está nos **dados**, não em texto corrido?
- [ ] Itálico (`_..._`) está em **instruções** (`_Responda..._`), não em dados?
- [ ] Se é lote pequeno (até 3 itens), a validação visual acontece no WhatsApp antes de mandar pra link?
- [ ] Se usei menu, ele é fallback operacional real e não o fluxo principal?
- [ ] Erros técnicos vão por `getRandomError(type)`, não inline?
- [ ] Se inventei um formato novo e reusável, virou helper em `messages.ts`?
- [ ] Esse arquivo aqui (`PROMPT_STYLE.md`) reflete a mudança, se ela
      introduz um padrão novo?
