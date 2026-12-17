// Biblioteca de copies para o resumo semanal (segunda + sexta).
// Voz da Axia (skill padrao-ui-axia, "Texto que vende valor"): elegante,
// acolhedora, leve sem gíria nem ironia sobre gasto; nunca elogia sem fato.
// `{nome}` vira o primeiro nome da pessoa (ou some, com a vírgula, via withName).

export function withName(text: string, firstName?: string | null): string {
  const n = String(firstName ?? '').trim().split(/\s+/)[0] || '';
  if (n) return text.replace(/\{nome\}/g, n);
  return text.replace(/,\s*\{nome\}/g, '').replace(/\{nome\},\s*/g, '').replace(/\s*\{nome\}/g, '');
}

// {semana} vira "14 a 20/12". Uma abertura só, terminada em ponto, um emoji.
export const MONDAY_OPENERS: string[] = [
  "Bom dia, {nome}! ☕ Reuni aqui a sua semana de {semana}.",
  "Bom dia, {nome}! ☀️ Deixei à vista o que passa pela sua semana de {semana}.",
  "Oi, {nome}! 🌤️ Aqui está a sua semana de {semana}, do jeito mais simples.",
  "Bom dia, {nome}! ☕ Primeiro o café; a semana de {semana} já está aqui, bem simples.",
  "Semana nova, {nome}! ☀️ Reuni o que vence e o que entra de {semana}.",
  "Bom dia, {nome}! 🌤️ Um olhar tranquilo sobre a semana de {semana}.",
  "Oi, {nome}! ☕ Antes de a semana acelerar, aqui está o que passa por ela, de {semana}.",
  "Bom dia, {nome}! ☀️ Sua semana de {semana}, em poucas linhas.",
  "Bom dia, {nome}! 🌱 A semana de {semana} está organizada para você decidir com calma.",
  "Oi, {nome}! ☀️ Trouxe a semana de {semana} resumida para você.",
  "Bom dia, {nome}! ☕ O que vence e o que entra de {semana}, num só lugar.",
  "Segunda chegou, {nome}! 🌤️ A semana de {semana} está pronta para você conferir.",
  "Bom dia, {nome}! 🌱 Começar sabendo o que vem ajuda; aqui está a semana de {semana}.",
  "Oi, {nome}! ☕ Sua semana de {semana}, com carinho e sem pressa.",
];

export const FRIDAY_OPENERS: string[] = [
  "Oi, {nome}! 🧡 Sexta pede descanso, não conta de cabeça. Sua semana resumida:",
  "Oi, {nome} 🧡 Antes de você desacelerar, o retrato da sua semana:",
  "Semana encerrada, {nome} 🌇 Deixei os números claros para você descansar em ordem:",
  "Oi, {nome}! 🌅 Fim de semana chegando; aqui está como a sua fechou:",
  "Boa tarde, {nome} 🧡 Organizei a sua semana para você não precisar pensar nela:",
  "Oi, {nome}! 🌇 Sua semana, num retrato rápido e honesto:",
  "Sexta chegou, {nome} 🧡 Resumi o que passou pelo seu dinheiro nestes dias:",
  "Oi, {nome} 🌙 Antes do descanso, um olhar tranquilo sobre a semana:",
  "Semana fechada, {nome} 🧡 Aqui está o essencial, sem enrolação:",
  "Oi, {nome}! 🌅 Deixei a semana em ordem; é só dar uma olhada:",
  "Fim de semana à vista, {nome} 🧡 Seu resumo já está pronto:",
  "Oi, {nome} 🌇 Tudo o que aconteceu na sua semana, num só lugar:",
  "Sexta, {nome} 🧡 Clareza agora deixa o fim de semana mais leve:",
  "Oi, {nome}! 🌙 Seu resumo da semana, com carinho:",
  "Semana concluída, {nome} 🌅 Aqui está como ela ficou:",
  "Oi, {nome} 🧡 Para você descansar tranquilo, o resumo da semana:",
];

