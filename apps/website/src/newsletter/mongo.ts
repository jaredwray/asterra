// The copy of the newsletter list in MongoDB. D1 stays the store of the double opt-in, the limits and the claims.
// Each change of a row in D1 also goes to one MongoDB collection, so the list is also in MongoDB.
import { MongoClient, type MongoClientOptions } from "mongodb";

/** One subscriber, as the MongoDB collection keeps it. `_id` is the id of the D1 row. */
export type SubscriberDoc = {
	_id: string;
	email: string;
	status: "pending" | "confirmed";
	created_at: Date;
	confirmed_at: Date | null;
};

/** The changes that the handlers send to the copy of the list. Each change is idempotent, so a retry is safe. */
export type SubscriberMirror = {
	/** Writes the full row. A second write of the same row changes nothing. */
	put(doc: SubscriberDoc): Promise<void>;
	/** Deletes the rows. An id that is not there is not an error. */
	remove(ids: readonly string[]): Promise<void>;
	/** Closes the connection, if the request opened one. */
	close(): Promise<void>;
};

/** The database and the collection of the copy. */
export const MONGODB_DATABASE = "asterra-website";
export const MONGODB_COLLECTION = "newsletter_subscribers";

/**
 * One connection, and short timeouts, so a MongoDB that does not answer gives a 503 in seconds. Each field is
 * optional, but TypeScript 7 reads the node socket options of the driver types as required, so the object is cast.
 */
const CLIENT_OPTIONS: Partial<MongoClientOptions> = {
	maxPoolSize: 1,
	serverSelectionTimeoutMS: 5000,
	connectTimeoutMS: 5000,
	// A server that accepts the connection and then stops answering also gives a 503 in seconds.
	socketTimeoutMS: 5000,
	appName: "asterra-website",
};

/**
 * A copy of the list in MongoDB, with the official driver. A Worker cannot keep a socket from one request to the
 * next, so each request opens one connection when it needs it, and closes it at the end.
 */
export function mongoMirror(uri: string): SubscriberMirror {
	let client: MongoClient | undefined;
	// The driver connects at the first operation, so a request that changes nothing opens no connection.
	const subscribers = () => {
		client ??= new MongoClient(uri, CLIENT_OPTIONS as MongoClientOptions);
		return client.db(MONGODB_DATABASE).collection<SubscriberDoc>(MONGODB_COLLECTION);
	};
	return {
		async put(doc) {
			const { _id, ...fields } = doc;
			await subscribers().replaceOne({ _id }, fields, { upsert: true });
		},
		async remove(ids) {
			if (ids.length === 0) return;
			await subscribers().deleteMany({ _id: { $in: [...ids] } });
		},
		async close() {
			const open = client;
			client = undefined;
			await open?.close();
		},
	};
}
