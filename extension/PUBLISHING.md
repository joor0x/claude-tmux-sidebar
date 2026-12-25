# Publishing guide — TmuxAgents

## 0. Verify package metadata

Originally forked from `Danesed/claude-tmux-sidebar`, published as
`joor0x.tmux-agents` from the `joor0x/claude-tmux-sidebar` repository.

## Releasing (automated)

Pushing a `v*` tag runs `.github/workflows/release.yml`, which checks, packages,
attaches the `.vsix` to a GitHub Release and publishes it to the Visual Studio
Marketplace (VS Code) and Open VSX (VSCodium / Cursor).

```bash
# from extension/: bump package.json only (npm does not commit or tag from a subfolder)
npm version minor --no-git-tag-version     # skip if package.json already has the version
git commit -am "chore: release X.Y.Z"
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin main vX.Y.Z
```

The two publish steps are independent: without `VSCE_PAT` the Marketplace step
(and the run) fails, but Open VSX is still published.

One-time setup: create the `joor0x` publisher (section 2) and the `joor0x`
Open VSX namespace (section 4), then store the tokens as repository secrets:

```bash
gh secret set VSCE_PAT -R joor0x/claude-tmux-sidebar
gh secret set OVSX_PAT -R joor0x/claude-tmux-sidebar
```

The sections below describe the manual equivalent.

## 1. Publish the source on GitHub

```bash
cd claude-tmux-sidebar
git add -A && git commit -m "TmuxAgents v1.0.0"
git branch -M main
git remote add origin https://github.com/joor0x/claude-tmux-sidebar.git
git push -u origin main
```

(Optional) tag releases and attach the `.vsix` to a GitHub Release.

## 2. Create a Marketplace publisher (one time)

1. Sign in at https://marketplace.visualstudio.com/manage with a Microsoft
   account.
2. **Create publisher** — the **ID** you choose goes into `package.json`
   (`"publisher"`).
3. Create an **Azure DevOps Personal Access Token (PAT)**:
   https://dev.azure.com → User settings → Personal Access Tokens → New Token →
   Organization: **All accessible**, Scope: **Marketplace → Manage**. Copy it.

## 3. Log in and publish

```bash
npm i -g @vscode/vsce          # or use npx
vsce login YOUR_PUBLISHER_ID   # paste the PAT
vsce publish                   # reads version from package.json
```

Bump + publish in one step later:

```bash
vsce publish patch   # 0.5.0 -> 0.5.1   (also: minor / major)
```

Or upload the `.vsix` manually at https://marketplace.visualstudio.com/manage.

## 4. (Optional) Open VSX — for Cursor / VSCodium users

One time:

1. Sign in at https://open-vsx.org with GitHub.
2. In the profile settings, link an Eclipse account (with the same GitHub
   username filled in) and sign the **Publisher Agreement**. Publishing is
   rejected without it.
3. Create a token under **Settings → Access Tokens**.
4. Create the namespace; it must match `"publisher"` in `package.json`.

```bash
read -rs OVSX_PAT && export OVSX_PAT       # keeps the token out of shell history
npx ovsx create-namespace joor0x
npx ovsx publish tmux-agents-<version>.vsix
```

Creating a namespace does not make it verified. To get the verified badge, claim
ownership with an issue at https://github.com/EclipseFdn/open-vsx.org/issues.

## 5. Checklist before publishing

- [ ] `publisher`, `repository`, `homepage`, `bugs` updated
- [ ] real `icon.png` (≥ 128×128) in place
- [ ] `README.md` looks right (it's the Marketplace page)
- [ ] `npm run check` passes
- [ ] `TESTING.md` smoke test passes for both tabs and scrolling
- [ ] `CHANGELOG.md` updated
- [ ] `npm run package` (from `extension/`) builds with no errors
- [ ] installed the built `.vsix` and smoke-tested on a real remote machine
- [ ] LICENSE present (MIT)
