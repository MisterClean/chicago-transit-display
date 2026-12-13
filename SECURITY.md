# Security

Please report exploitable security issues privately using GitHub's private vulnerability reporting on the repository, if enabled. If it is unavailable, contact the maintainer through the contact method on their GitHub profile before posting exploit details. Do not include working credentials or private board locations in public issues.

Only the latest release is supported during the MVP stage. The repository has no hosted account system, but deployments must still protect provider credentials, enforce request bounds, configure HTTPS and reverse-proxy rate limits, and keep dependencies patched.

Vite environment variables are public browser configuration. Use only the public Protomaps key there and restrict allowed origins in Protomaps. Server-only CTA and Geocodio keys belong in the process environment. Environment files and build output are ignored by Git. Backend logs must not include provider request URLs with query-string credentials, geocoding bodies, or full configurations.

## Public files

Run `npm run build` to validate the release against Vite’s bundle manifest and the approved static files. Keep `STATIC_DIR` read-only for the server process and separate from runtime data. The server registers exact file paths at startup. Only `/`, `/index.html`, `/display` and `/display/` load the board shell. Unknown paths return a non-cacheable 404.

When adding a public file, update the build check in [build-sw.mjs](scripts/build-sw.mjs) and the server routes in [site.rs](server/src/api/site.rs). Keep the build and API tests in sync. Do not add environment files, source maps, backups or runtime data to the public directory.

For unexpected requests, compare response status, content type and deployed file inventory before assuming disclosure. If a private value was served, revoke or rotate it at the provider and remove the exposed copy, including any cached copies. A user-agent block only filters requests that identify themselves that way.

## Display links

A display link includes pinned stops and may include coordinates if the sender opts in. Anyone who has it can import an independent copy. The fragment provides no encryption or access control. Physical kiosk controls and wake locks also provide no access control.
