# Testpulse Demo — Booking & Invoicing API

Live demonstration repository for [Testpulse](https://github.com/testpulse-dev/testpulse) (`v0.5.0`).

It pairs a realistic OpenAPI 3.0.3 specification (`openapi.yaml`) for a multi-tenant Booking & Invoicing API with a Playwright API test suite (`tests/`) that passes naive CI checks while leaving classic test-quality and authorization gaps:

- **`status-only-success`**: Tests that check only HTTP `200`/`201` without verifying the response payload or persisted state.
- **Missing `403` checks**: Authenticated endpoints that document `403 Forbidden` without testing an under-privileged role.
- **Missing `BOLA / IDOR` checks**: Resource-by-ID endpoints (`/bookings/{bookingId}`, `/invoices/{invoiceId}`, `/invoices/{invoiceId}/pay`) with no cross-user access test.
- **Missing `400 / 422` validation checks**: Constrained request bodies without negative boundary/enum tests.

## Try locally

```bash
npx testpulse ./tests
npx testpulse security-coverage ./tests --openapi ./openapi.yaml
npx testpulse security-coverage ./tests --openapi ./openapi.yaml --scaffold playwright
```

## CI Showcase

See [`.github/workflows/testpulse.yml`](.github/workflows/testpulse.yml). On pull requests, Testpulse:

1. Scores the Playwright test files in `./tests`.
2. Diffs `./openapi.yaml` against `origin/main` (`changed-since: origin/main`).
3. Posts (and updates in place) a PR summary comment with the `ENDPOINT | AUTH | 401 | 403 | BOLA | INPUT` security matrix.
4. Uploads SARIF results so gaps and quality warnings appear inline on the PR and in the repository's **Security -> Code scanning** tab.
