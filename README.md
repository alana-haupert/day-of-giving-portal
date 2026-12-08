# USU A Day of Giving: Partner Portal

A static site (GitHub Pages) with sign-in and data in Firebase (Authentication + Cloud Firestore).

## Access levels

| Level | How they get it | What they can do |
| --- | --- | --- |
| Supervisor | Listed in `firestore.rules` (Alana Haupert, Jonathan Young) or added on the Manage page | Change everything: event, contacts, tasks, partners, admin assignments, supervisors |
| Admin | A supervisor assigns their email to a partner on the Manage page | Check off tasks and add notes for their assigned partners only |
| Public | Anyone with the link, no sign-in | See campus-wide and per-partner completion and task lists |

Everyone signs in with an emailed one-time link (Firebase email-link sign-in); there are no passwords.
Access is enforced by `firestore.rules`, not by the page code.

## Files

- `index.html`, `styles.css`, `app.js`: the site
- `firebase-config.js`: the Firebase web app settings (public by design)
- `firestore.rules`: who may read and write what
- `seed.json`: starter tasks, partners and contacts, imported once from the Manage page

## Deploying changes

- Site: commit and push to `main`; GitHub Pages republishes in about a minute.
- Rules: `npx firebase-tools deploy --only firestore:rules`
