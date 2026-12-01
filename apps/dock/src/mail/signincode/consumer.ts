import { chat } from "../../ai/index.ts";
import { getMailbox } from "../../identity/index.ts";
import { log } from "../../platform/index.ts";
import { newNonce } from "../autolabel/prompt.ts";
import { mailboxStub } from "../delivery.ts";
import { buildSigninMessages, parseSigninAnswer, SIGNIN_ANSWER_TOKENS, signinOutputSchema } from "./prompt.ts";

/**
 * One message for the sign-in code model. Ids only: the consumer reads the message from its mailbox. It
 * goes on the queue of auto labels, so `kind` tells the two jobs apart. Version 1.
 */
export interface SigninCodeJob {
	v: 1;
	kind: "signin_code";
	mailboxId: string;
	messageId: string;
}

export function isSigninCodeJob(body: unknown): body is SigninCodeJob {
	const job = body as Partial<SigninCodeJob> | null;
	return (
		typeof job === "object" &&
		job !== null &&
		job.v === 1 &&
		job.kind === "signin_code" &&
		typeof job.mailboxId === "string" &&
		typeof job.messageId === "string"
	);
}

function retryDelay(attempts: number): number {
	return Math.min(10 * 2 ** (attempts - 1), 120);
}

/**
 * Handles one sign-in code job. It reads the candidates from the mailbox, asks the model which one is the
 * code, and gives the pick back to the mailbox. The mailbox does the work only while the message is in its
 * outbox, so a second delivery of a job does nothing. A job for a mailbox that is not in the directory any
 * more makes no call.
 */
export async function handleSigninCodeJob(message: Message<unknown>, job: SigninCodeJob, env: Env): Promise<void> {
	try {
		const box = mailboxStub(env, job.mailboxId);
		const dropIfGone = async (): Promise<boolean> => {
			if (await getMailbox(env.DIRECTORY, job.mailboxId)) return false;
			log("info", "sign-in code job dropped: the mailbox is gone", { mailboxId: job.mailboxId });
			await box.finishSigninCode(job.messageId);
			message.ack();
			return true;
		};
		if (await dropIfGone()) return;
		const context = await box.signinCodeJob(job.messageId);
		if (!context) {
			message.ack();
			return;
		}
		// The delete of the mailbox, or the setting going off, can come while the mailbox reads the message. Ask
		// both again just before the mail leaves the Worker.
		if (await dropIfGone()) return;
		if (!(await box.signinCodeQueued(job.messageId))) {
			message.ack();
			return;
		}
		const prompt = buildSigninMessages(context, newNonce());
		const result = await chat(env, {
			feature: "mail.signin_code",
			resourceId: job.mailboxId,
			messages: prompt.messages,
			jsonSchema: { name: "signin_code", schema: signinOutputSchema(prompt.keys) },
			maxTokens: SIGNIN_ANSWER_TOKENS,
		});
		if (!result.ok) {
			if (result.retryable) {
				log("warn", "sign-in code call failed; retrying", { reason: result.reason, attempts: message.attempts });
				message.retry({ delaySeconds: retryDelay(message.attempts) });
				return;
			}
			log("info", "sign-in code call skipped", { reason: result.reason });
			await box.finishSigninCode(job.messageId);
			message.ack();
			return;
		}
		const found = await box.applySigninCode(job.messageId, parseSigninAnswer(result.content, prompt.codeOf));
		log("info", "sign-in code examined", { mailboxId: job.mailboxId, found });
		message.ack();
	} catch (error) {
		log("warn", "sign-in code job failed; retrying", {
			attempts: message.attempts,
			error: error instanceof Error ? error.message : String(error),
		});
		message.retry({ delaySeconds: retryDelay(message.attempts) });
	}
}
