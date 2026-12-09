# Hypersona ShapeHub action

Publish your shape package to [Hypersona](https://hypersona.org) ShapeHub from GitHub Actions. Pull requests check the package, a push to the default branch saves it as a draft only you can use, and a `v` tag releases it. The step runs the `hypersona` command line from `@hypersona-org/sdk`, so CI does exactly what `hypersona check`, `hypersona publish --draft` and `hypersona release` do on your computer.

```yaml
- uses: hypersona-org/shapehub-action@v1
  with:
    base: https://app.hypersona.org
    publish-key: ${{ secrets.HYPERSONA_PUBLISH_TOKEN }}
```

With the default `mode: auto`, the event decides what the step does:

| Event | What happens |
| --- | --- |
| A pull request | The package is checked. Nothing is saved. |
| A push to the default branch | The package is saved as a draft, which only your own account can use. Saving it again replaces it. |
| A tag that starts with `v` | The tagged commit is saved as the draft once more, then released as the version, which never changes. |
| `pull_request_target` | Nothing is sent, because that event runs with your secrets on code from a pull request. Set `mode` to choose otherwise. |
| Anything else | The package is checked. |

A version that is already released is left alone, so the push after a release passes without sending anything.

Use this action for a package you keep in a repository. To try a package once from your computer, run the same commands yourself: [Publish a shape package](https://developer.hypersona.org/shapes/publish/) shows both.

## Set it up

1. Describe the package in `hypersona.json`. In a project without one, this writes the manifest and a first shape to edit:

   ```shell
   npx hypersona init --publish pantry --developer <developer name>
   ```

   ```text
   Wrote hypersona.json
   Wrote shapes/pantry.ttl
   Next: describe your kinds in shapes/pantry.ttl, then run hypersona check
   ```

   `<developer name>` is the one you picked in the developer area. A project that already has `hypersona.json` gets a `publish` entry with `name`, `version` and `files`, and `developer` beside it.
2. Make a publish key under **Publish keys** in the developer area, at `https://app.hypersona.org/admin/developer/publish-keys`. It is shown once, as `hsp_...`. A key lasts 1, 7, 30 or 90 days, or a year, so make the next one before it ends and replace the secret.
3. Save the key as a repository secret named `HYPERSONA_PUBLISH_TOKEN`.
4. Install the SDK in the project (`npm install --save-dev @hypersona-org/sdk`) so `npm ci` puts the command line in place before the step. Or name a version with `sdk-version`.
5. Add the workflow below.

## A complete workflow

This one runs only when the package changes, and after a release checks that the bindings in your repository match what Hypersona now serves.

```yaml
name: Shapes

on:
  push:
    branches: [main]
    tags: ['v*']
    paths: [hypersona.json, shapes/**, .github/workflows/shapes.yml]
  pull_request:
    paths: [hypersona.json, shapes/**, .github/workflows/shapes.yml]

permissions:
  contents: read

# A tag pushed with its commit starts two runs. Queue them, so the draft is saved before the release.
concurrency:
  group: shapes
  cancel-in-progress: false

jobs:
  shapes:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - uses: hypersona-org/shapehub-action@v1
        with:
          base: https://app.hypersona.org
          publish-key: ${{ secrets.HYPERSONA_PUBLISH_TOKEN }}
          verify-bindings: true
```

To release, tag the commit and push the tag: `git tag v0.1.0 && git push origin v0.1.0`. The tag names the release, but the version comes from `publish.version` in `hypersona.json`, so change that first.

## What the step shows

Each run reports in three places, so a reader finds the result without opening the log:

- **The job summary.** A short page on the run: the result (`✓ Draft saved: pantry 0.1.0`), the status before and after, the address, the service and what started the run. When the check finds problems it lists them with their code and the shape they are about, then the changes since the previous version and the next step, such as the tag to push for a release. The full command output is folded at the end.
- **Annotations.** Each error and hint from ShapeHub becomes an error or warning on the package file, on the line that declares the shape or property it names, so a pull request shows it beside the code. A finding about the whole package goes on the file without a line.
- **The log.** The CLI's lines are folded into a group per command, and the step ends with one line that says what happened.

The step reads the CLI's answer with `hypersona --json`, which SDK 0.3.0 and later understand; findings and changes in the summary and the annotations need the SDK release after 0.6.0. With an older SDK the step runs the CLI as before and still writes the summary from what it knows. The action never comments on a pull request, so it needs no write permission.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `base` | required | The Hypersona service, `https://app.hypersona.org`. Only https, or http on localhost. |
| `publish-key` | empty | The publish key. Without one the step sends nothing and passes, as on a pull request from a fork, which gets no secrets. |
| `mode` | `auto` | `auto`, `check`, `draft`, `release` or `status`. `status` needs no key. |
| `manifest` | `hypersona.json` | The manifest, relative to `working-directory`. |
| `working-directory` | `.` | The folder that holds the manifest and the installed SDK. |
| `sdk-version` | empty | An exact version of `@hypersona-org/sdk`, such as `0.3.0`. Empty runs the one your project installs. |
| `verify-bindings` | `false` | After a release, or when the version is already released, run `hypersona pull --check`: it fails when the bindings in the repository differ from what the service serves. |
| `wait-seconds` | `60` | How long that check keeps trying, because each copy of the service learns about a new version on its own. |

## Outputs

| Output | Value |
| --- | --- |
| `mode` | What the step did: `check`, `draft`, `release`, `status`, or `skipped`. |
| `address` | The version's address: `https://shapehub.org/{developer}/{package}/{version}` for a package whose manifest has `"address": "shapehub"` under `publish`, which `hypersona init --publish` writes. A package first published without it keeps `{base}/shapes/{developer}/{package}/{version}`. |
| `status` | The version's status at the end: `draft`, `published` or `absent`. |

## How the key stays safe

- The key goes to the CLI in its environment, never on a command line, and the runner masks it in the log.
- The step refuses any `base` that is not https, and the CLI follows no redirect, so the key reaches only the service you named, at `{base}/shapes` or at ShapeHub's own address for that service (`https://shapehub.org` for `https://app.hypersona.org`).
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
npm ci
npm run lint       # ESLint
npm run typecheck  # tsc checks run.mjs as JavaScript
npm test
npm run coverage   # the unit tests with coverage in coverage/lcov.info
```

`run.mjs` runs the step; `report.mjs` turns the CLI's answer into the log groups, annotations and job summary. The unit tests run the step with a stand-in CLI and a stand-in service, so they need no network and no key. The Test workflow also runs the action as a workflow uses it, on Linux, macOS and Windows: with the real SDK CLI from `test/e2e`, against a stand-in ShapeHub on localhost, through check, draft, release, an already published version, status, a refused key and an address that is not https. actionlint checks the workflows. The SonarQube Cloud workflow analyses every pull request and every push to `main` (project `hypersona-org_shapehub-action`, settings in `sonar-project.properties`) with the coverage of `npm run coverage`; it signs in with the workflow's own GitHub identity, so the repository holds no Sonar token.

## License

Apache-2.0
