import type { createServer } from './server'

// The App type is derived from createServer's signature alone. Importing this
// module must have no side effects: calling createServer binds a port and needs
// a live AppContainer, so the type is read from the factory, never from a call.
export type App = Awaited<ReturnType<typeof createServer>>
