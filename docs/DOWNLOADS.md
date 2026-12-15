# Downloads and installation

## Get the source

Open the repository, choose **Code → Download ZIP**, and extract it. If the repository is private, sign in with an account that already has access. A source ZIP contains the project files; it does not install Node.js, Python, native tools, provider keys or models.

Follow [Getting started](GETTING_STARTED.md) for this project. Keep the extracted folder somewhere you can find again. Do not launch directly from an archive preview.

## Large applications and models

Large installers, dependency folders, model weights and live user data are not attached here. Use the project-specific packaging instructions below when a build is needed. A successful build still needs the documented installation checks before being shared with colleagues.

## This project

The web app is configured separately for its database and approved source access. The Chrome source is in `extension/`; `npm run package-extension` creates a ZIP. Existing ZIPs in the repository are historical artifacts: check the app’s required extension version before using one.

### Update an existing unpacked installation

Keep the folder Chrome already loads. In `chrome://extensions`, open this connector's Details and copy **Loaded from**. Run `npm run update-extension -- --target "/absolute/loaded/folder" --dry-run` to verify it, then repeat without `--dry-run` to install. The updater verifies the ZIP against the checked-out source, refuses downgrades or new permissions, and saves the previous folder beside the installation. It keeps Chrome's loaded path and extension identity stable; browser storage holds the existing connection settings.

The successful installation saves that path privately in `data/extension-installation.json` (excluded from Git). Future updates use `npm run update-extension` after preparing a verified package. Finish by clicking **Reload** on the existing extension, then reload the dashboard and open Studio pages. Do not remove and re-add the extension. This is a local assisted update, not automatic Chrome distribution.

## Sharing

This repository is public. Never attach credentials, private account exports or personal data to a release.
