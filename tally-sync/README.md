# Tally auto sync

Every 30 minutes, `ExpertOne-TallySync.ps1` runs on the Tally cloud PC. It asks TallyPrime (`http://localhost:9000`) what changed since the last run and sends only that to ExpertOne:

- **Vouchers changed** (any date in the last 365 days): sends the Day Book XML for just those days. It is the same file as Day Book → Alt+E → XML (Data Interchange).
- **A ledger or group changed:** sends the List of Accounts XML.

The `tally-drop` edge function stores each file in the private `tally-inbox` bucket and adds a row to `public.tally_inbox`. ExpertOne imports it on one computer where an Admin has turned on **Backup Download → Tally auto sync → Turn auto import on on this computer**. It uses the same code as the manual "Import Tally XML (all vouchers)" and "Import Tally ledgers (XML)" buttons. That ExpertOne tab must stay open.

## Setup on the Tally PC (one time)

1. In TallyPrime, go to F1 → Settings → Connectivity → Client/Server configuration. Set TallyPrime acts as: **Both**, Port: **9000**.
2. Copy `ExpertOne-TallySync.ps1` and `Install-ExpertOneSync.ps1` to `C:\ExpertOneSync\`.
3. Open PowerShell and run:
   ```
   powershell -ExecutionPolicy Bypass -File C:\ExpertOneSync\Install-ExpertOneSync.ps1
   ```
   Paste the sync key (the `TALLY_DROP_KEY` secret of the Supabase project) when it asks. The installer:
   - runs the sync once, sending the last 2 days and the ledgers as a test;
   - adds the Windows task "ExpertOne Tally Sync", which runs every 30 minutes.
4. See what each run did in `C:\ExpertOneSync\sync.log`.

To stop the sync, run:

```
schtasks /Delete /TN "ExpertOne Tally Sync" /F
```

## Notes

- The first big load (one year, about 521 MB) is still a one-time manual import. After that, only changes are sent.
- Tally must be open with the company loaded. A run that fails sends the same changes again on the next run.
- Only `<SVCURRENTCOMPANY>` names that contain "Expert" or "Branditude/Excoso" are mapped to the two ExpertOne companies, the same as the manual import.
- A voucher deleted in Tally is not removed from ExpertOne yet. That is the next step: a nightly list of all voucher IDs.
- If a voucher that is already in ExpertOne is edited in Tally, the import updates only what the manual import updates: print details and bill-wise details.
