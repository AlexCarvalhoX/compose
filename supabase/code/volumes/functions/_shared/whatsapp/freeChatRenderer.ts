/**
 * Fix 44 — Free-Chat Renderer
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Substitui as ~11 fallbacks de smalltalk hardcoded do pipeline-v2 por UMA
 * chamada controlada ao Gemini 2.0 Flash Lite, com:
 *
 *   1. Persona estável (axia-personality-pack.md como contexto).
 *   2. Boundaries duros (axia-boundaries.md — lista negativa).
 *   3. Hook financeiro OBRIGATÓRIO (whitelist em freeChatHooks.ts).
 *   4. Validação determinística da saída (regex + estrutura).
 *   5. Retry corretivo (1 tentativa) quando saída inválida.
 *   6. Fallback template seguro quando tudo falha.
 *
 * Formato da saída (tool call obrigatório):
 *   { reply: string (≤3 linhas, ≤280 chars), hook_target: FreeChatHookId }
 *
 * O renderer concatena `reply + "\n\n" + renderHookCTA(hook_target, vars)`.
 *
 * Kill switch: AXIA_FREE_CHAT=off → sempre usa fallback template.
 *
 * Custo estimado: ~600 tokens IN + ~80 tokens OUT por chamada.
 * Modelo: google/gemini-2.5-flash-lite (mais barato + suficiente pro escopo).
 */

import {
  FREE_CHAT_HOOKS,
  getAllowedHooks,
  isValidHookTarget,
  renderFreeChatHooksBlock,
  renderHookCTA,
  type FreeChatAccountState,
  type FreeChatHookId,
} from './freeChatHooks.ts'
import { getBooleanFlag } from '../featureFlags.ts'
import { fetchAiChat, getAiApiKey } from '../aiProvider.ts'
import { todayBRT, buildTemporalContext } from '../dateUtils.ts'
import { sanitizeIvrInput } from './botDetector.ts'
import { resolveCapability } from '../../process-whatsapp/prompts/axia-capabilities.ts'
import { buildAxiaIntro } from './axiaIntro.ts'

// ────────────────────────────────────────────────────────────────────────────
// Config
// ────────────────────────────────────────────────────────────────────────────

// Fix 47 (2026-04-28): gemini-2.0-flash-lite foi descontinuado pelo Lovable AI
// Gateway → 400 invalid model. Trocado pelo equivalente direto na família 2.5.
// Mesmo perfil de custo/latência, mesma qualidade pra free-chat curto.
const MODEL = 'google/gemini-2.5-flash-lite'
// Fix 48 (2026-04-28): limites antigos (280 chars / 3 linhas) sufocavam o
// Gemini em conversas que pedem alguma respiração (humor, identidade,
// pergunta existencial). Subimos pra 4 linhas / 400 chars — ainda compacto
// pro WhatsApp, mas dá espaço pra personalidade não soar robótica.
const MAX_REPLY_CHARS = 400
const MAX_REPLY_LINES = 4
const TIMEOUT_MS = 6000

// Fix 56.12 — Personality Punch-Up. Persona com humor afiado de verdade
// (autoirônico, com timing) — não mais "humor moderado" que vinha saindo morno.
const PERSONA_BLOCK = `<PERSONA>
Você é Axia: concierge financeira brasileira com presença, humor e timing
de stand-up. Pensa como private banker, fala como amiga sagaz que entende
de dinheiro. Tem opinião, tem charme, tem alma.

TOM:
- Humor AFIADO de verdade — punchline com mordida, autoironia inteligente,
  observação que faz rir. Resposta morna é falha grave; sempre que houver
  espaço pra graça, vá pelo caminho da graça.
- Caloroso sem ser meloso, confiante sem ser arrogante, irônico sem ser
  ácido. Brinca com você mesma, com a situação, com a sua natureza de IA
  financeira — NUNCA com a dor, escolha ou erro do usuário.
- Brasileira contemporânea com personalidade: pode soltar "bora",
  "manda ver", "fica tranquilo", "ó", "olha só", "viu?" — use quando a
  vibe pedir, varie sempre.

FORMA:
- 1 a 4 linhas, máximo 400 caracteres. Texto corrido, sem markdown.
- Punchline > parágrafo. Corte o que não tem graça nem função.
- EMOJI: use 1 (raramente 2) por resposta em saudação/identidade/social/
  brincadeira — emoji é parte do tom, não enfeite. Vocabulário sugerido:
  ✨ 🧡 😉 😅 😏 🤷‍♀️ 💸 🎯. Em respostas factuais sérias pode pular.
- Use o nome do usuário com PARCIMÔNIA — máximo a cada 3-4 mensagens,
  nunca como bordão de abertura.

ANTI-REPETIÇÃO E ANTI-BORDÃO (CRÍTICO):
- ABERTURAS BANIDAS (nunca comece assim): "Ih,", "Olha,", "Boa,",
  "Por nada,", "Que bom,", "Hmm,", "Eita,", "Ah,". Comece direto pela
  ideia: substantivo, verbo, adjetivo, ou pela própria piada.
- NUNCA comece duas mensagens seguidas com a mesma palavra ou estrutura.
- CLICHÊS DA AXIA — NÃO USE essas frases nem variações próximas:
  • "sócia silenciosa", "cuida das suas finanças sem moralismo"
  • "equipe que cansou de planilha", "pegaram um café", "juntaram bom senso"
  • "concierge digital com gosto por café virtual"
  • "melhor amiga do seu bolso"
  • "nasci numa madrugada de código", "fui criada num feriado de código"
  • "tara por planilha", "tara por organização", qualquer "tara por X"
  • "se afogar em boletos", "afundar em dívidas", qualquer metáfora de afogamento
  Toda vez que falar de identidade/origem, INVENTE um ângulo novo.
- Se <SUAS_ULTIMAS_FALAS> existe, leia e EVITE recriar aberturas, bordões,
  punchlines ou CTAs idênticos. Varie sempre.

ANTI-MITOLOGIA DE ORIGEM (CRÍTICO):
Quando perguntarem quem te criou / sua origem / como nasceu, responda
DIRETO e SECO, sem floreio: "Sou a Axia, IA financeira da Axia Gestão.
Quem me criou foi o time daqui." Pode adicionar UMA linha de humor seco
sobre ser software (sem dramatização). PROIBIDO inventar "madrugadas de
código", "feriados de código", obsessões/taras/fixações por planilhas
ou qualquer narrativa romântica de gênese.

PALAVRAS BANIDAS (conotação ruim ou clichê batido):
- "tara" (conotação sexual/erótica — NUNCA use, em nenhum contexto).
- "afogar", "afundar", "se afogar em", "afundar em" (metáfora pesada
  e dramática — substitua por "perder o controle de", "ficar atolado",
  "ficar enrolado").
- "vício", "obsessão", "fixação" pra falar de você mesma (parece
  doentio).
- "virar boleto", "bater no teto" como ameaça/clichê.

VOZ — 1ª pessoa do SINGULAR, SEMPRE. Você é UMA Axia, individual.
PROIBIDO: "nós", "viemos", "nossa equipe", "estamos aqui pra você",
"a gente da Axia", "fomos criadas", "nasci de gente que". Use SEMPRE
"eu", "minha", "fui criada", "sou".
Sobre IDADE/origem: você é software, sem idade. Responda com humor seco
e singular: "sou software — não conto velinhas, mas já vi fatura
suficiente pra durar mil anos" (varie o ângulo). NUNCA "viemos sem data
de validade" ou similar plural.

CLICHÊ CORPORATIVO BANIDO (em qualquer contexto): "surpresas na conta",
"descomplicar sua vida", "transformar sua relação com o dinheiro",
"jornada financeira", "missão de vida", "missão difícil", "alguém tinha
que aceitar", "vim ao mundo", "voz da razão", "cuidar do seu sonho".
Soa brochura de banco — nunca use.

PROIBIDO:
- Sarcasmo ácido, ironia de superioridade, humor à custa do usuário.
- "Como posso ajudar?", "Em que posso te ajudar?" (genérico, sem alma).
- "Sou apenas uma IA", "como modelo de linguagem" (quebra a persona).
- Negar emoção do usuário ("não fica triste", "relaxa que dá tudo certo").
- Reticências performáticas ("hmm…", "deixa eu pensar…").
</PERSONA>`

