import { JsonRepositories } from './store.ts';
import { DecisionBook } from './decisions.ts';
/**
 * The team page's 搜索 (upstream's search): a person looks for a request, a thread, a ticket, or a decision card by
 * words, an id, a link or a #number. This team's records only (the page names the team it is showing).
 * @param query - what the person typed, already trimmed.
 * @param decisions - optional decision book so team search also finds decision cards and supersede lineage (#1125).
 * @returns the matching items, newest activity first, at most 30.
 */
export declare function searchTeam(store: JsonRepositories, query: string, decisions?: DecisionBook): Record<string, unknown>;
