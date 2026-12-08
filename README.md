# Jimmy web chat
`index.html` runs on GitHub Pages. `worker.js` runs on Cloudflare Workers and holds the keys. Never commit keys to this repo.

## Setup
1. Cloudflare dashboard: create a Worker, paste in `worker.js`, deploy.
2. Worker Settings, Variables and Secrets. Add as secrets: `GEMINI_API_KEY_1`, `GEMINI_API_KEY_2`, `OPENROUTER_API_KEY`, `UPSTASH_URL`, `UPSTASH_TOKEN`, `SITE_PASSWORD` (long, not 1234).
3. Add variable `ALLOWED_ORIGIN` = `https://bentleyplayz59-creator.github.io`
4. GitHub repo Settings, Pages: deploy from branch `main`, root folder.
5. Open the site, enter the Worker address and password, then paste your system_prompt.txt into Settings and save.
