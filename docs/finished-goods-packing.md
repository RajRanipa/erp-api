# How to set up and pack a finished good

During BOM setup, item activation and reactivation can proceed while you prepare recipes. Open each active manufactured finished good in Item Master and save its BOM as a draft. If the SKU already has an effective BOM, production continues to use that revision while you edit the draft. Activate the draft after reviewing its materials and quantities. The existing ERP receipt logic can then use the new revision.

## Set up your Blanket

1. Open **Items → Item Master** and select **FGBLHT128GC00FA0025**. It identifies the 1425-grade Blanket with density 128 and dimensions 7300 × 610 × 25 mm. Its stock unit is one roll. Each roll also carries its measured kg. For a new SKU, complete review and approval first.
2. Open **Bill of materials → New BOM**. If the SKU already has a draft, choose **Edit draft**. To change an active BOM, choose **New revision** and retain the existing production materials. For an output basis of **1 roll**, choose the exact plastic bag Item Master SKU, set its quantity to **1 nos**, and set **Consume at** to **Packing**. For a basis of ten rolls, set ten bags. Save the draft.
3. Check the component SKUs, quantities and consumption stages. Select **Activate draft** when production should use that recipe. The item stays active throughout. A roll sold in its standard plastic bag needs only the base packing from its BOM.
4. For a box or woven bag on Scale 1, open **Packing options** on the same Blanket SKU. Edit an existing option or add one. Choose the exact outer material SKU, enter the rolls per pack, select the matching HMI packing type and save the active option. Match the family, branding, size and print used on the floor. Each HMI type and capacity can identify one active outer option per finished SKU. Options without an HMI assignment remain available for manual packing.

Example setup. Use the actual capacity and material SKU approved by your factory for each row.

| Item Master material selected in Packing choice | Example units per pack | Material issued when closing the pack |
| --- | ---: | --- |
| Plain woven bag | 2 rolls | The plain woven bag sized for those Blanket rolls |
| Branded woven bag | 2 rolls | The branded woven bag of the approved size |
| Plain box | 2 rolls | The plain box sized for those Blanket rolls |
| Branded box | 2 rolls | The branded box of the approved size |

For a Board that also sells in a **Plain box**, open the **Board SKU’s** packing options and choose the **Board-sized box SKU**. If both products actually use the same physical box, select the same material SKU in both options. To complete Board production as loose stock for later boxing, configure its outer packing option first, then activate a Board BOM containing its batch-release materials. A legacy Board BOM with packing components continues to issue them during its existing packing step.

## Close a box of two individually weighed rolls

On the Scale 1 HMI, choose **Box – Plain** (type 5) and **2** rolls per pack. Weigh and label each roll individually and place both consecutive matching rolls in the same physical box. The Pi sends two weighing IDs with a shared pack ID and positions 1 and 2. Each receipt issues its own BOM bag and returns its own serial and measured weight to the Pi for printing. After both have posted, Node closes the pack and issues one approved plain box. Keep one physical pack open at a time on this stream. The campaign shift records show whether the outer pack is waiting, closed or needs review.

For packing in the web ERP, use the following procedure.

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

In **Sales Orders → New sales order** on web or phone, select the finished SKU and quantity in rolls. If the Blanket has a valid active BOM that consumes one Plastic Bag per roll, **Plastic bag only** is selected by default. This is the inner bag already issued from the BOM, not unpacked stock or an extra bag to consume. It needs no duplicate packing-option setup. Sales displays packing type and brand, not the packaging material’s SKU.

If the customer wants a box or woven bag, select that approved outer option. Separate lines may repeat the same finished SKU with different packing choices. For example, one two-roll plain box and one two-roll woven bag are two order lines, each for two rolls. Dispatch checks each scanned roll or closed lot against its ordered packing, then billing uses the finished units. The order pins the outer option revision, or the BOM revision and exact bag for **Plastic bag only**. Editing later configurations does not change orders already confirmed.

If the BOM cannot verify the inner bag, the picker does not invent a default. For items that require an explicit packing choice, select a valid configured option before confirming.

## Prepare an existing installation

The API publishes the Gateway permissions in the role editor at startup. Existing staff roles keep their grants. Assign **View Gateway Recovery** (`gateway:read`) to staff who review pending records. Add **Retry gateway records** (`gateway:replay`) for staff who may retry postings and select a running campaign when the original is unavailable. Retrying requires both permissions. Manual production receipts and inventory permissions do not grant Gateway Recovery access. Workspace owners retain access.

For staff to receive gateway review alerts, assign **Receive operations alerts** (`notifications:operations`) and **View Gateway Recovery**. The automatic retry worker and Pi ingestion continue independently of staff permissions.

The Pi saves each weighing. If the Blanket has no active BOM covering its weighing time, Node holds the original weighing in Gateway Recovery and alerts the owner. Stock, packaging deductions and the roll label wait for a successful receipt. In **Items → Bill of materials**, activate the correct revision for that weighing. The record becomes eligible for automatic retry every five minutes. To retry immediately, select the original weighing in **Inventory → Operations → Gateway Recovery** and choose **Retry selected**. The Pi receives the label once inventory posts.

If the Blanket has an active BOM but the HMI packing choice or capacity does not match an approved option, Node posts the roll, issues the BOM's inner packaging and releases the roll label. It also alerts the owner about the unmatched choice. The outer material remains unissued. After confirming which outer was used, post it against the existing roll serials in **Inventory → Operations → Packing**.

For owner app alerts, enable the operations notification worker (`ERP_OPERATION_NOTIFICATIONS_ENABLED=true`) and push delivery on the owner's registered device.

Before deployment, run `npm run audit:gateway-inventory` from the backend with the intended company's environment. The audit is read-only. Check `gatewaySetupReady`, then verify that the selected bag has available stock in the issuing warehouse. The audit lists unfinished catalog work under `finishedGoodsMissingEffectiveBom`. You can complete that list SKU by SKU after deployment. When setting up outer packing options for sales, verify that the packing option unique index is installed.

For the current blanket batch, select the bag SKU the line is consuming. If a BOM revision changes the bag during that batch, Node keeps rolls with different bags in separate stock lots. After deployment, follow the next normal roll through the ERP inventory receipt and compare its serial with the printed label. A repeated Pi request returns the original committed serial and label job.

If a weighing already exists in the gateway recovery queue, correct its missing BOM, material or stock, then use **Inventory → Operations → Gateway Recovery → Retry selected** on the original record. Entering a second weighing for that roll can duplicate production.

The installed HMI sends type 1 for plastic bag, 2 for branded woven bag, 3 for plain woven bag, 4 for branded box and 5 for plain box. **Plastic Bag · 1** uses the active BOM directly. The Pi sends `packingTypeCode` and `unitsPerPack`. The Node endpoint `GET /gateway/products/{sku}/packing-options` returns configured options, the selected material SKU, revision, capacity and assigned `hmiPackingType`. The separate `choiceCode` field is the ERP option code used by older gateway installations. The two codes may differ for the same option.
