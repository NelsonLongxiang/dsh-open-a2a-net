/** What the Executor and its workers report about the Assignments that run tickets. */
import { key } from "./ids.js";
import { UserError } from "./errors.js";
import { latestAssignment, liveTicket, runningAssignment } from "./model.js";
import { EnginePart } from "./part.js";
import { automatic } from "./tickets.js";
const RECOVERY_NOTE = 'The host restarted during this ticket. Inspect the current worktree, git history and GitHub state before continuing. Do not repeat an already completed external operation. Finish the original assignment and report its status.';
/**
 * Assignments records what the Executor and its workers report about the Assignments that run tickets: one started, Inputs
 * reached it or failed to, its worker's Session took Inputs into a step, a turn of its worker ended, a host restart
 * interrupted it, and a worker's report with its question for a person. It depends on
 * Tickets to restart or end a ticket and on Replies to withdraw a question a report replaced; the Engine routes the
 * Executor's lifecycle callbacks and its workers' reports here.
 */
export class Assignments extends EnginePart {
    tickets;
    replies;
    constructor(options, tickets, replies) {
        super(options);
        this.tickets = tickets;
        this.replies = replies;
    }
    /** Marks a non-ended assignment running, queues delivery of waiting undelivered inputs on an open ticket, and emits `assignment.started`. */
    started(ticketId, assignmentId) {
        const ticket = this.require(ticketId);
        const assignment = ticket.assignments.find(item => item.id === assignmentId);
        if (!assignment || assignment.state === 'ended')
            return;
        assignment.state = 'running';
        assignment.startedAt ??= this.now();
        ticket.updatedAt = this.now();
        this.repo.tickets.save(ticket);
        if (liveTicket(ticket) && ticket.undelivered.length)
            this.options.executor.deliver(ticket, assignment);
        this.emit('assignment.started', { ticketId, assignmentId });
    }
    /**
     * Marks `inputIds` delivered on the ticket's running assignment and clears any prior `delivery` failure; ignored if no
     * longer running. Its worker reads each once its Session takes it into a step (see `read`).
     */
    delivered(ticketId, assignmentId, inputIds) {
        const ticket = this.running(ticketId, assignmentId);
        if (!ticket)
            return;
        ticket.undelivered = ticket.undelivered.filter(id => !inputIds.includes(id));
        ticket.updatedAt = this.now();
        runningAssignment(ticket).deliveredAt = ticket.updatedAt;
        for (const input of ticket.inputs) {
            if (input.kind === 'trigger' && inputIds.includes(input.id)) {
                input.readAt ??= null;
                input.deliveredTo = assignmentId;
            }
        }
        delete ticket.delivery;
        this.repo.tickets.save(ticket);
    }
    /** Records when the worker's Session of an open ticket took `inputIds` into a step, from which its model reads them. */
    read(ticketId, inputIds) {
        const ticket = this.require(ticketId);
        if (!liveTicket(ticket))
            return;
        for (const input of ticket.inputs)
            if (input.kind === 'trigger' && inputIds.includes(input.id))
                input.readAt ||= this.now();
        this.repo.tickets.save(ticket);
    }
    turnEnded(ticketId, assignmentId) {
        const ticket = this.running(ticketId, assignmentId);
        if (!ticket)
            return;
        runningAssignment(ticket).idleAt = this.now();
        this.repo.tickets.save(ticket);
    }
    deliveryFailed(ticketId, assignmentId, error) {
        const ticket = this.running(ticketId, assignmentId);
        if (!ticket)
            return;
        ticket.delivery = { error: error.slice(0, 300), at: this.now() };
        this.repo.tickets.save(ticket);
    }
    /**
     * Handles a running assignment interrupted by a host restart: restarts it with a recovery note unless its latest report is
     * `waiting`, `ready`, `blocked`, or `failed` and no input was delivered after that report, in which case it keeps its
     * session and flushes any waiting undelivered inputs.
     */
    interrupted(ticketId, assignmentId) {
        const ticket = this.running(ticketId, assignmentId);
        const running = ticket && runningAssignment(ticket);
        if (!ticket || !running)
            return;
        const report = running.report;
        const busy = !!running.deliveredAt && !!report && running.deliveredAt >= report.at;
        const settled = !!report && ['waiting', 'ready', 'blocked', 'failed'].includes(report.state) && !busy;
        if (!settled)
            this.tickets.restart(ticket, running, 'hostRestarted', RECOVERY_NOTE);
        else if (ticket.undelivered.length)
            this.options.executor.deliver(ticket, running);
    }
    /**
     * Records a worker status report on an open ticket's current assignment, updating `attention`, `answers`, held automated
     * inputs, and ending the ticket when `dropped` or when `ready` and not waiting on followed threads (`followsDone`).
     * @throws UserError for an unknown or ended ticket, an ended assignment, a question combined with a ready result or answer,
     * or a question/answer referencing a non-human or unreached trigger.
     */
    report(ticketId, report) {
        const ticket = this.require(ticketId);
        if (!liveTicket(ticket))
            throw new UserError('ticketEnded');
        if (report.question && (report.state === 'ready' || report.answers))
            throw new UserError('questionWithResult');
        if (report.askedBy && !report.question)
            throw new UserError('askerWithoutQuestion');
        const person = (id, channel) => {
            const trigger = this.repo.triggers.get(id);
            return !!trigger?.human && (!channel || !!trigger.channel) && this.reaches(ticket, trigger, false);
        };
        if (report.askedBy && !person(report.askedBy, true))
            throw new UserError('notAsker');
        if (report.answers && !person(report.answers, false))
            throw new UserError('notAnswerable');
        const assignment = runningAssignment(ticket) ?? latestAssignment(ticket);
        if (!assignment)
            throw new UserError('unknownAssignment');
        if (assignment.state === 'ended')
            throw new UserError('assignmentEnded');
        const at = this.now();
        const previous = ticket.attention;
        const ask = (question) => ({ id: key('attention', ticketId, question, at), question, ...(report.askedBy ? { triggerId: report.askedBy } : {}) });
        const asked = report.question && report.question !== previous?.question ? ask(report.question) : previous;
        const attention = report.question === null || report.state === 'ready' ? undefined : asked;
        if (attention)
            ticket.attention = attention;
        else
            delete ticket.attention;
        // A replaced or cleared attention question withdraws any pending unsent reply for the previous question from the outbox.
        if (previous && previous.id !== attention?.id)
            this.replies.withdrawAttention(previous.id);
        assignment.report = { state: report.state, summary: report.summary, at };
        ticket.updatedAt = at;
        if (report.answers && !ticket.answers?.includes(report.answers))
            ticket.answers = [...ticket.answers ?? [], report.answers];
        if (report.answers)
            this.takeUp(ticketId, report.answers);
        if (report.state === 'blocked' || report.state === 'failed')
            ticket.undelivered = ticket.undelivered.filter(id => !automatic(ticket.inputs.find(input => input.id === id)));
        this.repo.tickets.save(ticket);
        // A ticket that follows Threads ends with them: a ready report ends it only once followsDone holds, with that outcome.
        const ready = !ticket.follows?.length ? 'completed' : this.tickets.followsDone(ticket)?.outcome;
        // A dropped report after a close the ticket deferred ends it as the close did, which its final notice tells.
        const outcome = report.state === 'dropped' ? this.tickets.followsDone(ticket)?.outcome ?? 'dropped' : report.state === 'ready' ? ready : undefined;
        if (outcome)
            this.tickets.end(ticketId, 'executor', outcome, at);
        return this.require(ticketId);
    }
    /** The ticket, while it is open and `assignmentId` runs it. */
    running(ticketId, assignmentId) {
        const ticket = this.require(ticketId);
        return liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined;
    }
}
