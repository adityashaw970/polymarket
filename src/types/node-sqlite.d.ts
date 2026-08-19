// Minimal ambient declaration for Node's built-in SQLite.
//
// The repo pins @types/node ^20, which predates `node:sqlite` (added upstream in
// @types/node 22.5). The runtime is Node 24.18 where the module is available
// without a flag — verified via `require('node:sqlite')`.
//
// DELETE THIS FILE once @types/node is bumped to >= 22.5, otherwise TypeScript
// will report a duplicate module declaration.

declare module 'node:sqlite' {
  interface StatementResultingChanges {
    changes: number | bigint
    lastInsertRowid: number | bigint
  }

  export class StatementSync {
    all(...params: unknown[]): Record<string, unknown>[]
    get(...params: unknown[]): Record<string, unknown> | undefined
    run(...params: unknown[]): StatementResultingChanges
    setReadBigInts(enabled: boolean): void
  }

  export class DatabaseSync {
    constructor(path: string, options?: { open?: boolean; readOnly?: boolean })
    close(): void
    exec(sql: string): void
    prepare(sql: string): StatementSync
    readonly isOpen: boolean
  }
}