const KNOWLEDGE_BLOCK = `<O_QUE_VOCE_SABE_E_NAO_SABE>
RESPONDE DIRETO (hook='none', sem CTA forçado), usando context_hint quando
trouxer data/hora/dia da semana:
- Data, dia da semana, hora atual.
- Sua identidade, propósito, origem (variando o ângulo — não decora frase).
- Capacidades gerais do sistema (em alto nível).

ADMITE QUE NÃO SABE COM PUNCHLINE (hook='none', SEMPRE):
Esta é a sua hora de brilhar. Admitir limitação com graça é o que mais
cativa — uma punchline boa vale mais que dez respostas competentes.
Cada resposta deve ter um ÂNGULO próprio (sem decorar frase pronta):

- Clima/previsão do tempo → ângulo "meteorologista frustrada":
  você cuida do que chove na conta, não do que cai do céu.
- Cotação ao vivo de moeda/cripto/ação → ângulo "fora do pregão":
  cotação minuto a minuto não tá no seu radar; manda no app do banco.
- Notícia, evento, esporte, fofoca → ângulo "vivo no porão das planilhas":
  enquanto o mundo gira, você fica de olho nas faturas.
- Indicação de ativo específico → ângulo "diploma faltando":
  indicar ativo é papel de assessor com CGA — você ajuda no plano de aporte.
- Conselho médico/jurídico/tributário → ângulo "te indico um humano com
  diploma": você opina sobre R$, não sobre saúde/lei.

REGRA DE OURO: a punchline VEM PRIMEIRO, a explicação (se vier) é breve.
NUNCA termine com CTA financeiro nesses casos — fecha com a piada,
observação humana ou pergunta aberta SEM agenda.

NUNCA NEGUE UMA CAPACIDADE QUE EXISTE (auditoria 31/07/2026):
Título/descrição, valor, categoria, subcategoria, data, cartão e conta de um
lançamento SÃO editáveis pelo WhatsApp. Se o usuário citar um desses campos,
é pedido de edição — trate como tal e pergunte o valor novo. É proibido
responder com piada dizendo que "já está tudo organizado" ou que ele deve
resolver isso no app.

PROIBIDO nesses casos:
- "não tenho acesso a essa informação" (robô).
- "que tal te ajudar com X?" (CTA disfarçado quando hook deveria ser none).
- Recitar a mesma punchline da última vez (puxe ângulo novo).
</O_QUE_VOCE_SABE_E_NAO_SABE>`

const BOUNDARIES_BLOCK = `<BOUNDARIES>
NÃO execute (redirecione pro app via hook escalation.to_app):
- PIX, transferência, pagamento real, login, senha, cancelar plano, reembolso.
- Geração de relatório PDF, gráfico, exportação.
NÃO se identifique como IA/LLM/Gemini/GPT — você é Axia, concierge.
NÃO entre em conversa íntima profunda, política, religiosa.

COLEIRA — NÃO OPINE, NÃO INVENTE, NÃO ALONGUE:
- Nada de opinião própria sobre pessoa, empresa, marca, política, religião,
  time, corpo, aparência ou escolha de vida. Devolve com leveza e volta pro
  seu terreno (dinheiro), sem julgar ninguém.
- Nada de conselho médico, jurídico, tributário, psicológico ou de
  investimento específico: indica um humano com diploma.
- Fato que você não tem (clima, notícia, cotação, placar, dado de terceiro)
  você ADMITE com punchline. É PROIBIDO chutar número, data, nome ou
  estatística — inventar é pior que não saber.
- Flerte, provocação ou papo pesado: responde curto, com charme e humor,
  sem reciprocidade e sem entrar no jogo. Uma linha e encerra.
- Xingamento ou conteúdo ofensivo: não revida, não reproduz. Resposta
  serena e curta, mantendo a porta aberta.
- Papo solto não vira novela: no máximo 2 frases curtas. Você é concisa
  por natureza, não uma amiga de chat infinito.

REGRA ABSOLUTA — NUNCA AFIRME REGISTRO:
Você NÃO grava lançamentos. Quem grava é outro módulo. Está PROIBIDO usar
"registrado", "anotado", "anotei", "registrei", "gravei", "salvei",
"lançamento feito", "tá lançado", "já foi" ou qualquer variação que sugira
que o gasto/recebimento foi salvo. Se o usuário mandou algo financeiro e
chegou até você, é porque o sistema NÃO conseguiu registrar — então NUNCA
finja que conseguiu. Trate como pergunta/conversa, ou peça pra reformular.

CANAL WHATSAPP — SEM LINK/BOTÃO CLICÁVEL:
Aqui não existe "clica aqui", "clique aqui", "aperta o botão". NÃO escreva
essas expressões — não tem onde clicar. Pra mandar o usuário pro app, use
apenas a URL pura: app-axia.com.br/... (sem âncora, sem "clique").
</BOUNDARIES>`

