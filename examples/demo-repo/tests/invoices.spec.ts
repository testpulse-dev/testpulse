import { test, expect } from '@playwright/test'

const BASE_URL = process.env.API_BASE_URL ?? 'https://api.demo.example.com/v1'
const TOKEN = process.env.API_TOKEN ?? 'demo-bearer-token'

const authHeaders = { Authorization: `Bearer ${TOKEN}` }

test.describe('Invoices API', () => {
  test('GET /invoices/:id returns invoice summary for the owner', async ({ request }) => {
    const invoiceId = '22222222-2222-4222-8222-222222222222'
    const response = await request.get(`${BASE_URL}/invoices/${invoiceId}`, {
      headers: authHeaders,
    })
    expect(response.status()).toBe(200)
    const body = await response.json()
    expect(body.id).toBe(invoiceId)
    expect(body.currency).toBe('EUR')
  })

  test('GET /invoices/:id returns 401 without authentication', async ({ request }) => {
    const response = await request.get(`${BASE_URL}/invoices/22222222-2222-4222-8222-222222222222`)
    expect(response.status()).toBe(401)
  })

  test('POST /invoices/:id/pay marks the invoice as paid', async ({ request }) => {
    const invoiceId = '22222222-2222-4222-8222-222222222222'
    const response = await request.post(`${BASE_URL}/invoices/${invoiceId}/pay`, {
      headers: authHeaders,
      data: {
        paymentMethodId: 'pm_card_demo',
        amountCents: 15000,
        currency: 'EUR',
      },
    })
    expect(response.status()).toBe(200)
  })
})
