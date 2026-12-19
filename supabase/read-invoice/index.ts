// Reads supplier details from a purchase invoice (photo or PDF) with Google Gemini.
// The key stays here as the GEMINI_API_KEY secret; the browser never sees it.
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });

const KEY = Deno.env.get('GEMINI_API_KEY') || '';
const MODELS = (Deno.env.get('GEMINI_MODEL') || 'gemini-3.5-flash-lite,gemini-3.6-flash,gemini-3.8-flash').split(',').map((s) => s.trim()).filter(Boolean);
const OUR = 'Our own companies (the BUYER, never the supplier): Branditude / Excoso (GSTIN 33AAHCB4086D1ZX) and Expert Corporate Solutions (GSTIN 33AAEFE2799Q1ZS), pincode 600077.';

const PROMPT = `This is an Indian GST purchase invoice. Extract the SUPPLIER (seller / the company that issued the invoice) details.
${OUR}
Rules:
- name: the supplier's legal/trade name exactly as printed (not a logo tagline, not an invoice number, not a date).
- addr1, addr2, addr3: the supplier's address split into up to 3 short lines, in order, without the company name, GSTIN, phone or email. Put the city and pincode in the last used line.
- gstin: the supplier's 15-character GSTIN. pincode: 6 digits. mobile: 10 digits without +91, or "". email: or "".
- If a value is not printed, use "".
Return only JSON.`;

const schema = {
  type: 'OBJECT',
  properties: {
    name: { type: 'STRING' }, addr1: { type: 'STRING' }, addr2: { type: 'STRING' }, addr3: { type: 'STRING' },
    gstin: { type: 'STRING' }, pincode: { type: 'STRING' }, mobile: { type: 'STRING' }, email: { type: 'STRING' },
  },
  required: ['name', 'addr1', 'addr2', 'addr3', 'gstin', 'pincode', 'mobile', 'email'],
};

