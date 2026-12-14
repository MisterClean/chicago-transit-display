# Public board uptime

The [GitHub Actions check](../.github/workflows/public-uptime.yml) runs outside Railway on the original repository's default branch. It requests the public HTTPS homepage and the live capabilities API through Cloudflare. It uses no API keys, cookies, location queries or board subscriptions. Exclude the user agent `ChicagoTransitDisplay-Uptime/1.0` from traffic analysis. At five-minute intervals, successful checks add 288 homepage and 288 API requests per day.

Set the repository Actions variable `BOARD_UPTIME_ORIGIN` to the same canonical public HTTPS origin as the display, without a trailing slash. Use a repository variable only for public hostnames. The workflow skips forks.

Open **Actions → Public board uptime → Run workflow** for a manual check, or use `BOARD_UPTIME_ORIGIN=https://board.example.org node scripts/check-uptime.mjs` with your public origin on Node 24. A healthy run sees the app shell and the expected API schema. Both must return 200 through Cloudflare. The API must be dynamic or bypass cache. A failed request or unexpected response generates a warning and both requests run again after 15 seconds. A second failed round fails the job. Each request has a 12-second deadline. The next successful run records recovery.

Enable [Actions failure notifications](https://docs.github.com/en/actions/concepts/workflows-and-actions/notifications-for-workflow-runs) for the account responsible for the schedule. Check the first scheduled run after merge. GitHub associates notifications with the schedule's actor. The workflow sends no separate email or webhook. [Scheduled workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) can be delayed, dropped or disabled after 60 days of public repository inactivity. Short interruptions can fall between checks.

## Investigate a failed run

1. Compare both paths at the UTC run time with Cloudflare HTTP logs. For a challenge or 403, check security events. For a cached API response, check bypass rules.
2. For 502s or timeouts, compare the connector log and Railway DNS results with display service health and deployment events. An internal readiness check can still pass during a tunnel failure.
3. If only the shell fails, verify the release files. If only the API fails, verify the capabilities contract and origin availability. Re-run the workflow after recovery.

These checks do not render JavaScript or measure prediction freshness. Use the [board alarms](privacy-and-analytics.md) for importer, feed and stream health.
