---
title: Torn City Smart Trader
description: A Torn inventory userscript for comparing buyer offers from Weav3r and TornExchange
---

## Overview

Torn City Smart Trader adds item selection and buyer-analysis controls to the Torn inventory page. It compares available trader offers from Weav3r and, optionally, TornExchange, then groups selected items into recommended trades. It does not place listings or complete trades automatically.

## Current features

- Select inventory items and set quantities, including a MAX quantity control.
- Use Find Best Buyers to load missing marketplace offers and analyze selected items in one action.
- Filter candidate traders by offer price, rating, upvotes, and recent activity.
- Apply a configurable grouping bonus to favor consolidating items with the same trader.
- Rank fully covered single-buyer baskets first, with quantity-weighted per-item alternatives.
- Display consolidation as a separate comparison, including its revenue difference from per-item assignments.
- Preserve provider observations rather than merging traders by display name or discarding a higher quote from another source.
- Show data age, possible result truncation, unavailable reputation/activity, stale estimates, and provider failures.
- Copy item names and quantities or open Torn's native trade page for a recommended trader.
- Prefill the trade description on Torn's start-trade page when you click **Start Trade**, for example `Ceibo Flower X 16 @ $30,688 | $491,008`. The description is only typed into the field; you still review and submit the trade yourself.
- Save non-secret settings using userscript-manager storage, with a Torn PDA-compatible localStorage fallback. API keys use manager storage or remain in memory only.

Find Best Buyers requests each selected item missing fresh Weav3r data, then optionally loads TornExchange listings when enabled and a key is present. Requests are sequential, with at most 10 Weav3r requests per rolling minute in this page session. The status shows requested item IDs and progress. Click the same button again to stop; an in-flight request can finish before the search stops. The userscript targets `https://www.torn.com/item.php*` and, for the description prefill only, `https://www.torn.com/trade.php*`. It is in [src/torn-city-smart-trader.user.js](src/torn-city-smart-trader.user.js).

Recommendations are **best among loaded eligible offers**, not a guarantee of the best buyer across Torn. Weav3r exposes a filtered buyer population and caps per-item results; a sponsored row is not necessarily the best offer. TornExchange's bulk endpoint exposes at most three buyers per item. Full-basket ranking honors the same per-item price, reputation and activity filters as other recommendations. If no buyer covers every selected item under those filters, the script says so and shows partial coverage separately.

Item results and TornExchange listings expire locally after five minutes. Weav3r data is also treated as expired when its supplied generation timestamp is at least five minutes old. Expired data and data retained after a failed refresh are excluded from fresh recommendations. Search reuses fresh results, reports failures and empty results separately, and retains successful results when another item fails. Weav3r throttling stops the remaining item queue without automatic retries.

Clicking **Start Trade** opens Torn's start-trade page with the note in an encoded `description` URL parameter. The userscript reads the parameter and fills the Description field when the form becomes available, unless you have already entered text. Use **Copy Note** on a trade card to copy that note to the clipboard and paste it yourself.

## Install

1. Install Tampermonkey or another compatible userscript manager.
2. Create a new userscript in its dashboard.
3. Copy the contents of [src/torn-city-smart-trader.user.js](src/torn-city-smart-trader.user.js) into the editor and save.
4. Open your Torn inventory page and use the Smart Trader panel.
5. Add a Torn API key in Settings for API-based live travel checks. Entering it does not initiate a request.

The script requires the permissions listed in its metadata: cross-origin requests, userscript storage, and injected styles. Review these permissions and the data disclosures below before entering API keys.

## Settings

- **Price Rating** sets the minimum offer as a percentage of the best observed offer.
- **Min Rating** and **Min Upvotes** filter traders by marketplace feedback.
- **Cluster Bonus** affects only the separate consolidation comparison; it does not change the full-basket or highest per-item payout ranking.
- **Active in Torn** filters by known recent activity and checks current travel status through the Torn API. Unknown status is excluded rather than assumed active.
- **Max Inactivity Window** sets the activity lookback period.
- **Use TornExchange listings** enables or disables the optional bulk lookup when a TornExchange key is present.
  Cross-provider identity requires a valid Torn player ID. Names alone cannot establish that two offers come from the same person. Each source's quote must independently meet the configured filters: TornExchange's net vote score is not treated as an upvote/downvote history, and missing activity or reputation is not borrowed from Weav3r. When required data is unavailable, the offer cannot qualify under that filter.

