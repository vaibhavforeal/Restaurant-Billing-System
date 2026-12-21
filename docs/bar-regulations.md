# Bar regulatory calendars

Automatic updates are optional. Without a configured publisher or an existing cache, managers maintain dry days manually. The software ships without legal defaults or a government feed. Use only a publisher authorised to review the applicable rules. A state calendar cannot capture all district, election, premises or licence-specific exceptions.

## Outlet configuration

Configure the POS server environment before starting the app.

- `MASALAPOS_BAR_FEED` is the publisher's HTTPS directory URL without query parameters, credentials or fragments. The client requests the two-digit outlet state code followed by `.json` in that directory. Calendar downloads have no credentials. The separate status report is described below.
- `MASALAPOS_BAR_PUBLIC_KEY` is the publisher's Ed25519 public key encoded as base64 DER SPKI. Provision it independently of the calendar download. Keep the private key on the publisher's system.

With the add-on active the server checks at startup and every six hours. After enabling the add-on or changing the outlet state, use **Catalog → Bar setup → Regulatory updates → Check for updates**. Reopen setup to see the current status. If the feed is configured, a verified, current calendar is required for live service. A failed refresh preserves the last verified version through its inclusive end date in IST. An expired or unverifiable calendar blocks new service, including dispatch of pending tickets. Stopping live orders and settlement of already sent items remain available. Retain the provisioned key when offline. Removing it cannot bypass a saved calendar.

## Central publication through the Admin Portal

Deploy the Portal and licensing service together. The Node host applies migrations `0012_bar_bulletins.sql` and `0013_bar_monitor.sql` on startup. For the Worker, apply the licensing D1 migrations before enabling the screen. Use a dedicated Ed25519 PKCS#8 private PEM as a server secret named `BAR_SIGNING_KEY`. The Node host also supports `BAR_SIGNING_KEY_FILE`. The licence signing key is refused. With no dedicated key configured, submissions and rejections remain available but approval is disabled.

On the outlet server set `MASALAPOS_BAR_FEED` to the HTTPS origin of the licensing service followed by `/v1/bar-regulations`. Use the corresponding independently provisioned public key described above. The Portal shows its SHA-256 fingerprint for comparison. The fingerprint cannot be used as the public key. Coordinate key changes across the service and outlets before publication.

1. In **Administration → Bar regulations**, select the state or UT. Review the current version and any already scheduled releases. Select **New bulletin**, enter an official HTTPS source, the order reference, dates, notice and complete closure calendar. Use a version higher than any existing outlet cache, including versions distributed outside the Portal.
2. Enter statewide dry dates only for full days that apply across the entire jurisdiction. Choose **Add restriction** for district or licence-specific notices. Add a separate restriction per combination. Both selectors must match when both are entered. Select review on that restriction to pause only matching outlets. The statewide review checkbox pauses all outlets. Partial-day changes, exceptions and complex rules still need local review. Handle urgent changes directly with affected outlets.
3. Submit for review. A second administrator checks the source, dates, omissions, exceptions and applicability, then confirms **Approve and publish**. The author can withdraw a pending version. Rejections require a reason. Every submission and decision appears in Activity. Published content is immutable. Correct mistakes by submitting a higher version.
4. The public endpoint serves only the signed payload and signature. It omits staff identities, internal decisions and the source URL. Include the public order identifier in the reference field. The highest published version whose start date has arrived in IST wins. Expired releases return HTTP 404 without reverting to a lower version. A higher version effective sooner can supersede an older scheduled release.
5. Check **View signed calendar** and verify a test outlet can refresh it. A live label indicates availability at the feed, not acknowledgement by outlets. Polling and offline caches delay changes. Publish upcoming closures in a currently effective calendar well in advance. Use manual refresh and confirm receipt at each affected outlet for urgent changes.

## Government monitoring and suggested notices

Choose **Government sources** under the relevant state or UT. Register the direct public HTTPS URL of an official notification page on a gov.in or nic.in subdomain. Verify that the department, state and page are appropriate. Do not include private query parameters. The catalogue includes 61 original candidates and 13 additional official listings across all 36 jurisdictions. The additional sources track titles and links on the publication page. They do not check for edits inside an unchanged linked file. Eight cover district portals, three cover legislation, VAT or licensing, and two are general announcements from Assam Home and Political and Mizoram's Chief Electoral Officer. None replaces a statewide dry-day calendar. Empty results and links from unrelated hosts fail the listing check. Reimport to add new sources while retaining the original monitors. Import one jurisdiction or all from Government sources. Import preserves existing records and requires separate consent to send new excise-page text to OpenRouter. For 20 catalogue entries the monitor retries the original government page on every scan and queries the official India Code index if that page fails. The amber warning identifies index-only coverage. Both a failed first direct scan and an unsuccessful fallback are required to pause a source with this option. Other sources pause on the first failed baseline. Inspect its page and resume it manually after correction. District listings have limited coverage. The first scan creates a baseline finding. Select **Check now** for a manual scan. The Node host and Worker scheduler check for due sources every 15 minutes, up to eight sources per tick. Each checked source becomes due after six hours. Deploy the scheduled trigger on the selected Worker environment. Avoid running both hosts against separate copies of the same publisher data.

