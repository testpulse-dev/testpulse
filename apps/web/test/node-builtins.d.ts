// Minimal ambient declarations for offline Node built-in test runner used by apps/web/test/*.ts.
// Replace with @types/node in apps/web/package.json once pnpm-lock.yaml can be updated.
declare module 'node:test' {
  function test(name: string, fn: () => void | Promise<void>): void
  export default test
}

declare module 'node:assert/strict' {
  const assert: {
    equal<T>(actual: T, expected: T, message?: string): void
    deepEqual<T>(actual: T, expected: T, message?: string): void
    match(value: string, regexp: RegExp, message?: string): void
    ok(value: unknown, message?: string): asserts value
    rejects(block: (() => Promise<unknown>) | Promise<unknown>, error?: RegExp | ((err: unknown) => boolean), message?: string): Promise<void>
    throws(block: () => unknown, error?: RegExp | ((err: unknown) => boolean), message?: string): void
  }
  export default assert
}
