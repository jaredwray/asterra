# Documentation

> Status: **started**. [`self-hosting.md`](self-hosting.md), [`app.md`](app.md), [`development.md`](development.md) and [`agents.md`](agents.md) have their first drafts. The docs grow with each feature (Definition of Done: docs).

User, admin, self-hosting, agent/MCP, security and operations documentation. Becomes the docs site later. Planned sections: `agents/`, `security/`, `operations/`, `templates/`, `self-hosting.md`, `development.md`.

The website publishes [`self-hosting.md`](self-hosting.md), [`app.md`](app.md), [`agents.md`](agents.md) and
[`development.md`](development.md) at `/docs/`. The list is in
[`apps/website/docula/docs.manifest.ts`](../apps/website/docula/docs.manifest.ts). A relative link in these files
must name a file that exists, or the build of the website stops.

[`screenshots/`](screenshots) has the images of the root README. The home page of the website uses them too. They show the made-up team that `pnpm seed` creates.

## Asterra logo

Use the SVG that matches the background.

- [White A for dark backgrounds](brand/asterra-modern-for-dark.svg)
- [Black A for light backgrounds](brand/asterra-modern-for-light.svg)

A white sheen moves across both strokes. The [browser preview](brand/asterra-motion.html) follows the reduced motion setting on your device.
Both versions also appear in the [animated GIF](brand/asterra-motion.gif) and the [still PNG](brand/asterra-concept.png).