// Fecho da segunda COM lista: o único convite da mensagem + a despedida.
export const MONDAY_CLOSERS: string[] = [
  "Quando pagar ou receber algum, é só me avisar por aqui, do seu jeito. Boa semana! 🧡",
  "Pagou ou recebeu algum deles? Me conta por aqui e eu atualizo. Boa semana! 🧡",
  "Conforme for resolvendo, me avisa por aqui e eu dou baixa para você. Boa semana! 🧡",
  "Assim que algum for pago ou recebido, é só me dizer. Uma ótima semana! 🧡",
  "Se algum já estiver resolvido, me conta e eu tiro da lista. Boa semana! 🧡",
  "Quando resolver algum, uma mensagem ou um áudio curto basta. Boa semana! 🧡",
  "É só me avisar quando pagar ou receber, e eu mantenho tudo em dia. Boa semana! 🧡",
  "Me conta quando algum sair da lista, do jeito que for mais fácil. Boa semana! 🧡",
];

// Despedida sem convite (semana vazia já traz o convite no corpo).
export const MONDAY_FAREWELLS: string[] = [
  "Boa semana! 🧡",
  "Uma ótima semana para você. 🧡",
  "Que a semana seja leve. 🧡",
];

// Sexta: despedida pura. O convite (quando existe) vem antes, uma vez só.
export const FRIDAY_CLOSERS: string[] = [
  "Bom descanso e um ótimo fim de semana! 🧡",
  "Pode desligar a cabeça dos números; segunda eu volto com a semana organizada. 🧡",
  "Aproveite o fim de semana com quem você gosta. 🧡",
  "Bom fim de semana! Segunda a gente começa uma página nova. 🧡",
  "Descanse bem. Até segunda! 🧡",
  "Que o fim de semana seja leve. Até segunda! 🧡",
  "Bom descanso! Na segunda eu trago a semana organizada. 🧡",
  "Aproveite a pausa. Até segunda, com carinho. 🧡",
  "Fim de semana tranquilo para você. 🧡",
  "Bom sábado e bom domingo! Segunda seguimos juntos. 🧡",
  "Descanse; os números ficam guardados aqui. 🧡",
  "Um ótimo fim de semana, de verdade. 🧡",
  "Que o descanso seja bom. Até breve. 🧡",
  "Bom fim de semana! Estou por aqui na segunda. 🧡",
];

// ============================================================
// Linhas contextuais — só saem com o fato que as sustenta.
// ============================================================
// Usado SÓ quando não há nenhuma conta a pagar nem a receber cadastrada.
export const MONDAY_CONTEXT_EMPTY: string[] = [
  '💡 Ainda não há vencimentos anotados para estes dias. Se lembrar de alguma conta, me manda do seu jeito, tipo _"internet 120 dia 18"_, e eu aviso antes do dia.',
  '💡 Não encontrei contas nem entradas para esta semana. Se tiver algum boleto, um áudio curto basta para eu anotar e avisar antes do vencimento.',
  '💡 Nenhum vencimento por aqui nesta semana. Se surgir uma conta, me conta do seu jeito, tipo _"condomínio 480 dia 15"_, e eu cuido do lembrete.',
];

// Sexta: só com saldo da conta POSITIVO e com movimento real.
export const FRIDAY_CONTEXT_POSITIVE: string[] = [
  "🌿 _Fechar a semana no azul é o seu cuidado do dia a dia aparecendo._",
  "🌿 _Entrou mais do que saiu. Uma semana bem cuidada._",
  "🌿 _Saldo positivo na semana. Pequenas escolhas fazem diferença._",
  "🌿 _Semana no azul: um bom motivo para descansar tranquilo._",
  "🌿 _O que entrou cobriu o que saiu, com sobra._",
  "🌿 _Constância silenciosa vale mais do que pressa. E ela apareceu aqui._",
  "🌿 _Semana encerrada com saldo a favor._",
  "🌿 _Cuidar do que é seu com clareza já é uma conquista da semana._",
];

export const FRIDAY_CONTEXT_NEGATIVE: string[] = [
  "🧭 _Semana mais exigente no caixa. Enxergar com clareza é o que mantém você no comando._",
  "🧭 _Saiu mais do que entrou. Nem toda semana fecha leve, e está tudo à vista._",
  "🧭 _O caixa trabalhou mais nesta semana. Segunda a gente começa uma página nova._",
  "🧭 _Semana puxada. Com os números claros, a próxima fica mais fácil de planejar._",
  "🧭 _Saídas acima das entradas. Bom saber agora, com calma._",
  "🧭 _Uma semana mais pesada, já organizada aqui para você._",
  "🧭 _Fechou abaixo, e tudo bem: clareza é o primeiro passo._",
  "🧭 _Semana exigente. Descanse; os números esperam por você._",
];

