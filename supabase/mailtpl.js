// Payment mail body. Used by the app preview (outstanding/index.html) and by the mail service (supabase/send-mail). Keep both copies identical.
// kind: 'inv' = invoice copy mail (first mail), 'out' = outstanding mail (first mail, overdue),
//       'fu'  = follow-up before the due date, 'rem' = Reminder N after the due date.
function mailBody(party, rows, kind, remN, today){
  const E = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const M3 = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const DS = s => { if (!s) return '—'; const [y, m, d] = s.split('-'); return d + '-' + M3[+m - 1] + '-' + y.slice(2); };
  const DN = s => { const [y, m, d] = s.split('-').map(Number); return Math.floor(Date.UTC(y, m - 1, d) / 864e5); };
  const N2 = n => (n || 0).toLocaleString('en-IN', {minimumFractionDigits:2, maximumFractionDigits:2});
  const RS = n => '₹' + Math.trunc(n || 0).toLocaleString('en-IN');
  const T = DN(today), od = e => e.due ? T - DN(e.due) : null, left = e => e.due ? DN(e.due) - T : null;
  const total = rows.reduce((a, e) => a + (e.amount || 0), 0), over = rows.some(e => e.due && e.due < today);
  if (kind === 'out' && !over) kind = 'fu';
  if (kind === 'fu' && over) kind = 'rem';
  if (kind === 'ack' && over) kind = 'rem';
  const td = 'border:1px solid #000;padding:5px 10px;';
  const th = (t, x) => `<th style="${td}font-weight:normal;text-align:center${x || ''}">${t}</th>`;
  const lastCol = (kind === 'inv' || kind === 'ack') ? '' : (over ? 'Overdue (days)' : 'Due in (days)');
  const cell = e => (kind === 'inv' || kind === 'ack') ? '' : `<td style="${td}text-align:center">${!e.due ? '—' : over ? (od(e) > 0 ? od(e) : '—') : (left(e) === 0 ? 'Today' : left(e))}</td>`;
  const cols = (kind === 'inv' || kind === 'ack') ? 4 : 5;
  const body = rows.map(e => `<tr><td style="${td}text-align:center">${DS(e.date)}</td><td style="${td}text-align:center">${E(e.ref || '—')}</td><td style="${td}text-align:right">${N2(e.amount)}</td><td style="${td}text-align:center">${DS(e.due)}</td>${cell(e)}</tr>`).join('');
  const tot = rows.length > 1 ? `<tr><td style="${td}font-weight:bold" colspan="2">Total</td><td style="${td}text-align:right;font-weight:bold">${N2(total)}</td><td style="${td}" colspan="${cols - 3}"></td></tr>` : '';
  const table = `<table style="border-collapse:collapse;font-family:Verdana,Arial,sans-serif;font-size:13px;margin:10px 0"><tr><td colspan="${cols}" style="${td}text-align:center;font-weight:bold">${E(party)}</td></tr><tr>${th('Date')}${th('Inv Num')}${th((kind === 'inv' || kind === 'ack') ? 'Amount' : 'Pending Amt')}${th('Due Date')}${lastCol ? th(lastCol, ';font-style:italic') : ''}</tr>${body}${tot}</table>`;
  const p = t => `<p style="margin:0 0 12px">${t}</p>`;
  const sign = (kind === 'inv' ? p('Thank you for your business.') : p('Thank you for your cooperation.')) + `<p style="margin:0">Best Regards,<br>Accounts Department<br>Expert Corporate Solutions</p>`;
  const inv = rows.length > 1 ? 'invoices' : 'invoice', are = rows.length > 1 ? 'are' : 'is';
  const odDays = rows.map(od).filter(x => x > 0), maxOd = odDays.length ? Math.max(...odDays) : 0;
  const dd = rows.map(left).filter(x => x != null), dmin = dd.length ? Math.min(...dd) : null;
  if (kind === 'inv') return p('Dear Sir/Madam,') + p(`Please find attached our ${inv} for your reference. Kindly account the same in your books.`) + table +
    p('Kindly arrange the payment on or before the due date as per the agreed payment terms.') + sign;
  if (kind === 'ack') return (remN ? `<div style="text-align:center;font-weight:bold;font-size:15px;margin:0 0 12px">${remN <= 5 ? 'Follow-up ' + remN : 'Reminder ' + (remN - 5)}</div>` : '') + p('Dear Sir/Madam,') +
    // polite requests, no questions (Santhosh, 06-12-2026)
    p('Greetings from Expert Corporate Solutions.') +
    p(`We have supplied the material against the ${inv} listed below, and the invoice ${rows.length > 1 ? 'copies have' : 'copy has'} been shared with you for your reference.`) + table +
    p(`We kindly request you to acknowledge the receipt of the above ${inv} and confirm that ${rows.length > 1 ? 'they have' : 'it has'} been accounted in your books.`) +
    p(`We also request you to kindly arrange the payment of ${RS(total)} on or before the due date, as per the agreed payment terms.`) +
    p(`In case ${rows.length > 1 ? 'these invoices are' : 'this invoice is'} handled by another person or team at your end, we request you to kindly share their email ID, so that we may coordinate with them directly.`) +
    p('Your acknowledgement at your earliest convenience would be greatly appreciated.') +
    p('Thank you for your continued support and cooperation.') + `<p style="margin:0">Best Regards,<br>Accounts Department<br>Expert Corporate Solutions</p>`;
  // overdue reminder: polite but asks for immediate release; no date question, no "other person" line (Santhosh, 06-12-2026)
  if (kind === 'rem') return `<div style="text-align:center;font-weight:bold;font-size:15px;margin:0 0 12px">Reminder ${remN || 1}</div>` + p('Dear Sir/Madam,') +
    p('Greetings from Expert Corporate Solutions.') +
    p(`This is a kind reminder that the payment against the ${inv} listed below has crossed the due date, as per the agreed payment terms.`) + table +
    p(`As the due date has already passed, we kindly request you to release the overdue payment of ${RS(total)} immediately.`) +
    p('In case the payment has already been released, we request you to kindly share the payment details (UTR number and date), so that we may reconcile the same at our end.') +
    p('We look forward to your prompt support in this regard.') +
    p('Thank you for your continued cooperation.') + `<p style="margin:0">Best Regards,<br>Accounts Department<br>Expert Corporate Solutions</p>`;
  if (kind === 'out') return p('Dear Sir/Madam,') + p(`This is a gentle reminder regarding the outstanding ${inv} below, which ${are} still pending for payment.`) + table +
    p(`The payment of ${RS(total)} is currently overdue by ${odDays.length > 1 && new Set(odDays).size > 1 ? 'up to ' : ''}${maxOd} days against the agreed payment terms.`) +
    p('We kindly request you to check the status and arrange for the payment release at the earliest. Also, please share the confirmed payment release date so that we can update our records accordingly.') + sign;
  // payment follow-up before the due date: polite requests, asks for the payment release date (Santhosh, 06-12-2026)
  return `<div style="text-align:center;font-weight:bold;font-size:15px;margin:0 0 12px">Payment Follow-up</div>` + p('Dear Sir/Madam,') +
    p('Greetings from Expert Corporate Solutions.') +
    p(`This is a gentle reminder that the payment against the ${inv} listed below will become due ${dmin === 0 ? 'today' : dmin == null ? 'soon' : 'in ' + dmin + ' day' + (dmin === 1 ? '' : 's')}, as per the agreed payment terms.`) + table +
    p(`We kindly request you to arrange the payment of ${RS(total)} on or before the ${rows.length > 1 ? 'respective due dates' : 'due date'}, as per the agreed payment terms.`) +
    p('We also request you to kindly share the expected date of payment release, so that we may update our records accordingly.') +
    p('In case the payment is handled by another person or team at your end, we request you to kindly share their email ID, so that we may coordinate with them directly.') +
    p('Your confirmation at your earliest convenience would be greatly appreciated.') +
    p('Thank you for your continued support and cooperation.') + `<p style="margin:0">Best Regards,<br>Accounts Department<br>Expert Corporate Solutions</p>`;
}
// What the next mail of a thread is. After the due date: Reminder N (payment). Invoice / acknowledgement threads, until the
// customer acknowledges and while the due date is more than 7 days away: acknowledgement mail N (Follow-up 1–5, then Reminder 1, 2 …).
// Otherwise a payment follow-up (the daily run sends it from 7 days before the due date).
function nextKind(t, rows, today){
  if (!t) return null;
  const over = rows.some(e => e.due && e.due < today);
  if (over) return {kind:'rem', remN:(t.remCount != null ? t.remCount : Math.max(0, (t.count || 1) - 1)) + 1};
  const T = dnK(today), dd = rows.filter(e => e.due).map(e => dnK(e.due) - T), dmin = dd.length ? Math.min(...dd) : null;
  if ((t.type === 'inv' || t.type === 'ack') && !t.ackAt && (dmin == null || dmin > 7)) return {kind:'ack', remN:(t.ackCount || 0) + 1};
  return {kind:'fu', remN:0};
}
const dnK = s => { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return Math.floor(Date.UTC(y, m - 1, d) / 864e5); };
const ackLabel = n => n <= 5 ? 'Follow-up ' + n : 'Reminder ' + (n - 5);
