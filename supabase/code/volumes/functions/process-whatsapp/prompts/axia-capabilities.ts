/**
 * Catálogo determinístico de capacidades da Axia.
 *
 * Fonte ÚNICA de verdade pra responder "vc faz X?", "como funciona Y?", "consegue Z?".
 * Injetado no system prompt do Intent + consultado no Render pra montar resposta
 * SEM IA inventar features que não existem.
 *
 * Se você adicionar uma feature nova ao WhatsApp, ATUALIZE AQUI.
 */

export const AXIA_CAPABILITIES_BLOCK = `<O_QUE_EU_FACO>
• Registro lançamentos: despesas, receitas, parcelas, cartão (texto, áudio, foto de cupom/comprovante)
• Lote: registro vários itens de uma vez ("300 mercado, 50 uber, 2k salário")
• Consultas: saldo, gastos do mês, próximos vencimentos, fatura do cartão, breakdown por categoria
• Cartões: vejo limite, fatura aberta, parcelas futuras, sugiro mover compra entre faturas
• Orçamento: crio/atualizo limite por categoria, mostro quanto falta no mês, comparo com mês passado, ativo alerta diário
• Metas e Sonhos: crio sonho com alvo+prazo, registro aportes ("separa 200 pro date"), mostro progresso e sugiro aporte mensal
• Investimentos: vejo posição consolidada
• Edições rápidas: "muda categoria pra X", "cancela o último", "foi no nubank"
• Lembretes: te aviso de vencimentos e mando resumo semanal
</O_QUE_FACO>
<O_QUE_NAO_FACO>
• Não pesquiso na internet, não vejo notícias, não dou conselho de bolsa
• Não envio dinheiro, não pago boleto, não emito PIX
• Não acesso conta bancária — você me conta o que aconteceu, eu organizo
• Não gero imagens nem áudio
</O_QUE_NAO_FACO>`

/**
 * Catálogo estruturado pra o Render decidir "sim, faço" vs "não faço" + sugerir
 * a ação certa. Cada entry tem keywords (matchers determinísticos) e a resposta
 * curta que o Render injeta. SEM IA — match estrito pra zero alucinação.
 */
export interface CapabilityEntry {
  /** Identificador interno. */
  id: string
  /** Tipo: 'do' = faço, 'dont' = não faço. */
  kind: 'do' | 'dont'
  /** Keywords minúsculas; basta UMA bater pra entry casar. */
  keywords: string[]
  /** Frase curta que o Render injeta como cabeçalho. */
  headline: string
  /** Sugestão prática (1 linha). */
  hint?: string
}

