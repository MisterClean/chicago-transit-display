# Run behind a private reverse proxy

The display needs one long-running process, its own persistent volume, and an HTTP/1.1 proxy that supports WebSockets. A tunnel connector can run as a second service. No database server, edge function or public origin address is required. The browser still uses one HTTPS hostname for the page, API and WSS.

## Choose one trust boundary

| Path | Host settings | How the server identifies a client |
| --- | --- | --- |
| Direct or local | Leave proxy variables unset | TCP peer. Forwarding headers are ignored. |
| Public Railway edge | `TRUST_RAILWAY_EDGE=true` with a Railway public domain and no other ingress | Railway's single `X-Real-IP` value. |
| Dedicated private proxy | `TRUSTED_PROXY_HOST`, `PROXY_CLIENT_IP_HEADER` and, when ready, `PUBLIC_ORIGIN` | The trusted peer supplies one visitor IP. Other peers are rejected. |

Use the [server environment example](../server/.env.example) as a reference. Keep settings, secrets, real hostnames and account IDs in the host's configuration. The examples here use replaceable service names.

## Private Railway example

1. Create an isolated project with PR deployments off. Keep both services on the same [encrypted private network](https://docs.railway.com/networking/private-networking/). Do not generate public domains, TCP proxies or direct DNS records to the services.
2. Create a service called `display` using the root Dockerfile and [host settings](../server/README.md#railway-setup). Attach a persistent volume of at least 2 GB at `/data`. Use one replica so the importer, live collectors and rolling quota ledger have a single owner. Set a 1 vCPU and 0.5 GB starting limit. Build off the runtime host. The image drops privileges and stores SQLite temporary files on the volume.
3. Create a separate service called `connector`. For [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/), use the official `cloudflare/cloudflared` image pinned to a reviewed release digest. Use `cloudflared tunnel --no-autoupdate run` as the Railway start command. Update the digest for security releases. Give only this service the [tunnel token](https://developers.cloudflare.com/tunnel/reference/tunnel-tokens/) as `TUNNEL_TOKEN`. Start with 0.5 vCPU, 0.125 GB, `GOMAXPROCS=1` and `GOMEMLIMIT=80MiB`. Check actual peaks under load. A Go memory target is soft.
4. On the display service set the following variables. Railway expands the reference to the connector's private hostname. On another platform supply its internal DNS name or IP directly. Keep the listener reachable only from the connector and the platform health checker.

```dotenv
PORT=8080
BIND_ADDR=[::]:8080
TRUST_RAILWAY_EDGE=false
TRUSTED_PROXY_HOST=${{connector.RAILWAY_PRIVATE_DOMAIN}}
PROXY_CLIENT_IP_HEADER=cf-connecting-ip
MALLOC_ARENA_MAX=2
TOKIO_WORKER_THREADS=2
```

5. Until launch, **omit** `PUBLIC_ORIGIN`. The only allowed paths are `/health/ready` and `/health/live`. In the remotely managed tunnel, keep just the catch-all `http_status:404` and disable private network routing. The tunnel can show healthy in this state. No domain is needed.

### How the boundary works

Use a private DNS name controlled by the operator. The server compares the socket peer to the connector addresses, cached for 15 seconds. DNS failure rejects traffic and retries after two seconds. The trusted proxy must replace any client-supplied [visitor IP header](https://developers.cloudflare.com/fundamentals/reference/http-headers/). A different private proxy can overwrite `x-real-ip` instead. Never trust a client-controlled forwarding chain. Missing, duplicate and malformed addresses are rejected. The host and any supplied Origin must match the configured public origin. WebSockets also require an Origin.

This relies on network isolation and trusted service discovery. Keep unrelated workloads out of the project. Sharing a host with a loopback connector requires an isolated network namespace. If a proxy changes the source IP through NAT, validate the actual peer before launch. Do not relax the check to trust a shared gateway.

## Enable a public address

1. Check [provider approvals](mobility-compliance-review.md) and set only approved keys and budgets on `display`. The site works with schedules alone. Secrets must never use the `VITE_` prefix. Restrict any browser map key to the exact site origin and rebuild when it changes.
2. Configure TLS, HTTPS redirects, WebSockets and the free managed WAF rules for your zone. Rate-limit sensitive API paths and upgrades at the edge. Account for screens that share an IP. Cache only successful fingerprinted assets and versioned route tiles. Bypass caching for all other API paths, upgrades, searches, HTML, service worker, health and catalogs. Do not log request bodies, location details or provider URLs.
3. Set `PUBLIC_ORIGIN=https://board.example.org` on the display, replacing the example with a single canonical HTTPS origin without a trailing slash. Configure the named tunnel with ordered rules like these, replacing the hostname and internal address. Preserve Host, Origin and WebSocket upgrade headers.

```json
{
  "ingress": [
    { "hostname": "board.example.org", "path": "^/health(/|$)", "service": "http_status:404" },
    { "hostname": "board.example.org", "service": "http://display.railway.internal:8080" },
    { "service": "http_status:404" }
  ]
}
```

4. Route only the chosen hostname to the tunnel. Verify HTTPS, a 101 upgrade, binary frames, HTTP fallback, private health paths and independent visitor limits. The [edge WAF](https://developers.cloudflare.com/network/websockets/) inspects the handshake. The server enforces message and connection limits after upgrade. The public board has no login. Put an authentication gateway in front of the whole hostname for a restricted fleet.
5. Confirm each operator's coverage through `/api/v1/capabilities`. Test restart, quota continuity, denied direct access and a cold import during traffic. Use the [public uptime check](public-uptime.md) to verify the homepage and capabilities API through the tunnel. Monitor both services for memory, restarts, 429s, feed age and monthly egress. See the [capacity checklist](hosting-costs.md#security-and-capacity-gates). Keep encrypted backups and practice restoration.

To withdraw access, return the tunnel to the single 404 rule, remove the public route, unset only `PUBLIC_ORIGIN` and restart the display. Close existing sessions by restarting the connector when revocation is urgent. Preserve the two proxy settings and the volume.

## Release and recovery

Release from protected `main`. For a manual deployment, verify that the GitHub Actions `frontend` and `backend` jobs passed on the exact commit to deploy. Build from a clean checkout of that commit. Record the commit, checks URL, deployment ID and image digest in the private release log. If you enable GitHub autodeploys, turn on [Wait for CI](https://docs.railway.com/deployments/github-autodeploys#wait-for-ci) on the service.

Enable [daily Railway backups](https://docs.railway.com/volumes/backups) of `/data` and check that a restore point appears. Daily backups cover six days. Keep an encrypted copy outside the deployment for longer retention. Take consistent SQLite backups or stop the writer before copying files. Keep backup files out of the public directory and the repository.

1. For a drill, restore to isolated storage with no public routes, credentials or provider access. For a real recovery, stop the old writer and record the last possible provider request time. Keep `CTA_DAILY_BUDGET=0` and `GEOCODIO_DAILY_BUDGET=0` until usage is reconciled. Omit the CTA key to serve schedules alone.
2. Check SQLite integrity on the restored timetable files and `usage.sqlite`. Verify CTA and Metra coverage and a known departure for each before allowing traffic. Readiness only checks the catalog. Refresh expired timetables before relying on them.
3. Reconcile the preceding 24 hours of attempts, including retries and any calls after the snapshot. CTA arrivals and positions share one allowance. A missing ledger starts empty and a stale one can undercount. If usage is uncertain, keep acquisition paused for a full 24 hours from the last possible request. Account for other clients sharing the key when setting the service's budget.
4. Resume with a single writer and the approved budgets. Verify schedules, live updates and quota continuity after restart. Record the restore point and outcome privately.

Run `cargo test --manifest-path server/Cargo.toml --locked --test schedules recovery_` for an offline rehearsal with a sample CTA timetable and quota ledger. This covers loss of the original directory and a paused start without a ledger. Test provider-managed backup restoration separately in isolation.
