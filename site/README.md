# ConstructOS public website

Static pages for the public website at https://constructos.co.ke: plain HTML, one stylesheet and
images. No build step, no scripts, no forms, no cookies, no trackers, no web fonts and nothing
loaded from other websites.

## Pages

`index.html` (home), `features.html`, `onboarding.html`, `pricing.html`, `contact.html` (request a
demo, by email), `support.html`, `privacy.html` and `terms.html` (drafts, pending legal review),
`404.html`. Each page carries its own header and footer: change a menu item in every file.
`sitemap.xml` lists the public pages and `robots.txt` points to it: add a new page to the sitemap.
`404.html` is served for any missing path, so its links and assets use absolute paths (`/...`).

## What the pages must keep to

The production server (`deploy/Caddyfile`) sends a strict Content-Security-Policy for the
website. Within it:

- No `<script>`, no `style="..."` attributes and no `<style>` elements: all styling lives in
  `assets/site.css`. The small-screen menu is a `<details>` element, so it needs no script.
- Stylesheet and images come from this folder only: no `data:` URLs, CDNs or remote images.
- No web fonts (the policy has no `font-src`): the stylesheet uses the system font stack.

Files under `assets/` are cached for a day. After changing `assets/site.css`, raise the `?v=`
number in the stylesheet link of every page that has one, so visitors get the new file at once.
`privacy.html` and `terms.html` link the stylesheet without a version and are left unchanged until
their reviewed texts are published.

## Images

- `assets/img/screens/` (web app) and `assets/img/mobile/` (Android and iPhone apps): product
  screens taken from a local copy of ConstructOS filled with fictitious sample data. Each comes as
  WebP in two widths plus a JPEG fallback. Never use screens of the live system.
- `assets/img/photos/`: construction photography used under the Pexels License. Photographer,
  source page, licence and download date of every photo are in `assets/img/CREDITS.md`; add a row
  there for any new photo.
- `assets/img/og-image.jpg`: the 1200 x 630 picture shown when a page is shared.

## Before changing the content

- Every feature claim must stay something the product does today and that is switched on in
  production.
- Pricing is per active site; no amounts until the owner publishes them.
- The apps are "coming soon to Google Play and the App Store". When they are live, change that
  wording and fill the hidden `store-badges` block in `index.html` and `features.html` (a comment
  marks the place) with the store links and the official badge artwork.
- Support hours are not shown; add them to `support.html` once they are agreed.
- `privacy.html` and `terms.html`: replace the placeholders with the reviewed texts (or links to
  them) once their legal review is complete, and remove the draft notes.

## Preview and serve

Preview: `python -m http.server 8080` in this folder, then open http://127.0.0.1:8080/. That
server sends no Content-Security-Policy, so check new work against the production headers too.

Production: the deploy publishes this folder. `deploy/Caddyfile` serves it at `SITE_DOMAIN`
(`stack.env`), with `www.` redirected there, and `deploy/compose.yml` mounts the deployed
release's own `site/` folder read-only, so the website always matches the deployed commit and
a rollback also returns the website. This README is in the folder but answers 404. Nothing is
copied by hand.
