/**
 * #931 R2a (design docs/design/931-team-assistant-remaining-design.md §2.2): the one list of `a2a-net user` commands and what a
 * team assistant's `a2a_user` tool may ever do with each. Declarations only: no tool reads it yet, and nothing behaves
 * differently for it.
 *
 * Fail-closed: a command that is not listed here is `admin-forbidden`. tests/unit/user-commands-manifest.spec.ts holds this
 * list to the commands cli/a2a.mjs really takes, so a new CLI command fails the build until someone files it here.
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-commands-manifest
 */

/** `admin-forbidden`: never run for an assistant, whatever a team allows. The others are what a team's scope may allow. */
export type UserCommandCategory = 'read' | 'decide' | 'ticket' | 'session' | 'api' | 'admin-forbidden'

export interface UserCommandSpec {
  /** The canonical name, as the tool will take it. */
  readonly command: string
  /** The CLI words after `a2a user`; null for a command only the tool has. */
  readonly cliCommand: string | null
  readonly toolOnly?: true
  readonly summary: string
  readonly category: UserCommandCategory
  /** Whether it can be bound to the caller's own team; one that cannot is never allowed. */
  readonly teamScoped: boolean
}

const cli = (command: string, category: UserCommandCategory, teamScoped: boolean, summary: string): UserCommandSpec => ({ command, cliCommand: command, summary, category, teamScoped })
const forbidden = (command: string, summary: string): UserCommandSpec => cli(command, 'admin-forbidden', false, summary)
const toolOnly = (command: string, summary: string): UserCommandSpec => ({ command, cliCommand: null, toolOnly: true, summary, category: 'read', teamScoped: true })

export const USER_COMMAND_SPECS: readonly UserCommandSpec[] = [
  // The owner's delegates and this machine's credential books.
  forbidden('issue', 'issue an owner delegate into this node\'s store'),
  forbidden('import', 'import an owner delegate token'),
  forbidden('pair', 'pair a device for an owner delegate'),
  forbidden('nodes', 'list the nodes this machine holds delegates for'),
  forbidden('serve', 'run a local proxy that uses the saved delegates'),
  forbidden('report', 'tell a host what the sessions of this machine are doing, a long-running program'),
  forbidden('codex-hook on', 'put the hook by which words reach a turn of Codex into the settings of this machine'),
  forbidden('codex-hook off', 'take that hook out again'),
  forbidden('codex-hook look', 'whether that hook stands there, and whether Codex runs it'),
  forbidden('list', 'list owner delegates'),
  forbidden('delegates audit', 'read the owner delegate audit'),
  forbidden('revoke', 'revoke an owner delegate'),
  // The host process and its packages.
  forbidden('node status', 'host process and package state, across teams'),
  forbidden('node install', 'install a plugin package'),
  forbidden('node rollback', 'roll a package back'),
  forbidden('node restart', 'restart the host'),
  // The team builders.
  forbidden('builder inventory', 'the staffing overview across teams'),
  forbidden('builder list', 'builder seats across teams'),
  forbidden('builder plan', 'one staffing plan'),
  forbidden('builder request', 'ask a builder, with the owner\'s authority'),
  forbidden('builder thread', 'read a builder conversation'),
  forbidden('builder answer', 'answer a builder, with the owner\'s authority'),
  forbidden('builder show', 'read a blueprint'),
  forbidden('builder review', 'review a blueprint, with the owner\'s authority'),
  forbidden('builder withdraw', 'withdraw a blueprint'),
  // The owner's own hand.
  forbidden('window', 'collect rollout evidence across hosts'),
  forbidden('watch', 'a long-running terminal watch'),
  forbidden('canvas label', 'change a team\'s display label'),
  forbidden('score', 'score a delivery as the owner'),
  forbidden('withdraw', 'withdraw a decision card as the owner'),
  forbidden('ticket priority', 'jump or assign a ticket as the owner'),
  forbidden('ticket stop', 'stop a ticket as the owner'),
  forbidden('ticket release-slot', 'release a team\'s held slot'),
  forbidden('ticket supersede', 'mark a ticket superseded'),
  forbidden('ticket unbind-blocked', 'unbind a blocked ticket'),
  forbidden('ticket end-stale-assignment', 'end a stale or dormant running assignment'),
  forbidden('member accept', 'change a member’s work acceptance as the owner'),
  forbidden('session state', 'a seat\'s live status and inbox counts'),
  forbidden('session stop', 'stop a seat\'s session'),
  forbidden('session release arm', 'arm a later message into a seat'),
  forbidden('session release withdraw', 'withdraw an armed message'),
  forbidden('session release list', 'list armed messages'),
  // What a team's scope may allow, each still behind its own gates (§2.2).
  cli('teams', 'read', true, 'the caller\'s own team'),
  cli('state', 'read', true, 'the team\'s tickets'),
  cli('decisions', 'read', true, 'the team\'s waiting cards'),
  cli('decide', 'decide', true, 'decide a card, under the observer decision rules only'),
  cli('request status', 'read', true, 'where a request of this team stands'),
  cli('request', 'ticket', true, 'file work, in the assistant\'s own name'),
  cli('answer', 'ticket', true, 'answer or note a ticket, in the assistant\'s own name'),
  cli('sessions', 'read', true, 'the team\'s seats'),
  cli('session read', 'read', true, 'a teammate\'s transcript, redacted and audited'),
  cli('session prompt', 'session', true, 'steer or queue a message to a teammate, in the assistant\'s own name'),
  cli('api', 'api', true, 'team read routes, and writes the owner listed'),
  toolOnly('help', 'what each command is and whether it is allowed'),
  toolOnly('context', 'a teammate\'s context (the a2a_ticket_read kind context)'),
]
