export const REWIND_PIN_ENTRY: "pi-undo-pin";

export type RewindLanding = "before" | "at";

export interface RewindEntryLike {
	type?: string;
	id?: string;
	parentId?: string | null;
	message?: { role?: string; content?: unknown };
	content?: unknown;
}

export type RewindResult =
	| {
			ok: true;
			entryId: string;
			leafId: string | null;
			text: string | null;
			unchanged: boolean;
			pin: boolean;
	  }
	| { ok: false; error: { code: string; message: string } };

export function landingOfEntry(entry: unknown): RewindLanding;
export function expectedLeafFor(entry: unknown): string | null;
export function entryTextFor(entry: unknown): string | null;
export function executeRewind(input: { ctx: unknown; entryId: string; pi?: unknown }): Promise<RewindResult>;
