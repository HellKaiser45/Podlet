/**
 * Discovery of an MCP server's non-tool surfaces: concrete resources, resource
 * templates and prompts.
 *
 * Nothing here is transport-specific: a stdio child process and a remote server
 * advertise the same capabilities through `initialize` and answer the same
 * JSON-RPC methods (`resources/list`, `resources/templates/list`,
 * `prompts/list`), so both go through this one path.
 *
 * Two rules shape the code below:
 *  - Only what the server advertises is asked for. A tools-only server costs
 *    ZERO extra RPCs — the calls are gated on `getServerCapabilities()`, not on
 *    an attempt that fails.
 *  - Nothing here may fail a connect. Each slice is guarded on its own: a 500,
 *    a method-not-found, a timeout or a broken page leaves that one slice empty
 *    and the server keeps its tools.
 */

/** One resource as the instance carries it. The SDK's `_meta`, `icons`, `annotations`, `title` and `size` are dropped. */
export type McpResource = { uri: string; name: string; description?: string; mimeType?: string }

/** One resource template (`uriTemplate` holds the RFC 6570 pattern) as the instance carries it. */
export type McpResourceTemplate = { uriTemplate: string; name: string; description?: string; mimeType?: string }

/** One argument a prompt accepts. */
export type McpPromptArgument = { name: string; description?: string; required?: boolean }

/** One prompt as the instance carries it. */
export type McpPrompt = { name: string; description?: string; arguments?: McpPromptArgument[] }

/** What one connect discovers. Always all three keys; a missing surface is an empty array. */
export type DiscoveredResources = {
  resources: McpResource[]
  resourceTemplates: McpResourceTemplate[]
  prompts: McpPrompt[]
}

/**
 * The SDK's listed item, including the fields we deliberately drop. They are
 * named here so `pick*` below has to be explicit about not copying them.
 */
type ListedResource = McpResource & {
  size?: number
  title?: string
  annotations?: unknown
  icons?: unknown
  _meta?: unknown
}

type ListedResourceTemplate = McpResourceTemplate & {
  title?: string
  annotations?: unknown
  icons?: unknown
  _meta?: unknown
}

type ListedPrompt = {
  name: string
  description?: string
  arguments?: McpPromptArgument[]
  title?: string
  icons?: unknown
  _meta?: unknown
}

/** One page of a list result: the items plus the cursor for the next page, when the server has one. */
type Page<Item> = { items: Item[]; nextCursor?: string }

/**
 * The slice of a connected `Client` the discovery path needs. A real `Client`
 * satisfies it (`client.ts` passes one, so tsc checks that), and a fake object
 * satisfies it in a test.
 *
 * `getServerCapabilities` is optional: an absent answer reads as "the server
 * advertised nothing", which asks for nothing.
 */
export type ResourceDiscoveryClient = {
  getServerCapabilities?: () => AdvertisedCapabilities | undefined
  listResources: (params?: { cursor?: string }) => Promise<{
    resources: ListedResource[]
    nextCursor?: string
  }>
  listResourceTemplates: (params?: { cursor?: string }) => Promise<{
    resourceTemplates: ListedResourceTemplate[]
    nextCursor?: string
  }>
  listPrompts: (params?: { cursor?: string }) => Promise<{
    prompts: ListedPrompt[]
    nextCursor?: string
  }>
}

/** The only capability fields this module reads: whether the surface exists at all. */
type AdvertisedCapabilities = {
  resources?: unknown
  prompts?: unknown
}

/**
 * How many pages a single list call may walk. A server that keeps handing out
 * a `nextCursor` would otherwise loop forever during a connect; the walk stops
 * here and keeps what it collected.
 */
export const MAX_LIST_PAGES = 10

/** Keeps the four plain fields; every opaque SDK field (`_meta`, `icons`, `annotations`, `title`, `size`) is dropped. */
function pickResource(listed: ListedResource): McpResource {
  const resource: McpResource = { uri: listed.uri, name: listed.name }
  if (listed.description !== undefined) resource.description = listed.description
  if (listed.mimeType !== undefined) resource.mimeType = listed.mimeType
  return resource
}

