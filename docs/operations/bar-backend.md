# Bar API

Use a bearer session from the bar server. Send a fresh UUID as `clientRef` for each distinct POST or PATCH mutation. Reuse it with the original body when retrying. Transfers use the tab and restaurant order IDs as their retry key. Prices are integer INR paise. Each line's local tax is added to its price and rounded once to the nearest paise.

| Method and path | Request or result |
| --- | --- |
| POST /api/bar/products | Supply name, unit (`ml` or `pcs`), bottle capacity, opening stock in that unit, taxName, taxBp (100 = 1%) and servings containing name, units and price. Use capacity and serving size 1 for mixers. |
| GET /api/bar/products | Returns products and servings. Join servings by product_id. |
| PATCH /api/bar/products/:id or /api/bar/servings/:id | Change taxName and taxBp on a product, or price on a serving. Draft lines retain their original terms. |
| POST /api/bar/tabs | Supply name and optional local tableId. GET the collection for open tabs or GET an individual tab for its lines and totalPaise. |
| POST /api/bar/tabs/:id/lines | Add a servingId and qty. PATCH a line by ID to change qty or DELETE it to discard. |
| POST /api/bar/tabs/:id/serve | Supply lineIds for this round. A shortage leaves the whole round in draft. |
| POST /api/bar/tabs/:id/cancel | Cancel a tab before its first pour. |
| POST /api/bar/tabs/:id/checkout | Supply payments with mode and amountPaise and the current shiftId for cash. Returns the paid MasalaPOS bill. |
| POST /api/bar/tabs/:id/transfer | Supply the open restaurant orderId. Returns the tab and transfer state. |

The product ID is its stock-item ID. Use the existing stock balance, movement history and authorized adjustment APIs for receiving and corrections. The existing receipt, print, credit-preview and refund APIs accept the returned bill ID. Served drinks stay deducted after a refund.

## Restaurant pairing

Set the same high-entropy `MASALAPOS_BAR_PAIRING_KEY` on both servers. Set `MASALAPOS_RESTAURANT_URL` on the bar to the restaurant's HTTPS origin (HTTP loopback is also supported). Restart both servers. Use one key per restaurant and keep it on the servers.

Submit the open restaurant order ID to the bar transfer endpoint. The bar saves the target and locks local checkout before contacting the restaurant. A confirmed invalid target releases the tab. The bar retries after connection failures every 15 seconds, including after restart. Keep the pairing and destination stable while transfers are outstanding.

Use the restaurant bill-preview and checkout endpoints for the combined payment. The preview includes food and served drinks, with named bar taxes in the receipt. Restaurant discounts, GST and service charges apply to the food portion. After payment the bar records the restaurant bill ID when it next reconciles. Print and refund the bill at the restaurant. The bar owns the pour and stock history.
