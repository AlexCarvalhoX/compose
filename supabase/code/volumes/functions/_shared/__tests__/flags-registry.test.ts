/**
 * Guard de governança de flags.
 *
 * Quebra o build quando:
 *  1. alguém lê `Deno.env.get('AXIA_*')` fora do registry;
 *  2. uma flag `rollout` não tem `expiresAt` ou já venceu (decisão pendente);
 *  3. uma flag tem `dbKey` mas nenhum leitor declarado (órfã de painel);
 *  4. o painel admin toggla uma `dbKey` que não existe no registry.
 */
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { FLAG_REGISTRY, type FlagSpec } from '../flags/registry.ts'

const ROOT = new URL('../../', import.meta.url).pathname
const REGISTRY_PATH = 'supabase/functions/_shared/flags/registry.ts'

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  for await (const entry of Deno.readDir(dir)) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      await walk(path, out)
    } else if (entry.name.endsWith('.ts')) {
      out.push(path)
    }
  }
  return out
}

Deno.test('flags: ninguém lê env AXIA_ fora do registry', async () => {
  const files = await walk(ROOT)
  const offenders: string[] = []
  for (const file of files) {
    if (file.includes('/flags/registry.ts')) continue
    if (file.includes('/__tests__/')) continue
    const src = await Deno.readTextFile(file)
    if (/Deno\.env\.get\(\s*['"`]AXIA_/.test(src)) {
      offenders.push(file.replace(ROOT, ''))
    }
  }
  assertEquals(
    offenders,
    [],
    `Leitura direta de env AXIA_ fora de ${REGISTRY_PATH}: ${offenders.join(', ')}. ` +
      `Declare a flag no registry e use readFlag().`,
  )
})

Deno.test('flags: rollout tem prazo e não está vencido', () => {
  const today = new Date().toISOString().slice(0, 10)
  const problems: string[] = []
  for (const [name, spec] of Object.entries(FLAG_REGISTRY as Record<string, FlagSpec>)) {
    if (spec.kind !== 'rollout') continue
    if (!spec.expiresAt) {
      problems.push(`${name}: rollout sem expiresAt`)
      continue
    }
    if (spec.expiresAt < today) {
      problems.push(
        `${name}: rollout venceu em ${spec.expiresAt} — promova a comportamento fixo ou remova`,
      )
    }
  }
  assertEquals(problems, [], problems.join(' | '))
})

Deno.test('flags: toda flag tem dono e leitor declarado', () => {
  const problems: string[] = []
  for (const [name, spec] of Object.entries(FLAG_REGISTRY as Record<string, FlagSpec>)) {
    if (!spec.owner) problems.push(`${name}: sem owner`)
    if (!spec.readers || spec.readers.length === 0) problems.push(`${name}: sem readers`)
    if (!spec.description) problems.push(`${name}: sem description`)
    assert(spec.env.startsWith('AXIA_'), `${name}: env deve começar com AXIA_`)
  }
  assertEquals(problems, [], problems.join(' | '))
})

Deno.test('flags: painel admin só toggla dbKey existente no registry', async () => {
  const panel = await Deno.readTextFile(
    `${ROOT}../../src/components/admin/KillSwitchPanel.tsx`,
  )
  const known = new Set(
    Object.values(FLAG_REGISTRY as Record<string, FlagSpec>)
      .map((f) => f.dbKey)
      .filter(Boolean) as string[],
  )
  const declared = [...panel.matchAll(/^\s*key:\s*['"]([a-z0-9_.]+)['"]/gm)].map((m) => m[1])
  const orphans = declared.filter((k) => !known.has(k))
  assertEquals(
    orphans,
    [],
    `Painel toggla flag sem leitor no código: ${orphans.join(', ')}. ` +
      `Adicione no registry (com dbKey) ou remova do painel.`,
  )
  assert(declared.length > 0, 'Painel não declarou nenhuma flag — regex de parsing quebrou?')
})
