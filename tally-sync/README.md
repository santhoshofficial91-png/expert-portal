# Tally auto sync

`ExpertOne_TallySync.tdl` is loaded in TallyPrime. No program is needed on the Tally server, only this TDL. While TallyPrime is open, it runs every 30 minutes. You can also run it at once from **Gateway of Tally → ExpertOne Sync Now**.

For each open company named at the top of the TDL (Expert / Branditude), it sends:

- **Vouchers:** the Day Book XML (Data Interchange) of each date that has vouchers entered or altered since the last run (Tally AlterID), within the last 365 days. The first run sends the last 2 days as a test.
- **Ledgers:** the List of Accounts XML, when a ledger or group changed.
- **Alive signal:** a small signal every run, so ExpertOne shows when Tally was last heard.

The TDL sends with TallyPrime's `HTTP Post` to the `tally-drop` edge function. The key goes in `?k=`, and the answer is XML with `<STATUS>1</STATUS>`. The function keeps each file in the private `tally-inbox` bucket and lists it in `public.tally_inbox`.

ExpertOne imports the files on one computer where an Admin has turned on **Backup Download → Tally auto sync → Turn auto import on on this computer**. It uses the same code as the manual "Import Tally XML (all vouchers)" and "Import Tally ledgers (XML)" buttons, and that ExpertOne tab must stay open.

## Setup

1. Set the Supabase secret `TALLY_DROP_KEY` (Edge Functions → Secrets) to a long random key.
2. Put the same key in `EO Key` at the top of the TDL. **Never commit the TDL with the real key: this repository is public.**
3. Check that the company names under `EO Co Expert` and `EO Co Branditude` match Tally exactly.
4. Load the TDL in TallyPrime: F1 → TDLs & Add-ons → F4 Manage Local TDLs → load on startup: Yes → path of the file. Then restart TallyPrime.
5. Go to Gateway of Tally → **ExpertOne Sync Now**. A message shows what was sent.

`ExpertOne-TallySync.ps1` and `Install-ExpertOneSync.ps1` do the same job from a Windows script. Use them only where programs can run on the Tally PC.

## Notes

- The first big load (one year) is still a one-time manual import. After that, only changes are sent.
- A voucher deleted in Tally is not removed from ExpertOne yet. That is the next step.
- If a voucher that is already in ExpertOne is edited in Tally, the import updates only what the manual import updates: print details and bill-wise details.
- The TDL saves its last AlterIDs in TallyPrime's settings on that computer. If a send fails, that run's changes are not sent again by themselves. Use ExpertOne's manual import for those days.

## Plan B: folder sync (when Tally on Cloud cannot reach the internet)

1. On your own computer create the folder `D:\ExpertOneSync`. Connect to Tally on Cloud with Remote Desktop with your drives shared
   (the cloud server sees it as `\\tsclient\D\ExpertOneSync`).
2. Load `ExpertOne_FolderSync.tdl` in TallyPrime. Every 30 minutes (and on Gateway of Tally → **ExpertOne Export Now**) it writes
   `EO_<Expert|Branditude>_DayBook.xml` (vouchers of the last 7 days of the open company) with TDL file writing
   (Tally's Export cannot be started from a TDL there). ExpertOne turns it into normal Tally XML before importing.
3. Ledgers: export Display → List of Accounts → Alt+E → XML into the same folder when needed.
4. In ExpertOne (Chrome or Edge, Admin) → Backup → **Tally folder sync** → Choose folder → `D:\ExpertOneSync`. Keep the tab open:
   any changed XML in the folder is imported within 2 minutes; an unchanged one is not imported again.
