/** A stop that the operator can act on. The CLI shows the message without a stack and exits with 1. */
export class Refusal extends Error {
	override name = "Refusal";
}

/** The instance refused a call with a 4xx status. `code` is the error code of the answer, for example `not_found`. */
export class ApiRefusal extends Refusal {
	override name = "ApiRefusal";
	readonly status: number;
	readonly code: string | undefined;

	constructor(message: string, status: number, code: string | undefined) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

/**
 * `wrangler deploy` exited with an error. wrangler makes the new version live before it attaches the custom
 * domains, so the new version can serve the Worker after this error.
 */
export class DeployFailure extends Refusal {
	override name = "DeployFailure";
}