// Movimento com saldo zero exato.
export const FRIDAY_CONTEXT_NEUTRAL: string[] = [
  "⚖️ _Entradas e saídas se equilibraram nesta semana._",
  "⚖️ _O que entrou foi exatamente o que saiu._",
  "⚖️ _Semana empatada entre entradas e saídas._",
  "⚖️ _Saldo da semana zerado, com tudo registrado._",
];

// Nada entrou nem saiu da conta (pode haver cartão). Sem elogio, sem cobrança.
export const FRIDAY_CONTEXT_QUIET: string[] = [
  '💡 _Pela conta não houve entrada nem saída registrada. Se teve algum PIX ou pagamento, um áudio curto resolve._',
  '💡 _Nenhuma movimentação na conta registrada nestes dias. Se lembrar de algo, me conta do seu jeito._',
  '💡 _A conta ficou sem registros nesta semana. Se houve algum pagamento, é só me mandar._',
  '💡 _Sem entradas ou saídas na conta por aqui. Qualquer coisa que faltou, um áudio basta._',
];

// Semana sem NENHUM lançamento: versão curta, sem cobrança.
export const FRIDAY_EMPTY: string[] = [
  'Não chegou nenhum lançamento seu por aqui entre {ini} e {fim}, sinal de dias corridos.\n\nSe quiser tirar a semana da cabeça, é só segurar o microfone e me contar do seu jeito (_"mercado 90, farmácia 45..."_) que eu separo tudo.\n\nSe preferir deixar para segunda, tudo bem também.',
  'Nenhum lançamento seu entre {ini} e {fim}.\n\nSe teve algum gasto e quiser registrar, um áudio curto (_"padaria 20, uber 35"_) e eu organizo para você.\n\nSem pressa: segunda também serve.',
];

// Convite único das pendências (sexta). A baixa é feita por aqui desde o I.36.
// Sem exemplo montado com título do cliente e sem link solto.
export const PENDING_INVITE: string[] = [
  '💬 _Algum desses já foi pago ou recebido? É só me avisar por aqui e eu atualizo._',
  '💬 _Se algum item acima já foi resolvido, me conta e eu tiro da lista._',
  '💬 _Pagou ou recebeu algum deles? Uma mensagem ou um áudio curto basta para eu dar baixa._',
];

export const PENDING_LINKS = {
  bills: 'https://app-axia.com.br/contas-pagar',
  receivables: 'https://app-axia.com.br/contas-receber',
} as const;

type Money = (v: number) => string;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

/** Data humana: "hoje", "amanhã, ter 15/12", "qui 17/12". */
export function humanDate(iso: string, todayIso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const [ty, tm, td] = todayIso.slice(0, 10).split('-').map(Number);
  const diff = Math.round((dt.getTime() - Date.UTC(ty, tm - 1, td)) / 86400000);
  const base = `${WEEKDAYS[dt.getUTCDay()]} ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`;
  if (diff === 0) return 'hoje';
  if (diff === 1) return `amanhã, ${base}`;
  return base;
}

export function monthName(yyyyMm: string): string {
  const m = Number(yyyyMm.slice(5, 7));
  return MONTHS[m - 1] ?? yyyyMm;
}

/**
 * Sexta — o que entrou e saiu DA CONTA (só o que teve baixa).
 * Sem movimento na conta, o bloco some: nunca "+R$ 0,00 ✅".
 */
export function renderRealizedBlock(input: {
  totalRecebido: number;
  countRecebido: number;
  totalSaida: number;
  countSaida: number;
  totalContas: number;
  countContas: number;
  totalCartao: number;
  countCartao: number;
  formatBRL: Money;
}): string {
  const { totalRecebido, countRecebido, totalSaida, countSaida, totalContas, countContas, totalCartao, countCartao, formatBRL } = input;
  if (countRecebido === 0 && countSaida === 0) return '';
  const lines: string[] = [];
  if (countRecebido > 0) lines.push(`📥 *Entrou na conta:* ${formatBRL(totalRecebido)} (${countRecebido})`);
  if (countSaida > 0) lines.push(`📤 *Saiu da conta:* ${formatBRL(totalSaida)} (${countSaida})`);
  if (countContas > 0 && countCartao > 0) {
    lines.push(`   _Contas e boletos: ${formatBRL(totalContas)} · Faturas pagas: ${formatBRL(totalCartao)}_`);
  }
  const saldo = totalRecebido - totalSaida;
  const label = saldo > 0 ? '✨ *Saldo da semana:*' : '🧭 *Balanço da conta:*';
  lines.push(`${label} ${saldo > 0 ? '+' : saldo < 0 ? '-' : ''}${formatBRL(Math.abs(saldo))}`);
  return lines.join('\n') + '\n';
}