India Code search is limited to the jurisdiction and configured terms. The monitor checks the count and metadata of up to 20 newest results by issue date. This can miss unindexed changes, older amendments, district notices and current dry-day orders. Treat all matches as leads, including repealed and historical records. Verify against the current primary order. Index findings cannot be used for AI extraction or direct bulletin preparation. The primary link remains available. When the direct page recovers, its next successful check restores normal monitoring. Previously paused monitors require an administrator to choose **Resume**. Imports preserve manual pauses.

The monitor compares normalized page text and link destinations for HTML, plain text and XML, and content hashes for PDFs. Downloads are limited to 2 MB. Redirects, embedded links, authenticated sites and JavaScript-rendered content are not followed. Review failed checks and changed PDFs manually. The source queue displays up to 50 unresolved findings per jurisdiction. Resolve each only after confirming its disposition.

Optional AI extraction uses the licensing service's OpenRouter configuration and may incur provider charges. Enable it per public source. Each new text snapshot sends up to 14,000 characters to the model. A proposed notice must include a quote from that excerpt. This test cannot establish accuracy. Check the original document for dates, exclusions and scope before preparing a bulletin. AI cannot sign, publish, submit for review, or change an outlet. No OCR is performed. When the model returns nothing useful, open the source and draft manually.

## Local distribution and tracking

Upgrade outlet clients before publishing a calendar containing `targets`. Earlier clients use a strict schema and can reject the expanded feed. Each state file contains public local rules. The POS evaluates those signed rules locally, combining matching dry dates and review requirements with statewide ones. Configure the district and licence class in Bar setup using the same spelling as the publisher. Matching ignores case and repeated whitespace. A missing district blocks service if district rules exist. Incorrect spelling or aliases can cause a missed match. Compare outlet reports with the intended audience before publishing. Check every replacement calendar for omitted local rules.

For an installation with licensing credentials and a feed on the same HTTPS origin as its licensing service, the POS reports status after refresh attempts and local policy changes. It sends its installation ID, jurisdiction, licence class, policy expiry, calendar and reviewed versions, last verified time and status to the licensing service. It excludes licence numbers, staff identity, customer data and bill contents. A failed acknowledgement does not interrupt service. The next refresh retries. A different calendar host never receives installation credentials.

**Outlet tracking** shows the latest authenticated report per installation and flags stale reports after 12 hours. Unreported counters are grouped by customer state where known and may lack Bar Billing. Compare downloaded and reviewed versions against the active release. A current status describes the local policy and calendar, without confirming legal compliance or permission to serve at this moment. Use direct contact for urgent changes and unreported outlets.

## Offline publication alternative

Each file replaces the previous published calendar for that state. Include every applicable dry date still in force. Local closures remain in effect independently. Use higher version numbers for corrections. Reusing a version with different content, rollback, inactive dates and mismatched jurisdictions are rejected. Publish when the calendar is active. Future closures can be listed in the current calendar.

The following is a synthetic format example only. Do not publish it.

```json
{
  "stateCode": "07",
  "version": 1,
  "validFrom": "2030-01-01",
  "validThrough": "2030-01-31",
  "reference": "TEST ONLY",
  "notice": "Simulated test notice",
  "dryDates": ["2030-01-12"],
  "reviewRequired": true
}
```

Run `npx tsx tools/sign-bar-bulletin.ts bulletin.json publisher-private.pem` in the repository. Serve its UTF-8 JSON output at the state path, for example `07.json`. The envelope contains the signed payload string and base64 signature. The endpoint must return the file directly without a redirect and within 64 KiB.

Published dry days apply automatically. Use `reviewRequired: true` for changes that require a manager to update local settings. Each such version blocks new service until the manager reviews and saves it. Keep this flag set on replacement publications while review is still required. Rates, licence validity, age thresholds, service hours and invoicing remain outlet-controlled. Close existing tabs before replacing a policy. Do not enable live service where the available controls cannot meet local requirements.