const PURCHASE = `This is an Indian GST purchase invoice. ${OUR}
Extract the whole invoice:
- inv_no: the invoice number. inv_date: the invoice date as YYYY-MM-DD.
- supplier_name and supplier_gstin: the SELLER who issued the invoice (never our own companies). supplier_addr1, supplier_addr2, supplier_addr3: the seller's address in up to 3 short lines without name, GSTIN, phone or email (city and pincode in the last used line). supplier_pincode (6 digits), supplier_mobile (10 digits or ""), supplier_email (or "").
- lines: one entry per product row of the goods table, in order. For each: name (description as printed), hsn (HSN/SAC code digits), qty (number), unit (e.g. NOS, PCS), rate (price per unit before tax, number), taxable (taxable value / amount of that row before tax, number), gst (GST rate % of that row, e.g. 18 or 5; if only CGST and SGST rates are printed, add them). Also suggest, from the product description, brand (the maker or brand name if it is written, else ""), category (a short general product group such as Drinkware, Bags, Stationery, Apparel, Electronics, Gifts) and sub_category (a narrower group such as Bottles, Backpacks, Pens, T-Shirts).
- po_ref: the buyer's purchase order number if it is printed (labels like "PO reference", "PO No", "Your Order No", "Buyer's Order No"); if it only says something like "order by mail", use "".
- cgst, sgst, igst: total tax amounts printed on the invoice (0 if not printed). total: the grand total of the invoice.
Numbers must be plain numbers without commas or currency signs. Skip rows that are only totals, freight notes or blank. Return only JSON.`;
const PURCHASE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    inv_no: { type: 'STRING' }, inv_date: { type: 'STRING' }, supplier_name: { type: 'STRING' }, supplier_gstin: { type: 'STRING' },
    supplier_addr1: { type: 'STRING' }, supplier_addr2: { type: 'STRING' }, supplier_addr3: { type: 'STRING' }, supplier_pincode: { type: 'STRING' }, supplier_mobile: { type: 'STRING' }, supplier_email: { type: 'STRING' },
    lines: { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, hsn: { type: 'STRING' }, qty: { type: 'NUMBER' }, unit: { type: 'STRING' }, rate: { type: 'NUMBER' }, taxable: { type: 'NUMBER' }, gst: { type: 'NUMBER' }, brand: { type: 'STRING' }, category: { type: 'STRING' }, sub_category: { type: 'STRING' } }, required: ['name', 'hsn', 'qty', 'unit', 'rate', 'taxable', 'gst', 'brand', 'category', 'sub_category'] } },
    po_ref: { type: 'STRING' }, cgst: { type: 'NUMBER' }, sgst: { type: 'NUMBER' }, igst: { type: 'NUMBER' }, total: { type: 'NUMBER' },
  },
  required: ['inv_no', 'inv_date', 'supplier_name', 'supplier_gstin', 'lines', 'po_ref', 'cgst', 'sgst', 'igst', 'total'],
};
// a supplier's bill uploaded by staff (Purchase Bills Upload): only the header – who sold, who it is billed to, number, date, total
const PBILL = `Our staff uploaded this file as a supplier's bill for goods or services bought by one of our companies (Expert Corporate Solutions or Branditude). It may be a photo, a scan or a PDF, and it may also be something else uploaded by mistake.
First decide doc_type:
- "tax_invoice": a proper printed (or computer-made) GST tax invoice / bill from a supplier, showing an invoice number, the supplier's name and the supplier's GSTIN.
- "payment_advice": a bank payment advice / transfer receipt / UPI or IMPS screenshot.
- "statement": a statement of account / ledger / outstanding list.
- "handwritten": a handwritten slip, chit or note.
- "quotation": a quotation, proforma, estimate, PO or delivery challan (not a tax invoice).
- "other": a photo of goods, a chat screenshot, a blank or unreadable image, or anything else.
is_invoice: true only for "tax_invoice" where the invoice number and the supplier's 15-character GSTIN can be read. reason: one short sentence on what the document is (and what is missing when is_invoice is false).
Then extract only the header:
- inv_no: the invoice / bill number as printed. inv_date: the invoice date as YYYY-MM-DD.
- supplier_name and supplier_gstin: the SELLER who issued the bill.
- buyer_name and buyer_gstin: the "Bill to" / "Buyer" / "Consignee (Bill to)" party – this is one of our companies.
- enq: an enquiry number if printed near the products or in the remarks (4 to 5 digits, sometimes with -A, -B), else "".
- po_ref: the buyer's PO number if printed, else "".
- total: the grand total of the bill (with GST), a plain number.
Return only JSON.`;
const PBILL_SCHEMA = {
  type: 'OBJECT',
  properties: { doc_type: { type: 'STRING', enum: ['tax_invoice', 'payment_advice', 'statement', 'handwritten', 'quotation', 'other'] }, is_invoice: { type: 'BOOLEAN' }, reason: { type: 'STRING' }, inv_no: { type: 'STRING' }, inv_date: { type: 'STRING' }, supplier_name: { type: 'STRING' }, supplier_gstin: { type: 'STRING' }, buyer_name: { type: 'STRING' }, buyer_gstin: { type: 'STRING' }, enq: { type: 'STRING' }, po_ref: { type: 'STRING' }, total: { type: 'NUMBER' } },
  required: ['doc_type', 'is_invoice', 'reason', 'inv_no', 'inv_date', 'supplier_name', 'supplier_gstin', 'buyer_name', 'buyer_gstin', 'enq', 'po_ref', 'total'],
};
const DC = `This is a delivery challan, sample DC or receipt note for goods (samples) given to or returned by a customer. ${OUR}
Extract: doc_no (the challan / note number), doc_date (YYYY-MM-DD), party (the customer name, never our own companies), lines: one entry per product row with name, qty (number) and value (row value in rupees, number, 0 if not printed). Return only JSON.`;
const DC_SCHEMA = {
  type: 'OBJECT',
  properties: {
    doc_no: { type: 'STRING' }, doc_date: { type: 'STRING' }, party: { type: 'STRING' },
    lines: { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, qty: { type: 'NUMBER' }, value: { type: 'NUMBER' } }, required: ['name', 'qty', 'value'] } },
  },
  required: ['doc_no', 'doc_date', 'party', 'lines'],
};
const PO = `This is a PURCHASE ORDER issued BY one of our own companies TO a supplier (usually printed from Tally). ${OUR}
Extract:
- po_no: the purchase order / voucher number (for example PO/991/26-27). po_date: the PO date as YYYY-MM-DD.
- enq: the enquiry number if printed (often under "Other References", or written like "ENQ-1234" or "8521-D"); the number with any letter suffix (for example 8478 or 8521-D), else "".
- supplier_name and supplier_gstin: the SUPPLIER the order is placed with (printed as "Supplier (Bill from)", "To" or "Vendor"), never our own companies. supplier_addr1, supplier_addr2, supplier_addr3: the supplier's address in up to 3 short lines (city and pincode in the last used line).
- lines: one entry per product row of the goods table, in order. For each: name (the full description; if it wraps over several lines or is split with hyphens, join it back into one readable name, and keep any trailing enquiry number such as "-8478"), hsn, qty (number, the quantity ordered / to bill), unit, rate (price per unit before tax), amount (the row amount before tax), gst (GST rate %). Also suggest, from the product description, brand (the maker or brand name if written, else ""), category (a short general product group such as Drinkware, Bags, Stationery, Apparel, Electronics, Gifts) and sub_category (a narrower group such as Bottles, Backpacks, Pens, Power Banks).
- total: the grand total (with tax).
Numbers must be plain numbers without commas or currency signs. Skip tax, round-off and total rows. Return only JSON.`;
const PO_SCHEMA = {
  type: 'OBJECT',
  properties: {
    po_no: { type: 'STRING' }, po_date: { type: 'STRING' }, enq: { type: 'STRING' }, supplier_name: { type: 'STRING' }, supplier_gstin: { type: 'STRING' },
    supplier_addr1: { type: 'STRING' }, supplier_addr2: { type: 'STRING' }, supplier_addr3: { type: 'STRING' },
    lines: { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, hsn: { type: 'STRING' }, qty: { type: 'NUMBER' }, unit: { type: 'STRING' }, rate: { type: 'NUMBER' }, amount: { type: 'NUMBER' }, gst: { type: 'NUMBER' }, brand: { type: 'STRING' }, category: { type: 'STRING' }, sub_category: { type: 'STRING' } }, required: ['name', 'hsn', 'qty', 'unit', 'rate', 'amount', 'gst', 'brand', 'category', 'sub_category'] } },
    total: { type: 'NUMBER' },
  },
  required: ['po_no', 'po_date', 'enq', 'supplier_name', 'supplier_gstin', 'lines', 'total'],
};
const SALE = `This is an Indian GST SALES invoice issued BY one of our own companies TO a customer (usually printed from Tally). ${OUR}
Extract:
- inv_no: the invoice number (for example ECS/1639/26-27). inv_date: the invoice date as YYYY-MM-DD.
- enq: the enquiry number if printed (often under "Other References", written like "ENQ-8478"); digits only, else "".
- order_no: the "Buyer's Order No." or "Reference No." if printed, else "".
- buyer_name: the customer under "Buyer (Bill to)" (never our own companies). buyer_gstin. buyer_addr1, buyer_addr2, buyer_addr3: the buyer's address in up to 3 short lines (city and pincode in the last used line).
- ship_name and ship_addr1, ship_addr2, ship_addr3: the "Consignee (Ship to)" if it is printed and different, else "".
- lines: one entry per product row of the goods table, in order. For each: name (the full description as printed, keep any trailing enquiry number such as "-8478"), hsn, qty (number), unit, rate (price per unit before tax), amount (row amount before tax).
- total: the grand total.
Numbers must be plain numbers without commas or currency signs. Skip tax, round-off and total rows. Return only JSON.`;
const SALE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    inv_no: { type: 'STRING' }, inv_date: { type: 'STRING' }, enq: { type: 'STRING' }, order_no: { type: 'STRING' },
    buyer_name: { type: 'STRING' }, buyer_gstin: { type: 'STRING' }, buyer_addr1: { type: 'STRING' }, buyer_addr2: { type: 'STRING' }, buyer_addr3: { type: 'STRING' },
    ship_name: { type: 'STRING' }, ship_addr1: { type: 'STRING' }, ship_addr2: { type: 'STRING' }, ship_addr3: { type: 'STRING' },
    lines: { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, hsn: { type: 'STRING' }, qty: { type: 'NUMBER' }, unit: { type: 'STRING' }, rate: { type: 'NUMBER' }, amount: { type: 'NUMBER' } }, required: ['name', 'hsn', 'qty', 'unit', 'rate', 'amount'] } },
    total: { type: 'NUMBER' },
  },
  required: ['inv_no', 'inv_date', 'enq', 'order_no', 'buyer_name', 'buyer_gstin', 'buyer_addr1', 'buyer_addr2', 'buyer_addr3', 'lines', 'total'],
};
// Delivery Request: a file the delivery team uploads after dispatch – a courier docket / LR copy, or our invoice / DC signed by the customer
const DLVDOC = `Our delivery team uploaded this photo or PDF for a delivery of goods to a customer. ${OUR}
First decide doc_type:
- "courier": a courier or transport booking receipt / docket / consignment note / AWB / LR copy (for example ST Courier, DTDC, Professional Couriers, Blue Dart, Delhivery, Trackon, Franch Express, India Post, a lorry transport LR).
- "invoice_ack": a copy of OUR OWN tax invoice or delivery challan (issued by Expert Corporate Solutions or Branditude) that was given to the customer with the goods.
- "other": anything else.
For "courier" fill: courier_name (the courier or transport company brand, e.g. "ST Courier"), docket_no (the consignment / AWB / docket / LR / tracking number exactly, letters and digits only, no spaces), booking_date (YYYY-MM-DD), from_city, to_city, consignee (receiver name), pieces (number of boxes, 0 if not printed), weight (as printed), courier_phone (the courier office phone if printed).
For "invoice_ack" fill: inv_no (invoice or DC number), inv_date (YYYY-MM-DD), customer_name, and decide has_customer_ack:
  true ONLY if the CUSTOMER marked it on receipt: a handwritten signature, a handwritten name or mobile number, a "received" note, or a rubber stamp / seal of a company that is NOT one of our own companies.
  Our own printed or stamped "For Expert Corporate Solutions" / "For Branditude" / "Authorised Signatory" signature or seal does NOT count.
  ack_by (the receiver name written, or ""), ack_mobile (10 digits or ""), ack_date (YYYY-MM-DD or ""), ack_seal (the company name on the customer's seal if readable, or ""), ack_note (one short sentence on what customer mark you see, or why there is none).
Leave fields that do not apply as "" (or 0 / false). Return only JSON.`;
const DLVDOC_SCHEMA = {
  type: 'OBJECT',
  properties: {
    doc_type: { type: 'STRING', enum: ['courier', 'invoice_ack', 'other'] },
    courier_name: { type: 'STRING' }, docket_no: { type: 'STRING' }, booking_date: { type: 'STRING' }, from_city: { type: 'STRING' }, to_city: { type: 'STRING' }, consignee: { type: 'STRING' }, pieces: { type: 'NUMBER' }, weight: { type: 'STRING' }, courier_phone: { type: 'STRING' },
    inv_no: { type: 'STRING' }, inv_date: { type: 'STRING' }, customer_name: { type: 'STRING' }, has_customer_ack: { type: 'BOOLEAN' }, ack_by: { type: 'STRING' }, ack_mobile: { type: 'STRING' }, ack_date: { type: 'STRING' }, ack_seal: { type: 'STRING' }, ack_note: { type: 'STRING' },
  },
  required: ['doc_type', 'courier_name', 'docket_no', 'inv_no', 'has_customer_ack', 'ack_note'],
};
// one PDF can hold several sales invoices (each may run over several pages; Original / Duplicate copies of the same number count once)
const SALES = `This file holds ONE OR MORE Indian GST SALES invoices issued BY one of our own companies TO customers (usually printed from Tally). ${OUR}
Return invoices: one entry per DIFFERENT invoice number, in the order they appear. One invoice can run over several pages: join its product rows. If the same invoice number is printed more than once (Original / Duplicate / Triplicate copies), return it only once.
For each invoice extract:
- inv_no: the invoice number (for example ECS/1639/26-27). inv_date: the invoice date as YYYY-MM-DD.
- enq: the enquiry number if printed (often under "Other References", written like "ENQ-8478"); digits only, else "".
- order_no: the "Buyer's Order No." or "Reference No." if printed, else "".
- buyer_name: the customer under "Buyer (Bill to)" (never our own companies). buyer_gstin. buyer_addr1, buyer_addr2, buyer_addr3: the buyer's address in up to 3 short lines (city and pincode in the last used line).
- ship_name and ship_addr1, ship_addr2, ship_addr3: the "Consignee (Ship to)" if it is printed and different, else "".
- lines: one entry per product row of the goods table, in order. For each: name (the full description as printed, keep any trailing enquiry number such as "-8478" or "-8478-A"), hsn, qty (number), unit, rate (price per unit before tax), amount (row amount before tax).
- total: the grand total.
Numbers must be plain numbers without commas or currency signs. Skip tax, round-off and total rows. Return only JSON.`;
const SALES_SCHEMA = { type: 'OBJECT', properties: { invoices: { type: 'ARRAY', items: SALE_SCHEMA } }, required: ['invoices'] };
// a customer's Purchase Order sent TO us (Customer PO Upload): who ordered, PO number / date, products, values
const CPO = `Our staff uploaded this file as a CUSTOMER'S PURCHASE ORDER: an order placed BY a customer ON one of our companies (Expert Corporate Solutions or Branditude), so our company is the supplier / vendor on it. It may be a photo, a scan, a PDF or a mail print, and it may also be something else uploaded by mistake.
First decide doc_type:
- "purchase_order": a purchase order / work order / service order from a customer to us, showing an order number.
- "quotation": our own quotation, proforma or estimate.
- "invoice": a tax invoice or delivery challan.
- "other": a chat, a mail without order details, a handwritten note, a blank or unreadable image, or anything else.
is_po: true only for "purchase_order" where the order number can be read. reason: one short sentence on what the document is (and what is missing when is_po is false).
Then extract:
- po_no: the customer's PO / order number exactly as printed (for example 4501977015 or PO/CHN/GA/0098/27). po_date: the PO date as YYYY-MM-DD.
- customer_name and customer_gstin: the BUYER who issued the order (never our own companies).
- enq: our enquiry / quotation reference if printed (4 to 5 digits, sometimes with -A, -B), else "".
- lines: one entry per product row, in order: name (full description joined into one readable line), qty (number), unit, rate (price per unit before tax), amount (row value before tax).
- basic: the total before tax (sum of the rows). total: the grand total / net value with tax (0 if not printed).
Numbers must be plain numbers without commas or currency signs. Skip tax, freight-only, round-off and total rows. Return only JSON.`;
const CPO_SCHEMA = {
  type: 'OBJECT',
  properties: { doc_type: { type: 'STRING', enum: ['purchase_order', 'quotation', 'invoice', 'other'] }, is_po: { type: 'BOOLEAN' }, reason: { type: 'STRING' }, po_no: { type: 'STRING' }, po_date: { type: 'STRING' }, customer_name: { type: 'STRING' }, customer_gstin: { type: 'STRING' }, enq: { type: 'STRING' },
    lines: { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, qty: { type: 'NUMBER' }, unit: { type: 'STRING' }, rate: { type: 'NUMBER' }, amount: { type: 'NUMBER' } }, required: ['name', 'qty', 'unit', 'rate', 'amount'] } },
    basic: { type: 'NUMBER' }, total: { type: 'NUMBER' } },
  required: ['doc_type', 'is_po', 'reason', 'po_no', 'po_date', 'customer_name', 'customer_gstin', 'enq', 'lines', 'basic', 'total'],
};
// UPI / bank app payment screenshot or receipt (Santhosh 14-12-2026): matched with expense requests by amount (Import Payment Advice – Expenses)
const UPI = `This is a screenshot or receipt of a payment made from a bank or UPI app (ICICI, HDFC, GPay, PhonePe, Paytm, BHIM, net banking: UPI, IMPS, NEFT, RTGS).
Return:
- is_payment: true only if it shows one money transfer with an amount.
- status: "Success" when it clearly says successful / completed / paid / debited; "Failed" for failed / declined / reversed; "Pending" for pending / processing; else "Unknown".
- amount: the amount paid as a plain number (no commas or ₹).
- paid_to: the name of the person or company the money went TO (beneficiary / payee), as printed. upi_id: their UPI ID or account (masked is fine).
- paid_from: the sender account / UPI ID as printed.
- ref: the transaction reference / UTR / RRN / transaction ID, digits and letters only.
- date: the payment date as YYYY-MM-DD. time: the time as printed.
- note: any remark / message / note typed with the payment, else "".
Never invent values; use "" or 0 when not shown. Return only JSON.`;
const UPI_SCHEMA = { type: 'OBJECT', properties: { is_payment: { type: 'BOOLEAN' }, status: { type: 'STRING', enum: ['Success', 'Failed', 'Pending', 'Unknown'] }, amount: { type: 'NUMBER' }, paid_to: { type: 'STRING' }, upi_id: { type: 'STRING' }, paid_from: { type: 'STRING' }, ref: { type: 'STRING' }, date: { type: 'STRING' }, time: { type: 'STRING' }, note: { type: 'STRING' } },
  required: ['is_payment', 'status', 'amount', 'paid_to', 'upi_id', 'paid_from', 'ref', 'date', 'time', 'note'] };
