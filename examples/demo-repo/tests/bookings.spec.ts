import { test, expect } from '@playwright/test'

const BASE_URL = process.env.API_BASE_URL ?? 'https://api.demo.example.com/v1'
const TOKEN = process.env.API_TOKEN ?? 'demo-bearer-token'

const authHeaders = { Authorization: `Bearer ${TOKEN}` }

const sampleBooking = {
  resourceId: '550e8400-e29b-41d4-a716-446655440000',
  checkInDate: '2026-06-15',
  nights: 3,
  guestCount: 2,
  currency: 'EUR',
}

test.describe('Public & user endpoints', () => {
  test('GET /health returns 200 without authentication', async ({ request }) => {
    const response = await request.get(`${BASE_URL}/health`)
    expect(response.status()).toBe(200)
  })

  test('POST /auth/login issues an access token for valid credentials', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/auth/login`, {
      data: { email: 'guest@example.com', password: 'correct-horse-battery' },
    })
    expect(response.status()).toBe(200)
    const body = await response.json()
    expect(body.accessToken).toBeDefined()
  })

  test('POST /auth/login returns 422 for malformed email', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/auth/login`, {
      data: { email: 'not-an-email', password: 'short' },
    })
    expect(response.status()).toBe(422)
  })

  test('GET /users/me returns the signed-in profile', async ({ request }) => {
    const response = await request.get(`${BASE_URL}/users/me`, { headers: authHeaders })
    expect(response.status()).toBe(200)
    const body = await response.json()
    expect(body.id).toBeDefined()
    expect(body.email).toContain('@')
  })

  test('GET /users/me returns 401 without a token', async ({ request }) => {
    const response = await request.get(`${BASE_URL}/users/me`)
    expect(response.status()).toBe(401)
  })
})

test.describe('Bookings API', () => {
  test('GET /bookings lists bookings for the signed-in user', async ({ request }) => {
    const response = await request.get(`${BASE_URL}/bookings`, { headers: authHeaders })
    expect(response.status()).toBe(200)
    const body = await response.json()
    expect(Array.isArray(body)).toBe(true)
  })

  test('GET /bookings returns 401 without authentication', async ({ request }) => {
    const response = await request.get(`${BASE_URL}/bookings`)
    expect(response.status()).toBe(401)
  })

  test('POST /bookings creates a booking', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/bookings`, {
      headers: authHeaders,
      data: sampleBooking,
    })
    expect(response.status()).toBe(201)
  })

  test('POST /bookings returns 401 without authentication', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/bookings`, {
      data: sampleBooking,
    })
    expect(response.status()).toBe(401)
  })

  test('GET /bookings/:id returns booking details for the owner', async ({ request }) => {
    const bookingId = '11111111-1111-4111-8111-111111111111'
    const response = await request.get(`${BASE_URL}/bookings/${bookingId}`, {
      headers: authHeaders,
    })
    expect(response.status()).toBe(200)
    const body = await response.json()
    expect(body.id).toBe(bookingId)
  })

  test('GET /bookings/:id returns 401 without authentication', async ({ request }) => {
    const response = await request.get(`${BASE_URL}/bookings/11111111-1111-4111-8111-111111111111`)
    expect(response.status()).toBe(401)
  })

  test('DELETE /bookings/:id cancels a booking', async ({ request }) => {
    const bookingId = '11111111-1111-4111-8111-111111111111'
    const response = await request.delete(`${BASE_URL}/bookings/${bookingId}`, {
      headers: authHeaders,
    })
    expect(response.status()).toBe(204)
  })
})
