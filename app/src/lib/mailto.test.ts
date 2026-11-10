import { describe, expect, it } from 'vitest'
import { mailtoLink } from './mailto'

describe('mailtoLink', () => {
  it('prefills subject and body, with CRLF line breaks', () => {
    expect(mailtoLink(' pedidos@frutas.es ', 'Pedido', 'Lista:\n• Tomate: 5 kg')).toBe(
      'mailto:pedidos@frutas.es?subject=Pedido&body=Lista%3A%0D%0A%E2%80%A2%20Tomate%3A%205%20kg',
    )
  })

  it('is empty without an address', () => {
    expect(mailtoLink('  ', 'Pedido', 'x')).toBe('')
  })

  it('drops the body of a very long order instead of a link clients cut', () => {
    const link = mailtoLink('a@b.es', 'Pedido', 'x'.repeat(3000))
    expect(link).toBe('mailto:a@b.es?subject=Pedido')
  })
})
