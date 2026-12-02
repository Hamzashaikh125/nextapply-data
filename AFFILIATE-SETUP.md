Fill affiliate_url in CONFIG after each program approves you, re-run the builder, commit the ZIP contents and deploy. Boxes are idempotent and carry a commission disclosure.

The config itself lives in the data repo at `public/data/admin/affiliates.json`
(the admin plane of the single `public/data/` folder — it moved there from the
repo-root `data/` twin on 2026-12-02, together with every other admin file).
Point the builder at that path: `public/data/admin/affiliates.json`.

The builder's OTHER outputs are unchanged — the published records it rewrites
still go to `public/data/opportunities/<slug>.json` and
`public/data/articles/<slug>.json`, and the published index to
`public/data/index.json`.
