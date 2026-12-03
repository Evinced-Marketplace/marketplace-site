# marketplace.evinced.com

Source for [marketplace.evinced.com](https://marketplace.evinced.com): policies, guides and tips for the products in the Evinced Marketplace.

Built with [Astro Starlight](https://starlight.astro.build) and the [starlight-blog](https://github.com/HiDeoo/starlight-blog) plugin. Every push to `main` publishes to GitHub Pages through `.github/workflows/site.yml`; every pull request must build.

## Layout

| Path | What lives there |
| --- | --- |
| `src/content/docs/policies/<product>/` | Privacy, security and terms pages, one folder per product |
| `src/content/docs/guides/<product>/` | Setup and how-to guides, one folder per product |
| `src/content/docs/blog/` | Tips and release notes. Each post needs a `date` in its frontmatter |
| `src/assets/guides/<product>/<assistant>/` | Guide screenshots, imported by the guide pages and optimised at build time |
| `src/components/Figure.astro` | Shows a guide screenshot at a set width, with an optional caption |
| `src/styles/evinced.css` | Evinced brand colours and fonts, and the guide screenshot styles |
| `astro.config.mjs` | Site settings and the sidebar. Add new policy and guide pages to the sidebar here |

## Work on it

```bash
npm ci
npm run dev       # local preview at http://localhost:4321
npm run build     # the same build CI runs
```

## Rules

The rules for changing the site live in [`CLAUDE.md`](CLAUDE.md).

## Guide PDFs

A guide can offer a PDF copy, kept in `public/guides/<product>/<assistant>.pdf` and linked from the page. Nothing rebuilds it: print it again whenever you change the guide, its screenshots or the print rules. Print it from the built site:

```bash
npm run build
npx astro preview --port 4329 --background   # returns once the server is up
node scripts/guide-pdf.ts http://localhost:4329/guides/site-scanner-mcp/microsoft-365-copilot/ \
  public/guides/site-scanner-mcp/microsoft-365-copilot.pdf
npx astro preview stop
```

The script runs Chrome headless with a throwaway profile; set `CHROME` to the binary if it isn't the default macOS Chrome. It stops without writing the PDF when the page doesn't load, answers an HTTP error, or has an image that fails. The print rules at the end of `src/styles/evinced.css` keep each figure, table and aside on one page, and keep a field name with the value under it.