// Wages sheet from HR (Santhosh 19-12-2026): one employee's wages for some days, each day with ENQ numbers, customer, work, time
// and amount. Becomes a Tally Payment voucher (Dr Wages, Cr bank) with one ENQ / amount / remark line per ENQ (Tally XML Import).
const WAGES = `This is a wages sheet (printed form, often with handwritten ENQ numbers) of an Indian company: one employee's daily wages for a period.
Extract:
- employee: the employee name. department: as printed or "". request_date: as YYYY-MM-DD or "".
- period: the wages period as printed, including handwritten corrections (if a printed period is struck out and another is written, use the written one), e.g. "Dec 5 to 13".
- rate_per_day: wages per day (number, 0 if not printed). total: the TOTAL amount printed at the bottom (number, 0 if not printed).
- rows: one entry per table row (S.No), in order. For each row:
  date: as YYYY-MM-DD (the sheet uses DD/MM/YYYY).
  enqs: every enquiry number written in the ENQ NO cell of that row (usually 4 digits, sometimes with a letter suffix like 6663-D). Read handwriting carefully; one string per number. Several numbers are often joined with a handwritten "&" (it can look like an 8, a g or an S between or after numbers): that is not a digit and not a number. If instead of a number the row has a handwritten code such as "ECS" or "Br. Only" (in the ENQ or CUSTOMER cell), return that code alone, in capitals, as the one enq (e.g. "ECS", "BR ONLY"). [] if nothing is written.
  customer: the customer name(s) as written. work: the WORK text as written. time: the time text as written (e.g. "9.30 am-6.30pm =9"). hours: the number of hours (e.g. 9 or 8.5, 0 if not shown). amount: the AMOUNT of the row (number).
Also include any extra row written by hand below the table (for example "6) 04/12/26 9.30-6.30 =9 550") as a normal row. If a different total is written by hand near the bottom (e.g. next to Accounts), use that as total.
Numbers must be plain numbers without commas. Never invent rows or values; use "" or 0 when not shown. Return only JSON.`;
const WAGES_SCHEMA = { type: 'OBJECT', properties: { employee: { type: 'STRING' }, department: { type: 'STRING' }, request_date: { type: 'STRING' }, period: { type: 'STRING' }, rate_per_day: { type: 'NUMBER' }, total: { type: 'NUMBER' },
  rows: { type: 'ARRAY', items: { type: 'OBJECT', properties: { date: { type: 'STRING' }, enqs: { type: 'ARRAY', items: { type: 'STRING' } }, customer: { type: 'STRING' }, work: { type: 'STRING' }, time: { type: 'STRING' }, hours: { type: 'NUMBER' }, amount: { type: 'NUMBER' } }, required: ['date', 'enqs', 'customer', 'work', 'time', 'hours', 'amount'] } } },
  required: ['employee', 'department', 'request_date', 'period', 'rate_per_day', 'total', 'rows'] };