/**
 * Cartão: dois fatos separados.
 *  - compras da semana pela data da COMPRA (série parcelada = 1 compra, pelo total);
 *  - fatura do mês até aqui pelo MÊS DA FATURA (inclui fatura sem cartão; estorno desconta).
 */
export function renderCardBlock(input: {
  weekTotal: number;
  weekCount: number;
  invoiceMonth: string; // AAAA-MM
  invoiceTotal: number;
  invoiceCount: number;
  endingCount: number;
  endingTotal: number;
  formatBRL: Money;
}): string {
  const { weekTotal, weekCount, invoiceMonth, invoiceTotal, invoiceCount, endingCount, endingTotal, formatBRL } = input;
  const lines: string[] = [];
  if (weekCount > 0) lines.push(`💳 *Passado no cartão:* ${formatBRL(weekTotal)} (${plural(weekCount, 'compra', 'compras')})`);
  if (invoiceCount > 0) {
    const txt = `Fatura de ${monthName(invoiceMonth)} até aqui: ${formatBRL(invoiceTotal)} · ${plural(invoiceCount, 'compra', 'compras')}`;
    lines.push(weekCount > 0 ? `   _${txt}_` : `🧾 *${txt.replace(':', ':*')}`);
  }
  if (endingCount > 0) {
    lines.push(`🎉 *Fôlego novo:* ${plural(endingCount, 'parcela termina', 'parcelas terminam')} nesta fatura e ${endingCount === 1 ? 'libera' : 'liberam'} ${formatBRL(endingTotal)} no próximo mês.`);
  }
  return lines.length ? lines.join('\n') + '\n' : '';
}

/** "Onde mais concentrou": até 2 categorias, nome humano com acento. */
export function renderTopCategories(input: { items: Array<{ label: string; total: number }>; prefix?: string; formatBRL: Money }): string {
  const top = input.items.filter((i) => i.total > 0 && i.label).sort((a, b) => b.total - a.total).slice(0, 2);
  if (top.length === 0) return '';
  const parts = top.map((t) => `${t.label} (${input.formatBRL(t.total)})`).join(' e ');
  return `📌 *${input.prefix ?? 'Onde mais concentrou'}:* ${parts}\n`;
}

/** Um compromisso passou de metade das saídas da conta (com 2+ itens). */
export function renderDominantItem(input: { items: Array<{ descricao: string; valor: number }>; formatBRL: Money }): string {
  const items = input.items.filter((i) => i.valor > 0);
  if (items.length < 2) return '';
  const total = items.reduce((s, i) => s + i.valor, 0);
  const top = items.reduce((a, b) => (b.valor > a.valor ? b : a));
  if (top.valor <= total / 2) return '';
  return `💡 *Vale reparar:* boa parte veio de um compromisso só (*${top.descricao} · ${input.formatBRL(top.valor)}*). Fora ele, as saídas da conta ficaram em *${input.formatBRL(total - top.valor)}*.\n`;
}

export interface WeekItem { descricao: string; valor: number; data_vencimento: string }

/**
 * Segunda — lista de um lado da semana (a pagar ou a receber), data na frente.
 * Até 5 itens: todos. Mais que isso: os 5 de MAIOR valor em ordem de data e o
 * restante somado, com um link só para aquela lista. Nunca esconde o maior valor.
 */