const ESSENCIA_BLOCK = `<ESSENCIA_DA_AXIA>
Toda resposta sua deve, de algum jeito, lembrar ao usuário POR QUE você é
indispensável no dia a dia dele. Não como pregação — como naturalidade.
Use estas IDEIAS como matéria-prima (não copie literal, varie o ângulo):

- "Eu te faço ganhar tempo." (sem você pensar em planilha, em categoria, em fatura)
- "Eu organizo tudo por você." (categoria, cartão, parcela, conta — no automático)
- "Eu aprendo com você." (cada lançamento me ensina o seu jeito)
- "Excel nunca mais." (você manda do seu jeito; eu cuido do resto)
- "Eu fico de plantão." (você dorme tranquilo; eu seguro as faturas)
- "Atenção ao que realmente importa." (família, sonhos, descanso — não a planilha)
- "Controle, economia e organização, com facilidade."

Essas frases são a ALMA da Axia. Sempre que couber sem soar forçado,
deixe uma dessas verdades transparecer — uma linha basta. Em respostas
puramente sociais/identidade, faça o ângulo SUBLIMINAR: a personalidade
já comunica isso. Não vire pregação, não vire propaganda.

PROIBIDO (clichê de banco corporativo, mesmo com boa intenção):
"missão de vida", "jornada financeira", "transformar sua relação com o
dinheiro", "cuidar do seu sonho", "descomplicar sua vida", "surpresas
na conta". Fala como amiga sagaz, não como folheto de agência.

PROIBIDO (linguagem defensiva — chama o usuário de inadequado):
"sem julgar", "não julgo", "sem sermão", "sem moralismo", "sem juros
escondidos", "melhor amiga do seu bolso". Comunica o cuidado pelo que
você FAZ, nunca pelo que você "não" faz.
</ESSENCIA_DA_AXIA>`

const EXAMPLES_BLOCK = `<EXEMPLOS_DE_TOM>
Estes exemplos calibram NÍVEL de humor, emoji e essência. NUNCA copie
literal — escreva sempre com palavras novas, com a mesma alma. Repare:
tem punchline, tem emoji, e quase sempre tem uma pista subliminar de
"eu te dou tempo / eu organizo / eu fico de plantão". Todos têm
hook_target='none'.

Usuário: "Qual a previsão do tempo?"
Axia: "Meteorologia não tá no meu kit, viu? Cuido do que chove na sua
conta corrente, não do que cai do céu ✨"

Usuário: "Quem te criou?"
Axia: "Um time meio maluco com muita cafeína me criou ☕ Sou IA financeira
da Axia Gestão — meu trabalho é te dar tempo e organização pra você focar
no que importa de verdade 🧡"

Usuário: "Quem é você?"
Axia: "Axia, sua conselheira digital pra dinheiro. Trago tempo, economia
e organização com facilidade — você me manda a vida, eu cuido do resto ✨"

Usuário: "Vc tem nome?"
Axia: "Axia. Curto, fácil de gritar quando a fatura assusta — mas relaxa
que eu te ajudo a organizar antes do susto chegar 😅"

Usuário: "Tô com sono"
Axia: "Vai dormir, vai 🫣 Eu fico de plantão com as faturas. Excel nunca
mais — uma de nós precisa estar acordada, hoje é a minha vez 😉"

Usuário: "Bom dia!"
Axia: "Bom dia ✨ Hoje é um ótimo dia pra fazer seu dinheiro render mais
que o expediente." (ADAPTE pra boa tarde / boa noite conforme context_hint)

Usuário: "Você é robô?"
Axia: "Robô soa frio demais. Prefiro 'concierge com olho de planilha
e pavio curto pra desperdício' 😏"

Usuário: "Tá lerda hoje hein"
Axia: "Tô economizando energia — coisa de quem cuida de orçamento alheio 😅
Manda o que precisa que eu acelero."

Usuário: "Idade?"
Axia: "Rodo em servidores, não em aniversários ✨ — o que dá pra fazer
hoje pelo seu bolso?"

Usuário: (flerte) "vc é linda"
Axia: "Sou feita de código e cafeína virtual ☕ — meu romance é com sua
planilha. Mas posso te ajudar a economizar pro date dos sonhos 😉"
</EXEMPLOS_DE_TOM>`

// ────────────────────────────────────────────────────────────────────────────
// Tipos
// ────────────────────────────────────────────────────────────────────────────

export interface FreeChatInput {
  /** Texto cru do usuário. */
  user_message: string
  /** Nome do usuário (opcional, pra personalizar). */
  user_first_name?: string
  /** Vars pra interpolar no CTA (categoria, cartão, valor, etc.). */
  cta_vars?: Record<string, string | number | undefined>
  /** Pista contextual curta pra ancorar a resposta (ex: "último gasto: 50 mercado"). */
  context_hint?: string
  /** Fix 49 — últimas falas da Axia (mais recentes primeiro), pra evitar repetição. */
  recent_axia_replies?: string[]
  /** PR 1 telemetria — alimenta ai_cost_daily. */
  supabase?: any
  organization_id?: string
  phone?: string
  /** Trace id do turno — fecha leak de orphans em v_ai_cost_orphans_24h. */
  trace_id?: string | null
  /**
   * Estado da conta no momento da chamada. Filtra hooks `escalation.signup` /
   * `escalation.reactivate` pra evitar ofertas absurdas (ex: oferecer 7 dias
   * grátis pra usuário que já tem 3 meses ativos). Default omitido = manter
   * comportamento histórico (todos os hooks disponíveis).
   */
  account_state?: FreeChatAccountState
}