const KINDS: Record<string, [string, unknown]> = { wages: [WAGES, WAGES_SCHEMA], upi: [UPI, UPI_SCHEMA], sales: [SALES, SALES_SCHEMA], supplier: [PROMPT, schema], purchase: [PURCHASE, PURCHASE_SCHEMA], dc: [DC, DC_SCHEMA], po: [PO, PO_SCHEMA], sale: [SALE, SALE_SCHEMA], dlvdoc: [DLVDOC, DLVDOC_SCHEMA], pbill: [PBILL, PBILL_SCHEMA], cpo: [CPO, CPO_SCHEMA] };

async function ask(model: string, mime: string, data: string, ms: number, prompt = PROMPT, sch: unknown = schema) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
    signal: AbortSignal.timeout(ms),
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: mime, data } }, { text: prompt }] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: sch },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j?.error?.message || `Gemini error ${r.status}`), { status: r.status });
  const txt = j?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || '').join('') || '';
  return JSON.parse(txt);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const ck = req.headers.get('x-cron-key');
    let ok = false;
    if (ck) {
      const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
      const { data: s } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle();
      ok = !!s?.v && s.v === ck;
    } else {
      const caller = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } });
      const { data: { user } } = await caller.auth.getUser();
      ok = !!user;
    }
    if (!ok) return json({ error: 'Please sign in again.' }, 401);
    const body = await req.json().catch(() => ({}));
    if (body.action === 'status') return json({ ready: !!KEY });
    if (!KEY) return json({ error: 'not_configured' }, 503);
    if (body.action === 'classify') {
      // brand / category / sub category for new stock items (from product names only)
      const names = (Array.isArray(body.names) ? body.names : []).map((x: unknown) => String(x).slice(0, 300)).slice(0, 100);
      if (!names.length) return json({ ok: true, result: [] });
      const cats = (Array.isArray(body.cats) ? body.cats : []).map(String).slice(0, 200), brands = (Array.isArray(body.brands) ? body.brands : []).map(String).slice(0, 300);
      const prompt = `For each product name below, suggest brand (the maker or brand name if it is in the name, else ""), category (a short general product group) and sub_category (a narrower group). Prefer these existing categories when one fits: ${JSON.stringify(cats)}. Prefer these existing brands when one fits: ${JSON.stringify(brands)}. Return a JSON array in the same order, one object per product.\nProducts:\n${names.map((n: string, i: number) => `${i + 1}. ${n}`).join('\n')}`;
      const sch = { type: 'ARRAY', items: { type: 'OBJECT', properties: { brand: { type: 'STRING' }, category: { type: 'STRING' }, sub_category: { type: 'STRING' } }, required: ['brand', 'category', 'sub_category'] } };
      for (const m of MODELS) {
        try {
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY }, signal: AbortSignal.timeout(20000),
            body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: sch } }) });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) continue;
          return json({ ok: true, model: m, result: JSON.parse(j?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || '').join('') || '[]') });
        } catch (_) { /* next model */ }
      }
      return json({ error: 'Could not suggest groups.' }, 502);
    }
    // Expense Request by voice (Santhosh 09-12-2026): the user speaks the request (Tamil, English or both); the reply fills the form.
    if (body.action === 'voice_exp') {
      const amime = String(body.mime || '').split(';')[0], adata = String(body.data || '');
      if (!/^audio\/(webm|ogg|mp4|mpeg|mp3|wav|x-wav|aac|x-m4a|m4a)$/.test(amime)) return json({ error: 'Send a voice recording.' }, 400);
      if (!adata || adata.length > 14_000_000) return json({ error: 'The recording is too long.' }, 400);
      const today = /^\d{4}-\d\d-\d\d$/.test(String(body.today || '')) ? String(body.today) : new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
      const debits = (Array.isArray(body.debits) ? body.debits : []).map((x: unknown) => String(x).slice(0, 60)).slice(0, 30);
      const prompt = `This recording is an employee of an Indian company speaking an EXPENSE REQUEST (money to be paid for an expense). They may speak Tamil, English or a mix (Tanglish).
Today is ${today}. Fill the request form:
- transcript: what was said, written as heard (Tamil words in Tamil script are fine).
- ed: the request date as YYYY-MM-DD. "today"/"இன்னைக்கு" = today, "yesterday"/"நேத்து" = the day before; if no date is said, use today.
- en: the enquiry number if said (digits, with a letter suffix if said, e.g. 8115 or 8115-A; "ENQ" or "என்க்வயரி" before it). Else "".
- db: "Debit To" – pick exactly one of ${JSON.stringify(debits)} that matches what the expense is for (e.g. courier/porter/delivery → Delivery Charges, food/tea/snacks for staff → Staff Welfare, printing/xerox/stationery → Printing and Stationeries, loading/unloading → Loading and Unloading Charges, labour/daily wages → Wages). If none fits, "Others".
- pt: "Paid To" – the person or company the money goes to, as spoken. Else "".
- pu: "Purpose" – a short English phrase of what the expense is for.
- am: the amount in rupees as a plain number (convert Tamil or English number words, e.g. "ஆயிரத்து ஐநூறு" = 1500, "two and a half thousand" = 2500). 0 if not said.
- pr: priority "High" if they say urgent/அவசரம்/immediately, "Low" if they say no hurry, else "Medium".
- rm: any other useful detail in short English (e.g. bill number, place, vehicle). Else "".
Never invent values that were not said, except the date (today) and priority (Medium). Return only JSON.`;
      const sch = { type: 'OBJECT', properties: { transcript: { type: 'STRING' }, ed: { type: 'STRING' }, en: { type: 'STRING' }, db: { type: 'STRING' }, pt: { type: 'STRING' }, pu: { type: 'STRING' }, am: { type: 'NUMBER' }, pr: { type: 'STRING', enum: ['High', 'Medium', 'Low'] }, rm: { type: 'STRING' } },
        required: ['transcript', 'ed', 'en', 'db', 'pt', 'pu', 'am', 'pr', 'rm'] };
      let lastV: Error | null = null; const tv = Date.now();
      for (const m of MODELS) {
        const left = 38_000 - (Date.now() - tv); if (left < 4_000) break;
        try { return json({ ok: true, model: m, result: await ask(m, amime, adata, Math.min(left, 20_000), prompt, sch) }); }
        catch (e) { lastV = e as Error; console.log('gemini voice', m, lastV.message); }
      }
      return json({ error: lastV?.message || 'Could not understand the recording.' }, 502);
    }
    const mime = String(body.mime || '');
    const data = String(body.data || '');
    if (!/^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/.test(mime)) return json({ error: 'Send a photo or a PDF.' }, 400);
    if (!data || data.length > 14_000_000) return json({ error: 'The file is too large (max about 10 MB).' }, 400);
    const kind = KINDS[String(body.kind || 'supplier')] || KINDS.supplier;
    // whole request must finish well inside the app's 40 s wait
    const t0 = Date.now();
    let last: Error | null = null;
    for (let i = 0; i < MODELS.length; i++) {
      const slow = body.kind === 'sales' || body.kind === 'wages';
      const m = MODELS[i], left = (slow ? 52_000 : 38_000) - (Date.now() - t0);
      if (left < 4_000) break;
      // a slow or busy model must leave time for the next one (07-12-2026: one model timed out and used the whole wait)
      const cap = i < MODELS.length - 1 ? Math.min(left, slow ? 30_000 : 17_000) : left;
      try { return json({ ok: true, model: m, ms: Date.now() - t0, result: await ask(m, mime, data, cap, kind[0], kind[1]) }); }
      catch (e) { last = e as Error; console.log('gemini', m, last.name, last.message); if ((e as { status?: number }).status === 400 && !/model/i.test(last.message)) break; }
    }
    return json({ error: last?.message || 'Could not read the invoice.' }, 502);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
