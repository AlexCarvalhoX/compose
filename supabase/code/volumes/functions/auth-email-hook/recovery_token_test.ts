import { assertStringIncludes } from 'https://deno.land/std@0.208.0/assert/mod.ts'
import { assertEquals } from 'https://deno.land/std@0.208.0/assert/mod.ts'
import * as React from 'npm:react@18.3.1'
import { renderAsync } from 'npm:@react-email/components@0.0.22'
import { RecoveryEmail } from '../_shared/email-templates/recovery.tsx'

const confirmationUrl = 'https://app-axia.com.br/reset-password'

async function render(token: string) {
  return await renderAsync(
    React.createElement(RecoveryEmail, {
      siteName: 'Axia Gestão Financeira Inteligente',
      confirmationUrl,
      token,
    })
  )
}

// O tamanho do código é do emissor: já chegou com 7 dígitos em produção.
// O e-mail nunca pode prometer um tamanho fixo nem cortar o token.
Deno.test('recovery email renders the whole token, whatever its length', async () => {
  for (const token of ['729184', '9802180', '48210937']) {
    const html = await render(token)
    assertStringIncludes(html, token)
    assertStringIncludes(html, confirmationUrl)
    assertEquals(html.includes('6 dígitos'), false)
  }
})
