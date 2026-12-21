# Bar billing pilot at one outlet

Use one business date with one full pilot shift. Reconciliation covers all drawers at the outlet for that date. If other shifts trade, keep their records too. Leave other outlets unchanged.

## Before opening

- Record the outlet, business date, day-start hour, manager and drawer. Keep the approved sample bills and tax calculations with the shift records.
- Confirm the outlet has the Bar Billing add-on. Turn on Inventory and enable Bar Billing in Marketplace → Add-ons. This unlocks setup. Earlier live configurations need a local rules review before new service.
- In Catalog → Bar setup verify the station, printer, serving sizes, recipes, prices, tax profiles and approved billing mode. Check routing in test mode and cancel test tickets before live service.
- In Configure live billing, check the outlet state or UT against the licensed premises. Record the licence type, number, local rule reference and the date range covered by both the licence and the review. Set the locally approved minimum age for all alcohol and verify recipients before confirming each round. Enter daily opening and closing times in IST and all applicable dry dates. Check the outlet PC clock. Reopen setup to refresh the displayed status.
- Confirm a single daily window, full-day closures and one price treatment (included or added) match the outlet's rules. Enter a default alcohol rate and override rates by product as needed. A blank field inherits the default and a zero explicitly means zero. All sizes of a product share the same rate.
- Choose combined or separate invoices. In separate mode, send the items, select **Separate alcohol invoice** on the order, and settle both tabs from Tables. Check both invoice numbers. Food and restaurant-taxed mixers remain on the original tab. Alcohol-only orders already have their own invoice.
- Review [the signed calendar feed](bar-regulations.md) or maintain dry dates manually if no feed is configured. The app records the manager's review. It does not verify permissions with authorities or independently verify age. The order records the staff account, confirmation time and required age without collecting customer identity details. Keep any additional required controls in place.
- Clear pending drinks before stopping service or replacing a policy. Stopping clears the active profile. Blocked pending drinks require review and may need cancellation. Already sent drinks retain their original tax terms for settlement.
- Record opening quantities by hand. Compare against Inventory → Bar stock, including shared cocktail ingredients and sealed packages. Resolve differences before taking orders.
- Activate live billing only at the approved outlet. Keep a separate tally of servings, receipts, waste, sealed returns and payments throughout service.

## During service

Compare a mixed bill against the approved example, including the tax split, rounding, printed receipt and reprint. Check each payment mode against the drawer or payment record. Complete bills include food. Bar sales in the report cover only the bar lines.

For a controlled rehearsal use a test database. With 750 ml opening stock, two 30 ml servings and one 60 ml serving leave 630 ml after billing. Cancelling the last serving unpoured leaves 690 ml. Discarding it leaves 630 ml with 60 ml sold and 60 ml wasted. A financial credit alone does not return stock.

## Before the business date changes

1. Finish pending rounds and settle or cancel open tabs. Record waste and physical returns separately. Finish all drawer handovers.
2. Count stock independently after the last movement. Use Inventory → Bar stock → Count for each used ingredient, including exact matches. Recount after subsequent movements. Expected stock includes shared outlet movements and excludes the day's bar count adjustments. Review every difference in Physical counts, even if differences cancel out.
3. In Cash drawer refresh the business date. Export the day-end CSV and compare servings, credits, taxes, payments and stock against the manual records. Check the outlet totals against all bills and the bar lines against the serving tally.
4. Explain discrepancies in the close note. If satisfied, select the pilot sign-off and close the day. Verify the saved review, manager, timestamp and CSV. A changed report requires another review. Closing without sign-off leaves that date unsigned.
5. Keep the saved CSV, sample invoice numbers, independent counts and exception notes together. Resolve outstanding issues before enabling another outlet.

## Stop procedure

Disable new bar orders in Catalog → Bar setup. Confirm new drinks are unavailable, finish existing tabs using their saved prices and recipes, and check historical receipts. Preserve the shift records for follow-up.