function pickResourceTemplate(listed: ListedResourceTemplate): McpResourceTemplate {
  const template: McpResourceTemplate = { uriTemplate: listed.uriTemplate, name: listed.name }
  if (listed.description !== undefined) template.description = listed.description
  if (listed.mimeType !== undefined) template.mimeType = listed.mimeType
  return template
}

function pickPromptArgument(listed: McpPromptArgument): McpPromptArgument {
  const argument: McpPromptArgument = { name: listed.name }
  if (listed.description !== undefined) argument.description = listed.description
  if (listed.required !== undefined) argument.required = listed.required
  return argument
}

function pickPrompt(listed: ListedPrompt): McpPrompt {
  const prompt: McpPrompt = { name: listed.name }
  if (listed.description !== undefined) prompt.description = listed.description
  if (listed.arguments !== undefined) prompt.arguments = listed.arguments.map(pickPromptArgument)
  return prompt
}

/**
 * Walks a paginated list method, following `nextCursor` until the server stops
 * returning one, capped at MAX_LIST_PAGES. A failure on any page propagates to
 * the caller's guard, which drops the whole slice: half a list silently
 * presented as the whole one would be worse than none.
 */
async function listAllPages<Item>(
  fetchPage: (cursor: string | undefined) => Promise<Page<Item>>,
): Promise<Item[]> {
  const items: Item[] = []
  let cursor: string | undefined
  for (let page = 1; page <= MAX_LIST_PAGES; page++) {
    const result = await fetchPage(cursor)
    items.push(...result.items)
    if (!result.nextCursor) return items
    cursor = result.nextCursor
  }
  return items
}

/**
 * What a failed slice is allowed to say about itself: the error's class and its
 * numeric code (a `StreamableHTTPError`'s status), never its message — a
 * server-supplied message can echo resource content or a host path, and none of
 * it belongs in a log line.
 */
function errorKind(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'number' ? `${err.name}(${code})` : err.name
  }
  return typeof err
}

/**
 * Runs one slice's discovery and swallows every failure, so an optional surface
 * the server advertises but cannot answer (500, method-not-found, timeout, a
 * broken page) never fails the connect: the slice simply stays empty. Nothing
 * is rethrown and no server-supplied text is logged.
 */
async function guardedSlice<Item>(slice: string, run: () => Promise<Item[]>): Promise<Item[]> {
  try {
    return await run()
  } catch (err) {
    console.warn(
      `[mcp] the server advertises ${slice} but listing it failed (${errorKind(err)}); continuing with none`,
    )
    return []
  }
}

/**
 * Reads the server's advertised capabilities and lists only the surfaces it
 * actually has: `resources/list` and `resources/templates/list` when
 * `capabilities.resources` exists, `prompts/list` when `capabilities.prompts`
 * exists. A tools-only server therefore issues no extra request at all.
 *
 * Each slice is fetched and guarded independently, so one failing surface cannot
 * empty another. The result always carries all three keys; the SDK's opaque
 * fields never survive into it.
 */
export async function fetchResourcesAndPrompts(
  client: ResourceDiscoveryClient,
): Promise<DiscoveredResources> {
  const capabilities = client.getServerCapabilities?.()
  const advertisesResources = capabilities?.resources != null
  const advertisesPrompts = capabilities?.prompts != null

  // Templates ride on the `resources` capability, but a server that advertises
  // it without implementing `resources/templates/list` answers method-not-found:
  // the guard below turns that into an empty template list, not an error.
  const resources = advertisesResources
    ? await guardedSlice('resources', () =>
        listAllPages(async (cursor) => {
          const page = await client.listResources({ cursor })
          return { items: page.resources.map(pickResource), nextCursor: page.nextCursor }
        }),
      )
    : []

  const resourceTemplates = advertisesResources
    ? await guardedSlice('resource templates', () =>
        listAllPages(async (cursor) => {
          const page = await client.listResourceTemplates({ cursor })
          return {
            items: page.resourceTemplates.map(pickResourceTemplate),
            nextCursor: page.nextCursor,
          }
        }),
      )
    : []

  const prompts = advertisesPrompts
    ? await guardedSlice('prompts', () =>
        listAllPages(async (cursor) => {
          const page = await client.listPrompts({ cursor })
          return { items: page.prompts.map(pickPrompt), nextCursor: page.nextCursor }
        }),
      )
    : []

  return { resources, resourceTemplates, prompts }
}
