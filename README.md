# MSU Moorhead WOWY 26-27

Passcode-protected lineup site for MSU Moorhead men's basketball. It is built from the official Stat Crew play-by-play on msumdragons.com.

- `index.html` is the whole site. It asks for the passcode, decrypts `data.json` in the browser and computes every number from the rows.
- `data.json` holds every game, encrypted with the site passcode.

## Automatic updates

`.github/workflows/site.yml` runs every morning at about 5:20 a.m. Moorhead time. Each run does this:

1. It reads MSUM's schedule page and finds any box score that isn't in `data.json` yet. It skips the exhibition, and it leaves a game played that day for the next morning.
2. It adds each new game with `tools/update.mjs`. That script runs `index.html`'s own import code, the same code the Admin tab uses for a saved box score page.
3. It compares the game with its box score: the final score and every MSUM player's counting stats. A game that doesn't match is left out, and the run is marked failed, so GitHub emails you.
4. It re-encrypts `data.json` with the passcode in the `WOWY_PASS` secret, saves it, and publishes the site.

The job builds on whatever `data.json` is in the repo. You can still edit in Admin, download `data.json` and upload it here, and the job carries on from your file. Every upload is published by the same workflow.

**Run it by hand:** go to Actions > "Update and publish site" > Run workflow. Tick "Test only" to re-read the newest game already on the site and compare it with its box score, without saving anything.

**Changing the passcode:** download `data.json` from Admin with the new passcode and upload it here. Then change the `WOWY_PASS` secret to match, under Settings > Secrets and variables > Actions.

**Changing `index.html`:** a new page must keep the `__wowyCore` hook at the end of its script, or the job stops with a message saying so.

**Off-season:** GitHub pauses scheduled workflows in public repositories after 60 days without activity. To restart, open the Actions tab and click "Enable workflow".
