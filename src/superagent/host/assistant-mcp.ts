import type { TeamSettings } from './policy.ts'

/** Host MCP declarations belong to one assistant, never to the team's member MCP connections. */
export function assistantMcpServersOf(teams: { ofSession(id: string): { readonly settings: TeamSettings } | undefined } | undefined, session: string): readonly string[] {
  const declarations = teams?.ofSession(session)?.settings.assistantMcpServers
  return declarations !== undefined && Object.hasOwn(declarations, session) ? declarations[session]! : []
}
