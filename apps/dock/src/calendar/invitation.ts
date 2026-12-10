// What became of the invitation of an event, for a module that links an event and must show if the invitation
// went out (the assignments of threads). It reads the calendar object of the organizer. The answer has no title
// and no names, so it needs no read access to that calendar.

export interface InvitationState {
	exists: boolean;
	/** The principal who added the event. */
	createdBy: string | null;
	/** UTC ms. */
	start: number | null;
	end: number | null;
	internalAttendees: number;
	externalInvited: number;
	/** The attendees by mail whose invitation left the outbox. */
	externalSent: number;
}

/** The state of the invitation of an event of the calendar of `calendarId`. */
export async function invitationStateOf(
	env: Pick<Env, "CALENDAR">,
	calendarId: string,
	eventId: string,
): Promise<InvitationState> {
	return env.CALENDAR.get(env.CALENDAR.idFromName(calendarId)).invitationState(eventId);
}
