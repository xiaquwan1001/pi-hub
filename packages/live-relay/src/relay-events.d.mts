export interface IndexTrackerState {
	turnIndex: number;
	messageIndex: number;
	toolBlocks: Array<{ id: string; turnIndex: number; messageIndex: number; blockIndex: number | null }>;
}
export interface IndexTracker {
	state(): IndexTrackerState;
	handle(event: unknown): Record<string, unknown> | null;
}
export interface IndexTrackerOptions {
	turnIndex?: number;
	messageIndex?: number;
}
export interface IndexCounters {
	turnIndex: number;
	messageIndex: number;
}
export function countersFromEntries(entries: unknown): IndexCounters;
export function createIndexTracker(options?: IndexTrackerOptions): IndexTracker;