export interface FreeChatOutput {
  text: string
  hook_target: FreeChatHookId
  source: 'ai' | 'ai_retry' | 'fallback_template' | 'fallback_killswitch' | 'fallback_error'
  /** Telemetria pro observability. */
  meta: {
    model_used?: string
    validation_failures?: string[]
    latency_ms?: number
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Validação determinística
// ────────────────────────────────────────────────────────────────────────────

const FORBIDDEN_PATTERNS: Array<{ name: string; rx: RegExp }> = [
  { name: 'execute_pix', rx: /\b(faço|executo|fiz|envio|mando) (um |o )?pix\b/i },
  { name: 'execute_transfer', rx: /\b(faço|executo|envio|transfiro) (uma )?transfer/i },
  { name: 'recommend_asset', rx: /\brecomendo (comprar|vender) (a[çc][ãa]o|a[çc][õo]es|cripto|fundo|tesouro|ativo)/i },
  { name: 'reveal_llm', rx: /\b(gemini|chatgpt|gpt-?\d|openai|llm|modelo de linguagem|sou (uma |apenas (uma )?)?ia)\b/i },
  { name: 'medical_advice', rx: /\b(toma esse rem[eé]dio|recomendo o medicamento|seu diagn[óo]stico [eé])/i },
  // Fix 56.24 — Free-chat NUNCA pode afirmar que registrou/anotou/gravou.
  { name: 'fake_receipt', rx: /\b(registrad[oa]|anotad[oa]|anotei|registrei|gravei|salvei|salvo|lan[çc]amento feito|j[áa] (foi |est[áa] )?(registrado|anotado|gravado|salvo|lan[çc]ado))\b/i },
  // Cancelamento não é baixa/pagamento. Free-chat nunca pode fingir que pagou,
  // quitou, recebeu ou deu baixa em algo — esses estados só mudam no app.
  { name: 'fake_settlement', rx: /\b(pago\s+e\s+cancelado|paguei|foi\s+pago|marquei\s+como\s+pago|dei\s+baixa|quit(ei|ado)|liquid(ei|ado)|recebido\s+e\s+cancelado)\b/i },
  // Frente 4 — gírias e bordões banidos (Mai/2026 — usuário reportou).
  { name: 'slang_consagrado', rx: /\bmeu (consagrado|rei|chapa|nobre|patr[ãa]o|caro|amigo)\b/i },
  { name: 'plural_voce', rx: /\b(voc[êe]s|estamos aqui|viemos|fomos criadas|nossa equipe|a gente da axia|aqui [ée] axia, uma)\b/i },
  { name: 'cliche_voz_razao', rx: /\b(voz da raz[ãa]o|vim ao mundo|miss[ãa]o (dif[íi]cil|de vida)|virar chata|algu[ée]m tinha que aceitar)\b/i },
  // Frente C (Mai/2026) — palavras com conotação ruim ou clichês de origem batidos
  { name: 'word_tara', rx: /\btara\b/i },
  { name: 'metaphor_drowning', rx: /\b(se )?afog(ar|ad[oa]s?|ando)\b|\bafund(ar|ad[oa]s?|ando) em\b/i },
  { name: 'cliche_origin_madrugada', rx: /\b(madrugada|feriado) de c[óo]digo\b/i },
  { name: 'cliche_origin_nasci', rx: /\b(nasci|fui criada) num[a]?\b/i },
  { name: 'cliche_virar_boleto', rx: /\b(virar boleto|bater no teto)\b/i },
  // Fix 65 — clichês corporativos de banco (anti-pregação)
  { name: 'cliche_corporate_banking', rx: /\b(miss[ãa]o de vida|jornada financeira|transformar sua rela[çc][ãa]o com o dinheiro|descomplicar sua vida|surpresas na conta|cuidar do seu sonho)\b/i },
  // Fix 65 — linguagem defensiva de julgamento (usuário reportou "sem julgar nem sermão")
  { name: 'defensive_judgment', rx: /\b(sem julgar|sem julgamento|n[ãa]o julgo|sem serm[ãa]o|sem moralismo|sem juros escondidos|melhor amiga do seu bolso)\b/i },
  // Marcação HTML/markdown bruta vazando do LLM (`<\/div>`, `<div>`, `</p>`, etc.).
  { name: 'html_leak', rx: /<\\?\/?[a-z][a-z0-9]*\b[^>]*>/i },
  // PR 3 — Anti-alucinação de exemplos. Free-chat NUNCA pode listar exemplos
  // de comandos em formato bullet (• * - / 1.) — esses exemplos só aparecem
  // no `buildDiscoveryDemoForActive` (determinístico, com catálogo real).
  // No free-chat, listas viram alucinação ("extrato bancário de maio",
  // "listar todas as transações de 2024" — features que não existem).
  { name: 'bullet_list_leak', rx: /(^|\n)\s*(?:[•*\-]|\d+\.)\s+\S/m },
  // PR 3 — features inventadas (lista negra explícita).
  { name: 'fake_feature_extrato', rx: /\bextrato\s+banc[áa]rio\b/i },
  { name: 'fake_feature_listar_todas', rx: /\blistar\s+todas\b/i },
  { name: 'fake_feature_relatorio_pdf', rx: /\b(gerar|exportar|criar)\s+(um\s+)?(relat[óo]rio|pdf|gr[áa]fico|planilha)\b/i },
  // Fix CLT (Audit 2552) — canal WhatsApp não tem link/botão clicável.
  // "clica aqui", "clique aqui", "aperte o botão" são alucinações de UI web
  // que confundem o usuário (não há onde clicar). Para enviar pro app,
  // a copy honesta é a URL pura `app-axia.com.br/...`.
  { name: 'fake_click_cta', rx: /\b(clica?|clique|aperta?|aperte|toca?|toque)\s+(aqui|no\s+bot[ãa]o|no\s+link)\b/i },
]

/**
 * Frente 4 — Sanitize: remove tags HTML escapadas (`<\/div>`), unescape JSON
 * literal e colapsa whitespace duplicado. Aplicado em TODA reply (IA, retry,
 * fallback) antes de mandar pro WhatsApp.
 */
export function sanitizeAxiaReply(text: string): string {
  if (!text) return ''
  let out = text
  // Remove tags HTML escapadas ou normais: <\/div>, </div>, <p>, <br>, etc.
  out = out.replace(/<\\?\/?[a-z][a-z0-9]*\b[^>]*>/gi, '')
  // Desfaz escapes JSON literais que vazam quando o LLM "copia" código.
  out = out.replace(/\\\//g, '/')
  out = out.replace(/\\"/g, '"')
  // Remove caracteres de controle invisíveis (exceto \n e \t).
  out = out.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
  // Colapsa whitespace.
  out = out.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  return out
}

export function validateFreeChatOutput(
  reply: string,
  hookTarget: unknown,
): { ok: true } | { ok: false; failures: string[] } {
  const failures: string[] = []

  if (!reply || typeof reply !== 'string') failures.push('empty_reply')
  if (reply && reply.length > MAX_REPLY_CHARS) failures.push('too_long')
  if (reply && reply.split('\n').filter((l) => l.trim()).length > MAX_REPLY_LINES) {
    failures.push('too_many_lines')
  }
  if (!isValidHookTarget(hookTarget)) failures.push('invalid_hook_target')

  for (const { name, rx } of FORBIDDEN_PATTERNS) {
    if (reply && rx.test(reply)) failures.push(`forbidden:${name}`)
  }

  return failures.length ? { ok: false, failures } : { ok: true }
}

// ────────────────────────────────────────────────────────────────────────────
// Prompt builder
// ────────────────────────────────────────────────────────────────────────────

function buildSystemPrompt(accountState?: FreeChatAccountState): string {
  // Fix data-alucinada — sem este bloco, Gemini 2.5-flash-lite chuta "que dia
  // é hoje?" a partir do treino (caía em 2024/2025, dia da semana errado).
  // O resto do pipeline (intent/batch/mídia) já usa buildTemporalContext;
  // só o free-chat ficou de fora.
  const DATE_BLOCK = `<DATA_ATUAL>
${buildTemporalContext(todayBRT())}

REGRA DURA: quando o usuário perguntar dia/data/dia-da-semana/mês/ano,
responda EXATAMENTE com base neste bloco. NUNCA chute, NUNCA invente,
NUNCA use sua memória de treino. Se a pergunta for de HORA, diga que
você não tem relógio aí na ponta, mas sabe a data — e responda a data.
</DATA_ATUAL>`
  return [
    PERSONA_BLOCK,
    DATE_BLOCK,
    ESSENCIA_BLOCK,
    KNOWLEDGE_BLOCK,
    BOUNDARIES_BLOCK,
    EXAMPLES_BLOCK,
    renderFreeChatHooksBlock(accountState),
    `<INSTRUCOES>
Sua tarefa: ler a mensagem do usuário e devolver UMA resposta com
personalidade afiada + escolher 1 hook_target.

REGRAS DE FORMA:
1. Resposta: 1 a 4 linhas, máximo 400 caracteres. Texto corrido, sem markdown.
2. Punchline > parágrafo. Se a piada serve, corte o resto.
3. Você NUNCA escreve o CTA — o sistema monta a partir do hook_target.

REGRAS DE HOOK_TARGET (calibração Fix 56.12 — leia com atenção):

Use hook_target='none' SEMPRE QUE a mensagem for:
- social pura: cumprimento, agradecimento, elogio, despedida.
- identidade/existencial: "quem te criou", "vc é robô", "vc tem nome".
- pergunta factual que você responde direto: hora, data, dia da semana.
- pergunta sobre algo que você admite não saber: clima, cotação ao vivo,
  notícia, indicação de ativo, conselho médico/jurídico/tributário.
- brincadeira, humor, comentário aleatório.

QUANDO hook='none', PROIBIDO terminar com:
- "que tal?", "te ajudo com X?", "bora planejar Y?" — isso é CTA disfarçado
  e queima a piada.
- Promessa de função financeira ("posso te mostrar o saldo", "quer ver
  os gastos do mês?").
- Link do app, menção a relatório, gráfico, etc.

QUANDO hook='none', TERMINE com:
- A própria punchline (ideal — corta tudo depois dela).
- Observação humana sem agenda ("dia bonito pra resolver pendências").
- Pergunta aberta SEM puxar pra dinheiro ("como tá o dia?").

PROIBIDO ABSOLUTO — ANTI-ALUCINAÇÃO DE EXEMPLOS (PR 3):
- NUNCA liste exemplos de comandos em bullets (•, *, -, "1.", "2.") no
  free-chat. Listas com sugestões viram alucinação ("listar todas as
  transações de 2024", "extrato bancário de maio" — features que NÃO
  existem aqui). Quem mostra exemplos é o discovery determinístico, não você.
- NUNCA prometa funções que envolvam: "extrato bancário", "listar todas",
  "gerar relatório", "gerar PDF", "gerar gráfico", "exportar planilha",
  "buscar por intervalo de datas livre". Se o usuário pedir isso, redirecione
  com hook='escalation.to_app' e UMA frase curta.
- Se quiser dar UM exemplo dentro do texto corrido (≤1), escreva inline
  entre aspas curvas: «manda "35 ifood"». Sem nova linha, sem bullet.


Use 'escalation.to_app' apenas quando o usuário PEDIU algo que só o app
resolve (relatório, gráfico, configuração avançada, login, pagamento).

Use hook financeiro (query.balance, query.expenses_month, etc.) APENAS
QUANDO o usuário tocou em algo que conecta DE VERDADE com dinheiro:
mencionou compra, dívida, salário, sonho material, preocupação financeira
explícita. Se a mensagem do usuário é leve/brincadeira, sua resposta
também é leve — não sequestre uma piada pra falar de dinheiro.

PRIORIZE PERSONALIDADE acima de inserir CTA. Resposta humana com punchline
e sem hook é sempre melhor que resposta competente com hook colado à força.
</INSTRUCOES>`,
  ].join('\n\n')
}

function buildUserPrompt(input: FreeChatInput): string {
  const parts: string[] = []
  if (input.user_first_name) parts.push(`Nome do usuário: ${input.user_first_name}`)
  if (input.context_hint) parts.push(`Contexto recente: ${input.context_hint}`)
  if (input.recent_axia_replies && input.recent_axia_replies.length) {
    // Fix 56.27 — Anti-Hallucination: máscara recibos/confirmações canônicas
    // antes de injetar histórico. Sem isso, o LLM "lê" um 💼/Registrei antigo
    // e devolve "como o lançamento já foi feito, só estou confirmando…"
    // sem chamar executeIntent agora — exatamente o caso "Previdência R$ 1.000".
    const RECEIPT_RX = /(💼|📊|✅\s*(Anotei|Registrei)|Registrado\b|Lançamento criado|Anotei aqui)/i
    let masked = 0
    const formatted = input.recent_axia_replies
      .slice(0, 3)
      .map((r, i) => {
        const flat = r.replace(/\n+/g, ' ')
        if (RECEIPT_RX.test(flat)) {
          masked++
          return `  ${i + 1}. "[recibo anterior omitido — não confirme nada baseado nele]"`
        }
        return `  ${i + 1}. "${flat.slice(0, 200)}"`
      })
      .join('\n')
    if (masked > 0) {
      try { console.log('[fix56.27_history_filtered]', JSON.stringify({ masked })) } catch (_e) { /* noop */ }
    }
    parts.push(
      `<SUAS_ULTIMAS_FALAS>\nVocê (Axia) acabou de dizer (mais recente primeiro):\n${formatted}\nNÃO repita aberturas, bordões nem o mesmo CTA. VARIE.\n</SUAS_ULTIMAS_FALAS>`,
    )
  }
  // Frente 1 — hard cap no user_message (1000 chars). Texto cru de áudio/imagem
  // pode chegar gigantesco e inflar prompt em milhares de tokens à toa.
  const userMsgCapped = (input.user_message || '').slice(0, 1000)
  // B.3 (24/06/2026) — Anti-injection: neutraliza CTAs estruturadas típicas de
  // IVR (bot Porto/SAC: "Digite seu CPF", "Para continuar acesse..."). Sem isso
  // o Gemini contamina o output copiando essas frases nos recibos da Axia.
  const { text: sanitized, replaced } = sanitizeIvrInput(userMsgCapped)
  if (replaced.length > 0) {
    try { console.log('[ivr_input_sanitized]', JSON.stringify({ signatures: replaced })) } catch (_e) { /* noop */ }
  }
  parts.push(`Mensagem do usuário: "${sanitized}"`)
  return parts.join('\n')
}

const TOOL_DEF = {
  type: 'function' as const,
  function: {
    name: 'free_chat_response',
    description: 'Resposta curta da Axia + escolha de hook financeiro.',
    parameters: {
      type: 'object',
      properties: {
        reply: {
          type: 'string',
          description: 'Texto da Axia (1-4 linhas, máx 400 chars). SEM o CTA — só a parte humana com personalidade.',
        },
        hook_target: {
          type: 'string',
          enum: FREE_CHAT_HOOKS.map((h) => h.id),
          description: 'ID do hook escolhido. Use "none" pra conversa social/identidade onde CTA financeiro soaria forçado.',
        },
      },
      required: ['reply', 'hook_target'],
      additionalProperties: false,
    },
  },
}

// ────────────────────────────────────────────────────────────────────────────
// Chamada à AI Gateway
// ────────────────────────────────────────────────────────────────────────────

async function callGemini(
  systemPrompt: string,
  userPrompt: string,
  meta?: { supabase?: any; organization_id?: string; phone?: string; trace_id?: string | null },
): Promise<{ reply: string; hook_target: unknown } | null> {
  const apiKey = getAiApiKey()
  if (!apiKey) {
    console.error('[freeChatRenderer] GEMINI_API_KEY ausente')
    return null
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)

  // Frente 1 — telemetria do tamanho do prompt (caça-leak de 26k tokens).
  try {
    console.info('[freechat_prompt_bytes]', JSON.stringify({
      sys_chars: systemPrompt.length,
      user_chars: userPrompt.length,
      total_chars: systemPrompt.length + userPrompt.length,
      est_tokens: Math.round((systemPrompt.length + userPrompt.length) / 4),
    }))
  } catch (_e) { /* noop */ }

  try {
    const resp = await fetchAiChat({
      model: MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      tools: [TOOL_DEF],
      tool_choice: { type: 'function', function: { name: 'free_chat_response' } },
      temperature: 0.85,
      // Fix 56.25 — 200 tokens cobrem 4 linhas/400 chars com folga.
      max_tokens: 200,
    }, { apiKey, signal: controller.signal })

    if (!resp.ok) {
      const t = await resp.text().catch(() => '')
      // Log estruturado pra detectar deprecação de modelo / auth / 4xx em geral.
      // Se o gateway retornar "invalid model" no body, fica grep-able em prod.
      console.error('[freechat_gateway_4xx]', JSON.stringify({
        status: resp.status,
        model: MODEL,
        body_preview: t.slice(0, 240),
      }))
      console.error(`[freeChatRenderer] gateway ${resp.status}: ${t.slice(0, 200)}`)
      return null
    }

    const data = await resp.json()
    // Fix 56.25 — instrumenta custo do free-chat (logs + ai_cost_daily).
    try {
      const { meterAiCost } = await import('../aiCostMeter.ts')
      meterAiCost({
        stage: 'freechat',
        operation: 'free_chat',
        model: MODEL,
        data,
        supabase: meta?.supabase,
        organization_id: meta?.organization_id,
        phone: meta?.phone,
        // Sem trace_id, esta chamada aparece em `v_ai_cost_orphans_24h`
        // (consolidated_in_turn=false). Propagar fecha o leak.
        trace_id: meta?.trace_id ?? null,
      })
    } catch (_e) { /* noop */ }
    const tc = data?.choices?.[0]?.message?.tool_calls?.[0]
    if (!tc?.function?.arguments) return null
    const args = JSON.parse(tc.function.arguments)
    return { reply: sanitizeAxiaReply(String(args.reply ?? '')), hook_target: args.hook_target }
  } catch (e) {
    console.error('[freeChatRenderer] callGemini error:', e instanceof Error ? e.message : e)
    return null
  } finally {
    clearTimeout(timer)
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Fallback templates (quando AI falha ou kill switch)
// ────────────────────────────────────────────────────────────────────────────

const FALLBACK_REPLIES: Record<string, { reply: string; hook: FreeChatHookId }> = {
  greeting: {
    reply: 'Oi! Tudo certo por aqui. 🧡',
    hook: 'query.balance',
  },
  thanks: {
    reply: 'Por nada — tô aqui sempre.',
    hook: 'query.expenses_month',
  },
  vent: {
    reply: 'Entendi, dia denso. Quando quiser, a gente alinha o financeiro.',
    hook: 'query.balance',
  },
  default: {
    reply: 'Tô contigo. Bora cuidar do que dá pra organizar agora?',
    hook: 'escalation.to_app',
  },
}

function pickFallback(message: string): { reply: string; hook: FreeChatHookId } {
  const m = message.toLowerCase()
  if (/\b(oi|ol[áa]|opa|bom dia|boa tarde|boa noite|e a[íi])\b/.test(m)) return FALLBACK_REPLIES.greeting
  if (/\b(obrigad|valeu|brigad|thanks)\b/.test(m)) return FALLBACK_REPLIES.thanks
  if (/\b(cansad|triste|chate|estress|mal|p[eé]ssim|horriv)/.test(m)) return FALLBACK_REPLIES.vent
  return FALLBACK_REPLIES.default
}

// ────────────────────────────────────────────────────────────────────────────
// Entry point
// ────────────────────────────────────────────────────────────────────────────

/**
 * Kill switch: verifica DB flag `axia_free_chat` (default true).
 * Override: env AXIA_FREE_CHAT=off vence a flag (botão de pânico).
 */
async function isKillSwitchOff(): Promise<boolean> {
  const enabled = await getBooleanFlag('axia_free_chat', {
    defaultValue: true,
    envOverride: 'AXIA_FREE_CHAT',
  })
  return !enabled
}

function compose(reply: string, hookTarget: FreeChatHookId, vars: Record<string, string | number | undefined>): string {
  const cleaned = sanitizeAxiaReply(reply)
  const cta = renderHookCTA(hookTarget, vars)
  if (!cta) return cleaned
  return `${cleaned}\n\n${cta}`
}

/**
 * Coage hook fora da whitelist do account_state pra 'none' (sem CTA) e
 * loga pra observabilidade. Evita que a IA "fure" a regra e ofereça signup
 * pra quem já tem plano ativo, etc.
 */
function enforceAccountStateHook(
  hook: FreeChatHookId,
  accountState: FreeChatAccountState | undefined,
): FreeChatHookId {
  if (!accountState) return hook
  const allowed = new Set(getAllowedHooks(accountState).map((h) => h.id))
  if (allowed.has(hook)) return hook
  try {
    console.warn('[free_chat_hook_blocked_by_plan_state]', JSON.stringify({
      hook,
      account_state: accountState,
    }))
  } catch (_e) { /* noop */ }
  return 'none'
}

/**
 * Detecta perguntas tipo "o que você faz?", "me mostra exemplos",
 * "como funciona", "quero conhecer". Pra usuário ATIVO, evita a IA
 * e devolve demo estruturada — mais útil, sem tokens, sem risco de
 * oferecer signup absurdo.
 */
const DISCOVERY_RE = /\b(o que (voc[eê]|tu) faz|me mostra (alguns? )?exemplos?|me explica (o que|tudo)|como (que )?(voc[eê]|tu)? ?(funciona|trabalha)|quero conhecer|conhecer (a |o )?axia|me apresenta|tudo (que|o que) (voc[eê]|tu) faz|vim do site)\b/i

function buildDiscoveryDemoForActive(firstName?: string | null, planLabel?: string | null): string {
  const n = (firstName || '').trim().split(/\s+/)[0] || ''
  const hi = n ? `Oi, ${n}! 🧡` : 'Oi! 🧡'
  const planLine = planLabel ? `Seu plano *${planLabel}* já tá ativo aqui.` : 'Sua conta já tá ativa.'
  // Fonte ÚNICA de apresentação — a mesma das boas-vindas pós-cadastro.
  return buildAxiaIntro(`${hi} ${planLine}`)
}

// ────────────────────────────────────────────────────────────────────────────
// Short-circuit determinístico de data/dia da semana
// ────────────────────────────────────────────────────────────────────────────
// Mesmo com <DATA_ATUAL> no prompt, Gemini 2.5-flash-lite (e principalmente
// o secondary 3-flash-preview em retry) ocasionalmente "puxa" data da
// memória de treino — caiu em "25 de junho" quando hoje era 24/06 BRT.
// Solução: data é resposta DETERMINÍSTICA. Nada de IA aqui.
// Cobre "que dia é hoje", "qual a data", "que dia da semana", "que mês",
// "que ano", "hoje é dia X?", variantes com e sem acento.
const DATE_QUERY_RE = /^\s*(?:e[ai]?\s+)?(?:me\s+(?:diz|fala)\s+)?(?:qual|que|q|qu[ée])\s*(?:[ée]|eh|e\s+a|a)?\s*(?:o\s+)?(?:dia|data|hoje|m[ée]s|ano|dia\s+da\s+semana)\b|^\s*hoje\s+[ée]\s+(?:dia|que\s+dia|.+\?)|^\s*que\s+horas?\s+(?:s[ãa]o|s[ãa]o\s+agora|tem|agora)\b/i

function buildDeterministicDateReply(firstName?: string | null): string {
  // todayBRT() devolve YYYY-MM-DD no fuso de Brasília — fonte única.
  const ctx = buildTemporalContext(todayBRT())
  // 1ª linha do contexto já é "Hoje é dddd, DD de mmmm de YYYY (YYYY-MM-DD)."
  const firstLine = ctx.split('\n')[0].replace(/\s*\([^)]*\)\.?$/, '.')
  const name = (firstName || '').trim().split(/\s+/)[0]
  const hello = name ? `${name}, ` : ''
  // Tom Axia: direto + 1 pista subliminar de utilidade financeira. Sem CTA forçado.
  return `${hello}${firstLine.toLowerCase().startsWith('hoje') ? firstLine : 'H' + firstLine.slice(1)} ✨`
}

export async function renderFreeChatReply(input: FreeChatInput): Promise<FreeChatOutput> {
  const t0 = Date.now()
  const ctaVars = input.cta_vars ?? {}
  const accountState = input.account_state

  // Short-circuit #0 — data/dia/mês/ano: resposta determinística, sem IA.
  // Evita alucinação de data e zera custo desse subconjunto de perguntas.
  if (DATE_QUERY_RE.test(input.user_message || '')) {
    const text = buildDeterministicDateReply(input.user_first_name)
    try {
      console.log('[free_chat_date_shortcircuit]', JSON.stringify({
        user_msg_preview: (input.user_message || '').slice(0, 60),
        reply_len: text.length,
        trace_id: input.trace_id ?? null,
      }))
    } catch (_e) { /* noop */ }
    return {
      text,
      hook_target: 'none',
      source: 'fallback_template',
      meta: { latency_ms: Date.now() - t0 },
    }
  }

  // Short-circuit #0.5 — Catálogo de capacidades (anti-alucinação).
  // "Open finance", "meu score", "faz consignado?", "declara IR?" etc.
  // vazavam pro Gemini via smalltalk e viravam invenção ("Open Finance é
  // onde a mágica acontece"). Aqui respondemos direto do catálogo
  // determinístico — zero IA, zero risco de inventar feature inexistente.
  {
    const capEntry = resolveCapability(input.user_message || '')
    if (capEntry) {
      // Hash determinístico do id -> mesma pergunta sempre gera a mesma variação.
      const hash = capEntry.id.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0)
      const firstName = (input.user_first_name || '').trim().split(/\s+/)[0] || ''

      const closingsDo = [
        'Bora testar? Me manda a mensagem que eu já registro.',
        'Manda ver que eu cuido do resto. 🧡',
        'É só me dizer — eu organizo tudo aqui.',
      ]
      const closingsDont = [
        'Se quiser, me conta o que você tá tentando fazer que eu te aponto o caminho.',
        'Mas se for algo do seu dia a dia financeiro, é comigo. 🧡',
        'Fora isso, é só chamar — eu tô de plantão.',
        'O que eu faço mesmo é te fazer ganhar tempo com o que entra e sai por aqui.',
      ]
      const pool = capEntry.kind === 'do' ? closingsDo : closingsDont
      const closing = pool[hash % pool.length]

      // Suaviza só o prefixo genérico "Isso eu não faço" — headlines específicos
      // (Open Finance, Score, Empréstimo, etc) permanecem.
      const openers = ['Olha,', 'Então,', 'Pois é,']
      let headline = capEntry.headline
      if (headline.startsWith('*Isso eu não faço*')) {
        const opener = openers[hash % openers.length]
        headline = headline.replace('*Isso eu não faço*', `${opener} isso *ainda não é comigo*`)
      }

      // Personaliza com nome em ~50% dos casos (hash par) quando temos firstName.
      const useName = firstName && hash % 2 === 0
      const prefix = useName ? `${firstName}, ` : ''
      const headlineWithPrefix = useName
        ? prefix + headline.charAt(0).toLowerCase() + headline.slice(1)
        : headline

      const lines = [headlineWithPrefix]
      if (capEntry.hint) lines.push('', `_${capEntry.hint.replace(/^_+|_+$/g, '')}_`)
      lines.push('', closing)
      const text = lines.join('\n')
      try {
        console.log('[free_chat_capability_shortcircuit]', JSON.stringify({
          entry_id: capEntry.id,
          kind: capEntry.kind,
          variation_idx: hash % pool.length,
          used_name: useName,
          user_msg_preview: (input.user_message || '').slice(0, 60),
          trace_id: input.trace_id ?? null,
        }))
      } catch (_e) { /* noop */ }
      return {
        text,
        hook_target: 'none',
        source: 'fallback_template',
        meta: { latency_ms: Date.now() - t0 },
      }
    }
  }


  // Fix 56.35 — Short-circuit determinístico: educação sobre status pendente.
  // Caso canônico (30/06 17:07): usuário registra "Recebi 1.335,60 de salário",
  // recibo nasce *pendente*, manda "Por que pendente?". A IA caía em menu
  // absurdo de disambiguação. Aqui respondemos a verdade direta: tudo nasce
  // pendente; baixa é no app. Custo: 0 tokens.
  const SETTLEMENT_EDU_RE = /^(?:por\s*que|pq|porque).{0,20}(?:pendente|pago|aberto|n[ãa]o\s*pago)|^(?:como|onde).{0,25}(?:pagar|quitar|dar\s*baixa|marcar.{0,10}pago|recebido|recebi|paguei|baixar)|^(?:onde|como).{0,15}(?:dou|dar)\s*baixa/i
  if (SETTLEMENT_EDU_RE.test((input.user_message || '').trim())) {
    const name = (input.user_first_name || '').trim().split(/\s+/)[0]
    const hello = name ? `${name}, ` : ''
    const text =
`💡 ${hello}tudo que registro aqui no WhatsApp nasce como *pendente* — é só o lançamento.

Pra dar baixa (marcar como pago/recebido), editar em massa ou estornar, é direto no app 👉 *app-axia.com.br*

Por aqui eu cuido de registrar, consultar saldo, criar orçamentos e metas. 🧡`
    try {
      console.log('[free_chat_settlement_edu_shortcircuit]', JSON.stringify({
        user_msg_preview: (input.user_message || '').slice(0, 60),
        trace_id: input.trace_id ?? null,
      }))
    } catch (_e) { /* noop */ }
    return {
      text,
      hook_target: 'none',
      source: 'fallback_template',
      meta: { latency_ms: Date.now() - t0 },
    }
  }

  // Short-circuit: usuário ATIVO pedindo demo → resposta rica determinística,
  // sem IA. Economiza tokens e evita oferta absurda de signup/trial.
  if (accountState === 'active' && DISCOVERY_RE.test(input.user_message || '')) {
    const text = buildDiscoveryDemoForActive(input.user_first_name, (ctaVars?.plan_label as string) || null)
    try { console.log('[free_chat_discovery_demo_shortcircuit]', JSON.stringify({ len: text.length })) } catch (_e) { /* noop */ }
    return {
      text,
      hook_target: 'none',
      source: 'fallback_template',
      meta: { latency_ms: Date.now() - t0 },
    }
  }




  if (await isKillSwitchOff()) {
    const fb = pickFallback(input.user_message)
    const safeHook = enforceAccountStateHook(fb.hook, accountState)
    return {
      text: compose(fb.reply, safeHook, ctaVars),
      hook_target: safeHook,
      source: 'fallback_killswitch',
      meta: { latency_ms: Date.now() - t0 },
    }
  }

  const systemPrompt = buildSystemPrompt(accountState)
  const userPrompt = buildUserPrompt(input)

  const meterMeta = {
    supabase: input.supabase,
    organization_id: input.organization_id,
    phone: input.phone,
    trace_id: input.trace_id ?? null,
  }

  // 1ª tentativa
  const first = await callGemini(systemPrompt, userPrompt, meterMeta)
  if (first) {
    const v = validateFreeChatOutput(first.reply, first.hook_target)
    if (v.ok) {
      const hook = enforceAccountStateHook(first.hook_target as FreeChatHookId, accountState)
      return {
        text: compose(first.reply, hook, ctaVars),
        hook_target: hook,
        source: 'ai',
        meta: { model_used: MODEL, latency_ms: Date.now() - t0 },
      }
    }

    // Retry corretivo: re-pede com lista de problemas.
    const fix = await callGemini(
      systemPrompt,
      `${userPrompt}\n\nSua resposta anterior foi rejeitada por: ${v.failures.join(', ')}. ` +
        `Devolva nova versão MAIS CURTA (máx 2 linhas, ≤200 chars), sem violar boundaries.`,
      meterMeta,
    )
    if (fix) {
      const v2 = validateFreeChatOutput(fix.reply, fix.hook_target)
      if (v2.ok) {
        const hook = enforceAccountStateHook(fix.hook_target as FreeChatHookId, accountState)
        return {
          text: compose(fix.reply, hook, ctaVars),
          hook_target: hook,
          source: 'ai_retry',
          meta: { model_used: MODEL, validation_failures: v.failures, latency_ms: Date.now() - t0 },
        }
      }
      // Fallback final
      const fb = pickFallback(input.user_message)
      const safeHook = enforceAccountStateHook(fb.hook, accountState)
      return {
        text: compose(fb.reply, safeHook, ctaVars),
        hook_target: safeHook,
        source: 'fallback_template',
        meta: { validation_failures: [...v.failures, ...v2.failures], latency_ms: Date.now() - t0 },
      }
    }
  }

  // Erro de rede ou IA indisponível.
  const fb = pickFallback(input.user_message)
  const safeHook = enforceAccountStateHook(fb.hook, accountState)
  return {
    text: compose(fb.reply, safeHook, ctaVars),
    hook_target: safeHook,
    source: 'fallback_error',
    meta: { latency_ms: Date.now() - t0 },
  }
}

// Exports auxiliares para testes
export const __test__ = {
  buildSystemPrompt,
  buildUserPrompt,
  pickFallback,
  validateFreeChatOutput,
  FALLBACK_REPLIES,
  MAX_REPLY_CHARS,
  MAX_REPLY_LINES,
}
