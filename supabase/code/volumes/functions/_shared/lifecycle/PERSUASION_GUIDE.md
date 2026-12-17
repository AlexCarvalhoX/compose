# Guia de Persuasão Honesta — Axia Lovecycle

> Antes de escrever qualquer mensagem proativa (Wrapped, aniversário, sonho
> realizado, reencontro, despedida), passe por esse documento. Ele consolida
> os princípios que separam **encantamento** de **manipulação**.

---

## Princípio único

> "Se a mensagem pudesse ter sido enviada por qualquer outro app, ela não é
> da Axia."

Toda comunicação proativa precisa carregar **memória específica** da relação
(`user_memory_facts`) e **reconhecimento honesto** do que aconteceu — nunca
genérico, nunca chantagem, nunca urgência fake.

---

## Princípios aplicados

### 1. Reciprocidade (entrega antes de pedir)

**Onde aplica:** Wrapped, year-in-review, despedida.

**Como:** entregue **valor real e tangível** antes de qualquer CTA. Wrapped
mostra 8 slides de história + 1 mês grátis ANTES do botão de upgrade.
Despedida entrega o Wrapped completo + export CSV ANTES de mencionar
"porta aberta".

**Anti-padrão:** "Veja seu Wrapped! Mas só se assinar o Pro." 🚫

---

### 2. Identidade reforçada

**Onde aplica:** sonho realizado, debt cleared, streaks, microvitórias.

**Como:** use linguagem que celebra **quem o usuário se tornou**, não o que
ele fez:

✅ "Esse é seu *3º sonho realizado* na Axia."
✅ "Você é alguém que fecha semana no verde."
✅ "Você virou esse jogo em 7 meses."

❌ "Parabéns pelo sonho!"
❌ "Boa, você economizou."

A identidade é mais persistente que o comportamento — reforce-a.

---

### 3. Loss aversion suave (proteger o construído)

**Onde aplica:** despedida, reencontro, win-back 30d.

**Como:** lembre o usuário do que ele construiu, sem ameaçar perda.

✅ "Suas categorias, seus orçamentos, seu histórico. Nada se perdeu."
✅ "Sua conta fica congelada por 90 dias. Se voltar, *seu histórico inteiro
   tá te esperando*."

❌ "Você vai perder tudo se cancelar!"
❌ "Não jogue fora 1 ano de progresso."

Diferença sutil mas crítica: proteger ≠ ameaçar.

---

### 4. Reconhecimento específico (números, datas, nomes)

**Onde aplica:** todas as mensagens proativas.

**Como:** todo elogio precisa de **prova quantificada**:

✅ "*7 meses* dentro do orçamento de Alimentação."
✅ "Score subiu de *62* para *81* em 12 meses."
✅ "Você começou devendo *R$ 4.200*. Quitou em 7 meses."

❌ "Parabéns pela disciplina!"
❌ "Você cresceu muito esse ano."

Genérico = ruído. Específico = ressonância.

---

### 5. Vulnerabilidade da marca

**Onde aplica:** reencontro 30d+, win-back, despedida.

**Como:** a Axia admite limites e respeita silêncio. Não força
explicação, não persegue.

✅ "Não vou perguntar por quê — sei que a vida acontece."
✅ "Sem drama, sem retenção forçada. Sua decisão é sua."
✅ "Sem pressão. Tá tudo bem se a resposta for não."

❌ "Por que você sumiu? 😢"
❌ "Não desista de você!"

Vulnerabilidade gera intimidade. Insistência gera bloqueio.

---

### 6. Sem urgência fake

**Onde aplica:** TUDO.

**Único deadline real permitido:** bônus de win-back de 60 dias após
cancelamento (data exata + token único). Esse é uma promessa concreta de
presente, não pressão de venda.

**Banido para sempre:**
- ❌ "Últimas horas!"
- ❌ "Oferta acaba hoje!"
- ❌ "Não perca essa chance!"
- ❌ Contadores regressivos artificiais
- ❌ "Restam 2 vagas no plano X"

Se não é deadline real, não use deadline.

---

### 7. Memória contextual leve

**Onde aplica:** todas as mensagens proativas que personalizam.

**Como:** consulte `user_memory_facts` antes de escrever. Os 5 fatos vivos:

| fact_key | usar para |
|---|---|
| `active_dream` | Wrapped, reencontro, microvitórias ("coloca isso no Mochilão?") |
| `top_category` | Aniversário, Wrapped ("Alimentação foi sua paixão") |
| `last_win` | Aniversário, reencontro ("você quitou Nubank em 12/04") |
| `current_struggle` | Microvitórias ("Alimentação fechou abaixo do orçamento essa semana") |
| `birth_date` | Aniversário (única data, opt-in) |

**Regra de ouro:** se um fato está vazio, **omita a frase**. Nunca caia
para genérico — prefira mensagem mais curta a mensagem genérica.

---

### 8. Áudio da fundadora (raridade ritualizada)

**Onde aplica:** sonho realizado, debt cleared, Wrapped 1 ano.

**Como:** áudio curto (≤ 20s) gravado uma vez por categoria. Reutilizado
ano após ano. Surge **antes** da mensagem texto, criando contraste
emocional.

**Por que funciona:** voz humana em meio a texto = quebra de padrão.
Sinaliza importância sem precisar dizer "isso é importante".

**Não use áudio em:** mensagens de cota, gate, lembretes — banaliza o
recurso.

---

## Checklist antes de enviar mensagem proativa

- [ ] Carrega pelo menos 1 fato específico (`user_memory_facts`)?
- [ ] Reconhece quantitativamente algo real (data, valor, %, count)?
- [ ] Tem 0 (zero) frases que poderiam vir de qualquer outro app?
- [ ] Se há CTA, ele vem **depois** de entregar valor?
- [ ] Se menciona perda/risco, é proteção do construído (não ameaça)?
- [ ] Se há deadline, ele é real (não fabricado)?
- [ ] Respeita opt-out e quiet hours (`isInQuietWindow`)?
- [ ] Idempotência garantida (`lifecycle_events` com `period_key` único)?
- [ ] Se entrega presente, está auditado em `lifecycle_gifts`?