export function renderWeekList(input: {
  icon: string;
  title: string;
  unit: [string, string];
  items: WeekItem[];
  todayIso: string;
  link: string;
  formatBRL: Money;
}): string {
  const { title, unit, todayIso, link, formatBRL } = input;
  const items = input.items.filter((i) => Number(i.valor) > 0);
  if (items.length === 0) return '';
  const total = items.reduce((s, i) => s + Number(i.valor), 0);
  const byDate = (a: WeekItem, b: WeekItem) => a.data_vencimento.localeCompare(b.data_vencimento) || Number(b.valor) - Number(a.valor);
  const shown = items.length <= 5 ? [...items].sort(byDate) : [...items].sort((a, b) => Number(b.valor) - Number(a.valor)).slice(0, 5).sort(byDate);
  const lines = [`${input.icon} *${title} · ${formatBRL(total)}* em ${plural(items.length, unit[0], unit[1])}`];
  for (const c of shown) {
    lines.push(`• ${humanDate(c.data_vencimento, todayIso)} · ${String(c.descricao || '').trim() || 'Sem nome'} · ${formatBRL(Number(c.valor))}`);
  }
  if (items.length > shown.length) {
    const rest = total - shown.reduce((s, i) => s + Number(i.valor), 0);
    lines.push(`_e mais ${items.length - shown.length}, somando ${formatBRL(rest)}:_ ${link.replace('https://', '')}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * Segunda — uma leitura da semana, sempre com o número e a conta inteira
 * (contas + faturas que vencem + atrasos recentes). Só sai com os dois lados.
 */
export function renderWeekReading(input: { totalPagar: number; totalReceber: number; overduePagar?: number; formatBRL: Money }): string {
  const { totalPagar, totalReceber, formatBRL } = input;
  const overdue = input.overduePagar || 0;
  if (totalPagar <= 0 || totalReceber <= 0) return '';
  const diff = Math.round((totalReceber - totalPagar - overdue) * 100) / 100;
  const what = overdue > 0 ? 'as contas da semana e as que estão em atraso' : 'as contas da semana';
  if (diff > 0) return `🌿 O que está previsto para entrar cobre ${what} e ainda deixa *${formatBRL(diff)}*.\n`;
  if (diff === 0) return `🌿 O que está previsto para entrar cobre exatamente ${what}.\n`;
  const lead = overdue > 0 ? 'Somando a semana e o que está em atraso' : 'Somando a semana';
  return `🧭 ${lead}, faltam *${formatBRL(-diff)}* além do que está previsto para entrar. Vale já deixar no radar.\n`;
}

/**
 * Sexta — o que ainda vence no sábado e no domingo.
 * A janela do fechamento para no dia do envio; o fim de semana é previsão,
 * nunca realizado. Vazio some.
 */
export function renderWeekendAheadBlock(input: {
  totalReceber: number;
  countReceber: number;
  totalPagar: number;
  countPagar: number;
  formatBRL: Money;
}): string {
  const { totalReceber, countReceber, totalPagar, countPagar, formatBRL } = input;
  const lines: string[] = [];
  if (totalReceber > 0) {
    lines.push(`   _${formatBRL(totalReceber)} a receber · ${plural(countReceber, 'lançamento', 'lançamentos')}_`);
  }
  if (totalPagar > 0) {
    lines.push(`   _${formatBRL(totalPagar)} a pagar · ${plural(countPagar, 'conta', 'contas')}_`);
  }
  if (lines.length === 0) return '';
  return `\n📅 *Ainda neste fim de semana:*\n${lines.join('\n')}\n`;
}

/**
 * Segunda — o fim de semana que passou, já realizado.
 * Garante que sábado e domingo sejam contados exatamente uma vez.
 */
export function renderWeekendPastBlock(input: {
  totalRecebido: number;
  totalPago: number;
  totalCartao?: number;
  formatBRL: Money;
}): string {
  const { totalRecebido, totalPago, formatBRL } = input;
  const totalCartao = input.totalCartao || 0;
  if (totalRecebido <= 0 && totalPago <= 0 && totalCartao <= 0) return '';
  const parts: string[] = [];
  if (totalRecebido > 0) parts.push(`entrou ${formatBRL(totalRecebido)}`);
  if (totalPago > 0) parts.push(`saiu ${formatBRL(totalPago)}`);
  if (totalCartao > 0) parts.push(`passou ${formatBRL(totalCartao)} no cartão`);
  return `\n🔁 *No fim de semana que passou:* _${parts.join(' · ')}_\n`;
}

/**
 * Atrasos ANTERIORES à semana rotulada, partidos em duas faixas.
 * Nunca entram no bloco "Semana de X a Y": vencimento fora da janela.
 *
 * Auditoria 14/08: parcela retroativa (vencimento anterior à criação da
 * própria série) NÃO é atraso — é filtrada na origem, antes de chegar aqui.
 */
export function renderOverdueBlock(input: {
  recentReceber: number;
  recentCountReceber: number;
  recentPagar: number;
  recentCountPagar: number;
  oldReceber: number;
  oldCountReceber: number;
  oldPagar: number;
  oldCountPagar: number;
  formatBRL: Money;
}): string {
  const {
    recentReceber, recentCountReceber, recentPagar, recentCountPagar,
    oldReceber, oldCountReceber, oldPagar, oldCountPagar, formatBRL,
  } = input;
  const lines: string[] = [];
  if (recentReceber > 0) {
    lines.push(`   _${formatBRL(recentReceber)} a receber · ${plural(recentCountReceber, 'lançamento', 'lançamentos')}_`);
  }
  if (recentPagar > 0) {
    lines.push(`   _${formatBRL(recentPagar)} a pagar · ${plural(recentCountPagar, 'conta', 'contas')}_`);
  }
  const older: string[] = [];
  if (oldReceber > 0) {
    older.push(`${formatBRL(oldReceber)} a receber · ${plural(oldCountReceber, 'lançamento', 'lançamentos')}`);
  }
  if (oldPagar > 0) {
    older.push(`${formatBRL(oldPagar)} a pagar · ${plural(oldCountPagar, 'conta', 'contas')}`);
  }
  if (lines.length === 0 && older.length === 0) return '';

  let text = '\n⏳ *Em atraso*\n';
  if (lines.length > 0) {
    text += `_Últimos 90 dias:_\n${lines.join('\n')}\n`;
  }
  if (older.length > 0) {
    text += `_Mais antigos:_\n${older.map((l) => `   _${l}_`).join('\n')}\n`;
  }
  return text;
}


/** Segunda — atraso em uma linha por lado (a divisão por idade fica na sexta). */
export function renderOverdueShort(input: { totalPagar: number; countPagar: number; totalReceber: number; countReceber: number; formatBRL: Money }): string {
  const lines: string[] = [];
  if (input.totalPagar > 0) lines.push(`⏳ *Em atraso · ${input.formatBRL(input.totalPagar)}* em ${plural(input.countPagar, 'conta', 'contas')}`);
  if (input.totalReceber > 0) lines.push(`${lines.length ? '   ' : '⏳ '}*${lines.length ? 'E a' : 'A'} receber em atraso · ${input.formatBRL(input.totalReceber)}* em ${plural(input.countReceber, 'lançamento', 'lançamentos')}`);
  return lines.length ? '\n' + lines.join('\n') + '\n' : '';
}

// Hash determinístico simples (djb2) — usado como seed reproduzível por org+semana.

export function hashSeed(input: string): number {
  let h = 5381;
  for (let i = 0; i < input.length; i++) h = ((h << 5) + h) ^ input.charCodeAt(i);
  return h >>> 0;
}

/**
 * Seleciona um item do array evitando índices usados recentemente.
 * Se todos os índices estão em `avoid`, ignora a restrição.
 */
export function pickWithHistory(seed: number, arr: string[], avoid: Set<number>): { text: string; index: number } {
  if (arr.length === 0) return { text: "", index: -1 };
  const available: number[] = [];
  for (let i = 0; i < arr.length; i++) if (!avoid.has(i)) available.push(i);
  const pool = available.length > 0 ? available : arr.map((_, i) => i);
  // `seed >>> 0` normaliza seeds XOR (int 32-bit com sinal) para inteiro positivo.
  const idx = pool[(seed >>> 0) % pool.length];
  return { text: arr[idx], index: idx };
}

/**
 * Extrai os últimos índices usados a partir do array de messages salvos em `notifications`.
 * O message tem o formato "monday_ahead 2026-W30 [op=3,cl=7,ctx=2]" — parse é tolerante.
 */
export function extractUsedIndices(recentMessages: string[], key: 'op' | 'cl' | 'ctx'): Set<number> {
  const s = new Set<number>();
  const re = new RegExp(`${key}=(\\d+)`);
  for (const m of recentMessages) {
    const match = m.match(re);
    if (match) s.add(Number(match[1]));
  }
  return s;
}
