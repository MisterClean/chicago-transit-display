# Chicago transit display privacy audit and measurement plan

## Operating the board

This implementation uses fixed-size process counters, the existing log stream and Railway’s native [monitors](https://docs.railway.com/observability). There is no new storage service, public metrics route, browser tracking code or request logger. The [privacy notice](../public/privacy.html) is available offline.

### What runs by default

- The browser filters the public stop catalog locally during setup and discovery. Stop names, GPS drafts and coordinate edits never need a nearby-search POST. Maps require a separate choice because tile requests reveal an area. A remembered map choice is scoped to the host and browser. Existing boards keep saved ride searches. New boards and imports require an explicit choice for repeated live ride queries.
- The browser automatically replaces the current address with a readable fragment containing ordered stop IDs, limits, routes, display preferences and mode. Default values are omitted. The fragment can appear in history and synced tabs. It omits private labels, typed destinations, original card IDs, pins and ride settings. A fresh browser opens it directly. A matching link, including a v3 bookmark, restores the full local board. A different board, v1/v2 link or backup requires review. Explicit pin copies still use v2. Links and backups cannot grant map permission. A board without a pin hides distances and map controls until the operator chooses a pin.
- The HTTP limiter expires idle IP entries on its 60-second window. Active socket reservations release on disconnect. A minute timer prunes expired timetable entries. The quota ledger records the provider and timestamp. Cleanup runs at the first minute and every 24 hours, with 15-minute retries after failure. It deletes entries at least 24 hours old. An idle record may therefore remain for nearly two days, longer during downtime or storage failures.

### Incident response

The [monitoring task](../server/src/metrics.rs) samples once per minute. It emits a JSON record with `type=board_alarm`, a fixed code, a severity and `state=firing` or `state=resolved` when the state changes. It cannot detect that its own process or the network is down. After a restart, a previous incident may lack a resolution record.

| Code | Trigger | First check |
| --- | --- | --- |
| `readiness` | Two consecutive failures of the internal catalog check, with a five-second timeout | Check process health and the installed catalog. Check the tunnel separately. |
| `cta_import`, `metra_import` | Latest timetable refresh failed | Verify the source archive and available disk. The last good timetable can remain usable. |
| `cta_coverage`, `metra_coverage` | Installed timetable outside coverage or missing after failed import | Inspect operator schedule dates in capabilities. |
| `cta_stale` | Trip Updates missing or expired for five minutes of sampled active demand with key and budget configured | Check provider status, budget and feed timestamps. Ending demand also clears the alarm. |
| `stream_start` | Three consecutive failed first updates or writes on validated sockets | Check resource pressure and proxy upgrades. A successful first write clears the streak. |
| `http_errors` | At least five server errors or request timeouts over five samples | Check the deployment, upstream availability and load. |
| `quota_cleanup` | Quota ledger cleanup failed | Check the writable data volume and SQLite access. |

For a Railway service named `display`, open Observability and use `logs{service=display @type=board_alarm}`. Filter on `@state=firing` for incident starts. A count of starts is not a count of ongoing incidents. Railway rejected threshold monitors on log queries. These panels show app incidents after deployment and do not page anyone. There is no additional webhook or automated agent.

Railway's native threshold monitors use email and in-app notifications. The deployment uses these above-threshold settings. Review them if service limits change. A configured monitor does not verify inbox delivery.

| Resource | Threshold |
| --- | ---: |
| Display CPU | 0.90 vCPU |
| Display memory | 0.44 GB |
| Tunnel CPU | 0.43 vCPU |
| Tunnel memory | 0.10 GB |
| Timetable volume | 1.60 GB |

### Optional daily totals

Leave `BOARD_DAILY_SUMMARY` unset or false for private screens. Only the exact value `true` enables a `board_day` record per running instance at the first tick after UTC midnight. Counts reset on restart and day change. There is no catch-up or shutdown flush. Check `observed_minutes` for gaps. A single screen can dominate small totals. Keep the records private.

The record contains `v`, `type`, `day` and a numeric `counts` object. Divide `stream_minutes` by 60 to estimate connected screen-hours. Compare `peak_streams` with `stream_limit`. The five first-write buckets end at 100, 500, 1,000 and 5,000 ms, then above 5,000 ms. The transit buckets use the first applicable result in order of fresh, degraded, loading and empty. HTTP error groups are stream, board, catalog, geocode and other. Initial polls and later updates count separately. No value measures unique people.

### Diagnosing CTA Trip Updates

For each `board_day` record, `counts.cta_unmapped_by_reason` breaks down `counts.cta_unmapped`. The first applicable rejection wins. Older v1 records lack this optional object, so their breakdown is unknown. The total and the meaning of `cta_events` (accepted events) are unchanged.

| Reason | What to check |
| --- | --- |
| `route_mismatch` | Compare the realtime route with the normalized route of the matched timetable call. Check the installed edition and route aliases. |
| `invalid_stop_id` | Check assigned, explicit and sequence-derived stop IDs for missing, blank, overlong or control characters. |
| `invalid_route` | Check whether the active trip descriptor or static call supplies a usable route label. |
| `missing_place` | Compare the feed's stops and parent stations with the imported stop-to-place mapping and catalog coverage. |
| `unknown_pickup` | A scheduled trip has a place but neither the realtime update nor the static call supplies a pickup rule. Check the trip and stop-sequence join. |

In Railway, filter on `logs{service=display @type=board_day}`. Sum the five fields and verify they equal `cta_unmapped`. Rank reasons by count over comparable observed minutes and snapshot counts. Divide each by `cta_events + cta_unmapped` when positive to compare its contribution across days. Each snapshot can repeat predictions. These ratios cannot measure unique missed departures.

Missing times, ambiguous joins, unsupported trips and deliberate skips such as explicit no-pickup remain outside the unmapped total. Only successfully decoded snapshots contribute. An entirely unmapped snapshot still fails validation. Check provider errors alongside this breakdown. No stop, route or trip identifiers are logged.

Before enabling history, verify access and deletion for log readers, exports and backups. The checked Railway environment advertised a 30-day log window. That describes visibility and does not prove deletion. Before public launch, publish a direct operator contact, confirm actual retention and edge settings and review the legal scope below.

## Original audit

Reviewed December 12, 2026 against `0072311`. The observations below describe that revision, before the changes above. The implementation also covers onboarding introduced after the audit. This is a general-audience Chicago departure board with no accounts, ads or data sales. Each operator controls their own deployment.

**Recommendation** — Fix the location controls before opening public access. Use platform resource metrics and a few counters inside the existing Rust process. Keep the browser free of analytics code. A lobby screen can serve hundreds of riders through one socket, while one editor can repeatedly reconnect. Neither connection counts nor IP addresses measure people.

## What to fix first

| Priority | Observed behavior | Recommended change |
| --- | --- | --- |
| Before public access | Customize opens Connections in Find nearby. With live localized search, this posts the saved pin immediately. Pausing for 180 ms while typing also sends stop search text. The Location tab sends valid draft coordinates, including GPS, before Apply. Discard cannot retract a request. The [privacy dialog](../src/App.tsx#L172) mentions vehicle searches but omits these flows. | Open Pinned & order first. Keep draft changes local. Offer **Find stops near this pin** with a short disclosure before the first transmission. Search only on that action or explicit submission. For location-free setup, offer stop-name search without a pin, e.g. by loading the [public catalog](../server/src/api.rs#L121) on demand and filtering locally. |
| Before address search | [The form](../src/components/LocationSettings.tsx#L30) posts an address even when capabilities say `geocoding: false`. The [server](../server/src/api.rs#L203) rejects it before contacting Geocodio. If enabled, the [upstream URL](../server/src/service.rs#L612) includes both address and key. “Address searches are not saved” is too broad. | Hide the form and guard submission unless Live mode explicitly reports geocoding available. Keep the key unset pending [provider review](mobility-compliance-review.md). Verify the account terms and disclose actual retention. [Geocodio](https://www.geocod.io/data-retention-policy) says Self-Serve can retain single-address queries for up to 45 days. Enterprise excludes query text but still keeps request metadata. |
| Before external maps | With a style configured, [Location mounts a map](../src/components/LocationSettings.tsx#L73) even when the board map is off. A provider can see IP and infer the area from tile requests. [Local route tile paths](../src/components/MobilityMap.tsx#L187) also encode geographic cells. | Default to no external requests until **Load map** in both views, including Demo and imported links. Name the host and explain the transfer. Offer coordinates and stop selection without maps. If self-hosting, include [styles, glyphs, sprites and tiles](https://docs.protomaps.com/guide/security-privacy). |
| Before publishing a link | [Links](../src/lib/config.ts#L23) replace the private label but encode the pin, selections, filters, IDs and settings. A fragment stays out of the initial HTTP request. A recipient can decode it, and loading the board can trigger new requests. JSON exports include the label. | Offer a stops-only link by default, omit pin and ride rules, regenerate card IDs and avoid inventing distances. Require a deliberate choice to share a precise pin. Preview before overwriting saved settings or starting network features. Keep permission choices device-local. Explain that existing copies cannot be recalled. |

I reproduced the first three request flows with synthetic data. See the [default editor tab](../src/components/SetupPanel.tsx#L37), [discovery request](../src/components/SetupPanel.tsx#L135), [location preview](../src/lib/useLocationDraft.ts#L19) and [debounced POST](../src/lib/useNearby.ts#L20). One-shot [GPS](../src/components/LocationSettings.tsx#L56) already requires a button. Distinguish device permission, sending a pin to the server, and loading an external map. Each is a separate choice.

## Data flows at the audited revision

- **Browser.** No analytics SDK, advertising pixel, app tracking cookie or session recorder found. [Local storage](../src/lib/useBoard.ts#L60) keeps board settings and mode across visits. Reset replaces the board with defaults. Clearing site data removes local state. The [service worker](../scripts/build-sw.mjs#L22) skips live API data. Keep demo fixtures synthetic and traces off. [CI](../.github/workflows/ci.yml#L24) uploads failed browser test artifacts for seven days.
- **Board service.** A [fixed board](../src/lib/useBoard.ts#L31) sends stop selections, card IDs, filters and limits without the pin or label. Nearby ride rules add the origin, including on HTTP polls. [The socket](../server/src/delivery.rs#L364) holds its query while connected. The [collectors](../server/src/service.rs#L273) share feed demand across boards. An editor's free-text destination can trigger new subscriptions on each change. Commit edits on Enter or blur and prefer known destinations.
- **Memory.** [Rate limits](../server/src/api.rs#L289) use IPs in a 60-second window cleared on the next eligible request. [Socket limits](../server/src/delivery.rs#L289) release per-IP counts on drop. The [timetable cache](../server/src/schedule.rs#L227) can retain stop and free-text filters after the 60-second reuse window. [Pruning](../server/src/schedule.rs#L281) depends on capacity. Expire idle entries on a timer or skip caching arbitrary filters. Avoid promising erasure after exactly one minute.
- **Disk and logs.** [Quota accounting](../server/src/quota.rs#L23) writes provider and timestamp to `usage.sqlite`, including geocode attempts. Old rows are removed on a committed reservation, so inactivity can extend retention beyond the rolling day. Schedule a separate daily purge if keeping the ledger. Existing output includes [CTA counts and source age](../server/src/gtfs_realtime.rs#L347), startup and selected failures. No general request logger found. Preserve [fixed upstream error messages](../server/src/transport.rs#L5), [no-referrer and default no-store](../server/src/api.rs#L92).

## Hosting boundary

The initial review saw a display service behind a Cloudflare Tunnel connector with a mounted data volume. Hosting settings can change independently of the application. Secret values, visitor logs, external routing, vendor contracts and third-party permissions were outside this verification.

1. Confirm the served build, tunnel routes, authorized readers and actual retention before launch. Keep the origin private. [Railway](https://docs.railway.com/observability/logs) captures process output, network flows and DNS, with plan-dependent visibility. Its public edge can add [paths, user agents and source IPs](https://docs.railway.com/observability/railql/data-sources). A dashboard lookback is insufficient evidence of deletion.
2. Keep [cloudflared debug logging](https://developers.cloudflare.com/tunnel/reference/run-parameters/) off. Check [Cloudflare HTTP log exports](https://developers.cloudflare.com/logs/logpush/logpush-job/datasets/zone/http_requests/), [WAF payload capture](https://developers.cloudflare.com/waf/payload-logging/view/) and [automatic analytics injection](https://developers.cloudflare.com/web-analytics/get-started/). Disable unnecessary collection and exports. Preserve security controls. Document required provider processing, backups and exceptions.
3. Restrict access to named operators with MFA. Keep metrics private. Avoid a public metrics route, support screenshots with real locations, raw log forwarding and cross-system joins. Require vendor terms covering use, security, deletion, subprocessors and incident escalation.

## What to measure

Start with existing CPU, memory, restart, volume and egress metrics for both services. Use [readiness](../server/src/api.rs#L174) for reachability and [capabilities](../server/src/api.rs#L115) for operator coverage. Readiness can pass while imports fail. Add the following measurements only inside the service. They require no client requests, new database, SDK or extra service.

| Question | Count or calculation | Decision |
| --- | --- | --- |
| Are boards starting? | At [socket validation](../server/src/delivery.rs#L364), count valid subscriptions. Count first binary writes that succeed or fail and bucket time from validation to first successful write at 100, 500, 1,000, 5,000 ms and above. Treat disconnects separately where distinguishable. | Investigate slow board assembly or write failures. A successful write cannot prove that the screen rendered. |
| How much sustained use is there? | Once a minute, count open streams whose first write succeeded. Sum the samples and divide by 60 for approximate daily **stream-hours**. Record peak concurrency against the actual socket limit. | Size the service. One continuously connected stream contributes about 24 hours per full day. Excludes HTTP-only, offline and Demo use. |
| Is HTTP taking over? | Count successful [updates](../server/src/delivery.rs#L205) with empty revisions separately from follow-up polls. Keep legacy board queries separate. Count upgrade rejections, 429s, 5xx and timeouts in [outer middleware](../server/src/api.rs#L81) by fixed endpoint group. | Compare initial HTTP requests with successful first socket writes as a trend. Retries, unsupported clients and edits affect both. Never claim a user fallback percentage. |
| Are the times useful? | For each successful first write with transit cards, count one result in priority order. Use any fresh departure, then any stale or unavailable card, then any loading card, then empty. Track feed age while demanded, import outcomes, coverage end, quota waits and provider errors separately. | Separate normal service gaps from outages. Distinguish scheduled and realtime availability. A fresh departure on one card can mask a partial outage, so alert on the feeds independently. |

**Implementation.** Use fixed-size counters and duration buckets in [app state](../server/src/service.rs#L172). Update from typed outcomes. Keep a rolling five-minute window in memory for alarms. Coalesce the current per-snapshot CTA output into summaries. Emit a fixed error code on transition and recovery, rate-limit repeats, and send only aggregate information to operator alerts.

For a private or single-screen deployment, leave historical usage off. For a public operator who needs trends, optionally emit **one summary per UTC day** to existing restricted stdout after verifying host retention. Record observed minutes so restarts and partial days are visible. Accept gaps on restart. Do not log per-connection start or end times. An abbreviated example of the implemented record follows.

```json
{"type":"board_day","v":1,"day":"2026-12-10","counts":{"observed_minutes":1440,"stream_minutes":4320,"peak_streams":6,"valid_subscriptions":94,"first_writes":92,"http_initial":12,"http_followup":257,"provider_errors":0}}
```

**Allowlist.** Only a version, date, fixed codes, counts and bounded histogram buckets. Exclude IPs and hashes, device or session IDs, headers, URLs, fragments, tile indices, bodies, frames, revisions, stop/route/card/vehicle IDs, coordinates, labels, searches, addresses, provider keys, raw exceptions and stack traces. Select a fixed group in code even on unknown paths. Keep IPs solely in the existing protective controls. Never derive a visitor ID from a board.

**Retention.** Start with seven days for operator-controlled diagnostic logs and 30 days maximum for optional daily totals, including retained copies. Prefer less. These are engineering targets. Statutory duties and provider policies require separate verification. If a logging service cannot meet the targets, keep usage counters in memory and disclose the actual platform policy.

**Alerts.** Start with two consecutive missed readiness checks, expired schedule coverage, or CTA trip age above 180 seconds for five minutes while configured and demanded. Investigate three consecutive first-write failures even on small deployments. Tune on synthetic tests and two weeks of aggregate results.

**Product questions.** Defer view preference, setup completion, sharing and map adoption. None can be inferred reliably from the server. If choosing a default view becomes a real decision, run an opt-in usability test with demo boards and tally only the final view. Avoid a permanent event endpoint. For tiny groups, even daily totals may describe one household. Do not publish breakdowns or derive unique visitors, journeys or retention cohorts.

## Illinois and US legal review

This is an engineering risk assessment. Applicability depends on the operator, commercial activity, audience, states served, data and contracts. Obtain legal review of the actual public deployment. The proposed controls apply even where the legal minimum is narrower.

- **Accurate notice.** [Illinois Consumer Fraud Act §2](https://www.ilga.gov/legislation/ilcs/fulltext?DocName=081505050K2) and [FTC Act §5](https://www.ftc.gov/about-ftc/mission/enforcement-authority) address unfair or deceptive conduct within their respective scopes. Update “no analytics” before enabling usage reporting. Explain recipients and purposes where people choose a feature. Follow the [FTC's app guidance](https://www.ftc.gov/business-guidance/resources/marketing-your-mobile-app-get-it-right-start). Never repurpose transit location for profiles or ads. The [InMarket order](https://www.ftc.gov/news-events/news/press-releases/2024/05/ftc-finalizes-order-inmarket-prohibiting-it-selling-or-sharing-precise-location-data) illustrates enforcement risk from undisclosed secondary uses.
- **Security and incidents.** An IP, stop or pin alone generally falls outside the combinations in [Illinois PIPA §5](https://ilga.gov/legislation/ilcs/fulltext?DocName=081505300K5). Free text, support channels and future logins can change that. For covered records, implement [reasonable security and disclosure contract safeguards](https://ilga.gov/Documents/legislation/ilcs/documents/081505300K45.htm) and [secure disposal](https://ilga.gov/Documents/legislation/ilcs/documents/081505300K40.htm). On exposure, stop the source, restrict evidence, rotate exposed keys and assess affected jurisdictions immediately.
- **Breach notice.** Under [Illinois PIPA §10](https://www.ilga.gov/legislation/ilcs/fulltext?DocName=081505300K10), covered owners and licensees generally notify affected residents as expediently as possible without unreasonable delay. If notice is required to **more than 500** Illinois residents in one incident, generally notify the [Attorney General](https://illinoisattorneygeneral.gov/Consumer-Protection/For-Businesses/Data-Breach/) without unreasonable delay and no later than the notices to consumers. A maintainer may owe immediate owner notification. Smaller breaches can still require resident notice.
- **Recording and biometrics.** Avoid third-party replay, form capture, pixels and message interception. The [Illinois eavesdropping statute](https://www.ilga.gov/legislation/ilcs/fulltext?DocName=072000050K14-2) and [federal interception law](https://uscode.house.gov/us/usc/t18/s2511/) have different party, consent and conduct requirements. Ordinary service counters do not need communication contents. No [Illinois BIPA identifiers](https://www.ilga.gov/legislation/ilcs/fulltext?DocName=074000140K10) were found. Keep cameras and audience recognition out of kiosks.
- **Children.** A passerby viewing a timetable differs from a child supplying location. For covered child-directed services or actual knowledge of collection from under-13s, [COPPA](https://www.ftc.gov/business-guidance/resources/complying-coppa-frequently-asked-questions) covers qualifying geolocation and persistent identifiers. Review parental notice, verifiable consent, third-party disclosures, security and deletion under the [amended rule](https://www.ftc.gov/legal-library/browse/federal-register-notices/16-cfr-part-312-coppa-final-rule-amendments) before enabling such use. Illinois separately [restricts buying and selling known children's information](https://www.ilga.gov/Legislation/ILCS/Articles?ActID=2480&ChapterID=32&Print=True). For schools, start with adult-configured fixed stops, restrict the editor and reassess student privacy obligations before student input.
- **Other states.** A Chicago service area does not establish residency. A commercial site collecting covered California residents' information may need a conspicuous [CalOPPA policy and tracking disclosures](https://oag.ca.gov/sites/all/files/agweb/pdfs/cybersecurity/making_your_privacy_practices_public.pdf#page=21) even below [CCPA thresholds](https://www.oag.ca.gov/privacy/ccpa). Check notice, rights handling, applicable opt-out signals and sensitive data limits. [Connecticut](https://portal.ct.gov/en/ag/sections/privacy/the-connecticut-data-privacy-act) illustrates why size alone is insufficient. Processing sensitive data can trigger coverage for operators doing business there or targeting residents, subject to exemptions. Covered precise geolocation can require consent and an assessment. Never infer health visits from stops or tile paths. [Washington](https://app.leg.wa.gov/RCW/default.aspx?cite=19.373.010) specifically covers certain health-revealing location information.

The Illinois legislature lists [HB3712](https://ilga.gov/Legislation/BillStatus?DocNum=3712&DocTypeID=HB&GAID=18&LegId=162535&SessionID=114) and [SB2121](https://ilga.gov/legislation/BillStatus?DocNum=2121&DocTypeID=SB&GAID=18&LegID=161662&SessionID=114) as proposed location legislation. Recheck enactments and the states served before launch or monetization. This review does not certify compliance across all states.

## Release checks

1. Publish a visible **Privacy** link in the board and settings. Include operator contact, effective date, data categories, purposes, vendors, retention, access and deletion options, signal handling, policy changes and how to withdraw choices. Provide a way to stop ongoing ride requests, close active streams and clear local data. Do not require a precise location to request help.
2. Verify stop-name setup without a pin and local editing without a search request. Keep map and ride disclosures separate.
3. In staging, inject synthetic markers into a label, destination, search, address, card ID, fragment and provider error. Exercise failed HTTP, invalid socket input, retries, denied GPS, offline reload and disabled integrations. Fail the release if any marker reaches logs, metrics, error reports or alert payloads. Verify allowed hosts and fields in browser traffic and edge settings. Check expiry after idle time and restart. Verify sharing and imports cannot turn on external transfers silently.
4. Exercise a healthy stream, a blocked upgrade, multiple visibility changes and an unavailable feed. Confirm one first-write count per successful subscription, zero extra starts from heartbeats, separate repeated polls and no stale alerts from idle collectors. Turning metrics off must leave the board usable.

**Evidence from this review.** 32 frontend tests and 36 Rust library, API and provider tests passed. An isolated Chromium production build used mocked HTTP, WebSocket and map responses and synthetic GPS. It verified the fixed-board omission, automatic nearby requests, preview before Apply, editor map request with board map off, and disabled-geocoder submission. No live address or provider request was needed. The proposed controls and release checks have yet to be implemented.
