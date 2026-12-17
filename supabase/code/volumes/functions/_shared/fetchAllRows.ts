/**
 * Lê TODAS as linhas de uma consulta, página por página.
 *
 * Por quê: o servidor de dados corta qualquer resposta em 1.000 linhas
 * (`max_rows`) SEM erro. Pedir 5.000 linhas com limit não fura esse teto — a tela
 * recebe 1.000 linhas e soma errado em silêncio (caso real 20/11/2026: a
 * projeção de dezembro perdeu R$ 9 mil porque a conta tinha 1.312 compras de
 * cartão e só 1.000 chegavam).
 *
 * Regras de uso:
 * - Use sempre que a tela/função SOMA, CONTA ou AGRUPA linhas de tabela que
 *   cresce com o uso (contas_pagar, contas_receber, transactions, logs).
 * - Filtre pela janela que você precisa (mês, fatura, período) ANTES de paginar.
 * - A consulta precisa de ordem estável (ex.: `.order('id')`) para as páginas
 *   não se sobreporem.
 * - `makeQuery` devolve a consulta SEM `.range()`/`.limit()`; o helper pagina.
 *
 * Espelho byte-a-byte em `supabase/functions/_shared/fetchAllRows.ts`.
 */
export const SERVER_MAX_ROWS = 1000;

export async function fetchAllRows<T = any>(
  makeQuery: () => any,
  opts: { maxRows?: number } = {},
): Promise<{ data: T[]; error: any | null }> {
  const maxRows = opts.maxRows ?? 100_000;
  const out: T[] = [];
  for (let from = 0; from < maxRows; from += SERVER_MAX_ROWS) {
    const to = Math.min(from + SERVER_MAX_ROWS, maxRows) - 1;
    const { data, error } = await makeQuery().range(from, to);
    if (error) return { data: out, error };
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < to - from + 1) break;
  }
  return { data: out, error: null };
}
