/** Host MCP declarations belong to one assistant, never to the team's member MCP connections. */
export function assistantMcpServersOf(teams, session) {
    const declarations = teams?.ofSession(session)?.settings.assistantMcpServers;
    return declarations !== undefined && Object.hasOwn(declarations, session) ? declarations[session] : [];
}
