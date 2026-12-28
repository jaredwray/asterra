import { SERVICE_NAMES, type Service } from "@asterra/contracts";
import { useEffect } from "react";
import { isOrgAdmin, useSession } from "../features/auth/session.tsx";
import { setPageTitle } from "../lib/pageTitle.ts";
import { Link } from "../lib/router.tsx";
import { useHome } from "../lib/services.ts";
import { adminPath } from "../routes.ts";
import { PageHeader } from "./PageHeader.tsx";

/** The page of a service that an owner or an admin turned off, for example from an old link or a bookmark. */
export function ServiceOff({ service }: { service: Service }) {
	const { whoami } = useSession();
	const home = useHome();
	const name = SERVICE_NAMES[service];
	useEffect(() => {
		setPageTitle(`${name} is turned off – Asterra`);
	}, [name]);
	return (
		<main id="main" className="page-main" tabIndex={-1}>
			<PageHeader title={`${name} is turned off`} />
			<div className="page">
				<p>
					Your organization does not use {name} now. Its data stays, and it shows again when {name} is on.
				</p>
				<p>
					{isOrgAdmin(whoami.principal) ? (
						<Link to={adminPath("general")}>Open Admin › General to turn it on</Link>
					) : (
						<Link to={home.path}>{home.label}</Link>
					)}
				</p>
			</div>
		</main>
	);
}