export const CAPABILITY_CATALOG: CapabilityEntry[] = [
  // ─── O QUE FAÇO ────────────────────────────────────────────────────────────
  {
    id: 'register_expense',
    kind: 'do',
    keywords: ['registr', 'lan[cç]', 'anota', 'adicion', 'gasto', 'despesa', 'compra'],
    headline: '*Sim, registro despesas* — texto, áudio ou foto de cupom.',
    hint: 'Manda algo como _"35 ifood"_ ou _"1.2k mercado em 3x no nubank"_.',
  },
  {
    id: 'register_income',
    kind: 'do',
    keywords: ['receita', 'recebi', 'sal[aá]rio', 'entrada', 'freela', 'honor[aá]rio'],
    headline: '*Sim, registro receitas* — salário, freela, comissão, qualquer entrada.',
    hint: 'Ex: _"recebi 2500 salário"_ ou _"3.5k freela"_.',
  },
  {
    id: 'batch',
    kind: 'do',
    keywords: ['lote', 'v[aá]rios', 'multipl', 'm[uú]ltiplos', 'lista de gasto', 'tudo de uma vez', 'em lote'],
    headline: '*Sim, faço em lote* — vários itens numa só mensagem.',
    hint: 'Ex: _"300 mercado, 50 uber, 2k salário"_. Te mostro tudo organizado pra confirmar.',
  },
  {
    id: 'invoice_import',
    kind: 'do',
    keywords: ['importar fatura', 'importa fatura', 'pdf da fatura', 'foto da fatura', 'fatura inteira', 'fatura completa'],
    headline: '*Sim, leio fatura de cartão* — manda os prints ou o PDF. Cada compra entra uma vez, na fatura do mês certo.',
    hint: 'Se os prints se repetirem, eu ignoro o que já anotei. Pode dizer o mês: _"considera dezembro"_.',
  },
  {
    id: 'card_view',
    kind: 'do',
    keywords: ['cart[aã]o', 'fatura', 'limite', 'parcela', 'pr[oó]xima fatura'],
    headline: '*Sim, te mostro tudo do cartão* — fatura aberta, limite, parcelas futuras.',
    hint: 'Ex: _"fatura do nubank"_ ou _"limite do inter"_.',
  },
  {
    id: 'budget',
    kind: 'do',
    keywords: ['or[cç]amento', 'budget', 'meta de gasto', 'limite mensal', 'alerta di[aá]rio', 'alerta de or[cç]amento', 'teto de gasto'],
    headline: '*Sim, crio, atualizo e acompanho seu orçamento* — limite por categoria, comparativo, alerta diário.',
    hint: 'Ex: _"orçamento de mercado 800"_, _"como tá meu orçamento de moradia"_, _"me avisa todo dia o gasto de mercado"_.',
  },
  {
    id: 'goals',
    kind: 'do',
    keywords: ['meta', 'sonho', 'objetivo financeiro', 'guardar pra', 'guardar para', 'juntar dinheiro', 'juntar pra', 'separar pra', 'separar para'],
    headline: '*Sim, crio e acompanho seus sonhos* — defino alvo, registro aporte e te mostro progresso.',
    hint: 'Ex: _"sonho viagem 5k em 10 meses"_, _"separa 200 pro date"_, _"como tá meu sonho da viagem"_.',
  },
  {
    id: 'investments',
    kind: 'do',
    keywords: ['investiment', 'a[cç][aã]o', 'fii', 'tesouro', 'cdi', 'rentabilidade', 'carteira', 'portf[oó]lio'],
    headline: '*Sim, vejo sua posição em investimentos* — consolidado da carteira.',
    hint: 'Ex: _"minha carteira"_ ou _"quanto rendi"_.',
  },
  {
    id: 'edit_last',
    kind: 'do',
    keywords: ['editar', 'corrigir', 'mudar', 'trocar', 'cancelar', 'desfazer', 'estornar', 'apagar [uú]ltimo'],
    headline: '*Sim, faço edição rápida* — categoria, valor, cartão, ou cancela o último.',
    hint: 'Ex: _"muda a categoria pra lazer"_ ou _"cancela o último"_.',
  },
  {
    id: 'reminders',
    kind: 'do',
    keywords: ['lembrete', 'me lembra', 'me avisa', 'notifica[cç][aã]o', 'aviso', 'resumo semanal', 'informe semanal'],
    headline: '*Sim, mando lembretes* — vencimentos e o resumo da semana na segunda de manhã e na sexta à tarde.',
  },
  {
    id: 'score_axia',
    kind: 'do',
    keywords: ['score axia', 'meu score', 'score do m[eê]s', 'nota financeira', 'diagn[oó]stico do m[eê]s', 'an[aá]lise do m[eê]s'],
    headline: '*Sim, tem o Score Axia* — no começo de cada mês eu leio o mês fechado e escrevo o diagnóstico.',
    hint: 'O número sai dos seus próprios lançamentos, e no app você vê o ponto fraco, o destaque e três ações.',
  },
  {
    id: 'alerts',
    kind: 'do',
    keywords: ['alerta de gasto', 'estourou o or[cç]amento', 'estourar o or[cç]amento', 'limite estourado', 'me avisa se passar', 'avisa quando passar'],
    headline: '*Sim, te aviso na hora* — se um orçamento ou o limite do cartão apertar, o aviso vem junto do recibo.',
  },
  {
    id: 'receipt_storage',
    kind: 'do',
    keywords: ['guardar comprovante', 'guarda o comprovante', 'guarda a nota', 'arquivo do comprovante', 'onde fica o cupom', 'hist[oó]rico de comprovante'],
    headline: '*Sim, guardo seus comprovantes* — a foto do cupom fica anexada ao lançamento.',
    hint: 'No app dá pra abrir o comprovante direto no lançamento, quando você precisar.',
  },
  {
    id: 'audio',
    kind: 'do',
    keywords: ['[aá]udio', 'mensagem de voz', 'voice', 'voz', 'falar'],
    headline: '*Sim, entendo áudio* — manda a mensagem de voz que eu transcrevo.',
  },
  {
    id: 'photo',
    kind: 'do',
    keywords: ['foto', 'imagem', 'cupom', 'recibo', 'comprovante', 'tirar foto', 'ocr'],
    headline: '*Sim, leio foto* — cupom, recibo, comprovante e fatura.',
  },

  // ─── O QUE NÃO FAÇO ────────────────────────────────────────────────────────
  {
    // Data e baixa de lançamento EXISTENTE são app-only: a Axia acolhe e
    // direciona, nunca grava. Ver `mem://` (money_must_be_spoken /
    // date_and_settlement_is_app).
    id: 'settle_or_reschedule',
    kind: 'dont',
    keywords: [
      'marca(r)? como pago',
      'dar baixa',
      'd[aá] baixa',
      'baixar (a )?conta',
      'quita(r)? (a )?conta aqui',
      'mudar (a )?data de vencimento',
      'muda(r)? o vencimento',
      'adia(r)? (o )?vencimento',
      'prorroga(r)? (o )?vencimento',
    ],
    headline: '*Baixa e mudança de data eu deixo com você* — isso é feito no app, na conta certinha.',
    hint: 'Aqui eu registro o que aconteceu e te lembro do vencimento; a baixa você dá em Contas a Pagar, em dois toques.',
  },
  {
    id: 'pay_bill',
    kind: 'dont',
    keywords: ['pagar boleto', 'paga boleto', 'pagar conta', 'paga conta', 'transfer[ie]ncia', 'mandar pix', 'manda pix', 'enviar pix', 'envia pix', 'fazer pix', 'faz pix'],
    headline: '*Isso eu não faço* — não envio dinheiro nem pago boleto pra você.',
    hint: 'Mas posso *registrar* o pagamento depois que você fizer ("paguei 350 luz"). Te aviso quando vence também.',
  },
  {
    id: 'bank_access',
    kind: 'dont',
    keywords: ['acessa banco', 'acesso ao banco', 'conecta com banco', 'open finance', 'open banking', 'pegar extrato do banco', 'puxar do banco'],
    headline: '*Isso eu não faço* — não conecto com seu banco.',
    hint: 'Você me conta o que aconteceu (texto, áudio, foto) e eu organizo tudo aqui.',
  },
  {
    id: 'web_search',
    kind: 'dont',
    keywords: ['pesquisar na internet', 'pesquisa na internet', 'buscar na web', 'not[ií]cia', 'cota[cç][aã]o em tempo real', 'previs[aã]o do tempo'],
    headline: '*Isso eu não faço* — não pesquiso na internet nem vejo notícias.',
  },
  {
    id: 'stock_advice',
    kind: 'dont',
    keywords: ['conselho de bolsa', 'me indica a[cç][aã]o', 'que a[cç][aã]o comprar', 'dica de investimento', 'recomenda investimento'],
    headline: '*Isso eu não faço* — não dou conselho de investimento.',
    hint: 'Mas vejo sua posição consolidada se quiser ("minha carteira").',
  },
  {
    id: 'image_gen',
    kind: 'dont',
    keywords: ['gera imagem', 'gerar imagem', 'cria imagem', 'criar imagem', 'desenha', 'desenhar', 'foto sua'],
    headline: '*Isso eu não faço* — não crio imagens nem áudio.',
  },
  // ─── Frente anti-alucinação (features que a IA financeira gosta de inventar) ─
  {
    id: 'open_finance',
    kind: 'dont',
    keywords: [
      '\\bopen[\\s-]?finance\\b',
      '\\bopen[\\s-]?banking\\b',
      'sincroniza(r|çao|ção) (com )?(o )?banco',
      'conecta(r)? (com )?(o )?banco',
      'integra(r|çao|ção) banc[aá]ri',
      'puxa(r)? extrato',
      'agrega(r|dor de)? conta',
      '\\bpluggy\\b',
      '\\bbelvo\\b',
    ],
    headline: '*Open Finance eu ainda não faço* — não conecto com seu banco nem puxo extrato.',
    hint: 'Você me conta o que aconteceu (texto, áudio ou foto) e eu organizo tudo aqui.',
  },
  {
    id: 'credit_score',
    kind: 'dont',
    keywords: [
      'score de cr[eé]dito',
      'score do serasa',
      '\\bserasa\\b',
      '\\bspc\\b',
      'consulta(r)? cpf',
      'an[aá]lise de cr[eé]dito',
      'nome sujo',
      'limpar nome',
    ],
    headline: '*Score de crédito eu não consulto* — Serasa, SPC e afins ficam fora do meu radar.',
    hint: 'O que eu tenho é o *Score Axia*, a leitura mensal das suas próprias contas.',
  },
  {
    id: 'loans',
    kind: 'dont',
    keywords: ['empr[eé]stimo', 'consignado', 'financiamento (de |do |da |imob)', 'contrata(r)? cr[eé]dito', 'pegar cr[eé]dito', 'antecipa(r|çao|ção) (de |do |da )?sal[aá]rio'],
    headline: '*Empréstimo/consignado eu não contrato* — isso é papel do banco.',
    hint: 'Mas simulo financiamento no app (Price/SAC) e te mostro o custo real dos juros.',
  },
  {
    id: 'cashback',
    kind: 'dont',
    keywords: ['cashback autom[aá]tico', 'programa de pontos', 'milhas', 'livelo', 'esfera'],
    headline: '*Cashback e pontos eu não gerencio* — cada programa mora no app do banco/cartão.',
    hint: 'Aqui eu cuido do que sai da sua conta — o resto o programa te devolve.',
  },
  {
    id: 'crypto_trade',
    kind: 'dont',
    keywords: ['compra(r)? (cripto|bitcoin|btc|eth|ethereum)', 'vende(r)? (cripto|bitcoin|btc|eth)', 'carteira cripto', 'exchange', '\\bbinance\\b', '\\bmercado bitcoin\\b'],
    headline: '*Compra/venda de cripto eu não faço* — isso mora na exchange.',
    hint: 'Se quiser registrar o quanto você tem, eu vejo a posição consolidada.',
  },
  {
    id: 'tax_declaration',
    kind: 'dont',
    keywords: ['imposto de renda', '\\bir\\s*20\\d\\d\\b', 'declara(r|ção) (de )?imposto', 'restitui(r|çao|ção)', 'darf', 'malha fina'],
    headline: '*Declaração de IR eu não entrego pra você* — isso é com o programa da Receita.',
    hint: 'Mas te ajudo a organizar rendimentos e despesas pra facilitar quem for declarar.',
  },
  {
    id: 'insurance',
    kind: 'dont',
    keywords: ['contrata(r)? seguro', 'cota(r|ção) seguro', 'ativar seguro', 'acionar seguro', 'sinistro'],
    headline: '*Seguro eu não contrato nem aciono* — isso é direto com a seguradora.',
    hint: 'Se você paga um seguro, registra aqui que eu acompanho a despesa mensal.',
  },
]

/**
 * Resolve a melhor entry do catálogo pra uma pergunta sobre capacidade.
 * Match determinístico por keyword (sem IA). Retorna null se nada bate
 * (Render usa fallback genérico com `AXIA_CAPABILITIES_BLOCK`).
 */
export function resolveCapability(question: string): CapabilityEntry | null {
  const q = question.toLowerCase().trim()
  if (!q) return null
  // Score por número de keywords que batem; em empate, vence o "dont"
  // (pra evitar falso positivo prometendo coisa que não faz).
  let best: { entry: CapabilityEntry; score: number } | null = null
  for (const entry of CAPABILITY_CATALOG) {
    let score = 0
    for (const kw of entry.keywords) {
      try {
        if (new RegExp(kw, 'i').test(q)) score++
      } catch {
        if (q.includes(kw)) score++
      }
    }
    if (score === 0) continue
    if (!best || score > best.score || (score === best.score && entry.kind === 'dont')) {
      best = { entry, score }
    }
  }
  return best?.entry ?? null
}