Non-secret defaults are set in `src/torn-city-smart-trader.user.js`; user changes are stored by the userscript manager when available, or in localStorage on Torn as a compatibility fallback. API keys are never written to page-origin localStorage: they use userscript-manager storage, or remain in memory until reload if manager storage is unavailable. Same-origin page scripts may read localStorage settings.

## Data and API disclosure

The current implementation uses these services:

| Service      | Data or credential sent               | Purpose                             | Trigger                                                          |
| ------------ | ------------------------------------- | ----------------------------------- | ---------------------------------------------------------------- |
| Torn API     | Trader ID and the user's Torn API key | Check a trader's live travel status | Search with Active in Torn enabled                               |
| Weav3r       | Selected item IDs                     | Retrieve item offers                | Search for selected items without fresh cached results           |
| Weav3r       | Preferred trader IDs                  | Retrieve configured traders' full buy pricelists | Search for configured traders without fresh cached pricelists |
| TornExchange | The user's TornExchange API key       | Retrieve bulk listings              | Search with the integration enabled and no fresh cached listings |

Non-secret settings are persisted in userscript-manager storage when available, with localStorage on Torn as a fallback. API keys are persisted only in userscript-manager storage; if unavailable, they stay in memory until reload and are never written to page-origin localStorage. API keys are sent only to the service that uses each key; Torn's API contract and the current marketplace integrations use request URLs, so avoid sharing URLs or browser diagnostics that might contain credentials. Do not reuse sensitive credentials or share them with other users. Review each provider's current terms before use.

Providers also receive normal network metadata, including your IP address. The Torn API key is not sent to Weav3r or TornExchange.

| Disclosure field      | Current behavior                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Data Storage          | Non-secret settings are stored locally until cleared; API keys use userscript-manager storage or memory until reload; listings are held in page memory |
| Data Sharing          | Torn API receives trader IDs and its key; Weav3r receives requested item IDs and configured preferred trader IDs; TornExchange receives its key       |
| Purpose of Use        | Other: check travel status, compare offers, and help the player prepare a trade                                                                        |
| Key Storage & Sharing | API keys use userscript-manager storage or memory until reload and are sent only to their named service; not shared with other users                   |
| Key Access Level      | Use a Torn API key with Public access; TornExchange key requirements are set by that provider                                                          |

## Torn compliance status

> [!WARNING]
> This request flow avoids fetching Torn HTML, but does not establish Torn approval or guarantee that third-party marketplace data exchange is permitted. Check the current Torn rules and obtain any required manual review before distributing, publishing, or using the script.

No background marketplace refresh or receipt generation is enabled. Review the [Weav3r terms](https://weav3r.dev/terms-of-service) before using its integration.

Entering a Torn API key indicates consent to the documented third-party integrations and data exchanges. The key-entry action does not itself send a request. This consent does not establish Torn approval.

The script does not fetch or parse Torn profile HTML. Live status uses the Torn API and unknown status fails closed. Review the [repository agent instructions](AGENTS.md) and applicable skill files before changing or releasing the script.

Weav3r's documented anonymous limit for default-size item listings is 15 requests per minute, shared with other requests from the same IP. The script's lower page-session limit does not account for other clients. See the [Weav3r API documentation](https://weav3r.dev/api-docs.html) for current provider information.

## Development and verification

The tests have no external dependencies. Check JavaScript syntax and run the focused Node tests with:

```powershell
node --check src\torn-city-smart-trader.user.js
node --test test\script.test.js
```

ESLint and Prettier are development-only dependencies; the shipped userscript does not use them. Install them once, then lint and check formatting:

```powershell
npm ci
npm run lint
npm run format:check
```

Run `npm run format` to apply Prettier formatting. `npm test` runs the review-scoped Node test suite. `npm run test:follow-up` runs preserved deferred cases and is not a release gate until its own follow-up work is completed.

The `ci` GitHub Actions workflow in `.github/workflows/ci.yml` runs on pushes to `main` and on pull requests. It runs these checks in order: lint, format check, syntax check, and tests.

Then test manually on the Torn inventory page with a userscript manager. Verify inventory selection and quantity controls, settings persistence in Tampermonkey and Torn PDA, buyer search and cancellation, and layout at 360px width. Inspect browser console diagnostics without exposing API keys. Do not commit real API keys to the repository.
