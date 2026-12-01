/** A stop that the operator can act on. The CLI shows the message without a stack and exits with 1. */
export class Refusal extends Error {
	override name = "Refusal";
}

/**
 * `wrangler deploy` exited with an error. wrangler makes the new version live before it attaches the custom
 * domains, so the new version can serve the Worker after this error.
 */
export class DeployFailure extends Refusal {
	override name = "DeployFailure";
}
