# How to set up and pack a finished good

Use one Item Master SKU for the product, one active manufacturing BOM for that SKU, and an approved packing option for each combination you sell. A second capacity for the same box or bag is a separate option. Each option points to the packaging stock item with the correct dimensions and brand.

## Set up your Blanket

1. Open **Items → Item Master** and select **FGBLHT128GC00FA0025**. It identifies the 1425-grade Blanket with density 128 and dimensions 7300 × 610 × 25 mm. Its stock unit is one roll. Each roll also carries its measured kg.
2. Open **Bill of materials → New BOM**. If the SKU already has an active BOM, work from its revision and retain the existing production materials. For an output basis of **1 roll**, choose the exact plastic bag Item Master SKU, set its quantity to **1 nos**, and set **Consume at** to **Packing**. For a basis of ten rolls, set ten bags. Select **Create draft BOM** and then **Activate draft**. A SKU can have historical revisions and one active BOM.
3. Open **Packing options → Add packing option** on the same item. Search for an active packaging material by name or SKU. The picker excludes materials in this product’s current active BOM. For a box or woven bag, choose the exact outer SKU, enter how many rolls fit in it, and select **Save option**. Use the SKU, dimensions and brand to distinguish boxes with the same name.

Example setup. Use the actual capacity and material SKU approved by your factory for each row.

| Item Master material selected in Packing choice | Example units per pack | Material issued when closing the pack |
| --- | ---: | --- |
| Plain woven bag | 2 rolls | The plain woven bag sized for those Blanket rolls |
| Branded woven bag | 2 rolls | The branded woven bag of the approved size |
| Plain box | 2 rolls | The plain box sized for those Blanket rolls |
| Branded box | 2 rolls | The branded box of the approved size |

For a Board that also sells in a **Plain box**, open the **Board SKU’s** packing options and choose the **Board-sized box SKU**. If both products actually use the same physical box, select the same material SKU in both options. To complete Board production as loose stock for later boxing, configure its outer packing option first, then activate a Board BOM containing its batch-release materials. A legacy Board BOM with packing components continues to issue them during its existing packing step.

## Close a box of two individually weighed rolls

1. Receive the two accepted Blanket rolls through the normal production workflow. Each gets an individual serial and weight. With the Blanket BOM above the ERP issues two plastic bags.
2. Open **Inventory → Operations → Packing** and select the Blanket SKU. Choose the finished-stock and packaging-stock warehouses and **Plain box · 2 rolls per pack**. Enter a unique **New physical pack reference** such as `D23-001` and write that reference on the box.
3. Scan each roll into **Unit serial numbers**, one per line. Select **Post this pack**. The stock lot is `PK-D23-001`. If a response is lost, retry with the **same reference and contents**.

| What to check | Expected result |
| --- | --- |
| Finished stock | Two rolls of the same SKU before and after closing |
| Roll identity and kg | Both original serials and their measured weights follow the box |
| Packaging consumed | Two plastic bags at receipt and one plain box at closure |
| Duplicate submission | The original movement is returned. Additional material issued is zero |

For a lot-tracked product such as Module Strip, choose the source lot and enter the **actual number of pieces** in the pack. The selected capacity is the intended number of pieces. A short final pack records its actual contents and consumes one outer. This web operation packs stock already received. The existing Pi integration still interprets a new code-4 weighing as two strips. Entering a web pack capacity does not change that weighing contract.

## Sell and dispatch

In **Sales Orders → New sales order**, select the SKU, packing option and quantity in its stock unit. To sell one two-roll plain box and one two-roll woven bag, enter two lines for the same Blanket SKU, each for two rolls with its respective packing option. The sales quantity is four rolls. Dispatch checks the packing on the scanned rolls or the available closed lots. Billing uses the finished units. A change to an option creates a new revision and existing order lines retain the packing revision originally chosen.

For a new sale where a customer specifies packing, use the web order screen. Clients submitting only an item and quantity must also send the selected option and revision once the SKU has packing options.

## Prepare an existing installation

Before switching production to this backend, activate a BOM for each in-house finished SKU that will be produced, check that the exact packaging SKUs have stock in the issuing warehouse, and verify that the packing option unique index is installed. The existing read-only `npm run audit:gateway-inventory` command reports finished SKUs missing an effective BOM and Blanket BOMs with invalid base packing. Review those results in the intended environment.

If a weighing already exists in the gateway recovery queue, correct its missing BOM, material or stock, then use **Inventory → Operations → Gateway Recovery → Retry selected** on the original record. Entering a second weighing for that roll can duplicate production.

The Node.js endpoint `GET /gateway/products/{sku}/packing-options` uses the existing gateway authentication and configured company. It returns choices available for use, with their option IDs, codes, capacities and revisions. For an option configured with the Item Master picker, `packingSku` identifies the selected material. When `baseOnly` is true, the existing inner bag supplies the packaging and `outerSku` is empty. Older base-bag options inherit the bag from the BOM and also have an empty `packingSku`. Today the operator selects packing in the web ERP.
