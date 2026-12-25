# Second copies of uploaded files

The daily backup workflow (`backup.yml`, job `files`) keeps a second copy of
uploaded documents, invoices and receipts on the data branch.

- `file-backups/current/…` mirrors the upload folders.
- `file-backups/removed/<date>/…` holds what was deleted or replaced on that
  date. It is kept for 90 days, then removed.

Copies stay encrypted, and an unchanged file takes no extra space.

## Bringing a file back

On GitHub, switch to the data branch, find the file under
`file-backups/removed/<date>/`, and put it back at the same path without that
prefix. Then re-attach it in the app if the record no longer lists it.

## Limits

- A file added and deleted between two daily runs has no copy.
- "Delete Permanently" in the app still leaves the encrypted copy for 90 days.
- After a key change, copies set aside earlier are locked with the old key.
- The copies are in the same repository. They do not protect against losing the
  repository or someone misusing the access token. For that, download the files
  now and then with "Download All (Decrypted ZIP)" in Settings and keep the ZIP
  somewhere private.
