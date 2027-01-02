# Sales book for the web ERP

These workflows cover domestic INR sales for a regular GST supplier using forward charge. Use an isolated test company to compare sample vouchers with the accountant’s books before cutover. Keep existing invoice numbering in mind. The ERP starts separate annual series and has no knowledge of voucher numbers assigned by Tally.

## Which entry to use

| Situation | Start here | How inventory changes |
| --- | --- | --- |
| Rolls are already dispatched | Sales → New invoice → completed dispatch | One invoice consumes the billing link for the full dispatch. Only the earlier dispatch issued stock. |
| Invoice before delivery | Sales → New invoice → bill before dispatch | Billing changes the sales book only. Use the existing sales order and complete its dispatch to issue stock. Sales → Awaiting dispatch → open the invoice and link the completed sales order dispatch. |
| Service only | Sales → New invoice → services | Enter description, six-digit SAC beginning with 99, unit, quantity, rate and GST. Service lines do not move stock. |
| Receipt against a bill | Sales → Outstanding bills → invoice | Record a cash or bank receipt up to the positive balance. Enter the bank reference for bank payments. |
| Price or tax adjustment | Open the original invoice → credit or debit note | These are financial adjustments only. Warehouse handling of physical goods returns is separate. |
| Credit due to a customer | Open the invoice → refund | Repay up to the existing credit balance. |
| Posting mistake | Open the voucher → reverse | A dated counter-entry preserves the original. It releases an invoice’s billing link and leaves any stock issue intact. Reverse active adjustments or payments in reverse order first. |

Only office users with appropriate grants can open the sales book. The owner has access. Assign **sales:read** for reports and vouchers, **sales:post** for posting and linking, **sales:reverse** for reversals, **sales:close** for permanent closure through a past date and **sales:gst** for external submission. Each of these grants includes reading the book. Sales order and dispatch access stay independent. Period closure affects this sales book only, including reversals. It has no reopen function.

## Deliver one sales order in multiple trucks

In **Sales Orders**, open the order and assign a truck, warehouse and loader. Enter only the quantities for that vehicle, in the sales line's unit and packing choice. Assignment does not issue stock. For 300 rolls, assign 180 to the first vehicle; the other 120 can be assigned to a second vehicle now or later. Cancelling an open truck frees its assigned quantity, not quantities already shipped.

In the warehouse app, open the assigned vehicle. The loading target is that truck's quantity, not the full order. Scan serialized rolls; confirm physical quantities for unlabelled items. A pending phone scan is not a server confirmation. Reconnect and sync all pending scans before completing the truck. If a request timed out after the server recorded a scan, retrying that same label on that truck does not count it twice.

Completing truck one issues 180 rolls and leaves the sales order **Partially dispatched**. Completing truck two issues the final 120 and marks the order **Dispatched**. Reopening or retrying completion does not create a second stock issue. For dispatch-first billing, select each completed truck separately. Matching one bill-first invoice to several trucks is not supported.

Developer verification: with the [disposable local replica set](./local-performance-checkpoint.md) running, use `DISPATCH_LOCAL_MONGO_TEST=1 node --test --test-concurrency=1 test/dispatchMongo.test.js test/partialDispatchConcurrencyMongo.test.js test/itemDeletionBlockersMongo.test.js` from `backend-api`. These tests use generated orders, stock and users on loopback, not the configured ERP database.

## Before posting a sales voucher

1. Check INR and Indian addresses on the company and customer. Set the supplier GSTIN, billing address with city, state and PIN, and customer registration details in Business Partners. Check that blanket items are sellable with a base unit of roll. Quantity comes from dispatch for completed loads. Bill-first quantities use whole rolls. There is no reservation when billing.
2. Verify the customer, place of supply, delivery address, HSN or SAC, rates, discount and applicable tax with your accountant. Place of supply is editable because billing state alone cannot determine every transaction. Customer credit terms supply an initial due date. GSTIN format checks do not prove active registration. GST rates are entered by the operator. The system does not infer them from HSN.
3. Review the calculated lines and posting. Credit sales debit receivables. Cash or bank sales also settle them in the same voucher. A local sale splits the rate between CGST and SGST or UTGST. Interstate sales use IGST. Rounding occurs in paise per line and component. Optional invoice rounding posts the difference to the round-off account. A final full credit consumes outstanding line tax and any remaining invoice round-off.
4. Check the separate April–March series for invoices (SI), receipts (RC), refunds (RF), credit notes (CN), debit notes (DN) and reversals (RV). Each starts at 000001 per company and year, for example SI/2526/000001. Check that the series is unused by other systems before any issue. Do not enter the same sale separately in the dispatch and bill-first workflows.
5. Compare the register, outstanding balances as of a selected date, customer ledger, day book, sales trial balance and GST by HSN/SAC against independently calculated examples. Select a customer name in the register to open the ledger. The trial balance covers the sales subledger only. Inventory valuation stays in the existing inventory system. CSV exports include every filtered page and express amounts in rupees.
6. Test a power or network interruption in a test environment. If a posting has no confirmation, check the register and retry the saved request in the same tab. Creating another invoice with a fresh request ID can duplicate a sale. For bill-first goods, the ERP warns about matching unlinked bills when a new invoice is raised from a dispatch.

## Tax documents

Printing a review copy or posting a sales voucher sends nothing to the government. See the [NIC setup and verification guide](sales-nic.md) before connecting any taxpayer. Only the explicit GST action requests an IRN for an eligible B2B invoice or tax note. The road e-way bill action uses a successfully registered IRN for goods. Keep billing and shipping addresses the same for this integration. Test prints and documents without a production IRN remain marked for review. A production registration or uncertain submission blocks ordinary reversal. An ambiguous outcome requires portal reconciliation. A pending claim remains blocked even after a server crash.

## Boundaries

This is a sales subledger. Full company financial statements, opening-balance migration, cash or bank reconciliation, customer advances, multiple bill allocations in one receipt, Tally synchronization, automatic rate or filing-eligibility determination, statutory returns, physical sale returns, partial or combined dispatch matching, exports, SEZ, reverse charge, cess, TDS/TCS, multiple GST registrations, foreign currency, government cancellations and standalone e-way bills are outside this implementation. Never use a sales reversal to simulate a government cancellation or a stock return.

Workflow references include [TallyPrime sales](https://help.tallysolutions.com/sales-of-goods-services/), [delivery notes](https://help.tallysolutions.com/delivery-note/) and [CBIC invoice particulars](https://cbic-gst.gov.in/gst-invoice-rules.html). These references give context for the design. Have the accountant verify applicability, timing and current requirements for the business.
