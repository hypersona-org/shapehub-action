# Hypersona ShapeHub action

Checks, drafts and releases the shape package your `hypersona.json` describes, on [Hypersona](https://hypersona.org) ShapeHub. It runs the CLI of `@hypersona-org/sdk`, so a build does what `hypersona publish --draft` and `hypersona release` do on your computer.

```yaml
- uses: hypersona-org/shapehub-action@v1
  with:
    base: https://app.hypersona.org
    publish-key: ${{ secrets.HYPERSONA_PUBLISH_TOKEN }}
```

With the default `mode: auto`, the step does one thing for each event:

| Event | What happens |
| --- | --- |
| A pull request | The package is checked. Nothing is saved. |
| A push to the default branch | The package is saved as a draft, which only your own account can use. Saving it again replaces it. |
| A tag that starts with `v` | The tagged commit is saved as the draft once more, then released as the version, which never changes. |
| `pull_request_target` | Nothing is sent, since that event runs with your secrets. Set `mode` to choose otherwise. |
| Anything else | The package is checked. |

A version that is already published is left alone, so a push after the release passes without sending anything.

## Before you start

1. Describe your package under `publish` in `hypersona.json` (`name`, `version`, `files`), with your developer name in `developer`. `npx hypersona shapes init shapes/<name>.ttl --base https://app.hypersona.org --developer <you> --package <name>` writes a package file to start from.
2. Make a publish key at Publish keys in the developer area (`/admin/developer/publish-keys`). It is shown once, as `hsp_...`. Every key ends, after 1 to 365 days, so make a new one before then and replace the secret.
3. Keep the key in a repository secret, such as `HYPERSONA_PUBLISH_TOKEN`.
4. Install the SDK in your project (`npm install --save-dev @hypersona-org/sdk`) and run `npm ci` before the step, or name a version with `sdk-version`.

## A complete workflow

This one publishes to production and staging alike, each with its own key, and checks after a release that the bindings you generated match what production serves.

```yaml
name: Shapes

on:
  push:
    branches: [main]
    tags: ['v*']
    paths: [hypersona.json, shape/**, .github/workflows/shapes.yml]
  pull_request:
    paths: [hypersona.json, shape/**, .github/workflows/shapes.yml]

permissions:
  contents: read

jobs:
  shapes:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        include:
          - name: production
            base: https://app.hypersona.org
            secret: HYPERSONA_PUBLISH_TOKEN
          - name: staging
            base: https://app.staging.hypersona.org
            secret: HYPERSONA_STAGING_PUBLISH_TOKEN
    name: ${{ matrix.name }}
    # A tag pushed with its main commit starts two runs: queue them, so the draft is saved before the release.
    concurrency:
      group: shapes-${{ matrix.name }}
      cancel-in-progress: false
    steps:
      - uses: actions/checkout@v5
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - uses: hypersona-org/shapehub-action@v1
        with:
          base: ${{ matrix.base }}
          publish-key: ${{ secrets[matrix.secret] }}
          verify-bindings: ${{ matrix.name == 'production' }}
```

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `base` | required | The service: `https://app.hypersona.org`, or `https://app.staging.hypersona.org`. Only https, or http on localhost. |
| `publish-key` | empty | The publish key. Without one the step sends nothing and passes, as on a pull request from a fork, which gets no secrets. |
| `mode` | `auto` | `auto`, `check`, `draft`, `release` or `status`. `status` needs no key. |
| `manifest` | `hypersona.json` | The manifest, relative to `working-directory`. |
| `working-directory` | `.` | The folder that holds the manifest and the installed SDK. |
| `sdk-version` | empty | An exact version of `@hypersona-org/sdk`, such as `0.2.0`. Empty runs the one your project installs. |
| `verify-bindings` | `false` | After a release, or when the version is already published, run `hypersona pull --check`. |
| `wait-seconds` | `60` | How long that check keeps trying, since each instance of the service learns a new version on its own. |

## Outputs

| Output | Value |
| --- | --- |
| `mode` | What the step did: `check`, `draft`, `release`, `status`, or `skipped`. |
| `address` | `{base}/shapes/{developer}/{package}/{version}`. |
| `status` | The version's status at the end: `draft`, `published` or `absent`. |

## How it keeps your key safe

- The key goes to the CLI in its environment, never on a command line, and the runner masks it in the log.
- The step refuses any `base` that is not https, and the CLI follows no redirect, so the key reaches only the service you named.
- The address the key goes to comes from `base`, never from `hypersona.json`, so a change to the manifest in a pull request cannot send it elsewhere.
- With `sdk-version` empty, the key reaches the CLI your project installs, which a pull request can change through `package.json` or the lockfile. On pull requests, pin `sdk-version` so the key only reaches the published SDK.
- The status of a version is read by its address without the key.
- A publish key can check and publish packages under your developer name. It cannot read or change anyone's data.

## Versions

`@v1` follows every 1.x release. Releases are made by [release-please](https://github.com/googleapis/release-please) from Conventional Commits: merging its release pull request tags `vX.Y.Z`, makes the GitHub release, and moves `v1` to it. To take each change only after you read it, pin the commit instead, and let Dependabot propose updates:

```yaml
- uses: hypersona-org/shapehub-action@<commit sha> # v1.0.0
```

## Develop

```shell
npm test
```

The unit tests run the step with a stand-in CLI and a stand-in service, so they need no network and no key. The Test workflow also runs the action as a workflow uses it, on Linux, macOS and Windows: with the real SDK CLI from `test/e2e`, against a stand-in ShapeHub on localhost, through check, draft, release, an already published version, status, a refused key and an address that is not https. actionlint checks the workflows.

## License

Apache-2.0
