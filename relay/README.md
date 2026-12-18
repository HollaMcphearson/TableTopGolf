# Sharing courses and designs with friends

Friends open the course designer from the game's website (Settings → Developer → Open course designer), or the
**Share your design** box in the same tab, and press **Send for approval**. Their change arrives here as a
**pull request**. Merge it and it is in the game for everyone about a minute later; close it to turn it down.
Each pull request has a **Try it first** link that opens the game with the change, without saving anything.

How it works:

- `relay/worker.js` runs on Cloudflare (free). It holds the GitHub token, checks the course code, and opens the pull requests.
- `.github/workflows/apply-submissions.yml` runs when a pull request is merged. It moves the change into
  `courses/pack.json` and `courses/src/` (courses) or `layout.json` (designs), and tidies up old pictures.
- `courses/config.json` tells the game and the designer where the relay is.

## One-time setup

1. **GitHub token.** github.com → your picture → Settings → Developer settings → Personal access tokens →
   Fine-grained tokens → Generate new token. Name it `Table Top Golf relay`, pick an expiry, choose
   *Only select repositories* → `TableTopGolf`, and under Repository permissions set **Contents: Read and write**
   and **Pull requests: Read and write**. Copy the token (it starts with `github_pat_`).
2. **Cloudflare.** Sign up free at dash.cloudflare.com. Workers & Pages → Create → Create Worker → name it
   `ttg-relay` → Deploy → Edit code. Replace everything with `relay/worker.js` and press Deploy.
3. **Settings for the worker.** The worker → Settings → Variables and secrets → Add:
   - `GITHUB_TOKEN` (Secret): the token from step 1
   - `COURSE_CODE` (Secret): the code you give friends
   - `TRUSTED_CODE` (Secret, optional): a second code whose changes skip approval
   - `REPO` (Text): `HollaMcphearson/TableTopGolf`
4. **Tell the game.** Put the worker's address (like `https://ttg-relay.yourname.workers.dev`) in
   `courses/config.json` as `"relay"`.
5. **Let the tidy-up action save.** Repository → Settings → Actions → General → Workflow permissions →
   *Read and write permissions* → Save.

To stop sharing, delete `"relay"` from `courses/config.json`, or change `COURSE_CODE` to take the code away from people.
