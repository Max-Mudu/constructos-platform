# ConstructOS public website

Static pages for the public website: plain HTML and one stylesheet. No build step, no scripts,
no forms, no cookies, no trackers, no outside fonts or CDNs. Light and dark follow the
visitor's system setting.

Pages: `index.html` (home), `features.html`, `pricing.html`, `contact.html` (request a demo,
by email), `onboarding.html`, `support.html`, `privacy.html` and `terms.html` (drafts, pending
legal review), `404.html`. Each page carries its own header and footer: change a menu item in
every file.

## Before publishing

- Replace `&lt;domain&gt;` in every `.html` file with the real domain (it appears in the sign-in
  link `https://app.<domain>/login` and in `sales@<domain>` and `support@<domain>`).
- Confirm or change the sales and support addresses and add support hours (`support.html`).
- Replace the placeholder logo (the inline SVG in each page header and `favicon.svg`) if there is
  an official one.
- `privacy.html`: replace the placeholder `[link to the privacy notice draft, to be added]` with
  the reviewed privacy notice (or a link to it) and remove the draft notes.
- `terms.html`: replace the placeholder `[link to the terms of service draft, to be added]` with
  the reviewed terms of service (or a link to it) and remove the draft notes.
- Pricing is per active site; no amounts until the owner publishes them.
- Change "coming soon" for the mobile apps only after they are live in Google Play and the App
  Store, and add the store links then.
- Every feature claim must stay something the product does today.

## Preview and serve

Preview: `python -m http.server 8080` in this folder, then open http://127.0.0.1:8080/.

Production: the deploy publishes this folder. `deploy/Caddyfile` serves it at `SITE_DOMAIN`
(`stack.env`), with `www.` redirected there, and `deploy/compose.yml` mounts the deployed
release's own `site/` folder read-only, so the website always matches the deployed commit and
a rollback also returns the website. This README is in the folder but answers 404. Nothing is
copied by hand.
